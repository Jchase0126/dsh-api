/**
 * The client module, loaded the way a browser loads it, and rendered without a browser.
 *
 * Two things are being pinned here:
 *
 * 1. **the module contract** — `window.__ModuleLoader__.load({id, factory})`, a factory that asks the
 *    host for `react`, and the exports the host slots need;
 * 2. **crash resistance** — a plugin's slot entry is blanked when its component throws, so every
 *    component has to survive the half-loaded answers a real panel meets: `state` null, an empty
 *    model list, a snapshot from an older version with fields missing.
 *
 * `react-dom/server` is a dev-only dependency; the test skips itself when it is absent rather than
 * failing a fresh clone that has not installed it.
 * @module dsh-api/test/client-load
 */
import { equal, group, ok, report } from "./assert.mjs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIAGNOSE, STATUS, TOPUP, USAGE } from "../scripts/screenshots/fixtures.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));

let React;
let renderToStaticMarkup;
try {
  React = require("react");
  renderToStaticMarkup = require("react-dom/server").renderToStaticMarkup;
} catch (error) {
  // CI sets DSHAPI_REQUIRE_CLIENT so the panel is always rendered there; a silent skip would let a
  // broken panel ship green. Locally the test skips, because react is a devDependency and a
  // `NODE_ENV=production` shell legitimately does not install it.
  if (process.env.DSHAPI_REQUIRE_CLIENT === "1") {
    console.error(`面板测试需要 react / react-dom：${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
  console.log("跳过：没有装 react / react-dom（npm i -D react react-dom，或取消 NODE_ENV=production 之后再跑）");
  process.exit(0);
}

/**
 * Load `lib/client.js` with a fake loader and a minimal `window`.
 *
 * The module registers itself into `window.__ModuleLoader__`; handing the captured factory a
 * `require` that answers `react` is the entire integration, which is the point — a panel that
 * needed anything else from the host would be documented in `package.json`'s `dsh.client.inject`.
 */
function loadClient({ storage = new Map() } = {}) {
  const source = readFileSync(join(root, "lib", "client.js"), "utf8");
  let captured;
  const window = {
    __ModuleLoader__: { load: (definition) => { captured = definition; } },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
    open: () => null,
  };
  // eslint-disable-next-line no-new-func
  new Function("window", "console", source)(window, console);
  if (captured === undefined) throw new Error("lib/client.js did not call window.__ModuleLoader__.load");
  const asked = [];
  const exported = captured.factory((name) => {
    asked.push(name);
    if (name === "react") return React;
    throw new Error(`the panel asked for ${name}`);
  });
  return { definition: captured, exported, window, asked };
}

/** Render one component, capturing a throw instead of failing the file. */
function render(element) {
  try {
    return { ok: true, html: renderToStaticMarkup(element) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

group("[1] 模块契约");
{
  const { definition, exported, asked } = loadClient();
  equal("模块 id 是包名", definition.id, "dsh-apis");
  equal("只要了 react", asked, ["react"]);
  ok("导出 apply", typeof exported.apply === "function");
  ok("声明 slots 注入", Array.isArray(exported.inject) && exported.inject.includes("slots"));
  for (const name of ["Section", "ModelsTab", "AccountTab", "UsageTab", "RechargeTab", "DiagnoseTab", "HeroSummary", "SignInView", "BalanceBadge", "LoginNudge", "SidebarCard"]) {
    ok(`导出 ${name}`, typeof exported[name] === "function", typeof exported[name]);
  }
}

group("[2] 每个标签页都能渲染");
{
  const fixtures = { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE };
  for (const tab of ["models", "account", "usage", "diagnose"]) {
    const storage = new Map([["dsh-api:tab", tab]]);
    const { exported } = loadClient({ storage });
    exported.statusStore.state = STATUS;
    exported.statusStore.error = "";
    const result = render(React.createElement(exported.Section, { fixtures }));
    ok(`${tab} 渲染成功`, result.ok, result.error);
    if (result.ok) {
      ok(`${tab} 不是空白`, result.html.length > 400, `${result.html.length} 字节`);
      ok(`${tab} 无隐藏页签`, !/dshapi-tab-(feedback|recharge)/.test(result.html));
      if (tab === "account") ok("账号页已挂载签到日历", result.html.includes("签到日历"));
    }
  }
}

group("[3] 半截数据不炸");
// The panel is a slot entry: a component that throws is replaced by nothing, with one console line
// nobody reads. Every tab therefore has to survive a status payload that is missing fields, and a
// list that is not an array.
{
  const { exported } = loadClient();
  const seeds = [
    ["state 为 null", null],
    ["只有 loggedIn", { loggedIn: true }],
    ["没有 models 字段", { loggedIn: true, money: {} }],
    ["models 是空对象", { loggedIn: true, money: {}, models: {}, panel: {} }],
    ["all 里有缺字段的条目", { loggedIn: true, money: { symbol: "¥" }, models: { all: [{ id: "x" }], models: [{ id: "x" }] }, panel: {} }],
    ["panel.visible 不是数组", { loggedIn: true, money: {}, models: { all: [], models: [] }, panel: { visible: "oops" } }],
    ["money 是 null", { loggedIn: true, money: null, models: { all: [], models: [] }, panel: {} }],
    ["all 里有 null 条目", { loggedIn: true, money: {}, models: { all: [null, { id: "x" }, 7], models: [] }, panel: { visible: [] } }],
    ["quota 为 null（读资料失败）", { loggedIn: true, money: { symbol: "¥" }, quota: null, usedQuota: null, requestCount: null, models: { all: [], models: [] }, panel: {} }],
    ["panel.contextOverrides 是字符串", { loggedIn: true, money: {}, models: { all: [], models: [] }, panel: { contextOverrides: "oops" } }],
  ];
  for (const [label, state] of seeds) {
    exported.statusStore.state = state;
    exported.statusStore.error = "";
    const result = render(React.createElement(exported.Section));
    ok(`不炸：${label}`, result.ok, result.error);
  }
}

group("[4] 登录前的界面");
{
  const { exported } = loadClient();
  exported.statusStore.state = { loggedIn: false, apiBase: "https://relay.example.com", keyName: "dsh" };
  const result = render(React.createElement(exported.Section));
  ok("渲染成功", result.ok, result.error);
  ok("有用户名输入框", result.html.includes('placeholder="站点上的账号"'));
  ok("有密码框", result.html.includes('type="password"'));
  ok("说了密码不落盘", result.html.includes("不会存下来"));
}

group("[5] 已登录时首屏显示钱与模型");
{
  const { exported } = loadClient();
  exported.statusStore.state = STATUS;
  const result = render(React.createElement(exported.Section, { fixtures: { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE } }));
  ok("渲染成功", result.ok, result.error);
  ok("显示站点名", result.html.includes("SVP AI"));
  ok("显示余额", result.html.includes("¥16.84"));
  ok("显示账号", result.html.includes("example-user"));
  ok("显示价格", result.html.includes("¥14.60"));
  ok("显示上下文标签", result.html.includes("1M 上下文") && result.html.includes("上下文窗口"));
  ok("显示窗口来源", result.html.includes("站点标签"));
  ok("模型页显示站点同源模型状态", result.html.includes("模型状态") && result.html.includes("读取模型状态"));
  ok("状态读取明确不产生推理费用", result.html.includes("不发送测试对话") && result.html.includes("不会产生推理费用"));
  ok("不再出现付费探测说明", !result.html.includes("可能产生少量费用"));
}

group("[6] 无障碍约定");
{
  const { exported } = loadClient();
  exported.statusStore.state = STATUS;
  const html = render(React.createElement(exported.Section, { fixtures: { usage: USAGE, topup: TOPUP, diagnose: DIAGNOSE } })).html;
  ok("标签页用 role=tab", html.includes('role="tab"'));
  ok("开关用 role=switch + aria-checked", html.includes('role="switch"') && html.includes('aria-checked='));
  ok("标签栏有名字", html.includes('aria-label="dsh-api 面板"'));
  ok("搜索框有名字", html.includes('aria-label="搜索模型"'));
  ok("选中的标签页标记 aria-selected", html.includes('aria-selected="true"'));
  // A tablist without these three is announced as six tabs that control nothing, and Tab
  // stops on every one of them instead of the arrow keys moving between them.
  ok("每个标签页有 id 与 aria-controls", html.includes('id="dshapi-tab-models"') && html.includes('aria-controls="dshapi-panel-models"'));
  ok("面板用 role=tabpanel 并与标签页互相指认", html.includes('role="tabpanel"') && html.includes('aria-labelledby="dshapi-tab-models"'));
  ok("只有选中的标签页留在 Tab 序列里", html.includes('tabindex="0"') && html.includes('tabindex="-1"'));
}

group("[7] 注册的槽位");
{
  const { exported } = loadClient();
  const registered = [];
  const ctx = {
    effect: (run) => {
      const dispose = run();
      return dispose;
    },
    slots: {
      inject: (owner, factory) => { registered.push(owner); factory(); },
      register: (definition) => { registered.push(`${definition.name}#${definition.id}`); return () => {}; },
    },
  };
  exported.apply(ctx);
  for (const slot of ["settings.section", "settings.section.icon", "sidebar.footer.action", "conversation.hero.options", "conversation.input.right"]) {
    ok(`注入 ${slot}`, registered.includes(slot), registered.join(","));
  }
  ok("注册了设置分区", registered.includes("settings.section#newapi"));
  ok("注册了侧栏徽章（默认开启）", registered.includes("sidebar.footer.action#dshapi-quota"));
}

