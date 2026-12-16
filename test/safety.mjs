import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { resolveConfig } from "../lib/config.js";
import { NewApiAdapter as Adapter } from "../lib/adapter.js";

test("no hidden paid request on a pre-token disconnect, including retries:0", async () => {
  for (const opts of [{}, { retries: 0 }, { retries: "0" }, { retries: -1 }]) {
    const cfg = resolveConfig(opts, "web");
    assert.equal(cfg.retries, 0);
    let calls = 0;
    const adapter = new Adapter({
      session: () => ({ requireApiKey: async () => "test-only" }),
      transportRetries: () => cfg.retries,
    });
    adapter.service = {
      routes: () => [{ models: [{ id: "abc" }] }],
      async *stream() { calls++; throw new Error("fetch failed"); },
    };
    await assert.rejects(adapter.stream({ model: "abc", messages: [] }).next(), /连接|fetch/i);
    assert.equal(calls, 1);
  }
  assert.equal(resolveConfig({ retries: 3 }).retries, 3);
});

test("even an opt-in retry stops if the caller cancels during backoff", async () => {
  let calls = 0;
  const controller = new AbortController();
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => "test-only" }),
    transportRetries: () => 1,
    logger: { warn: () => controller.abort() },
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream() { calls++; throw new Error("fetch failed"); },
  };
  await assert.rejects(adapter.stream({ model: "abc", messages: [], signal: controller.signal }).next());
  assert.equal(calls, 1);
});

test("a fresh install has no default model override or cross-profile cache", async () => {
  assert.doesNotMatch(await readFile(new URL("../cordis.patch.yml", import.meta.url), "utf8"), /id:\s*agent-default-model/);
  assert.notEqual(resolveConfig({}, "web").modelsCachePath, resolveConfig({}, "cli").modelsCachePath);
  assert.notEqual(resolveConfig({}, "开发").panelPath, resolveConfig({}, "运营").panelPath);
  assert.equal(resolveConfig({ panelPath: "/tmp/test-panel" }, "web").sharedPanelPath, undefined);
});

test("automatic model selection is explicitly opt-in", () => {
  assert.equal(resolveConfig({}).autoDefaultModel, false);
  assert.equal(resolveConfig({ autoDefaultModel: true }).autoDefaultModel, true);
});

import { FakeCredentials } from "./fake-world.mjs";
import { SessionStore } from "../lib/session.js";
const credentials = () => new FakeCredentials();

function fixture(shared, profile = "web", base = () => "https://one.example.org") {
  const account = { accessToken: "t", expiresAt: Date.now() + 3_600_000, accessExpiresAt: Date.now() + 3_600_000, user: { id: 10 }, userId: 10, email: "a@example.com" };
  let keys = [{ id: 71, name: "dsh", group_id: 2, status: "active", key: "sk-first" }];
  const store = new SessionStore({
    scope: "plugin", id: "session", credentials: () => shared,
    profile: () => profile || undefined, keyName: () => "dsh",
    apiKeyEnv: () => "KEY_" + profile, apiBase: base,
    api: {
      listKeys: async () => keys, revealKey: async () => "sk-first",
      refresh: async () => ({ access_token: "renewed", accessToken: "renewed" }),
    },
    listKeys: async () => keys,
  });
  return { store, account, setKeys: (value) => { keys = value; } };
}

test("adopted key cannot be used again after logout", async () => {
  const { store, account } = fixture(credentials());
  await store.write(account);
  assert.equal(await store.apiKey(), "sk-first");
  await store.clear();
  assert.equal(await store.apiKey(), undefined);
  assert.equal(await store.read(), undefined);
});

test("a late key listing cannot undo logout", async () => {
  const { store, account, setKeys } = fixture(credentials());
  await store.write(account);
  let finish;
  setKeys(new Promise((r) => { finish = r; }));
  const pending = store.apiKey();
  await new Promise((resolve) => setImmediate(resolve));
  await store.clear();
  finish([{ id: 71, name: "dsh", group_id: 2, key: "sk-first" }]);
  assert.equal(await pending, undefined);
  assert.equal(await store.apiKey(), undefined);
});

