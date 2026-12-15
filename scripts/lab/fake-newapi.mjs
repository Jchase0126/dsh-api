/**
 * A fake New API site, faithful enough to drive the real plugin over HTTP.
 *
 * `test/fake-world.mjs` fakes the gateway *in process*, so it never exercises the wire: envelope
 * handling, cookie headers, SSE framing, masked keys and HTTP status classes all sit between the
 * two. This script is the other half — a real server on a real port that the plugin talks to exactly
 * as it talks to a relay, with faults injected on demand.
 *
 * Run it, point the plugin at `http://127.0.0.1:PORT`, and switch scenarios without touching the
 * plugin:
 *
 *   node scripts/lab/fake-newapi.mjs --port 8899 --fault slow-stream
 *   curl -X POST 'http://127.0.0.1:8899/__fault?name=down'
 *
 * Faults (`--fault` / `?name=`):
 *   none                  everything works
 *   down                  503 on every request, as if the site were in maintenance
 *   html                  a normal web page where the API should be (the "wrong address" case)
 *   slow                  2.5 s before answering anything
 *   slow-stream           SSE that stalls 30 s between chunks
 *   broken-stream         SSE that dies after two chunks
 *   badjson               200 with `{` as the body
 *   login-429             login answers 429
 *   login-401             login answers 401 with the site's own wording
 *   no-access-token       login succeeds but returns no token (old New API)
 *   no-refresh-cookie     login succeeds, token returned, refresh cookie missing
 *   twofa                 login demands a code
 *   masked-key            reveal returns `sk-ab****yz` instead of the plaintext
 *   key-401               the issued key is dead (chat answers 401)
 *   zero-balance          the account has 0 quota
 *   no-models             the catalogue is empty
 *   model-gone            chat answers 404 for a model the catalogue lists
 *   redeem-bad            redemption answers success:false (the switch stays on)
 *   redeem-off            the site turns redemption off entirely
 *   redeem-null           redemption succeeds but reports no amount
 *   reset-unavailable     password reset is not configured on the site
 *   reset-bad-token       reset link rejected
 *   register-off          registration disabled
 *   tokens-display        the site bills in raw quota units
 *   usd-display           the site shows dollars
 *
 * It is a lab fixture, not a product: no persistence, no auth on `/__fault`, one account.
 * @module dsh-api/scripts/lab/fake-newapi
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const argOf = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
};

const port = Number(argOf("port", "8899"));
let fault = argOf("fault", "none");

// ---------------------------------------------------------------- state

const account = {
  id: 1,
  username: "labuser",
  email: "lab@example.com",
  quota: 5_000_000,
  used_quota: 1_234_567,
  request_count: 42,
  group: "default",
  aff_code: "labaff",
};

const tokens = [
  { id: 11, name: "dsh", keyPlain: `sk-${"a".repeat(40)}`, status: 1, unlimited_quota: true, remain_quota: 0, group: "default", created_time: 1_700_000_000, accessed_time: 1_700_000_100 },
];
let nextTokenId = 12;
const revoked = new Set();

const models = [
  { id: "lab-chat-pro", endpoints: ["openai"], tags: ["对话"], ratio: 1.5, context: 128000 },
  { id: "lab-chat-flash", endpoints: ["openai"], tags: ["对话"], ratio: 0.25, context: 64000 },
  { id: "lab-vision", endpoints: ["openai"], tags: ["识图"], ratio: 2, context: 32000 },
  { id: "lab-reasoner", endpoints: ["openai"], tags: ["思考"], ratio: 3, context: 200000 },
  { id: "lab-image", endpoints: ["image"], tags: ["绘画"], ratio: 1, context: 0 },
];

/** Model ids served in the current fault mode: `renamed-models` swaps the catalogue, as a site switch does. */
const activeModels = () => (fault === "renamed-models"
  ? [
    { id: "other-chat-pro", endpoints: ["openai"], tags: ["对话"], ratio: 1.5, context: 128000 },
    { id: "other-chat-flash", endpoints: ["openai"], tags: ["对话"], ratio: 0.25, context: 64000 },
  ]
  : models);

/** How many chat completions were requested. */
const counts = { chat: 0, models: 0 };
/** Raw chat request bodies, newest last — for comparing what the plugin actually sends per turn. */
const requests = [];
const RECORDED = 60;

const mask = (key) => `${key.slice(0, 5)}${"*".repeat(10)}${key.slice(-4)}`;
const envelope = (data, extra = {}) => JSON.stringify({ success: true, message: "", data, ...extra });
const failure = (message, status = 200) => ({ body: JSON.stringify({ success: false, message }), status });
const sseChunk = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