group("[8] 没有槽位的主机也能活着");
{
  const { exported } = loadClient();
  let threw = false;
  try {
    exported.apply({ effect: () => () => {}, slots: undefined });
  } catch {
    threw = true;
  }
  ok("apply 不抛", !threw);
}

group("[8b] 登录卡片保留密码登录，不显示重置");
{
  const { exported } = loadClient();
  exported.statusStore.state = {
    loggedIn: false, apiBase: "https://relay.example.com", keyName: "dsh",
    money: { symbol: "¥", quotaPerUnit: 500000, rate: 1 }, models: { all: [], models: [] },
  };
  const html = render(React.createElement(exported.SignInView, { state: exported.statusStore.state, error: "", onAuth: async () => {} })).html;
  ok("保留账号和密码输入框", html.includes("用户名或邮箱") && html.includes('type="password"'));
  ok("隐藏密码重置", !/忘记密码|找回密码|站点重置/.test(html));
}

group("[9] 计费读不到时不吓人");
{
  const { exported } = loadClient();
  // `/status` sends `quota: null` when the profile read fails. That is "unknown", not "zero".
  exported.statusStore.state = {
    loggedIn: true,
    quota: null,
    usedQuota: null,
    requestCount: null,
    money: { symbol: "¥", quotaPerUnit: 500000, rate: 1 },
    models: { all: [], models: [] },
    panel: {},
    username: "u",
  };
  const result = render(React.createElement(exported.Section));
  ok("渲染成功", result.ok, result.error);
  ok("不显示 0 元余额", !result.html.includes("¥0.00"), result.html.slice(0, 120));
  ok("不出现「余额为 0」的警报", !result.html.includes("余额为 0"));
  ok("不把 null 直接印出来", !result.html.includes(">null<"));
}