test("no fallback to another application's personal token", async () => {
  const { store, account, setKeys } = fixture(credentials());
  await store.write(account);
  setKeys([{ id: 72, name: "ci-private", group_id: 1, key: "sk-other" }]);
  assert.equal(await store.apiKey(), undefined);
});

test("site changes isolate both session and inference credential, including after restart", async () => {
  const shared = credentials();
  let url = "https://one.example.org";
  const { store, account } = fixture(shared, "web", () => url);
  await store.write(account);
  await store.setApiKey("sk-first");
  url = "https://two.example.org";
  for (const candidate of [store, fixture(shared, "web", () => url).store]) {
    assert.equal(await candidate.read(), undefined);
    assert.equal(await candidate.apiKey(), undefined);
  }
  url = "https://one.example.org";
  assert.equal(await store.apiKey(), "sk-first");
});

test("legacy login is claimed once, never inherited by a second profile or revived after sign-out", async () => {
  const shared = credentials();
  const legacy = fixture(shared, "");
  await legacy.store.write(legacy.account);
  const first = fixture(shared, "web").store;
  assert.equal((await first.read())?.accessToken, "t");
  assert.equal(await fixture(shared, "cli").store.read(), undefined);
  await first.clear();
  assert.equal(await fixture(shared, "web").store.read(), undefined);
});

test("independent profiles retain separate grant records for non-Latin names", async () => {
  const shared = credentials();
  const original = fixture(shared, "开发");
  await original.store.write(original.account);
  assert.equal(await fixture(shared, "运营").store.read(), undefined);
});

import { ModelCatalog } from "../lib/catalog.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("logout invalidates an in-flight catalog load and late writes to disk", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dsh-catalog-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "models.json");
  const answer = Promise.withResolvers();
  const catalog = new ModelCatalog({
    api: { gatewayModels: async () => answer.promise },
    apiBase: () => "https://one.example.org",
    apiKey: async () => "example",
    visibleModels: () => [],
    cachePath: () => path,
  });
  const pending = catalog.refresh("example");
  await new Promise((resolve) => setImmediate(resolve));
  await catalog.reset();
  answer.resolve({ data: [{ id: "account-a" }] });
  await pending.catch(() => undefined);
  assert.deepEqual(catalog.models, []);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("logout during token rotation cannot restore the session", async () => {
  const shared = credentials();
  const { store, account } = fixture(shared);
  const fresh = Promise.withResolvers();
  const started = Promise.withResolvers();
  store.deps.api.refresh = async () => { started.resolve(); return fresh.promise; };
  await store.write({ ...account, refreshCookie: "c", refreshToken: "r", expiresAt: 1, accessExpiresAt: 1 });
  const pending = store.usable();
  await started.promise;
  await store.clear();
  fresh.resolve({ accessToken: "new", access_token: "new" });
  await assert.rejects(pending);
  assert.equal(await fixture(shared).store.read(), undefined);
});

