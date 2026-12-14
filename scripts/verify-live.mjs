/**
 * Ask a real relay for a real answer, through the same code path chat uses.
 *
 * Every earlier "verified" claim in this repository stopped at the panel: status 200, sign-in ok,
 * model list filled. None of that proves a completion works — 0.3.13 was shipped with a provider
 * that was never registered, and the panel looked perfectly healthy the whole time. This script
 * closes that gap: sign in, take or create a token, load the catalogue, and stream one tiny reply
 * through `NewApiAdapter.stream()`.
 *
 * It talks to a real site and spends a real (negligible) amount of credit, so it is not part of
 * `npm test`. Run it by hand:
 *
 *   DSHAPI_USER=you@example.com DSHAPI_PASSWORD=… npm run verify:live
 *
 * Environment:
 *   DSHAPI_SITE      relay root (default https://ai.svpai.net)
 *   DSHAPI_USER      account name or email — required
 *   DSHAPI_PASSWORD  password — required
 *   DSHAPI_MODEL     force a model id (default: the cheapest-looking one in the catalogue)
 *   DSHAPI_PROFILE   profile name whose key reference to use (default "verify-live")
 *
 * Resolution note: this module imports the plugin's own `lib/`, so `@deepseek-ai/dsh-llm` (the
 * adapter's base class) must resolve. Run it from a directory that can see the host's packages —
 * e.g. inside a profile's node_modules — when running outside DSH itself.
 * @module dsh-api/scripts/verify-live
 */
import { NewApiGateway } from "../lib/gateways/newapi/index.js";
import { NewApiAdapter } from "../lib/adapter.js";
import { ModelCatalog } from "../lib/catalog.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const site = (process.env.DSHAPI_SITE ?? "https://ai.svpai.net").replace(/\/+$/, "");
const user = process.env.DSHAPI_USER ?? "";
const password = process.env.DSHAPI_PASSWORD ?? "";
const forcedModel = process.env.DSHAPI_MODEL ?? "";
const profile = process.env.DSHAPI_PROFILE ?? "verify-live";

if (user === "" || password === "") {
  console.error("需要 DSHAPI_USER 与 DSHAPI_PASSWORD；这是对真实站点的真实请求。");
  process.exit(2);
}

const gateway = new NewApiGateway({ apiBase: () => site, timeoutMs: () => 60000 });

const step = (label, detail) => console.log(`  ${label}${detail === undefined ? "" : `：${detail}`}`);

let failed = 0;
const check = (label, ok, detail) => {
  step(`${ok ? "✓" : "✗"} ${label}`, detail);
  if (!ok) failed += 1;
};

console.log(`站点 ${site}`);

// 1) Sign in. The site rate-limits this endpoint; a 429 here is not a plugin bug.
const auth = await gateway.login(user, password).catch((error) => {
  check("登录", false, error?.message ?? String(error));
  process.exit(1);
});
check("登录", true, auth?.username ?? user);

// 2) Reuse the account's own token when it has one, so repeat runs do not pile up keys.
let key = "";
const listed = await gateway.listKeys(auth).catch(() => []);
const named = (Array.isArray(listed) ? listed : []).find(
  (entry) => entry && entry.name === "dsh" && (entry.status === undefined || entry.status === 1),
);
if (named !== undefined) key = await gateway.revealKey(auth, named.id).catch(() => "");
if (typeof key !== "string" || key === "") {
  const created = await gateway.createKey(auth, { name: "dsh" }).catch((error) => {
    check("建令牌", false, error?.message ?? String(error));
    return undefined;
  });
  if (created !== undefined) key = await gateway.revealKey(auth, created.id).catch(() => "");
}
check("拿到可用令牌", typeof key === "string" && key !== "", key === "" ? "空" : `${key.slice(0, 6)}…`);
if (key === "") process.exit(1);

// 3) Load the catalogue the adapter reads its routes from.
const catalog = new ModelCatalog({
  api: gateway,
  cachePath: () => join(tmpdir(), `dshapi-verify-${process.pid}.json`),
  apiBase: () => site,
  apiKey: async () => key,
  panel: { pinned: () => [], contextOverrides: () => ({}), visible: () => [] },
  visibleModels: () => [],
  defaultContextWindow: () => 128000,
  logger: { info() {}, warn() {} },
});
await catalog.load();
const refreshed = await catalog.refresh(key).catch((error) => {
  check("同步模型", false, error?.message ?? String(error));
  return -1;
});
const all = catalog.snapshot().all;
check("同步模型", all.length > 0, `${refreshed} 个`);

