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

// Prefer something small and cheap; the point is an answer, not a benchmark.
const pick = forcedModel !== ""
  ? all.find((entry) => entry.id === forcedModel)
  : (all.find((entry) => /flash|mini|haiku|lite/i.test(entry.id)) ?? all[0]);
check("选中模型", pick !== undefined, pick?.id ?? "无");
if (pick === undefined) process.exit(1);

// 4) The real thing: one streamed completion.
const adapter = new NewApiAdapter({
  ctx: {},
  catalog,
  apiBase: () => site,
  // The reference is only bookkeeping here; `session` below supplies the value.
  apiKeyEnv: () => `DSHAPI_VERIFY_${profile.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`,
  session: () => ({ requireApiKey: async () => key }),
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
    messages: [{ role: "user", content: "只回复两个字：收到" }],
  })) {
    const piece = chunk?.delta?.content ?? chunk?.content ?? "";
    if (typeof piece === "string") text += piece;
  }
} catch (error) {
  check("完成一次请求", false, error?.message ?? String(error));
  process.exit(1);
}

check("完成一次请求", text.trim() !== "", JSON.stringify(text.slice(0, 40)));
console.log(failed === 0 ? "\n全部通过：这条链路真的能聊天。" : `\n${failed} 项失败。`);
process.exit(failed === 0 ? 0 : 1);