test("DSH session titles are local by default, without checking credentials or contacting a model", async () => {
  const calls = [];
  const adapter = new Adapter({
    session: () => ({ requireApiKey: async () => { calls.push("key"); return "test-only"; } }),
    billableSessionTitles: () => resolveConfig({}).billableSessionTitles,
  });
  adapter.service = {
    routes: () => [{ models: [{ id: "example" }] }],
    async *stream() { calls.push("network"); yield { type: "text-delta", text: "upstream" }; },
  };
  const frame = (text) => ({
    model: "example",
    purpose: "session-title",
    messages: [{ role: "user", source: { kind: "dsh-session-title-llm" },
      content: [{ type: "text", text: "Generate the session title from this JSON array of human messages:\n" + JSON.stringify([{ seq: 8, text }]) }] }],
  });
  const chunks = await Array.fromAsync(adapter.stream(frame("整理项目资料\n核对进度")));
  assert.deepEqual(calls, []);
  assert.deepEqual(chunks.map((c) => c.type), ["block-start", "text-delta", "block-end", "finish"]);
  assert.match(chunks[1].text, /^整理项目资料/);
  assert.equal(chunks[2].block.text, chunks[1].text);
  assert.deepEqual(chunks[3].reason, { kind: "stop" });
  for (const request of [frame("password: private-pass"), frame("sk-123456789abcdefghijklmn"), frame("a@example.com"), { messages: [], purpose: "session-title" }]) {
    const local = await Array.fromAsync(adapter.stream(request));
    assert.ok(local[1].text.length > 0);
    assert.doesNotMatch(local[1].text, /private-pass|sk-|example\.com/);
  }
  assert.deepEqual(calls, []);
  // A chat message mentioning a title, compaction and other calls stay real.
  for (const purpose of [undefined, "compaction", "auto-review"]) {
    const answer = await Array.fromAsync(adapter.stream({ ...frame("title"), purpose }));
    assert.equal(answer[0].text, "upstream");
  }
  adapter.deps.billableSessionTitles = () => resolveConfig({ billableSessionTitles: true }).billableSessionTitles;
  const paid = await Array.fromAsync(adapter.stream(frame("explicit")));
  assert.equal(paid[0].text, "upstream");
  assert.equal(calls.filter(c => c === "network").length, 4);
});

import { requireHostAccess } from "../lib/host-access.js";

test("all registered routes require DSH admission even on a loopback listener", async () => {
  const replies = [];
  const raw = { path: "/status", kind: "exact", handler: () => { replies.push("authenticated"); } };
  for (const [connection, expected] of [
    [undefined, 503], [{}, 503], [{ admit: () => { throw new Error("offline"); } }, 503],
    [{ admit: () => ({ rejection: 401 }) }, 401], [{ admit: () => ({ rejection: 403 }) }, 403],
    [{ requestRejection: () => 401 }, 401],
  ]) {
    const guarded = requireHostAccess(raw, () => connection);
    assert.equal(guarded.auth, "required");
    const res = { setHeader() {}, end() {} };
    await guarded.handler({ socket: { remoteAddress: "127.0.0.1" } }, res);
    assert.equal(res.statusCode, expected);
  }
  assert.deepEqual(replies, []);
  await requireHostAccess(raw, () => ({ admit: () => ({ peer: {} }) })).handler({}, {});
  assert.deepEqual(replies, ["authenticated"]);
  await requireHostAccess(raw, () => undefined).handler({}, {}, { signal: new AbortController().signal });
  assert.deepEqual(replies, ["authenticated", "authenticated"]);
});

test("reads during a slow sign-out cannot recover the outgoing session or key", async () => {
  const saved = credentials();
  const { store, account } = fixture(saved);
  await store.write(account);
  await store.setApiKey("sk-private");
  let release;
  const blocked = new Promise((r) => { release = r; });
  const remove = saved.deleteRecord.bind(saved);
  saved.deleteRecord = async (ref) => { await blocked; return remove(ref); };
  const closing = store.clear();
  try {
    assert.equal(await store.read(), undefined);
    assert.equal(await store.apiKey(), undefined);
  } finally {
    release();
    await closing;
  }
  assert.equal(await store.read(), undefined);
  assert.equal(await store.apiKey(), undefined);
});

import { provisionAccount } from "../lib/provision.js";
import { NewApiApi } from "../lib/gateways/newapi/api.js";

