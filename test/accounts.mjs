/**
 * Multi-account registry, per-account credential scope and the account routes.
 *
 * The fake site here is a dispatcher in front of two independent FakeGateway instances:
 * login is routed by username and every signed-in request by its bearer token or refresh cookie.
 * That is enough to prove that adding account B never overwrites account A, and that a later
 * switch/sync still talks to the right site account.
 * @module dsh-api/test/accounts
 */
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { group, equal, ok, matches, report } from "./assert.mjs";
import { FakeCredentials, FakeGateway, SITE, tempHome } from "./fake-world.mjs";
import {
  AccountStore,
  DEFAULT_ACCOUNT_ID,
  accountApiKeyRef,
  accountPanelPath,
  accountSessionId,
  makeAccountId,
} from "../lib/accounts.js";
import { API_KEY_REF } from "../lib/constants.js";
import { SessionStore } from "../lib/session.js";
import { PanelStore } from "../lib/panel-store.js";
import { ModelCatalog } from "../lib/catalog.js";
import { NewApiGateway } from "../lib/gateways/newapi/index.js";
import { makeRoutes } from "../lib/routes.js";
import { CheckinService } from "../lib/checkin.js";

const home = await tempHome();
const quiet = { info() {}, warn() {} };
let sequence = 0;

function customize(fake, { id, username, email, quota, serial }) {
  fake.username = email;
  fake.quota = quota;
  fake.refreshSerial = serial;
  fake.refreshToken = fake._mintRefresh();
  fake.accessToken = fake._mintAccess(Date.now() + fake.accessTokenTtlMs);
  const self = fake._self.bind(fake);
  fake._self = () => ({ ...self(), id, username, email });
}

function dispatcher(entries) {
  const byLogin = new Map(entries.map(({ fake, email }) => [email.toLowerCase(), fake]));
  const fakes = entries.map(({ fake }) => fake);
  return async function fetchImpl(rawUrl, init = {}) {
    const url = new URL(String(rawUrl));
    const method = String(init.method ?? "GET").toUpperCase();
    const headers = {};
    for (const [key, value] of Object.entries(init.headers ?? {})) headers[key.toLowerCase()] = String(value);
    if (method === "POST" && url.pathname === "/api/user/login") {
      let body;
      try { body = JSON.parse(String(init.body ?? "")); } catch { body = undefined; }
      const fake = byLogin.get(String(body?.username ?? "").toLowerCase());
      return (fake ?? fakes[0]).fetch(rawUrl, init);
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? "")?.[1];
    if (bearer !== undefined) {
      for (const fake of fakes) if (bearer === fake.accessToken) return fake.fetch(rawUrl, init);
      const key = bearer.replace(/^sk-/, "");
      for (const fake of fakes) if (fake.tokens.some((token) => token.key === key)) return fake.fetch(rawUrl, init);
    }
    const cookie = headers.cookie ?? "";
    for (const fake of fakes) {
      if (cookie.includes(`new_api_refresh=${fake.refreshToken}`)) return fake.fetch(rawUrl, init);
    }
    return fakes[0].fetch(rawUrl, init);
  };
}

function caller(routes) {
  return async function call(path, { method = "GET", body } = {}) {
    const route = routes.find((entry) => entry.path === path);
    if (route === undefined) throw new Error(`no route: ${path}`);
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = {
      method,
      headers: {
        host: "relay.example.com",
        origin: SITE,
        ...(method === "GET" ? {} : { "content-type": "application/json" }),
      },
      socket: { remoteAddress: "127.0.0.1" },
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    };
    let text = "";
    const res = {
      statusCode: 0,
      setHeader() {},
      end(value) { text = value; },
    };
    await route.handler(req, res);
    return { status: res.statusCode, body: text === "" ? undefined : JSON.parse(text) };
  };
}