const readsFault = (name) => fault === name;

// ---------------------------------------------------------------- handlers

/** Everything except chat: the control plane the plugin drives. */
function control(pathname, method, body, req, res) {
  const models = activeModels();
  if (readsFault("down")) return { status: 503, body: "maintenance" };
  if (readsFault("html")) return { status: 200, body: "<!doctype html><html><body>not an api</body></html>", type: "text/html" };
  if (readsFault("badjson")) return { status: 200, body: "{" };

  if (pathname === "/api/status") {
    const display = readsFault("usd-display") ? "USD" : readsFault("tokens-display") ? "TOKENS" : "CNY";
    return {
      body: envelope({
        system_name: "Lab Relay",
        version: "v1.0.0-lab",
        quota_per_unit: 500000,
        quota_display_type: display,
        usd_exchange_rate: 7.3,
        register_enabled: !readsFault("register-off"),
        enable_redemption: !readsFault("redeem-off"),
        price: 1,
        server_address: `http://127.0.0.1:${port}`,
      }),
    };
  }

  if (pathname === "/api/pricing") {
    // `data` is the per-model ratio table; `group_ratio` says what each group multiplies it by.
    const data = readsFault("no-models")
      ? []
      : models.map((model) => ({
        model_name: model.id,
        quota_type: 0,
        model_ratio: model.ratio,
        completion_ratio: 1,
        enable_groups: ["default"],
        supported_endpoint_types: model.endpoints,
        // The plugin reads descriptions as tags, which is how 出图 is detected.
        tags: model.tags,
      }));
    return { body: JSON.stringify({ success: true, data, group_ratio: { default: 1 }, usable_group: { default: "默认分组" } }) };
  }

  if (pathname === "/api/user/login/encryption-key") {
    return { body: JSON.stringify({ success: false, message: "not enabled" }) };
  }

  if (pathname === "/api/user/login" && method === "POST") {
    if (readsFault("login-429")) return { status: 429, body: JSON.stringify({ success: false, message: "too many requests" }) };
    if (readsFault("login-401")) return failure("用户名或密码错误", 401);
    const name = typeof body?.username === "string" ? body.username : "";
    if (name !== account.username && name !== account.email) return failure("用户名或密码错误");
    if (readsFault("twofa")) return { body: JSON.stringify({ success: true, data: { require_verification: true } }) };
    if (readsFault("no-access-token")) return { body: JSON.stringify({ success: true, data: { id: account.id } }) };
    const headers = { "Content-Type": "application/json" };
    if (!readsFault("no-refresh-cookie")) {
      headers["Set-Cookie"] = `new_api_refresh=${randomBytes(12).toString("hex")}; Path=/; HttpOnly; SameSite=Lax`;
    }
    return {
      status: 200,
      body: JSON.stringify({
        success: true,
        message: "",
        data: {
          access_token: `lab-access-${randomBytes(8).toString("hex")}`,
          session_id: "lab-session",
          user: { id: account.id, username: account.username, role: 1 },
        },
      }),
      headers,
    };
  }

  if (pathname === "/api/user/auth/refresh") {
    const cookie = String(req.headers.cookie ?? "");
    if (!cookie.includes("new_api_refresh=")) return failure("未登录", 401);
    return { body: JSON.stringify({ success: true, data: { access_token: `lab-access-${randomBytes(8).toString("hex")}`, session_id: "lab-session" } }) };
  }

  if (pathname === "/api/user/self") {
    if (readsFault("zero-balance")) return { body: envelope({ ...account, quota: 0, used_quota: 0 }) };
    return { body: envelope(account) };
  }
  if (pathname === "/api/user/self/groups") return { body: envelope({ default: { ratio: 1, desc: "默认分组" }, vip: { ratio: 0.8, desc: "VIP" } }) };
  if (pathname === "/api/user/models") return { body: envelope(models.filter((m) => m.endpoints.includes("openai")).map((m) => m.id)) };

  if (pathname === "/api/token/" && method === "GET") {
    return {
      body: envelope({
        page: 1,
        page_size: 100,
        total: tokens.length,
        items: tokens.map((token) => ({
          id: token.id,
          name: token.name,
          // v1.0.0-rc.52 masks every listed key; the plaintext comes only from /key.
          key: mask(token.keyPlain),
          status: token.status,
          group: token.group,
          unlimited_quota: token.unlimited_quota,
          remain_quota: token.remain_quota,
          created_time: token.created_time,
          accessed_time: token.accessed_time,
        })),
      }),
    };
  }

  if (pathname === "/api/token/" && method === "POST") {
    const token = {
      id: nextTokenId,
      name: typeof body?.name === "string" ? body.name : `token-${nextTokenId}`,
      keyPlain: `sk-${randomBytes(20).toString("hex")}`,
      status: 1,
      unlimited_quota: body?.unlimited_quota !== false,
      remain_quota: Number(body?.remain_quota) || 0,
      group: "default",
      created_time: Math.floor(Date.now() / 1000),
      accessed_time: 0,
    };
    nextTokenId += 1;
    tokens.push(token);
    return { body: envelope(null) };
  }

  const keyMatch = /^\/api\/token\/(\d+)\/key$/.exec(pathname);
  if (keyMatch && method === "POST") {
    const token = tokens.find((entry) => entry.id === Number(keyMatch[1]));
    if (token === undefined) return failure("令牌不存在");
    if (readsFault("masked-key")) return { body: envelope({ key: mask(token.keyPlain) }) };
    return { body: envelope({ key: token.keyPlain }) };
  }

  const deleteMatch = /^\/api\/token\/(\d+)$/.exec(pathname);
  if (deleteMatch && method === "DELETE") {
    const index = tokens.findIndex((entry) => entry.id === Number(deleteMatch[1]));
    if (index !== -1) tokens.splice(index, 1);
    return { body: envelope(null) };
  }

  if (pathname === "/api/user/topup/info") {
    return {
      body: envelope({
        enable_redemption: !readsFault("redeem-off"),
        min_topup: 1,
        amount_options: [1, 5, 10, 20, 50, 100],
        pay_methods: [{ name: "微信支付", type: "wxpay" }],
      }),
    };
  }

  if (pathname === "/api/user/topup" && method === "POST") {
    if (readsFault("redeem-bad")) return failure("兑换码无效或已被使用");
    if (readsFault("redeem-null")) return { body: envelope(null) };
    return { body: envelope(250000) };
  }

  if (pathname === "/api/log/self") {
    const items = Array.from({ length: 3 }, (_, index) => ({
      id: index + 1,
      created_at: Math.floor(Date.now() / 1000) - index * 60,
      model_name: "lab-chat-flash",
      prompt_tokens: 120 + index,
      completion_tokens: 30 + index,
      quota: 400 + index,
      use_time: 2,
      type: 2,
    }));
    return { body: envelope({ page: 1, page_size: 20, total: items.length, items }) };
  }

  if (pathname === "/api/data/self") {
    const today = new Date();
    const data = Array.from({ length: 5 }, (_, index) => {
      const day = new Date(today.getTime() - index * 86400_000);
      return {
        created_at: Math.floor(day.getTime() / 1000),
        model_name: "lab-chat-flash",
        count: 3 + index,
        quota: 1200 + index * 300,
        token_used: 500 + index * 40,
      };
    });
    return { body: envelope(data) };
  }

  if (pathname === "/api/user/aff") return { body: envelope(account.aff_code) };

  if (pathname === "/api/reset_password") {
    if (readsFault("reset-unavailable")) return failure("recover by email is not enabled");
    return { body: envelope(null) };
  }
  if (pathname === "/api/user/reset" && method === "POST") {
    if (readsFault("reset-bad-token")) return failure("Password reset link is invalid or has expired");
    return { body: envelope(null) };
  }

  return { status: 404, body: JSON.stringify({ success: false, message: `no route ${method} ${pathname}` }) };
}