test("temporary reveal failure does not create another token", async () => {
  let creates = 0;
  await assert.rejects(provisionAccount({
    existingSession: { userId: 1 }, keyName: "dsh",
    gateway: {
      profile: async () => ({}),
      listKeys: async () => [{ id: 1, name: "dsh" }],
      revealKey: async () => { throw new Error("rate limited"); },
      createKey: async () => { creates++; return { id: 2, key: "sk-created" }; },
    },
    saveSession: async () => {}, saveApiKey: async () => {}, refreshCatalog: async () => 0,
  }), { code: "key_unreadable" });
  assert.equal(creates, 0);
});

test("token lookup checks later pages and refuses missing or repeated pages", async () => {
  const gateway = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  let calls = 0;
  gateway.control = async (path) => {
    calls++;
    const page = Number(new URL(path, "https://example.org").searchParams.get("p"));
    return { payload: { success: true, data: { total: 2, page, items: [{ id: page, name: page === 2 ? "dsh" : "custom" }] } } };
  };
  const keys = await gateway.listKeys({});
  assert.equal(calls, 2);
  assert.deepEqual(keys.map((x) => x.name), ["custom", "dsh"]);
  for (const data of [{}, { total: 3, items: [{ id: 1 }] }]) {
    gateway.control = async () => ({ payload: { success: true, data } });
    await assert.rejects(gateway.listKeys({}), { code: "keys_unreadable" });
  }
});

import { factsFromPricing, formatQuota, pricePerMTokens, quoteContext } from "../lib/pricing.js";
import { GatewayError } from "../lib/util.js";

test("the token group changes only the quote, not the balance or historical debit", () => {
  const facts = { ratio: 0.5, completionRatio: 3, cacheRatio: 0.02 };
  const money = { displayType: "CNY", symbol: "¥", quotaPerUnit: 500000, rate: 1 };
  const quote = quoteContext(money, { default: 1, special: 1.5 }, "special", "default");
  assert.equal(quote.priceBasis, "token");
  assert.deepEqual(pricePerMTokens(facts, quote), { input: 1.5, output: 4.5, cached: 0.03 });
  assert.equal(formatQuota(500000, quote).text, "¥1.00");
  assert.equal(formatQuota(null, quote).text, "—");
  assert.equal(quoteContext(money, {}, "", "special").priceBasis, "base");
  assert.equal(factsFromPricing({ model_name: "test", model_ratio: null }).ratio, undefined);
  assert.equal(factsFromPricing({ model_name: "test", model_ratio: 1, cache_ratio: null }).cacheRatio, undefined);
  assert.equal(pricePerMTokens(facts, { ...quote, displayType: "TOKENS" }).input, 750000);
});

test("the binding remembers the actual token group across a restart", async () => {
  const shared = credentials();
  const { store, account } = fixture(shared);
  await store.write(account);
  await store.setApiKey("sk-first", "special");
  assert.equal((await fixture(shared).store.read()).tokenGroup, "special");
});

test("a mutating request cannot be replayed after its final read receives a 401", async () => {
  const { store, account } = fixture(credentials());
  await store.write({ ...account, refreshCookie: "test" });
  let written = 0;
  await assert.rejects(store.control(async () => {
    written++;
    throw new GatewayError("the follow-up read expired", { status: 401 });
  }, undefined, { replay: false }));
  assert.equal(written, 1);
});

test("diagnostics stay in one profile and drop in-flight completions on sign-out", async () => {
  const account = { epoch: 0, requireApiKey: async () => "fixture" };
  const adapter = new Adapter({ session: () => account });
  const other = new Adapter({ session: () => account });
  adapter.service = {
    routes: () => [{ models: [{ id: "abc" }] }],
    async *stream() { yield { type: "text-delta", text: "private" }; },
  };
  const send = () => adapter.stream({ model: "abc", messages: [] });
  for (let i = 0; i < 10; i++) for await (const _ of send()) { /* drain */ }
  assert.equal(adapter.recentStreams().length, 8);
  assert.equal(adapter.recentStreams().some((entry) => JSON.stringify(entry).includes("private")), false);
  assert.deepEqual(other.recentStreams(), []);
  const pending = send();
  await pending.next();
  account.epoch++;
  await pending.next();
  assert.deepEqual(adapter.recentStreams(), []);
  for await (const _ of send()) { /* drain */ }
  assert.equal(adapter.recentStreams().length, 1);
});

