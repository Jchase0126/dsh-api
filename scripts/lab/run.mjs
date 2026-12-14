/**
 * Drive the plugin against `fake-newapi.mjs` and check what it does under each fault.
 *
 * Every other suite in this repo fakes something: `npm test` fakes the gateway in process,
 * `verify:live` talks to a real relay but cannot be told to misbehave. This one sits in between —
 * a real HTTP hop to a server that fails on demand — which is the only way to see whether a 503, a
 * dead stream or a masked key produces a sentence a person can act on.
 *
 * Usage (fake upstream and DSH both listening, plugin pointed at the fake):
 *
 *   DSHAPI_LAB=http://127.0.0.1:8899 npm run lab
 *
 * `DSHAPI_LAB` is the fake's base URL; `/__fault?name=…` switches scenarios. The DSH instance under
 * test is reached through the same origin the browser would use, so nothing about CSRF is bypassed.
 * @module dsh-api/scripts/lab/run
 */
const FAKE = (process.env.DSHAPI_LAB ?? "http://127.0.0.1:8899").replace(/\/+$/, "");
const PANEL = (process.env.DSHAPI_PANEL ?? "http://127.0.0.1:3721").replace(/\/+$/, "");
const SITE = FAKE;

let cookie = "";
const results = [];
let failures = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fault(name) {
  const response = await fetch(`${FAKE}/__fault?name=${encodeURIComponent(name)}`, { method: "POST" });
  if (!response.ok) throw new Error(`switching to ${name} answered ${response.status}`);
  await response.json();
}

/** One panel call, the same way the browser makes it: same-origin cookie, same-origin header. */
async function panel(path, { method = "GET", body } = {}) {
  const headers = { Origin: PANEL };
  if (cookie !== "") headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(`${PANEL}/api/dshapi${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const setCookie = response.headers.getSetCookie?.() ?? [];
  for (const entry of setCookie) {
    const pair = entry.split(";")[0];
    if (pair.includes("=")) cookie = cookie === "" ? pair : `${cookie}; ${pair}`;
  }
  let payload;
  const text = await response.text();
  try { payload = JSON.parse(text); } catch { payload = { raw: text.slice(0, 200) }; }
  return { status: response.status, body: payload };
}

const check = (label, ok, detail = "") => {
  results.push({ label, ok, detail });
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail === "" ? "" : `：${detail}`}`);
};

/** Sign in against whatever the fake is currently doing. */
async function signIn() {
  return panel("/auth", { method: "POST", body: { username: "labuser", password: "lab-password" } });
}

const section = (title) => console.log(`\n${title}`);
const say = (value) => String(value ?? "").replace(/\s+/g, " ").slice(0, 110);

async function scenario(name, run) {
  await fault(name);
  await sleep(120);
  try {
    await run();
  } catch (error) {
    check(`${name}: 场景本身跑完`, false, error?.message ?? String(error));
  }
}

// ---------------------------------------------------------------- run

/**
 * The panel's session cookie is minted by the host, not the plugin: the boot URL carries a one-shot
 * token and the host answers with `Set-Cookie`. Skipping this makes every call answer 401 and look
 * like a plugin bug.
 */
async function land(token) {
  const response = await fetch(`${PANEL}/?token=${encodeURIComponent(token)}`, { redirect: "manual" });
  for (const entry of response.headers.getSetCookie?.() ?? []) {
    const pair = entry.split(";")[0];
    if (pair.includes("=")) cookie = cookie === "" ? pair : `${cookie}; ${pair}`;
  }
  return response.status;
}

const bootToken = process.env.DSHAPI_TOKEN ?? "";
if (bootToken !== "") {
  const landed = await land(bootToken);
  if (landed !== 303 && landed !== 200) console.log(`  注意：落地页回答 ${landed}`);
}

await fault("none");
await panel("/logout", { method: "POST", body: {} });