/** The OpenAI-compatible surface the adapter actually streams through. */
function openai(pathname, method, body, req, res) {
  const models = activeModels();
  if (readsFault("key-401")) return { status: 401, body: JSON.stringify({ error: { message: "Invalid token", type: "invalid_request_error" } }) };

  if (pathname === "/v1/models") {
    counts.models += 1;
    if (readsFault("no-models")) return { body: JSON.stringify({ object: "list", data: [] }) };
    return {
      body: JSON.stringify({
        object: "list",
        data: models.map((model) => ({
          id: model.id,
          object: "model",
          created: 1_626_777_600,
          owned_by: "openai",
          supported_endpoint_types: model.endpoints,
        })),
      }),
    };
  }

  return null;
}

/** A non-streaming completion — what the health probe asks for (`stream: false`). */
function jsonCompletion(model, body, res) {
  if (readsFault("model-gone")) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "channel not found for this model", type: "invalid_request_error" } }));
    return;
  }
  const lastUser = [...(Array.isArray(body?.messages) ? body.messages : [])]
    .reverse()
    .find((message) => message?.role === "user");
  const text = Array.isArray(lastUser?.content)
    ? lastUser.content.map((part) => part?.text ?? "").join("")
    : String(lastUser?.content ?? "");
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    id: "chatcmpl-lab",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: `echo: ${text}`.slice(0, 200) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
  }));
}