test("a site change during credential resolution prevents transport", async () => {
  let base = "https://before.invalid";
  const adapter = new Adapter({
    apiBase: () => base,
    session: () => ({ requireApiKey: async () => { base = "https://after.invalid"; return "old"; } }),
  });
  adapter.service = { routes: () => assert.fail("no transport after a site change") };
  await assert.rejects(adapter.stream({ model: "abc", messages: [] }).next(), { code: "account_changed" });
});

test("diagnostic errors do not reflect signed URLs, cookies, passwords or keys", async () => {
  const { redactSecrets } = await import("../lib/util.js");
  const { plainText } = await import("../lib/adapter.js");
  const samples = [
    'https://example.org/checkout/PC1?expires=2&token=private-value',
    'new_api_refresh=private-value; HttpOnly', 'Bearer private-value',
    'sk-private-value', 'password=private-value', 'https://id:private-value@site.test',
    JSON.stringify({ access_token: "private-value", password: 'quote" private-value' }),
  ];
  for (const sample of samples) {
    assert.doesNotMatch(redactSecrets(sample), /private-value/);
    assert.doesNotMatch(plainText(sample), /private-value/);
  }
});

test("a mismatched gateway cannot consume a legacy session before its owner upgrades", async () => {
  const shared = credentials();
  const legacy = fixture(shared, "");
  await legacy.store.write(legacy.account);
  // Earlier releases persisted a grant without the new site marker.
  const record = [...shared.records.values()].find(row => row.kind === "grant");
  delete record.payload.siteBase;
  const wrong = fixture(shared, "foreign");
  wrong.store.deps.acceptLegacySite = async () => false;
  assert.equal(await wrong.store.read(), undefined);
  assert.equal(await wrong.store.apiKey(), undefined);
  const right = fixture(shared, "original");
  right.store.deps.acceptLegacySite = async () => true;
  assert.equal((await right.store.read()).email, legacy.account.email);
});

test("micro-debits remain visible on either side of a whole unit", () => {
  const money = { displayType: "CNY", symbol: "¥", quotaPerUnit: 500000, rate: 1 };
  assert.equal(formatQuota(499923, money).text, "¥0.999846");
  assert.equal(formatQuota(77, money).text, "¥0.000154");
  assert.equal(formatQuota(500000077, money).text, "¥1000.000154");
  assert.equal(formatQuota(-1, money).text, "¥-0.000002");
  assert.match(formatQuota(1, { ...money, quotaPerUnit: 1e14 }).text, /1(?:\.0+)?e-14/);
  assert.equal(formatQuota(0, money).text, "¥0.00");
});

import { PanelStore } from "../lib/panel-store.js";