group("[10] 会话内的三块挂件都能渲染");
{
  // These live in slots the settings page never mounts, which is exactly how a reference to a
  // missing hook (`useCallback`) survived review: the panel worked and the composer pill crashed
  // with "slot entry crashed in 'conversation.input.right'". Render each one on its own.
  for (const name of ["BalanceBadgeInner", "LoginNudgeInner", "SidebarCardInner", "HeroSummary"]) {
    const { exported } = loadClient();
    exported.statusStore.state = STATUS;
    const component = exported[name];
    if (typeof component !== "function") { ok(`${name} 有导出`, false); continue; }
    const result = render(React.createElement(component, {
      // A directory prop makes the badge take the "inside a session" path.
      directory: { getSnapshot: () => ({ current: { provider: "newapi", model: "claude-sonnet-5" } }), subscribe: () => () => {} },
      model: "claude-sonnet-5",
    }));
    ok(`${name} 渲染成功`, result.ok, result.error);
  }
}

group("[11] 记住的标签页");
{
  const storage = new Map([["dsh-api:tab", "recharge"]]);
  const { exported } = loadClient({ storage });
  equal("已隐藏的旧标签回到模型", exported.__sections.readActiveTab(), "models");
  exported.__sections.writeActiveTab("usage");
  equal("写回", storage.get("dsh-api:tab"), "usage");
  const bad = new Map([["dsh-api:tab", "nope"]]);
  equal("非法值回到默认", loadClient({ storage: bad }).exported.__sections.readActiveTab(), "models");
  equal("有效标签清单", exported.__sections.VALID_TABS, ["models", "account", "usage", "diagnose"]);
}


