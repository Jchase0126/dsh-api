/**
 * Prove the request the plugin sends is cache-friendly: same system prompt, same tools and an
 * append-only message list from one turn to the next.
 *
 * Prompt caching only pays out when the prefix is byte-identical. The ways a plugin can break that
 * are quiet: a timestamp spliced into the system prompt, tools re-serialised in a different order,
 * a sampling field that changes per request, history that gets rewritten instead of appended. This
 * drives real turns through `NewApiAdapter.stream()` against the recording fake and compares what
 * actually went over the wire.
 *
 * Must run where `@deepseek-ai/dsh-llm` resolves. Usage:
 *
 *   DSHAPI_LAB=http://127.0.0.1:8899 node scripts/lab/cache-prefix.mjs
 * @module dsh-api/scripts/lab/cache-prefix
 */
import { NewApiGateway } from "../../lib/gateways/newapi/index.js";
import { NewApiAdapter } from "../../lib/adapter.js";
import { ModelCatalog } from "../../lib/catalog.js";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

const FAKE = (process.env.DSHAPI_LAB ?? "http://127.0.0.1:8899").replace(/\/+$/, "");
const MODEL = "lab-chat-flash";

let failures = 0;
const check = (label, ok, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✓" : "✗"} ${label}${detail === "" ? "" : `：${String(detail).slice(0, 120)}`}`);
};
const hash = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 12);

const reset = () => fetch(`${FAKE}/__reset`, { method: "POST" });
await reset();

const gateway = new NewApiGateway({ apiBase: () => FAKE, timeoutMs: () => 20_000 });
const auth = await gateway.login("labuser", "lab-password");
const keys = await gateway.listKeys(auth);
const key = await gateway.revealKey(auth, keys[0].id);
const catalog = new ModelCatalog({
  api: gateway,
  cachePath: () => join(tmpdir(), `dshapi-cache-${process.pid}.json`),
  apiBase: () => FAKE,
  apiKey: async () => key,
  panel: { pinned: () => [], contextOverrides: () => ({}), visible: () => [] },
  visibleModels: () => [],
  defaultContextWindow: () => 128000,
  logger: {},
});
await catalog.load();
await catalog.refresh(key);

const adapter = new NewApiAdapter({
  ctx: {},
  catalog,
  apiBase: () => FAKE,
  apiKeyEnv: () => "LAB_KEY",
  session: () => ({ requireApiKey: async () => key, apiKey: async () => key }),
  idleTimeoutMs: () => 20_000,
  timeoutMs: () => 20_000,
  transportRetries: () => 0,
  logger: {},
});

const system = "你是一个中文助手，帮助用户排查缓存问题。".repeat(20);
const tools = [
  { name: "get_weather", description: "查询天气", parameters: { type: "object", properties: { city: { type: "string" } } } },
  { name: "get_time", description: "查询时间", parameters: { type: "object", properties: { zone: { type: "string" } } } },
];

const history = [];
for (const text of ["第一轮", "第二轮", "第三轮"]) {
  history.push({ role: "user", content: [{ type: "text", text }] });
  let answer = "";
  for await (const chunk of adapter.stream({ provider: "newapi", model: MODEL, system, tools, messages: history })) {
    if (chunk?.type === "text-delta" && typeof chunk.text === "string") answer += chunk.text;
  }
  history.push({ role: "assistant", content: [{ type: "text", text: answer }] });
}

const recorded = await fetch(`${FAKE}/__requests`).then((response) => response.json());
check("三轮都真的发出去了", recorded.length === 3, `${recorded.length} 条`);

const bodies = recorded.map((entry) => entry.body);
const systems = bodies.map((body) => hash(body.messages?.[0]));
check("system 三轮逐字节一致", new Set(systems).size === 1, systems.join(" "));
const toolHashes = bodies.map((body) => hash(body.tools));
check("tools 三轮逐字节一致", new Set(toolHashes).size === 1, toolHashes.join(" "));

for (let i = 1; i < bodies.length; i += 1) {
  const prev = bodies[i - 1].messages;
  const next = bodies[i].messages;
  const same = prev.every((message, index) => JSON.stringify(message) === JSON.stringify(next[index]));
  check(`第 ${i} 轮→${i + 1} 轮是纯追加`, same && next.length > prev.length, `${prev.length} → ${next.length} 条`);
}

const rest = bodies.map((body) => {
  const { messages, tools: _tools, ...others } = body;
  return hash(others);
});
check("消息以外的字段不随轮次变化", new Set(rest).size === 1, rest.join(" "));
check("没有随机 user/seed 字段", bodies.every((body) => body.user === undefined && body.seed === undefined));

console.log(failures === 0 ? "\n全部通过：插件发出的请求是缓存友好前缀。" : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