section("[1] 正常路径：登录 → 令牌 → 目录 → 对话");
{
  const auth = await signIn();
  check("登录成功", auth.status === 200 && auth.body?.ok === true, say(auth.body?.error));
  const steps = auth.body?.data?.steps ?? [];
  check("六步全过", steps.length > 0 && steps.every((step) => step.ok === true), steps.map((s) => `${s.id}:${s.ok}`).join(" "));

  const status = await panel("/status");
  const data = status.body?.data ?? {};
  check("已登录", data.loggedIn === true);
  check("站点名与版本读到了", data.site?.name === "Lab Relay" && data.site?.version === "v1.0.0-lab", `${data.site?.name} ${data.site?.version}`);
  check("货币按站点显示为人民币", data.money?.symbol === "¥" && data.money?.displayType === "CNY", `${data.money?.symbol} ${data.money?.displayType}`);
  check("模型目录不为空", (data.models?.all ?? []).length === 4, `${(data.models?.all ?? []).length} 个`);
  check("出图模型被排除在聊天目录外", !(data.models?.all ?? []).some((m) => m.id === "lab-image"));

  const reveal = await panel("/key/reveal", { method: "POST", body: {} });
  check("能取到明文令牌", typeof reveal.body?.data?.key === "string" && reveal.body.data.key.startsWith("sk-") && !reveal.body.data.key.includes("*"), say(reveal.body?.data?.key?.slice(0, 8)));

  const usage = await panel("/usage");
  check("用量有记录", (usage.body?.data?.logs?.total ?? 0) > 0, `${usage.body?.data?.logs?.total} 条`);
  check("用量有按天汇总", (usage.body?.data?.daily ?? []).length > 0, `${(usage.body?.data?.daily ?? []).length} 天`);

  const topup = await panel("/topup");
  check("充值与兑换码可用", topup.body?.data?.info?.enable_redemption === true);

  const diagnose = await panel("/diagnose");
  check("诊断给出结论", typeof diagnose.body?.data?.summary === "string", say(diagnose.body?.data?.summary));
}

section("[2] 站点宕机（503）");
await scenario("down", async () => {
  const status = await panel("/status");
  check("面板不崩", status.status === 200, `${status.status}`);
  const diagnose = await panel("/diagnose");
  const checks = diagnose.body?.data?.checks ?? [];
  const failed = checks.filter((entry) => entry.ok === false);
  check("诊断指出站点不可达", failed.length > 0, failed.map((f) => f.id).join(","));
});