test("only a positive safe integer can confer key ownership, even after restart", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const home = await mkdtemp(join(tmpdir(), "dsh-key-ownership-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = () => join(home, "panel.json");
  const open = async () => {
    const store = new PanelStore({ path });
    await store.load();
    return store;
  };
  for (const invalid of [null, false, true, 0, -4, 1.5, "7", "", 2 ** 53, undefined]) {
    await writeFile(path(), JSON.stringify({ managedKeyId: invalid, visible: ["keep-me"] }));
    const store = await open();
    assert.equal(store.managedKeyId(), undefined);
    await store.setManagedKeyId(7);
    assert.equal((await open()).managedKeyId(), 7);
    // A new credential without a usable id cannot inherit the previous one's ownership.
    await store.setManagedKeyId(invalid);
    assert.equal(store.managedKeyId(), undefined);
    const fresh = await open();
    assert.equal(fresh.managedKeyId(), undefined);
    assert.deepEqual(fresh.visible(), ["keep-me"]);
  }
});

test("copy never reveals the API credential, including a denied clipboard", async () => {
  const { runInNewContext } = await import("node:vm");
  const client = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  const example = "sk-synthetic-do-not-show";
  for (const denied of [false, true]) {
    let definition;
    let writes = 0;
    const controls = new Map();
    const effects = [];
    const timers = [];
    const updates = [];
    const react = {
      Component: class {},
      createElement(type, props, ...children) {
        if (props?.["aria-label"]) controls.set(props["aria-label"], props);
        return { type, props, children };
      },
      useState: (initial) => [typeof initial === "function" ? initial() : initial, (value) => updates.push(value)],
      useEffect: (fn) => effects.push(fn),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useRef: (current) => ({ current }),
    };
    const window = { __ModuleLoader__: { load: (module) => { definition = module; } } };
    runInNewContext(client, {
      window, console, URL, AbortController,
      navigator: { clipboard: { writeText: async (value) => {
        assert.equal(value, example);
        writes++;
        if (denied) throw new Error("clipboard denied");
      } } },
      setTimeout: (fn, ms) => timers.push({ fn, ms }),
      clearTimeout() {},
    });
    const ui = definition.factory(() => react);
    const tree = ui.AccountTab({
      state: { userId: 1, user: { id: 1 }, hasKey: true, keyMasked: "sk-sy…how", apiBase: "https://example.org" },
      pending: false, steps: [], onReveal: async () => example,
    });
    for (const effect of effects) effect();
    assert(!JSON.stringify(tree).includes(example));
    const copy = controls.get("复制 API 令牌");
    assert(copy && !copy.disabled);
    await copy.onClick();
    assert.equal(writes, 1);
    assert(!JSON.stringify(updates).includes(example), "no state update contains the secret after copy");
    const eye = controls.get("显示 API 令牌");
    assert(eye && !eye.disabled);
    await eye.onClick();
    assert(JSON.stringify(updates).includes(example), "only explicit disclosure shows the key");
    const timer = timers.find((item) => item.ms === 8000);
    assert(timer, "explicit disclosure must expire after eight seconds");
    const mark = updates.length;
    timer.fn();
    assert(updates.length > mark && !JSON.stringify(updates.slice(mark)).includes(example));
  }
});

test("a missing or malformed ledger never becomes an empty statement", async () => {
  const api = new NewApiApi({ apiBase: () => "https://example.org", timeoutMs: () => 500 });
  const set = (data) => { api.control = async () => ({ payload: { success: true, data } }); };
  for (const bad of [{}, null, { items: [null] }, { items: [{}] }, { items: [], total: 4 }, { items: "unavailable" }]) {
    set(bad);
    await assert.rejects(api.logs({}), { code: "usage_unavailable" });
  }
  set({ items: [], total: 0 });
  assert.deepEqual((await api.logs({})).items, []);
  set({ items: [{ created_at: 1800000000, quota: false, prompt_tokens: [], type: 2, model_name: "demo" }] });
  const log = await api.logs({});
  assert.equal(log.total, 1);
  assert.equal(log.items[0].quota, undefined);
  assert.equal(log.items[0].prompt_tokens, undefined);
  set([]);
  assert.deepEqual(await api.quotaDates({}), []);
  const valid = { created_at: 1800000000, quota: 23 };
  for (const bad of [null, {}, [valid, null], [valid, {}], [valid, { quota: 1, created_at: "bad" }],
    ...[false, null, "", " ", [], {}, "bad", "Infinity"].map((quota) => [valid, { ...valid, quota }])]) {
    set(bad);
    await assert.rejects(api.quotaDates({}), { code: "usage_unavailable" });
  }
  set([valid, { timestamp: "1800000000000", used_quota: "-4" }, { ...valid, quota: 0 }]);
  assert.deepEqual(await api.quotaDates({}), [valid, { ...valid, quota: -4 }, { ...valid, quota: 0 }]);
});