group("[8c] 兑换失败不能同时报成功");
{
  const { exported } = loadClient();
  // Measured in a real browser: a rejected code produced both 「兑换失败…」 and 「兑换成功」 on screen.
  // The section-level `onRedeem` was wrapped in a helper that toasts errors and then resolves with
  // `undefined`, so the tab's success branch ran anyway.
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8"));
  ok("onRedeem 不再包在会吞异常的 run() 里", !/onRedeem: \(code\) => run\(/.test(source));
  ok("成功提示只在拿到结果后出现", /const redeemed = await onRedeem/.test(source));
}


group("[8d] 未登录时侧栏仍有入口");
{
  const { exported } = loadClient();
  // Measured: after 退出登录 the sidebar card returned null and the settings shortcut did not open,
  // so a signed-out user had no way into the panel at all.
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8"));
  ok("登出分支会渲染按钮而不是 null", /signedOut \|\| !known/.test(source));
  ok("按钮仍然打开面板", /onClick: \(\) => openPluginSettings\("account"\)/.test(source));
}


group("[8e] 「只留第一个」保留的是屏幕上第一个");
{
  // Measured in a browser with the 思考 filter on: the button kept `all[0]`, which the filter hides,
  // so the only row on screen flipped to off and the action looked like 「全部关掉」.
  const source = await import("node:fs/promises").then((fs) =>
    fs.readFile(new URL("../lib/client.js", import.meta.url), "utf8"));
  ok("用的是过滤后的第一行", /const keep = rows\[0\] \?\? all\[0\]/.test(source));
  ok("空列表也不会写出空 allowlist 的怪状态", /keep === undefined \? \[\] : \[keep\.id\]/.test(source));
}


group("[8f] 复用的令牌不能被当成插件建的来删");
{
  const { exported } = loadClient();
  for (const id of [undefined, null, false, true, "", 0, -1, 3.14, "2", 2 ** 53, 1, 7]) {
    const result = render(React.createElement(exported.AccountTab, {
      state: { hasKey: true, keyMasked: "sk-abc…xyz", panel: { managedKeyId: id } },
      steps: [], pending: false,
    }));
    const name = typeof id + " " + String(id);
    ok("渲染账号页 " + name, result.ok);
    const button = (result.html ?? "").match(/<button\b([^>]*)>[^<]*(?:删除|删掉)插件[^<]*令牌<\/button>/);
    ok("能定位删除令牌操作 " + name, Boolean(button));
    const valid = Number.isSafeInteger(id) && id > 0;
    equal("按已记录的正整数决定能否删除 " + name, /\bdisabled\b/.test(button?.[1] ?? ""), !valid);
    if (!valid) ok("复用时给出解释 " + name, /复用|已有令牌|非插件创建/.test(result.html));
  }
}

group("[9] 用量使用本地日历，保留空缺、调整、零费用以及未知");
{
  const { exported } = loadClient();
  const today = new Date();
  const at = (offset) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, 12).getTime() / 1000;
  const view = (daily, extra = {}) => render(React.createElement(exported.UsageTab, {
    usage: { ...USAGE, logs: { items: [] }, daily, ...extra },
  })).html ?? "";
  const html = view([
    { created_at: at(-14), quota: 9000000 }, { created_at: at(1), quota: 9000000 },
    { created_at: at(-13), quota: 500000 }, { created_at: at(-12), quota: 0 },
    { created_at: at(-3), quota: -500000 }, { created_at: at(0), quota: 1000000 },
    { created_at: at(0) * 1000, quota: 500000 },
  ]);
  const states = [...html.matchAll(/data-status="([a-z]+)"/g)].map((m) => m[1]);
  equal("14 个日历槽", states.length, 14);
  equal("首日", states[0], "positive");
  equal("零费用", states[1], "zero");
  equal("缺天", states[2], "empty");
  equal("负数调整", states[10], "negative");
  equal("今天", states[13], "positive");
  equal("只有两天有正费用", (html.match(/class="da-bar"/g) ?? []).length, 2);
  ok("合并同日的秒与毫秒记录，合计排除窗口外记录", /合计 ¥3\.00/.test(html));
  ok("每日记录能逐日查阅", /<details/.test(html) && /按日明细/.test(html) && /无记录/.test(html) && /-¥1\.00/.test(html));
  ok("真正的空记录", /暂无消耗记录/.test(view([])));
  ok("汇总缺失时保留暂不可查", /暂不可查/.test(view([], { dailyAvailable: false })));
  const invalid = view([{ created_at: at(0), quota: 100 }, { created_at: at(-2), quota: null }]);
  ok("部分日期不完整时不显示误导的汇总", /暂不可查/.test(invalid) && !/合计 ¥/.test(invalid));
}

report();