async function multiWorld() {
  sequence += 1;
  const n = sequence;
  const credentials = new FakeCredentials();
  const alice = new FakeGateway({ username: "alice@example.com", password: "secret", quota: 5_000_000 });
  const bob = new FakeGateway({ username: "bob@example.com", password: "secret", quota: 8_000_000 });
  customize(alice, { id: 101, username: "alice", email: "alice@example.com", quota: 5_000_000, serial: 100 });
  customize(bob, { id: 202, username: "bob", email: "bob@example.com", quota: 8_000_000, serial: 200 });
  // Give Bob a distinct /v1/models answer so a catalog refresh cannot silently be Alice's.
  const bobFetch = bob.fetch;
  bob.fetch = async (rawUrl, init = {}) => {
    if (new URL(String(rawUrl)).pathname === "/v1/models") {
      return new Response(JSON.stringify({
        object: "list",
        data: [{
          id: "bob-only",
          object: "model",
          created: 1_700_000_000,
          owned_by: "system",
          supported_endpoint_types: ["openai"],
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return bobFetch(rawUrl, init);
  };
  const gateway = new NewApiGateway({
    apiBase: () => SITE,
    timeoutMs: () => 5000,
    fetchImpl: dispatcher([
      { fake: alice, email: "alice@example.com" },
      { fake: bob, email: "bob@example.com" },
    ]),
  });
  const accountsPath = home.path(`accounts-${n}.json`);
  const panelPath = home.path(`panel-${n}.json`);
  const modelsPath = home.path(`models-${n}.json`);
  const removedPanels = [];
  const config = {
    apiBase: SITE,
    unconfigured: false,
    apiBaseSource: "panel",
    keyName: "dsh",
    keyGroup: "",
    feedbackEmail: "x@example.com",
    quotaPerUnit: 500000,
    requestTimeoutMs: 5000,
    controlTimeoutMs: 5000,
    autoDefaultModel: false,
    autoCheckin: true,
    showSidebarQuota: true,
    billableSessionTitles: false,
    resetPasswordUrl: "",
    modelsCachePath: modelsPath,
  };

  const createSession = (accountId) => new SessionStore({
    credentials: () => credentials,
    apiKeyEnv: () => accountApiKeyRef(API_KEY_REF, accountId),
    apiBase: () => SITE,
    keyName: () => "dsh",
    keyGroup: () => "",
    api: gateway,
    profile: () => "p",
    scope: "llm-dshapi",
    id: accountSessionId(accountId),
    allowLegacy: () => false,
    logger: quiet,
  });
  const createPanel = (accountId) => new PanelStore({
    path: () => accountId === DEFAULT_ACCOUNT_ID ? panelPath : accountPanelPath(panelPath, accountId),
    logger: quiet,
  });
  const newAccountStore = () => new AccountStore({
    path: () => accountsPath,
    apiBase: () => SITE,
    createSession,
    createPanel,
    removePanelData: async (accountId) => {
      removedPanels.push(accountId);
      await rm(accountPanelPath(panelPath, accountId), { force: true });
    },
    logger: quiet,
  });
  const accounts = newAccountStore();
  await accounts.load();
  const forward = (target) => new Proxy({}, {
    get(_self, property) {
      const value = target()[property];
      return typeof value === "function" ? value.bind(target()) : value;
    },
    set(_self, property, value) {
      target()[property] = value;
      return true;
    },
  });
  const session = forward(() => accounts.session());
  const panel = forward(() => accounts.panel());
  const catalog = new ModelCatalog({
    api: gateway,
    pricing: (signal) => session.control((active, callSignal) => gateway.pricing(active, callSignal), signal),
    cachePath: () => modelsPath,
    apiBase: () => SITE,
    apiKey: () => session.apiKey(),
    panel,
    visibleModels: () => [],
    defaultContextWindow: () => 128000,
    logger: quiet,
  });
  let site = {};
  let announced = 0;
  const clock = { now: Date.now() };
  const checkin = new CheckinService({
    gateway, accounts, cfg: () => config, logger: quiet, now: () => clock.now,
  });
  const routes = makeRoutes({
    gateway,
    session,
    accounts,
    checkin,
    catalog,
    panel,
    cfg: () => config,
    site: () => site,
    refreshSite: async () => { site = {}; },
    refreshCatalog: async (key) => {
      const count = await catalog.refresh(key);
      return count;
    },
    announceCatalog: () => { announced += 1; },
    recentStreams: () => [],
    logger: quiet,
    version: "test",
  });
  return {
    credentials, alice, bob, gateway, accounts, accountsPath, panelPath, modelsPath,
    removedPanels, session, panel, catalog, routes, checkin, clock, config, call: caller(routes),
    newAccountStore, announcedCount: () => announced,
  };
}

group("[1] 账号标识、密钥引用与面板文件按账号隔离");
{
  equal("默认账号沿用旧 session id", accountSessionId(DEFAULT_ACCOUNT_ID), "session");
  matches("新账号的 session id 带独立后缀", /^session-a-[a-f0-9]+$/, accountSessionId("a-deadbeef"));
  equal("默认账号沿用旧 key ref", accountApiKeyRef(API_KEY_REF, DEFAULT_ACCOUNT_ID), API_KEY_REF);
  equal("新账号拥有独立 key ref", accountApiKeyRef(API_KEY_REF, "a-deadbeef"), "DSHAPI_KEY_ACC_A_DEADBEEF");
  matches("新账号 id 格式正确", /^a-[a-f0-9]{12}$/, makeAccountId());
  matches("新账号面板与旧面板同目录不同文件", /panel-[0-9]+--a-deadbeef\.json$/, accountPanelPath("C:/tmp/panel-1.json", "a-deadbeef"));
}

group("[2] 多账号隔离：添加、切换、同步、移除与旧账号凭据");
{
  const w = await multiWorld();
  let result = await w.call("/api/dshapi/status");
  equal("空账号库的状态可读", result.status, 200);
  equal("初始没有账号", result.body.data.accounts, []);
  equal("初始未登录", result.body.data.loggedIn, false);

  result = await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  equal("Alice 正常登录", result.status, 200);
  let state = result.body.data.state;
  equal("登录后自动登记默认账号", state.accounts.length, 1);
  equal("旧账号 id 仍然是 default", state.accounts[0].id, DEFAULT_ACCOUNT_ID);
  equal("账号显示名是 Alice", state.username, "alice");
  equal("默认账号标记为当前", state.accounts[0].active, true);
  const aliceKey = w.credentials.values.get(accountApiKeyRef(API_KEY_REF, DEFAULT_ACCOUNT_ID));
  ok("Alice 的密钥保存在旧 key ref", typeof aliceKey === "string" && aliceKey.startsWith("sk-"), aliceKey);
  const aliceToken = w.alice.accessToken;
  ok("Alice 的 session 已写入凭据", w.alice.tokens.length === 1, `tokens=${w.alice.tokens.length}`);

  result = await w.call("/api/dshapi/accounts/add", { method: "POST", body: { username: "bob@example.com", password: "wrong" } });
  ok("错误密码添加失败", result.status >= 400, `status=${result.status}`);
  result = await w.call("/api/dshapi/status");
  equal("添加失败不会多出半成品账号", result.body.data.accounts.length, 1);
  equal("添加失败不会改动 Alice 的密钥", w.credentials.values.get(accountApiKeyRef(API_KEY_REF, DEFAULT_ACCOUNT_ID)), aliceKey);

  result = await w.call("/api/dshapi/accounts/add", { method: "POST", body: { username: "bob@example.com", password: "secret" } });
  equal("Bob 添加成功", result.status, 200);
  state = result.body.data.state;
  equal("添加 Bob 后模型步骤显示新账号的模型数", result.body.data.steps.find((entry) => entry.id === "catalog")?.detail, "1 个模型");
  equal("现在有两个账号", state.accounts.length, 2);
  ok("添加后当前切到 Bob", state.username === "bob", String(state.username));
  const bobId = w.accounts.activeId;
  ok("Bob 获得新的账号 id", /^a-[a-f0-9]+$/.test(bobId), String(bobId));
  ok("Bob 的账号记录标记为当前", state.accounts.find((entry) => entry.id === bobId)?.active === true);
  equal("Alice 的账号记录不再是当前", state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID)?.active, false);
  const bobKey = w.credentials.values.get(accountApiKeyRef(API_KEY_REF, bobId));
  ok("Bob 的密钥写在自己的 key ref", typeof bobKey === "string" && bobKey.startsWith("sk-"), bobKey);
  ok("Bob 和 Alice 的密钥不同", bobKey !== aliceKey);
  equal("添加 Bob 没有覆盖 Alice 的密钥", w.credentials.values.get(accountApiKeyRef(API_KEY_REF, DEFAULT_ACCOUNT_ID)), aliceKey);
  equal("添加 Bob 没有覆盖 Alice 的 access token", (await w.accounts.sessionFor(DEFAULT_ACCOUNT_ID).read())?.accessToken, aliceToken);
  let snapshot = w.catalog.snapshot();
  ok(
    "添加 Bob 后活动目录只含 Bob 的模型",
    snapshot.all.some((entry) => entry.id === "bob-only") && !snapshot.all.some((entry) => entry.id === "cheap-chat"),
    JSON.stringify(snapshot.all.map((entry) => entry.id)),
  );
  let cachedModels = JSON.parse(await readFile(w.modelsPath, "utf8"));
  ok(
    "模型缓存也随活动账号切到 Bob",
    cachedModels.models.some((entry) => entry.id === "bob-only") && !cachedModels.models.some((entry) => entry.id === "cheap-chat"),
    JSON.stringify(cachedModels.models.map((entry) => entry.id)),
  );

  const raw = await readFile(w.accountsPath, "utf8");
  const parsed = JSON.parse(raw);
  equal("账号文件版本正确", parsed.version, 1);
  equal("账号文件不保存 access token", raw.includes(aliceToken) || raw.includes(w.bob.accessToken), false);
  equal("账号文件不保存 refresh cookie", raw.includes(w.alice.refreshToken) || raw.includes(w.bob.refreshToken), false);
  equal("账号文件不保存 API key", raw.includes(aliceKey) || raw.includes(bobKey), false);
  ok("账号文件里是两条展示元数据", parsed.accounts.length === 2 && parsed.activeId === bobId);

  result = await w.call("/api/dshapi/accounts/switch", { method: "POST", body: { id: DEFAULT_ACCOUNT_ID } });
  equal("切回 Alice 成功", result.status, 200);
  state = result.body.data.state;
  equal("切回后显示 Alice", state.email, "alice@example.com");
  equal("切回后当前账号是 default", state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID)?.active, true);
  equal("切回后读取到 Alice 的 quota", state.quota, 5_000_000);
  equal("切回后活动密钥仍是 Alice 的", await w.session.apiKey(), aliceKey);
  equal("切换不会删除 Bob 的凭据", w.credentials.values.get(accountApiKeyRef(API_KEY_REF, bobId)), bobKey);
  snapshot = w.catalog.snapshot();
  ok(
    "切回 Alice 后目录也切回 Alice 的模型",
    snapshot.all.some((entry) => entry.id === "cheap-chat") && !snapshot.all.some((entry) => entry.id === "bob-only"),
    JSON.stringify(snapshot.all.map((entry) => entry.id)),
  );

  result = await w.call("/api/dshapi/accounts/switch", { method: "POST", body: { id: "a-00000000" } });
  equal("切换不存在的账号返回 404", result.status, 404);

  w.bob.quota = 7_777_777;
  result = await w.call("/api/dshapi/accounts/sync", { method: "POST", body: {} });
  equal("同步接口成功", result.status, 200);
  state = result.body.data.state;
  ok("同步结果覆盖两个账号", result.body.data.results.length === 2 && result.body.data.results.every((entry) => entry.ok));
  equal("同步时仍在 Alice 账号", state.email, "alice@example.com");
  equal("同步更新了非当前账号 Bob 的余额", state.accounts.find((entry) => entry.id === bobId)?.quota, 7_777_777);
  equal("同步也更新了 Alice 自己的余额", state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID)?.quota, 5_000_000);
  ok("同步没有把 API key 写进账号文件", !(await readFile(w.accountsPath, "utf8")).includes(bobKey));

  // A fresh registry instance must resume the persisted active account and find both keys.
  const reloaded = w.newAccountStore();
  await reloaded.load();
  equal("重启后当前账号仍为 Alice", reloaded.activeId, DEFAULT_ACCOUNT_ID);
  equal("重启后仍保留 Bob", reloaded.list().length, 2);
  equal("重启后 Bob 的元数据仍在", reloaded.list().find((entry) => entry.id === bobId)?.username, "bob");
  equal("重启后 Alice 能解析自己的密钥", await reloaded.sessionFor(DEFAULT_ACCOUNT_ID).apiKey(), aliceKey);
  equal("重启后 Bob 能解析自己的密钥", await reloaded.sessionFor(bobId).apiKey(), bobKey);

  // A reload that lost only the display metadata must recover the existing default login
  // instead of showing an empty account manager while the session is still usable.
  await writeFile(w.accountsPath, '{"version":1,"activeId":null,"accounts":[]}\n');
  const recovered = w.newAccountStore();
  await recovered.load();
  equal("空账号元数据会从默认登录态恢复账号", recovered.activeId, DEFAULT_ACCOUNT_ID);
  equal("恢复后的默认账号显示为 Alice", recovered.list().find((entry) => entry.id === DEFAULT_ACCOUNT_ID)?.username, "alice");
  ok("恢复后默认账号密钥未变", (await recovered.sessionFor(DEFAULT_ACCOUNT_ID).apiKey()) === aliceKey);

  // The non-default panel file is removed together with its account.
  await writeFile(accountPanelPath(w.panelPath, bobId), "{\"visible\":[]}");
  ok("Bob 的面板 sidecar 已创建", existsSync(accountPanelPath(w.panelPath, bobId)));
  result = await w.call("/api/dshapi/accounts/switch", { method: "POST", body: { id: bobId } });
  equal("再次切到 Bob 成功", result.status, 200);
  equal("切到 Bob 后显示 Bob", result.body.data.state.username, "bob");
  result = await w.call("/api/dshapi/accounts/remove", { method: "POST", body: { id: bobId } });
  equal("移除当前 Bob 成功", result.status, 200);
  state = result.body.data.state;
  equal("移除当前账号后回退到 Alice", state.email, "alice@example.com");
  equal("只剩一个账号", state.accounts.length, 1);
  equal("移除后回到 default", state.accounts[0].id, DEFAULT_ACCOUNT_ID);
  ok("移除 Bob 时清理了 Bob 的 API key", !w.credentials.values.has(accountApiKeyRef(API_KEY_REF, bobId)));
  ok("移除 Bob 时清理了 Bob 的 session", (await w.credentials.readRecord(`${"llm-dshapi"}/${accountSessionId(bobId)}`)) === undefined);
  ok("移除 Bob 时通知清理其面板 sidecar", w.removedPanels.includes(bobId));
  ok("移除后 Bob 的面板文件已删除", !existsSync(accountPanelPath(w.panelPath, bobId)));

  // Logging out of one account while another remains must leave the remaining account active and
  // show its catalogue, not the departed account's models or an empty picker.
  result = await w.call("/api/dshapi/accounts/add", { method: "POST", body: { username: "bob@example.com", password: "secret" } });
  equal("再次添加 Bob 成功", result.status, 200);
  const secondBobId = w.accounts.activeId;
  snapshot = w.catalog.snapshot();
  ok(
    "再次添加 Bob 后目录只含 Bob 的模型",
    snapshot.all.some((entry) => entry.id === "bob-only") && !snapshot.all.some((entry) => entry.id === "cheap-chat"),
    JSON.stringify(snapshot.all.map((entry) => entry.id)),
  );
  result = await w.call("/api/dshapi/logout", { method: "POST", body: {} });
  equal("有其他账号时退出当前 Bob 成功", result.status, 200);
  state = result.body.data.state;
  equal("退出当前 Bob 后回退到 Alice", state.email, "alice@example.com");
  equal("退出当前 Bob 后只剩 Alice", state.accounts.length, 1);
  equal("退出当前 Bob 后 Alice 为当前账号", state.accounts[0].id, DEFAULT_ACCOUNT_ID);
  equal("退出当前 Bob 后 Alice 仍登录", state.loggedIn, true);
  equal("退出当前 Bob 后清理了其密钥", w.credentials.values.has(accountApiKeyRef(API_KEY_REF, secondBobId)), false);
  snapshot = w.catalog.snapshot();
  ok(
    "退出当前 Bob 后目录刷新回 Alice 的模型",
    snapshot.all.some((entry) => entry.id === "cheap-chat") && !snapshot.all.some((entry) => entry.id === "bob-only"),
    JSON.stringify(snapshot.all.map((entry) => entry.id)),
  );
  result = await w.call("/api/dshapi/logout", { method: "POST", body: {} });
  equal("退出当前 Alice 成功", result.status, 200);
  state = result.body.data.state;
  equal("退出后账号列表为空", state.accounts, []);
  equal("退出后显示未登录", state.loggedIn, false);

  const afterText = await readFile(w.accountsPath, "utf8");
  equal("退出后账号文件也清空", JSON.parse(afterText).accounts, []);
}

group("[3] LinuxDo OAuth：state 一次性、登录与新增账号");
{
  const w = await multiWorld();
  let result = await w.call("/api/dshapi/status");

  result = await w.call("/api/dshapi/oauth/linuxdo/start", { method: "POST", body: { mode: "login" } });
  equal("发起 LinuxDo 登录成功", result.status, 200);
  equal("发起后处于 login 模式", result.body.data.mode, "login");
  const authorize = new URL(result.body.data.authorizeUrl);
  equal("授权地址指向 connect.linux.do", authorize.origin, "https://connect.linux.do");
  equal("授权地址使用 OAuth2 授权端点", authorize.pathname, "/oauth2/authorize");
  equal("授权地址带 response_type=code", authorize.searchParams.get("response_type"), "code");
  equal("授权地址带站点公开的 client_id", authorize.searchParams.get("client_id"), "fake-linuxdo-client");
  const loginState = authorize.searchParams.get("state");
  ok("授权地址带一次性 state", typeof loginState === "string" && loginState.length > 8, String(loginState));

  // A callback for another site cannot be used to feed code/state to the gateway.
  result = await w.call("/api/dshapi/oauth/linuxdo/complete", {
    method: "POST",
    body: { callbackUrl: `https://evil.example/callback?code=x&state=${encodeURIComponent(loginState)}` },
  });
  equal("非站点回调路径被拒绝", result.status, 400);
  equal("非站点回调错误码正确", result.body.code, "oauth_callback_invalid");

  result = await w.call("/api/dshapi/oauth/linuxdo/complete", {
    method: "POST",
    body: { callbackUrl: "https://relay.example.com/oauth/linuxdo?error=access_denied&state=" + encodeURIComponent(loginState) },
  });
  equal("用户取消授权返回 400", result.status, 400);
  equal("用户取消授权错误码正确", result.body.code, "oauth_denied");

  result = await w.call("/api/dshapi/oauth/linuxdo/complete", {
    method: "POST",
    body: { callbackUrl: "https://relay.example.com/oauth/linuxdo?code=wrong&state=not-issued-by-plugin" },
  });
  equal("未知 state 被拒绝", result.status, 400);
  equal("未知 state 错误码正确", result.body.code, "oauth_flow_missing");

  const callback = "https://relay.example.com/oauth/linuxdo?code=ok-code&state=" + encodeURIComponent(loginState);
  result = await w.call("/api/dshapi/oauth/linuxdo/complete", { method: "POST", body: { callbackUrl: callback } });
  equal("LinuxDo 登录完成", result.status, 200);
  equal("OAuth 完成后已登录", result.body.data.state.loggedIn, true);
  equal("OAuth 登录得到 Alice 的用户名", result.body.data.state.username, "alice");
  equal("OAuth 登录登记默认账号", result.body.data.state.accounts.length, 1);
  ok("OAuth code/state 确实交给了站点", w.alice.oauthQueries.some((entry) => entry.code === "ok-code" && entry.state === loginState));

  result = await w.call("/api/dshapi/oauth/linuxdo/complete", { method: "POST", body: { callbackUrl: callback } });
  equal("同一个 state 再次使用被拒绝", result.status, 400);
  equal("重放 state 的错误码正确", result.body.code, "oauth_flow_missing");

  // The site's own callback page consumes state before the user can paste the URL. The real
  // site returns the Chinese equivalent of the English mismatch message in that case.
  result = await w.call("/api/dshapi/oauth/linuxdo/start", { method: "POST", body: { mode: "login" } });
  const spentState = new URL(result.body.data.authorizeUrl).searchParams.get("state");
  w.alice.oauthStates.delete(spentState);
  w.alice.oauthStateError = "state 参数为空或不匹配";
  result = await w.call("/api/dshapi/oauth/linuxdo/complete", {
    method: "POST",
    body: { callbackUrl: `https://relay.example.com/oauth/linuxdo?code=spent-code&state=${encodeURIComponent(spentState)}` },
  });
  w.alice.oauthStateError = undefined;
  equal("被浏览器消费的 state 映射成明确的错误码", result.body.code, "oauth_state_mismatch");
  equal("中文 state 错误映射成 400", result.status, 400);
  ok("state 错误提示用户屏蔽官方回调请求", /Request blocking|请求屏蔽|屏蔽/.test(JSON.stringify(result.body)), JSON.stringify(result.body));

  // The add-account flow gets its OAuth state from the second account, then provisions a fresh
  // per-account credential scope instead of overwriting Alice.
  const baseFetch = w.gateway.deps.fetchImpl;
  w.gateway.deps.fetchImpl = (url, init) => new URL(String(url)).pathname.startsWith("/api/oauth/")
    ? w.bob.fetch(url, init)
    : baseFetch(url, init);
  result = await w.call("/api/dshapi/oauth/linuxdo/start", { method: "POST", body: { mode: "add" } });
  equal("发起 LinuxDo 添加账号成功", result.status, 200);
  const addState = new URL(result.body.data.authorizeUrl).searchParams.get("state");
  result = await w.call("/api/dshapi/oauth/linuxdo/complete", {
    method: "POST",
    body: { callbackUrl: `https://relay.example.com/oauth/linuxdo?code=bob-code&state=${encodeURIComponent(addState)}` },
  });
  equal("LinuxDo 添加账号完成", result.status, 200);
  equal("现在有两个账号", result.body.data.state.accounts.length, 2);
  equal("添加后当前切换为 Bob", result.body.data.state.username, "bob");
  equal("OAuth 添加账号的模型步骤正确", result.body.data.steps.find((entry) => entry.id === "catalog")?.detail, "1 个模型");
  ok("Bob 获得独立的 API key ref", w.credentials.values.has(accountApiKeyRef(API_KEY_REF, w.accounts.activeId)));

  w.alice.linuxdoOAuth = false;
  result = await w.call("/api/dshapi/oauth/linuxdo/start", { method: "POST", body: { mode: "login" } });
  equal("站点未开启 LinuxDo 登录时被拒绝", result.status, 400);
  equal("未开启 LinuxDo 的错误码正确", result.body.code, "linuxdo_disabled");
}

group("[4] 多账号自动签到：逐账号检查、奖励、错误隔离与节流");
{
  const w = await multiWorld();
  let result = await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  equal("Alice 登录成功", result.status, 200);
  result = await w.call("/api/dshapi/accounts/add", {
    method: "POST",
    body: { username: "bob@example.com", password: "secret", label: "Bob" },
  });
  equal("Bob 添加成功", result.status, 200);
  const bobId = w.accounts.activeId;
  ok("Bob 有独立账号 id", bobId !== DEFAULT_ACCOUNT_ID, bobId);
  const posts = (fake) => fake.calls.filter((entry) => entry.path === "/api/user/checkin" && entry.method === "POST").length;

  // Bob's site has check-in disabled; Alice's site grants a fixed reward.
  w.bob.checkinEnabled = false;
  const aliceQuota = w.alice.quota;
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  equal("立即签到请求成功", result.status, 200);
  let rows = result.body.data.results;
  let state = result.body.data.state;
  let aliceRow = rows.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  let bobRow = rows.find((entry) => entry.id === bobId);
  ok("Alice 获得签到奖励", aliceRow?.ok === true && aliceRow?.skipped === false && aliceRow?.reason === "checked_in" && aliceRow?.quotaAwarded === 12_500_000, JSON.stringify(aliceRow));
  equal("Alice 余额增加了奖励", w.alice.quota, aliceQuota + 12_500_000);
  ok("站点未开启签到时 Bob 被跳过", bobRow?.ok === true && bobRow?.skipped === true && bobRow?.reason === "disabled", JSON.stringify(bobRow));
  equal("站点未开启签到时不 POST", posts(w.bob), 0);
  let aliceMeta = state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  equal("状态带 autoCheckin", state.autoCheckin, true);
  equal("Alice 今日已签到写入状态", aliceMeta?.checkinToday, true);
  equal("Alice 奖励写入状态", aliceMeta?.checkinQuota, 12_500_000);
  equal("Alice 签到次数写入状态", aliceMeta?.checkinCount, 1);
  ok("Alice 签到日期写入状态", typeof aliceMeta?.checkinDate === "string" && aliceMeta.checkinDate.length > 0, JSON.stringify(aliceMeta));
  const accountFile = JSON.parse(await readFile(w.accountsPath, "utf8"));
  const bobMeta = accountFile.accounts.find((entry) => entry.id === bobId);
  equal("Bob 的禁用状态已保存", bobMeta?.checkinEnabled, false);
  ok("账号文件中没有 access token", !JSON.stringify(accountFile).includes(w.alice.accessToken));

  // A second run notices today's record and must not POST again.
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  rows = result.body.data.results;
  state = result.body.data.state;
  aliceRow = rows.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  ok("第二次运行不再签到而是读取今日记录", aliceRow?.ok === true && aliceRow?.skipped === true && aliceRow?.reason === "checked", JSON.stringify(aliceRow));
  equal("第二次运行没有再次 POST", posts(w.alice), 1);
  aliceMeta = state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  equal("已签到奖励从站点记录恢复", aliceMeta?.checkinQuota, 12_500_000);
  equal("重复运行不会增加签到次数", aliceMeta?.checkinCount, 1);

  // A failure in one account must be recorded and must not block the others.
  w.bob.checkinEnabled = true;
  w.bob.checkinFailure = "upstream channel unavailable";
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  equal("部分账号失败时接口仍返回 200", result.status, 200);
  rows = result.body.data.results;
  state = result.body.data.state;
  aliceRow = rows.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  bobRow = rows.find((entry) => entry.id === bobId);
  ok("Bob 失败不影响 Alice 成功检查", aliceRow?.ok === true, JSON.stringify(aliceRow));
  ok("Bob 的失败被明确返回", bobRow?.ok === false && bobRow?.reason === "error" && /upstream channel unavailable/.test(bobRow?.error ?? ""), JSON.stringify(bobRow));
  let bobAfterFailure = state.accounts.find((entry) => entry.id === bobId);
  ok("Bob 的失败写入元数据", /upstream channel unavailable/.test(bobAfterFailure?.checkinError ?? ""), JSON.stringify(bobAfterFailure));
  equal("Bob 失败时 checkinToday 保持 false", bobAfterFailure?.checkinToday, false);
  w.bob.checkinFailure = undefined;
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  rows = result.body.data.results;
  state = result.body.data.state;
  bobRow = rows.find((entry) => entry.id === bobId);
  ok("故障恢复后 Bob 签到成功", bobRow?.ok === true && bobRow?.skipped === false && bobRow?.quotaAwarded === 12_500_000, JSON.stringify(bobRow));
  bobAfterFailure = state.accounts.find((entry) => entry.id === bobId);
  equal("成功签到后清除错误", bobAfterFailure?.checkinError, null);
  equal("Bob 今日已签到写入状态", bobAfterFailure?.checkinToday, true);
  equal("Bob 余额包含签到奖励", w.bob.quota, 8_000_000 + 12_500_000);
}
{
  // Auto check-in obeys the interval, while the manual route always runs.
  const w = await multiWorld();
  await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  const posts = () => w.alice.calls.filter((entry) => entry.path === "/api/user/checkin" && entry.method === "POST").length;
  let run = await w.checkin.run({ manual: false });
  ok("首次自动签到成功", run.results[0]?.ok === true && run.results[0]?.skipped === false, JSON.stringify(run));
  equal("首次自动签到 POST 一次", posts(), 1);
  const callsAfterFirst = w.alice.callCount("/api/user/checkin");
  w.clock.now += 60_000;
  run = await w.checkin.run({ manual: false });
  equal("30 分钟内自动签到被节流", run.reason, "throttled");
  equal("节流期间不请求站点", w.alice.callCount("/api/user/checkin"), callsAfterFirst);
  w.clock.now += 30 * 60_000;
  run = await w.checkin.run({ manual: false });
  ok("间隔过后再次检查但没有重复 POST", run.results[0]?.ok === true && run.results[0]?.skipped === true, JSON.stringify(run));
  equal("再次检查仍只有一次 POST", posts(), 1);
}
{
  // After a successful check-in a later network blip must not hide today's reward behind a
  // scary "签到失败" line. The real site already recorded the day; the next good GET clears it.
  const w = await multiWorld();
  await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  let result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  ok("首次签到成功", result.body.data.results[0]?.ok === true, JSON.stringify(result.body.data.results));
  w.alice.fetch = async () => { throw new Error("fetch failed"); };
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  equal("网络失败时接口仍返回 200", result.status, 200);
  const meta = result.body.data.state.accounts.find((entry) => entry.id === DEFAULT_ACCOUNT_ID);
  equal("已签到状态不被网络错误清掉", meta?.checkinToday, true);
  equal("奖励保留", meta?.checkinQuota, 12_500_000);
  ok("错误仍在，供下次成功巡检清除", typeof meta?.checkinError === "string" && meta.checkinError.length > 0, meta?.checkinError);
}
{
  // Disabling auto check-in only affects the timer; manual check-in still works.
  const w = await multiWorld();
  w.config.autoCheckin = false;
  await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  let result = await w.call("/api/dshapi/status");
  equal("状态显示自动签到已关闭", result.body.data.autoCheckin, false);
  let run = await w.checkin.run({ manual: false });
  equal("关闭后自动签到被跳过", run.reason, "disabled");
  equal("关闭后没有签到请求", w.alice.callCount("/api/user/checkin"), 0);
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  equal("关闭自动签到后仍可手动签到", result.status, 200);
  ok("手动签到拿到奖励", result.body.data.results[0]?.ok === true && result.body.data.results[0]?.skipped === false, JSON.stringify(result.body.data.results));
  equal("手动签到 POST 一次", w.alice.calls.filter((entry) => entry.path === "/api/user/checkin" && entry.method === "POST").length, 1);
}
{
  // Disabling auto check-in only affects the timer; manual check-in still works.
  const w = await multiWorld();
  w.config.autoCheckin = false;
  await w.call("/api/dshapi/auth", { method: "POST", body: { username: "alice@example.com", password: "secret" } });
  let result = await w.call("/api/dshapi/status");
  equal("状态显示自动签到已关闭", result.body.data.autoCheckin, false);
  let run = await w.checkin.run({ manual: false });
  equal("关闭后自动签到被跳过", run.reason, "disabled");
  equal("关闭后没有签到请求", w.alice.callCount("/api/user/checkin"), 0);
  result = await w.call("/api/dshapi/accounts/checkin", { method: "POST", body: {} });
  equal("关闭自动签到后仍可手动签到", result.status, 200);
  ok("手动签到拿到奖励", result.body.data.results[0]?.ok === true && result.body.data.results[0]?.skipped === false, JSON.stringify(result.body.data.results));
  equal("手动签到 POST 一次", w.alice.calls.filter((entry) => entry.path === "/api/user/checkin" && entry.method === "POST").length, 1);
}

report();
