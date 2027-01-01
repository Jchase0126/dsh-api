/**
 * Explicit, user-triggered model availability checks.
 *
 * A model appearing in `/v1/models` does not prove that its upstream channel works. This module
 * sends one tiny request per selected model, never on a timer. Both wire protocols supported by
 * the adapter are covered; requests use the same configured proxy and WAF-aware JSON transport
 * as the rest of the control plane.
 * @module dsh-api/model-status
 */
import { requestJson, redactSecrets } from "./util.js";

const CONCURRENCY = 3;

/** @param {unknown} value @returns {string} */
function reason(value) {
  return redactSecrets(String(value ?? "请求失败")).replace(/\s+/g, " ").slice(0, 180);
}

/** Detect business failures that some gateways wrap in HTTP 200. */
export function failureIn(body) {
  if (body === null || typeof body !== "object") return undefined;
  const failed = body.success === false
    || (body.error !== undefined && body.choices === undefined && body.data === undefined && body.type !== "message");
  if (!failed) return undefined;
  const said = body.error?.message ?? body.error?.code ?? body.message ?? "站点拒绝了这次请求";
  if (/invalid token|invalid api key|unauthorized|密钥无效/i.test(String(said))) return "密钥无效";
  if (/model_not_found|no available channel|无可用渠道|not configured for any group/i.test(String(said))) {
    return "站点没有配置可用渠道";
  }
  if (/insufficient|余额不足|remaining quota/i.test(String(said))) return "余额不足";
  if (/rate limit|too many requests|concurrent session limit/i.test(String(said))) return "被限流或并发已满";
  return reason(said);
}

/**
 * @param {object} deps
 * @param {string} deps.baseUrl
 * @param {string} deps.apiKey
 * @param {string} deps.model
 * @param {"openai"|"anthropic"} [deps.protocol]
 * @param {number} [deps.timeoutMs]
 * @param {AbortSignal} [deps.signal]
 * @param {typeof fetch} [deps.fetchImpl]
 */
export async function probeModel({ baseUrl, apiKey, model, protocol = "openai", timeoutMs = 30000, signal, fetchImpl }) {
  const startedAt = Date.now();
  const base = String(baseUrl).replace(/\/+$/, "");
  const anthropic = protocol === "anthropic";
  const path = anthropic ? "/v1/messages" : "/v1/chat/completions";
  const headers = anthropic
    ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
    : { Authorization: `Bearer ${apiKey}` };
  const body = anthropic
    ? { model, max_tokens: 16, stream: false, messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: OK" }] }] }
    : { model, max_tokens: 16, stream: false, messages: [{ role: "user", content: "Reply with exactly: OK" }] };
  try {
    const { payload } = await requestJson(base + path, {
      method: "POST", headers, body, signal, fetchImpl,
      timeoutMs: Math.max(1000, Math.min(120000, Number(timeoutMs) || 30000)),
    });
    const failure = failureIn(payload);
    if (failure !== undefined) return { ok: false, reason: failure, ms: Date.now() - startedAt };
    return { ok: true, ms: Date.now() - startedAt };
  } catch (error) {
    if (signal?.aborted === true) return { ok: false, cancelled: true, reason: "已取消", ms: Date.now() - startedAt };
    const message = error?.message ?? error;
    const mapped = failureIn({ error: { message } });
    return { ok: false, reason: mapped ?? reason(message), ms: Date.now() - startedAt };
  }
}

/** Probe selected models with bounded concurrency, preserving catalogue order in the response. */
export async function probeModels({ baseUrl, apiKey, models, timeoutMs, signal, fetchImpl }) {
  const queue = (Array.isArray(models) ? models : []).filter(Boolean);
  const results = new Map();
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      if (signal?.aborted === true) return;
      const index = cursor++;
      if (index >= queue.length) return;
      const entry = queue[index];
      const id = typeof entry === "string" ? entry : entry.id;
      const protocol = typeof entry === "string" ? "openai" : entry.protocol === "anthropic" ? "anthropic" : "openai";
      const result = await probeModel({ baseUrl, apiKey, model: id, protocol, timeoutMs, signal, fetchImpl });
      if (result.cancelled !== true) results.set(id, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return results;
}

/** Pinned first, then cheapest; unsupported/image models are not worth spending a request on. */
export function probeOrder(models, pinned = [], limit = 12) {
  const pins = new Map((Array.isArray(pinned) ? pinned : []).map((id, index) => [id, index]));
  const cap = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 12;
  return (Array.isArray(models) ? models : [])
    .filter((model) => model && typeof model.id === "string" && model.imageOut !== true
      && model.protocol !== undefined && ["openai", "anthropic"].includes(model.protocol))
    .sort((left, right) => {
      const lp = pins.get(left.id), rp = pins.get(right.id);
      if (lp !== undefined || rp !== undefined) return (lp ?? Number.MAX_SAFE_INTEGER) - (rp ?? Number.MAX_SAFE_INTEGER);
      return (Number(left.ratio) || Number.MAX_SAFE_INTEGER) - (Number(right.ratio) || Number.MAX_SAFE_INTEGER);
    })
    .slice(0, cap)
    .map((model) => ({ id: model.id, protocol: model.protocol }));
}
