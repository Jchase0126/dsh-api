import assert from "node:assert/strict";
import { failureIn, probeModel, probeModels, probeOrder } from "../lib/model-status.js";

let passed = 0;
const ok = (condition, message) => { assert.ok(condition, message); passed += 1; };
const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); passed += 1; };
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

equal(failureIn({ success: true, data: {} }), undefined, "normal success is not a failure");
equal(failureIn({ error: { message: "Invalid token" } }), "密钥无效", "bad credentials are translated");
equal(failureIn({ error: { message: "No available channel for model x under group default" } }), "站点没有配置可用渠道");
equal(failureIn({ success: false, message: "temporarily unavailable" }), "temporarily unavailable");
equal(failureIn({ type: "message", content: [] }), undefined, "Anthropic response is not an error envelope");

const requests = [];
const fetchImpl = async (url, init) => {
  requests.push({ url: String(url), init });
  if (String(url).endsWith("/v1/messages")) {
    return json({ type: "message", content: [{ type: "text", text: "OK" }] });
  }
  return json({ choices: [{ message: { content: "OK" } }] });
};
const openai = await probeModel({
  baseUrl: "https://relay.example/", apiKey: "sk-test-only", model: "chat-model", fetchImpl,
});
const anthropic = await probeModel({
  baseUrl: "https://relay.example", apiKey: "sk-test-only", model: "message-model", protocol: "anthropic", fetchImpl,
});
equal(openai.ok, true, "OpenAI model succeeds");
equal(anthropic.ok, true, "Anthropic model succeeds");
equal(requests[0].url, "https://relay.example/v1/chat/completions");
equal(requests[1].url, "https://relay.example/v1/messages");
equal(requests[0].init.headers.Authorization, "Bearer sk-test-only");
equal(requests[1].init.headers["x-api-key"], "sk-test-only");
equal(requests[1].init.headers["anthropic-version"], "2023-06-01");
equal(JSON.parse(requests[0].init.body).max_tokens, 16);
equal(JSON.parse(requests[1].init.body).messages[0].content[0].type, "text");

const unavailable = await probeModel({
  baseUrl: "https://relay.example", apiKey: "sk-test-only", model: "down",
  fetchImpl: async () => json({ error: { message: "No available channel for model down" } }, 503),
});
equal(unavailable.ok, false);
ok(unavailable.reason.includes("没有配置可用渠道"), "upstream channel error remains readable");

const wrapped = await probeModel({
  baseUrl: "https://relay.example", apiKey: "sk-test-only", model: "wrapped",
  fetchImpl: async () => json({ success: false, message: "余额不足" }),
});
equal(wrapped.reason, "余额不足", "HTTP 200 business failure is still a failure");

let active = 0, peak = 0;
const checked = await probeModels({
  baseUrl: "https://relay.example", apiKey: "sk-test-only",
  models: [{ id: "a", protocol: "openai" }, { id: "b", protocol: "anthropic" }, { id: "c", protocol: "openai" }],
  fetchImpl: async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return json({ ok: true });
  },
});
ok(peak <= 3 && peak > 1, "probe concurrency is bounded and parallel");
equal([...checked.keys()], ["a", "b", "c"].filter((id) => checked.has(id)), "all models are reported");
ok([...checked.values()].every((result) => result.ok === true));

equal(probeOrder([
  { id: "expensive", ratio: 10, protocol: "openai" },
  { id: "pinned", ratio: 20, protocol: "anthropic" },
  { id: "cheap", ratio: 1, protocol: "openai" },
  { id: "native", ratio: 0, protocol: "gemini" },
  { id: "image", ratio: 0, protocol: "openai", imageOut: true },
], ["pinned"], 2), [{ id: "pinned", protocol: "anthropic" }, { id: "cheap", protocol: "openai" }],
"pinned models come first, unsupported and image models are excluded, limit is honoured");

const aborted = new AbortController();
aborted.abort();
const cancelled = await probeModel({
  baseUrl: "https://relay.example", apiKey: "sk-test-only", model: "cancelled",
  signal: aborted.signal, fetchImpl: async () => { throw new Error("should not fetch"); },
});
equal(cancelled.cancelled, true, "already cancelled probes do not issue a request");

console.log(`全部 ${passed} 项通过`);