// Pick from `visible()` — the plugin's own answer to "which of these can hold a conversation". An
// image model still streams something (a data: URL), so picking from the raw catalogue produced a
// green check with no text in it, which is the same false comfort this script exists to remove.
const chatModels = catalog.visible();
const pool = chatModels.length > 0 ? chatModels : all;
const isImage = (entry) => Array.isArray(entry.tags) && entry.tags.some((tag) => /出图|仅出图|image-only/i.test(String(tag)));
const textModels = pool.filter((entry) => !isImage(entry));
// Family first, then cheap. Matching /mini/ picked "geMINI-nano-banana" and got an image back; a
// chat-capable family is a better signal than a substring that happens to sit inside a brand name.
const preferChat = (entry) => /^(deepseek|claude|gpt|glm|qwen)/i.test(entry.id) || /flash|haiku/i.test(entry.id);
const pick = forcedModel !== ""
  ? all.find((entry) => entry.id === forcedModel)
  : (textModels.find((entry) => preferChat(entry) && /flash|haiku|lite/i.test(entry.id))
    ?? textModels.find(preferChat)
    ?? textModels[0]);
check("选中模型", pick !== undefined, pick?.id ?? "无");
if (pick === undefined) process.exit(1);

// 4) The real thing: one streamed completion.
const adapter = new NewApiAdapter({
  ctx: {},
  catalog,
  apiBase: () => site,
  // The reference is only bookkeeping here; `session` below supplies the value.
  apiKeyEnv: () => `DSHAPI_VERIFY_${profile.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`,
  // The transport resolves the Authorization header through `resolveCredentials`, which prefers the
  // host's credential service and otherwise asks this object for `apiKey()`. Without that method the
  // request goes out with no header at all and the site answers 401 — looking like a bad key.
  session: () => ({ requireApiKey: async () => key, apiKey: async () => key }),
  // Every dependency the adapter reads. A missing one surfaces as "... is not a function" only at
  // the moment of the request, which is precisely what this script exists to catch.
  idleTimeoutMs: () => 60_000,
  timeoutMs: () => 60_000,
  transportRetries: () => 1,
  logger: { info() {}, warn() {} },
});

let text = "";
try {
  for await (const chunk of adapter.stream({
    // `provider` is what the transport looks the route up by — leaving it out is the difference
    // between "works" and `there is no language model route "undefined"`.
    provider: "newapi",
    model: pick.id,
    // `content` is a list of parts, not a string: the transport calls `content.flatMap(...)` and a
    // string answers `flatMap is not a function`. The panel never hits this because it always builds
    // parts; a hand-written probe does.
    messages: [{ role: "user", content: [{ type: "text", text: "只回复两个字：收到" }] }],
  })) {
    // The transport yields typed parts: `{type: "text-delta", text}` for the answer and
    // `{type: "reasoning-delta", text}` for the model's thinking. Only the former is the reply —
    // counting reasoning as an answer would call a silent model "working".
    if (chunk?.type === "text-delta" && typeof chunk.text === "string") text += chunk.text;
  }
} catch (error) {
  check("完成一次请求", false, error?.message ?? String(error));
  process.exit(1);
}

// A data: URL means the model answered with an image. That is a working request but not a chat
// answer, so say so rather than counting it as a pass.
const looksLikeImage = /^!?\[?[^\]]*\]?\(?data:image\//.test(text.trim());
check("完成一次请求", text.trim() !== "", JSON.stringify(text.slice(0, 40)));
if (looksLikeImage) {
  console.log("  提示：这个模型回的是图片。换个文本模型再验一次，例如 DSHAPI_MODEL=deepseek-v4.1-flash");
  failed += 1;
}
console.log(failed === 0 ? "\n全部通过：这条链路真的能聊天。" : `\n${failed} 项失败。`);
process.exit(failed === 0 ? 0 : 1);