/** One SSE completion: a reasoning part, then the answer, then a usage tail. */
function streamCompletion(model, body, res) {
  const lastUser = [...(Array.isArray(body?.messages) ? body.messages : [])]
    .reverse()
    .find((message) => message?.role === "user");
  const text = Array.isArray(lastUser?.content)
    ? lastUser.content.map((part) => part?.text ?? "").join("")
    : String(lastUser?.content ?? "");
  const answer = readsFault("model-gone") ? "" : `echo: ${text}`.slice(0, 200);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const base = { id: "chatcmpl-lab", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  if (readsFault("model-gone")) {
    res.write(sseChunk({ error: { message: "channel not found for this model", type: "invalid_request_error" } }));
    res.end();
    return;
  }

  res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }));
  res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { reasoning_content: "（思考中）" }, finish_reason: null }] }));

  if (readsFault("broken-stream")) {
    // Two chunks then the socket dies — the case that must not be retried, because text was shown.
    setTimeout(() => { try { res.destroy(); } catch { /* already gone */ } }, 60);
    return;
  }

  const pieces = answer.split(/(?= )/);
  let index = 0;
  const tick = () => {
    if (index >= pieces.length && index !== -1) {
      res.write(sseChunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 } }));
      res.write("data: [DONE]\n\n");
      res.end();
      index = -1;
      return;
    }
    if (index === -1) return;
    res.write(sseChunk({ ...base, choices: [{ index: 0, delta: { content: pieces[index] }, finish_reason: null }] }));
    index += 1;
    setTimeout(tick, readsFault("slow-stream") ? 30_000 : 25);
  };
  setTimeout(tick, 20);
}

// ---------------------------------------------------------------- server

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const pathname = url.pathname;

  // Lab control surface. Deliberately unauthenticated: it is a test double on localhost.
  if (pathname === "/__fault") {
    const name = url.searchParams.get("name");
    if (name !== null) fault = name;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ fault }));
    return;
  }
  if (pathname === "/__requests") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(requests));
    return;
  }
  if (pathname === "/__state") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ fault, counts, account, tokens: tokens.map((t) => ({ id: t.id, name: t.name })), models: models.map((m) => m.id) }));
    return;
  }
  if (pathname === "/__reset") {
    fault = "none";
    counts.chat = 0;
    counts.models = 0;
    tokens.length = 0;
    tokens.push({ id: 11, name: "dsh", keyPlain: `sk-${"a".repeat(40)}`, status: 1, unlimited_quota: true, remain_quota: 0, group: "default", created_time: 1_700_000_000, accessed_time: 1_700_000_100 });
    nextTokenId = 12;
    revoked.clear();
    res.writeHead(200, { "Content-Type": "application/json" });
    requests.length = 0;
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  let raw = "";
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    let body;
    try { body = raw === "" ? undefined : JSON.parse(raw); } catch { body = undefined; }
    const method = req.method ?? "GET";

    const delay = readsFault("slow") ? 2500 : 0;
    const respond = (result) => {
      if (result === null || result === undefined) return;
      const send = () => {
        res.writeHead(result.status ?? 200, {
          "Content-Type": result.type ?? "application/json",
          ...(result.headers ?? {}),
        });
        res.end(result.body ?? "");
      };
      if (delay === 0) send(); else setTimeout(send, delay);
    };

    if (pathname.startsWith("/v1/")) {
      const direct = openai(pathname, method, body, req, res);
      if (direct !== null) { respond(direct); return; }
      if (pathname === "/v1/chat/completions" && method === "POST") {
        counts.chat += 1;
        requests.push({ at: Date.now(), body });
        if (requests.length > RECORDED) requests.shift();
        if (readsFault("key-401")) { respond({ status: 401, body: JSON.stringify({ error: { message: "Invalid token" } }) }); return; }
        if (readsFault("down")) { respond({ status: 503, body: "maintenance" }); return; }
        if (body?.stream === false) {
          jsonCompletion(body?.model ?? "lab-chat-flash", body, res);
          return;
        }
        streamCompletion(body?.model ?? "lab-chat-flash", body, res);
        return;
      }
      respond({ status: 404, body: JSON.stringify({ error: { message: `no route ${pathname}` } }) });
      return;
    }

    respond(control(pathname, method, body, req, res));
  });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`fake New API on http://127.0.0.1:${port}  fault=${fault}`);
});
