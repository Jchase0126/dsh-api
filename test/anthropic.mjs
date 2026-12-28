/**
 * The Messages transport seam.
 *
 * Some gateway models only advertise the `anthropic` endpoint. These checks run the real
 * `@dsh-ai-providers/anthropic` service against a loopback HTTP server, so the request shape and
 * streamed answer are verified without touching a real gateway.
 * @module dsh-api/test/anthropic
 */
import { createServer } from "node:http";
import { attempt, equal, group, ok, report } from "./assert.mjs";
import { NewApiAdapter } from "../lib/adapter.js";

const received = [];
const sse = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_test","type":"message","role":"assistant","content":[],"model":"claude-only","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":3,"output_tokens":1}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

const server = createServer((request, response) => {
  let text = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => { text += chunk; });
  request.on("end", () => {
    received.push({ method: request.method, url: request.url, headers: request.headers, body: JSON.parse(text) });
    response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    response.end(sse);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;
const catalog = {
  protocolFor: (id) => (id === "claude-only" ? "anthropic" : id === "gpt-only" ? "openai" : undefined),
  llmModels: (protocol) => (protocol === "anthropic"
    ? [{ id: "claude-only", name: "Claude Only" }]
    : [{ id: "gpt-only", name: "GPT Only" }]),
};
const adapter = new NewApiAdapter({
  ctx: undefined,
  catalog,
  apiBase: () => base,
  apiKeyEnv: () => "DSHAPI_KEY_TEST",
  session: () => ({ epoch: 0, requireApiKey: async () => "sk-test-only" }),
  timeoutMs: () => 5000,
  idleTimeoutMs: () => 5000,
  logger: { info() {}, warn() {} },
});

group("Anthropic Messages transport");
const chunks = await Array.fromAsync(adapter.stream({
  provider: "newapi",
  model: "claude-only",
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
}));
equal("只请求一次 Messages 端点", received.length, 1);
equal("向 /v1/messages 发 POST", [received[0].method, received[0].url], ["POST", "/v1/messages"]);
equal("API key 放在 x-api-key", received[0].headers["x-api-key"], "sk-test-only");
equal("请求带固定 Anthropic 版本", received[0].headers["anthropic-version"], "2023-06-01");
equal("请求体声明 stream 和模型", [received[0].body.model, received[0].body.stream], ["claude-only", true]);
equal("用户消息按 Anthropic 形状发送", received[0].body.messages?.[0]?.content?.[0], { type: "text", text: "hello" });
equal(
  "SSE 文本转成宿主 text-delta",
  chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text),
  ["你好"],
);
ok("最终 chunk 正常结束", chunks.at(-1)?.type === "finish");

group("未知协议在发请求前拒绝");
const before = received.length;
const rejected = await attempt(() => Array.fromAsync(adapter.stream({
  provider: "newapi",
  model: "no-protocol",
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
})));
ok("不支持的端点协议报错", rejected.ok === false && rejected.error?.code === "unsupported_protocol");
equal("没有向服务器发请求", received.length, before);

group("推理传输使用注入的 fetch（代理出口）");
let proxiedCalls = 0;
const proxiedAdapter = new NewApiAdapter({
  ctx: undefined,
  catalog,
  apiBase: () => base,
  apiKeyEnv: () => "DSHAPI_KEY_TEST",
  fetchImpl: (input, init) => {
    proxiedCalls += 1;
    return fetch(input, init);
  },
  session: () => ({ epoch: 0, requireApiKey: async () => "sk-test-only" }),
  timeoutMs: () => 5000,
  idleTimeoutMs: () => 5000,
  logger: { info() {}, warn() {} },
});
const proxiedChunks = await Array.fromAsync(proxiedAdapter.stream({
  provider: "newapi",
  model: "claude-only",
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
}));
equal("注入的 fetch 被实际调用", proxiedCalls, 1);
ok("经注入 fetch 的流仍正常结束", proxiedChunks.at(-1)?.type === "finish");

server.closeAllConnections();
await new Promise((resolve) => server.close(resolve));
report();