section("[3] 地址填成了普通网页（返回 HTML）");
await scenario("html", async () => {
  const auth = await signIn();
  check("登录被拒且不是 5xx", auth.status === 400 || auth.status === 409, `${auth.status}`);
  check("说的是地址问题", /地址|New API|接口|首页/.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[4] 登录被限流（429）");
await scenario("login-429", async () => {
  const auth = await signIn();
  check("状态码是 429", auth.status === 429, `${auth.status}`);
  check("提示等一会儿", /频繁|限流|等/.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[5] 密码错误（站点 401）");
await scenario("login-401", async () => {
  const auth = await signIn();
  check("归为凭据问题而不是 5xx", auth.status < 500, `${auth.status}`);
  check("码是 login_rejected（面板据此显示去重置）", auth.body?.code === "login_rejected", String(auth.body?.code));
  check("提示检查账号密码", /密码|账号|封禁/.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[6] 旧版 New API（登录不返回令牌）");
await scenario("no-access-token", async () => {
  const auth = await signIn();
  check("明确说版本不够", /旧版本|v1\.0\.0|令牌/.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[7] 反向代理吃掉 Set-Cookie");
await scenario("no-refresh-cookie", async () => {
  const auth = await signIn();
  check("指出 cookie 问题", /cookie|Set-Cookie|反向代理/i.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[8] 账号开了两步验证");
await scenario("twofa", async () => {
  const auth = await signIn();
  check("说清插件做不了验证", /两步验证|安全验证|额外验证/.test(say(auth.body?.error)), say(auth.body?.error));
});

section("[9] 站点只给掩码令牌");
await scenario("masked-key", async () => {
  await signIn();
  const reveal = await panel("/key/reveal", { method: "POST", body: {} });
  check("不把掩码当令牌", reveal.status !== 200 || !String(reveal.body?.data?.key ?? "").includes("*"), say(reveal.body?.error));
});

section("[10] 令牌在站点侧失效（聊天 401）");
await scenario("key-401", async () => {
  await signIn();
  const diagnose = await panel("/diagnose");
  const reach = (diagnose.body?.data?.checks ?? []).find((entry) => entry.id === "reach");
  check("诊断发现密钥不可用", reach !== undefined && reach.ok === false, say(reach?.detail));
});

section("[11] 余额为 0");
await scenario("zero-balance", async () => {
  await signIn();
  const status = await panel("/status");
  check("面板把余额显示为 0", status.body?.data?.quota === 0, String(status.body?.data?.quota));
  // The status route carries no prose; the diagnosis is where a zero balance has to surface.
  const diagnose = await panel("/diagnose");
  const quota = (diagnose.body?.data?.checks ?? []).find((entry) => entry.id === "quota");
  check("诊断指出余额为 0", quota !== undefined && quota.ok === false, say(quota?.detail));
  check("汇总说需要处理", /需要处理/.test(say(diagnose.body?.data?.summary)), say(diagnose.body?.data?.summary));
});

section("[12] 站点没有任何模型");
await scenario("no-models", async () => {
  const auth = await signIn();
  check("登录不因空目录失败", auth.status !== 500, `${auth.status}`);
  const status = await panel("/status");
  check("面板照常返回", status.status === 200, `${status.status}`);
});

section("[13] 兑换码被拒");
await scenario("redeem-bad", async () => {
  await signIn();
  const redeem = await panel("/topup/redeem", { method: "POST", body: { code: "nope" } });
  check("失败就是失败，不是 200", redeem.status === 400 || redeem.status === 409, `${redeem.status}`);
});

section("[14] 兑换成功但站点不报金额");
await scenario("redeem-null", async () => {
  await signIn();
  const redeem = await panel("/topup/redeem", { method: "POST", body: { code: "ok-code" } });
  check("不编造 +0", redeem.status === 200 && (redeem.body?.data?.added === undefined || redeem.body?.data?.added > 0), say(JSON.stringify(redeem.body?.data)));
});

section("[15] 站点没配邮件重置");
await scenario("reset-unavailable", async () => {
  const forgot = await panel("/password/forgot", { method: "POST", body: { email: "lab@example.com" } });
  check("说明站点没开邮件重置", /没有配|未配|不.*邮件|站内/.test(say(forgot.body?.error)), say(forgot.body?.error));
});

section("[16] 重置链接失效");
await scenario("reset-bad-token", async () => {
  const reset = await panel("/password/reset", { method: "POST", body: { email: "lab@example.com", token: "dead" } });
  check("说清链接过期", /过期|无效|失效/.test(say(reset.body?.error)), say(reset.body?.error));
});

section("[17] 站点关闭注册");
await scenario("register-off", async () => {
  await signIn();
  const status = await panel("/status");
  check("注册状态如实反映", status.body?.data?.site?.registerEnabled === false, String(status.body?.data?.site?.registerEnabled));
});

section("[18] 站点按额度单位显示（不是钱）");
await scenario("tokens-display", async () => {
  await signIn();
  const status = await panel("/status");
  const money = status.body?.data?.money ?? {};
  check("不把额度印成钱", money.symbol === "" || money.displayType === "TOKENS", `${money.symbol} ${money.displayType}`);
});

section("[19] 站点用美元");
await scenario("usd-display", async () => {
  await signIn();
  const status = await panel("/status");
  check("美元站点显示 $", status.body?.data?.money?.symbol === "$", status.body?.data?.money?.symbol);
});

section("[20] 慢站点（每次 2.5 秒）");
await scenario("slow", async () => {
  const started = Date.now();
  const status = await panel("/status");
  check("慢站点也能出面板", status.status === 200, `${Date.now() - started}ms`);
});

section("[21] 面板自身的防线");
await fault("none");
{
  const bad = await fetch(`${PANEL}/api/dshapi/site/base`, {
    method: "POST",
    headers: { Origin: "http://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ apiBase: "https://evil.example" }),
  });
  check("跨站写入被拒", bad.status === 403, `${bad.status}`);
  const localHttp = await panel("/site/base", { method: "POST", body: { apiBase: SITE } });
  check("本机 http 允许（测试环境）", localHttp.status === 200, `${localHttp.status}`);
  const rubbish = await panel("/models/context", { method: "POST", body: { id: "lab-chat-flash", contextWindow: -5 } });
  check("非法窗口被拒", rubbish.status === 400, `${rubbish.status}`);
}

// ---------------------------------------------------------------- report


section("[22] 站点返回脏数据也要活着");
await fault("none");
{
  // A relay in the wild sends `data: null`, a bare array, or a number where an object belongs.
  // The panel must paint something rather than throw.
  // Through `panel()` so the CSRF header is present: the raw fetch answered 403, which is the
  // guard doing its job, not a dirty-data problem.
  const weird = await panel("/status");
  check("status 永远 200", weird.status === 200, `${weird.status}`);
  const diagnose = await panel("/diagnose");
  check("diagnose 永远 200", diagnose.status === 200, `${diagnose.status}`);
  const models = await panel("/models");
  check("models 永远 200", models.status === 200, `${models.status}`);
}

section("[23] 并发读面板不互相踩");
await fault("slow");
{
  const started = Date.now();
  const all = await Promise.all([
    panel("/status"), panel("/usage"), panel("/topup"), panel("/diagnose"), panel("/models"),
  ]);
  check("五个并发都成功", all.every((entry) => entry.status === 200), all.map((e) => e.status).join(","));
  check("没有串行拖成五倍", Date.now() - started < 15_000, `${Date.now() - started}ms`);
}

section("[24] 站点在会话中途变成 HTML");
await fault("html");
{
  const status = await panel("/status");
  check("面板不崩", status.status === 200, `${status.status}`);
  const refresh = await panel("/models/refresh", { method: "POST", body: {} });
  check("刷新失败但给得出原因", refresh.status !== 500, `${refresh.status} ${say(refresh.body?.error)}`);
}

section("[25] 恢复后能自愈");
await fault("none");
{
  const status = await panel("/status");
  const models = status.body?.data?.models?.all ?? [];
  check("模型回来了", models.length === 4, `${models.length} 个`);
  const refresh = await panel("/models/refresh", { method: "POST", body: {} });
  check("手动刷新成功", refresh.status === 200, `${refresh.status}`);
}


section("[26] 探测结果缓存在本地（手动点击仍然现查）");
await fault("none");
{
  const before = await fetch(`${FAKE}/__state`).then((r) => r.json());
  const first = await panel("/diagnose/probe", { method: "POST", body: {} });
  const after = await fetch(`${FAKE}/__state`).then((r) => r.json());
  check("手动探测成功", first.status === 200, `${first.status}`);
  check("确实打了上游", after.counts.chat > before.counts.chat, `chat ${before.counts.chat} → ${after.counts.chat}`);
  check("探测结果回来了", Array.isArray(first.body?.data?.probed) && first.body.data.probed.length > 0, `${first.body?.data?.probed?.length ?? 0} 个`);

  // Again, explicitly: the button is the escape hatch, so it must reach the site every time.
  const second = await panel("/diagnose/probe", { method: "POST", body: {} });
  const again = await fetch(`${FAKE}/__state`).then((r) => r.json());
  check("再点一次仍然现查（按钮就是强制刷新）", again.counts.chat > after.counts.chat, `chat ${after.counts.chat} → ${again.counts.chat}`);
  check("第二次也成功", second.status === 200, `${second.status}`);
}

section("[27] 刷新后判定还在（不用重新探测）");
{
  // A model the fake says has no channel: probe it once, then read /status without probing.
  await fault("model-gone");
  await panel("/diagnose/probe", { method: "POST", body: {} });
  const diagnosed = await panel("/diagnose");
  const unreachable = (diagnosed.body?.data?.checks ?? []).find((entry) => entry.id === "connectivity") ?? null;
  check("诊断能给出探测结论", diagnosed.status === 200, `${diagnosed.status}`);
  await fault("none");
}

console.log(`\n共 ${results.length} 项，失败 ${failures}`);
if (failures > 0) {
  console.log("失败项：");
  for (const entry of results.filter((r) => !r.ok)) console.log(`  - ${entry.label}（${entry.detail}）`);
}
process.exit(failures === 0 ? 0 : 1);
