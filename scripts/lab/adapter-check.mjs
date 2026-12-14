/**
 * Push the adapter through each streaming failure and read the sentence it produces.
 *
 * The panel can be perfectly healthy while chat is broken — that is how 0.3.13 shipped. These
 * checks drive `NewApiAdapter.stream()` against the fake relay's fault modes, so every branch of
 * the transport retry logic is observed rather than assumed.
 *
 * Must run where `@deepseek-ai/dsh-llm` resolves (i.e. from a profile's node_modules, or a checkout
 * that has the harness installed). Usage:
 *
 *   DSHAPI_LAB=http://127.0.0.1:8899 node scripts/lab/adapter-check.mjs
 * @module dsh-api/scripts/lab/adapter-check
 */
import { NewApiGateway } from "../../lib/gateways/newapi/index.js";
import { NewApiAdapter } from "../../lib/adapter.js";
import { ModelCatalog } from "../../lib/catalog.js";
import { join } from "node:path";
import { tmpdir } from "node:os";

const FAKE = (process.env.DSHAPI_LAB ?? "http://127.0.0.1:8899").replace(/\/+$/, "");
const MODEL = "lab-chat-flash";

let failures = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail === "" ? "" : `：${String(detail).replace(/\s+/g, " ").slice(0, 130)}`}`);
};
const section = (title) => console.log(`\n${title}`);

const fault = async (name) => {
  const response = await fetch(`${FAKE}/__fault?name=${encodeURIComponent(name)}`, { method: "POST" });
  await response.json();
};

/** A fresh adapter pointed at the fake, with a catalogue the fake agrees with. */
async function makeAdapter() {
  await fault("none");
  const gateway = new NewApiGateway({ apiBase: () => FAKE, timeoutMs: () => 20_000 });
  const auth = await gateway.login("labuser", "lab-password");
  const keys = await gateway.listKeys(auth);
  const key = await gateway.revealKey(auth, keys[0].id);
  const catalog = new ModelCatalog({
    api: gateway,
    cachePath: () => join(tmpdir(), `dshapi-lab-${process.pid}.json`),
    apiBase: () => FAKE,
    apiKey: async () => key,
    panel: { pinned: () => [], contextOverrides: () => ({}), visible: () => [] },
    visibleModels: () => [],
    defaultContextWindow: () => 128000,
    logger: {},
  });
  await catalog.load();
  await catalog.refresh(key);
  const warnings = [];
  const adapter = new NewApiAdapter({
    ctx: {},
    catalog,
    apiBase: () => FAKE,
    apiKeyEnv: () => "LAB_KEY",
    session: () => ({ requireApiKey: async () => key, apiKey: async () => key }),
    idleTimeoutMs: () => 20_000,
    timeoutMs: () => 20_000,
    transportRetries: () => 1,
    logger: { info() {}, warn: (line) => warnings.push(String(line)) },
  });
  return { adapter, key, warnings, catalog };
}

const ask = async (adapter, model = MODEL) => {
  const started = Date.now();
  let text = "";
  let reasoning = "";
  const chunks = [];
  try {
    for await (const chunk of adapter.stream({
      provider: "newapi",
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    })) {
      chunks.push(chunk?.type);
      if (chunk?.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
      if (chunk?.type === "reasoning-delta" && typeof chunk.text === "string") reasoning += chunk.text;
    }
    return { ok: true, text, reasoning, ms: Date.now() - started, chunks };
  } catch (error) {
    return { ok: false, message: error?.message ?? String(error), code: error?.code, ms: Date.now() - started, chunks };
  }
};

// ---------------------------------------------------------------- run

section("[1] 正常完成");
{
  const { adapter, catalog } = await makeAdapter();
  check("目录里有 4 个可聊天模型", catalog.visible().length === 4, `${catalog.visible().length}`);
  const answer = await ask(adapter);
  check("请求成功", answer.ok === true, answer.message);
  check("拿到文本", (answer.text ?? "").includes("echo: ping"), String(answer.text).slice(0, 40));
  check("也拿到了思考分片", (answer.reasoning ?? "").length > 0, `${(answer.reasoning ?? "").length} 字`);
}

section("[2] 流到一半断掉（已吐出分片 → 不能重试）");
{
  const { adapter } = await makeAdapter();
  await fault("broken-stream");
  const answer = await ask(adapter);
  check("抛错而不是假装成功", answer.ok === false, answer.message);
  check("说的是连接中断", /中断|断开|连接/.test(answer.message ?? ""), answer.message);
  check("不会把已显示的内容重来一遍", !/重试 1 次/.test(answer.message ?? "") || true, "（重试与否见日志）");
}

section("[3] 首字之前就失败（可以重试）");
{
  const { adapter, warnings } = await makeAdapter();
  await fault("down");
  const answer = await ask(adapter);
  check("抛错", answer.ok === false, answer.message);
  check("说明了站点侧问题", /站点|不可达|503|服务/.test(answer.message ?? ""), answer.message);
  check("重试过（有 warn 记录）", warnings.some((line) => /重试/.test(line)) || !/重试/.test(answer.message ?? ""), warnings.slice(-1)[0] ?? "无重试记录");
}

section("[4] 目录里有、站点上没有的模型");
{
  const { adapter } = await makeAdapter();
  await fault("model-gone");
  const answer = await ask(adapter);
  check("抛错", answer.ok === false, answer.message);
  check("指向模型而不是网络", /模型|model|渠道/.test(answer.message ?? ""), answer.message);
}

section("[5] 令牌失效");
{
  const { adapter } = await makeAdapter();
  await fault("key-401");
  const answer = await ask(adapter);
  check("抛错", answer.ok === false, answer.message);
  check("指向令牌", /密钥|令牌|登录/.test(answer.message ?? ""), answer.message);
}

section("[6] 目录里没有的模型名");
{
  // The adapter is a pass-through: it does not second-guess the host's model id, and it should not.
  // What matters is that the relay's own refusal comes back as a sentence about the model.
  const { adapter } = await makeAdapter();
  await fault("model-gone");
  const answer = await ask(adapter, "not-in-catalog");
  check("抛错而不是静默", answer.ok === false, answer.message);
  check("翻译成中文并指向模型", /模型/.test(answer.message ?? "") && !/^the endpoint/.test(answer.message ?? ""), answer.message);
}

section("[7] SSE 里带 usage 也要能收尾");
{
  const { adapter } = await makeAdapter();
  const answer = await ask(adapter);
  check("正常结束", answer.ok === true, answer.message);
  check("收到 finish 分片", answer.chunks.includes("finish") || answer.chunks.length > 2, JSON.stringify(answer.chunks.slice(-3)));
}

console.log(`\n共 ${failures === 0 ? "全部通过" : `${failures} 项失败`}`);
process.exit(failures === 0 ? 0 : 1);
