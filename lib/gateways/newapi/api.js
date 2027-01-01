/**
 * New API HTTP client — the wire, and nothing else.
 *
 * This module knows the endpoints and the envelopes; it does **not** know how to stay logged in.
 * Refresh lives in `session.js` because it mutates stored state, and keeping a retry-after-refresh
 * loop here would make the client own a policy that belongs to the store.
 *
 * Two credentials, deliberately kept apart:
 *
 * - the **session** — New API's control plane (`/api/*`) takes `Authorization: Bearer <access
 *   token>`, a 15-minute JWT, with a 30-day refresh cookie beside it. Note this is *not* the
 *   `session=…` cookie + `New-Api-User` pair older builds used;
 * - the **API key** — an `sk-…` token that authenticates `/v1/*`.
 *
 * Mixing them fails: `/api/user/self` with `sk-…` answers 401, `/v1/models` with the JWT answers
 * 401 too. Measured on ai.svpai.net `v1.0.0-rc.52`.
 * @module dsh-api/gateways/newapi/api
 */
import { constants as cryptoConstants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { PLACEHOLDER_API_BASE } from "../../config.js";
import { GatewayError, findSetCookie, isMaskedKey, originOf, requestJson, unwrap } from "../../util.js";

// Keep "no records", zero cost and unknown cost distinct. A partial daily
// aggregate would understate the bill, so one unusable row invalidates that
// series only. The request log can still be read independently.
function ledgerNumber(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value.trim()))) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function unreadableUsage() {
  return new GatewayError("站点返回的用量数据格式不完整，请稍后刷新或到站点核对", { code: "usage_unavailable" });
}

function ledgerTime(value) {
  const n = ledgerNumber(value);
  const seconds = n >= 1e12 ? n / 1000 : n;
  if (!Number.isFinite(seconds) || seconds < 1e9 || seconds >= 1e11) throw unreadableUsage();
  return Math.floor(seconds);
}

/** Cookie names the gateway sets beside the access token. */
export const REFRESH_COOKIE = "new_api_refresh";

/** LinuxDo's OAuth authorize page. The token/user-info hops happen on the site's callback. */
export const LINUXDO_AUTHORIZE_URL = "https://connect.linux.do/oauth2/authorize";

/**
 * Encrypt a password the way the site's own login form does, for sites that enabled it.
 *
 * `password_login_encryption_enabled` is off by default and on for every site that cares about
 * plaintext in transit. The server decrypts RSA-OAEP/SHA-256 with no label; passwords longer than
 * the modulus allow travel in a `v2.` envelope whose AES-GCM key is wrapped by the same RSA key.
 * @param {string} password
 * @param {{kid: string, publicKey: string}} key
 * @returns {string}
 */
export function encryptPassword(password, key) {
  const plaintext = Buffer.from(password, "utf8");
  const pem = key.publicKey;
  const modulusBytes = pemModulusBytes(pem);
  const rsa = (buffer, label) => publicEncrypt(
    {
      key: pem,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
      ...(label === undefined ? {} : { oaepLabel: Buffer.from(label, "utf8") }),
    },
    buffer,
  );

  // 66 bytes is the OAEP-SHA-256 overhead the server's decryptor enforces.
  if (modulusBytes === undefined || plaintext.length <= modulusBytes - 66) {
    return rsa(plaintext).toString("base64");
  }

  const secret = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret, nonce);
  cipher.setAAD(Buffer.from(`password-v2:${key.kid}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const wrapped = rsa(secret, "password-v2");
  return ["v2", wrapped.toString("base64"), nonce.toString("base64"), ciphertext.toString("base64")].join(".");
}

/**
 * The RSA modulus length in bytes.
 *
 * This used to walk the DER by hand, and the walk was off by one field: it returned the BIT STRING
 * length (271 for a 2048-bit key) instead of the modulus (256). The consequence was quiet — a
 * password between 191 and 205 bytes went to `publicEncrypt` instead of the hybrid envelope and
 * threw `ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE`, so those users simply could not sign in.
 * @param {string} pem
 * @returns {number | undefined}
 */
function pemModulusBytes(pem) {
  try {
    const bits = createPublicKey(pem).asymmetricKeyDetails?.modulusLength;
    return typeof bits === "number" && bits > 0 ? Math.floor(bits / 8) : undefined;
  } catch {
    return undefined;
  }
}

/** Turn a successful New API login payload into the session shape stored by SessionStore. */
function loginResultFrom(data, headers, fallbackUsername) {
  if (typeof data?.access_token !== "string" || data.access_token === "") {
    throw new GatewayError(
      "登录成功了，但站点没有返回访问令牌（可能是旧版本 New API）。这个插件需要 v1.0.0 之后的服务端。",
      { code: "no_access_token" },
    );
  }

  const refresh = findSetCookie(headers, REFRESH_COOKIE);
  if (refresh === undefined) {
    throw new GatewayError(
      "登录成功，但站点没有下发刷新 cookie。常见原因：反向代理吃掉了 Set-Cookie，或站点把 SESSION_COOKIE_SECURE 打开而你在用 http 访问。",
      { code: "no_refresh_cookie" },
    );
  }

  const sessionRecord = data.session ?? {};
  return {
    accessToken: data.access_token,
    accessExpiresAt: Number(data.access_expires_at) > 0
      ? Number(data.access_expires_at) * 1000
      : Date.now() + 14 * 60_000,
    refreshCookie: `${REFRESH_COOKIE}=${refresh.value}`,
    refreshExpiresAt: Number(sessionRecord.expires_at) > 0
      ? Number(sessionRecord.expires_at) * 1000
      : Date.now() + 29 * 24 * 3600_000,
    sid: typeof sessionRecord.sid === "string" ? sessionRecord.sid : undefined,
    user: data.user,
    username: String(data.user?.username ?? fallbackUsername),
    userId: Number(data.user?.id) || undefined,
    email: typeof data.user?.email === "string" && data.user.email !== "" ? data.user.email : undefined,
  };
}

/** Translate the OAuth callback's common upstream refusals into actionable panel copy. */
function translateLinuxDoFailure(error) {
  if (!(error instanceof GatewayError)) return error;
  const message = String(error.message ?? "");
  if (/state parameter is empty or mismatched|state\s*参数为空或不匹配/i.test(message)) {
    return new GatewayError("该 LinuxDo 授权已被官方回调页使用、已过期或不属于本站点。请重新发起授权；在打开授权链接的同一个浏览器标签页按 F12 →「网络 / Network」，在「请求条件 / Request conditions」（旧版为「请求屏蔽 / Request blocking」）中添加 Block 规则 *://anyrouter.top/api/oauth/linuxdo*（必须带 *://）。拦截成功时页面不会进入 dashboard，而是报网络错误或停在 /oauth/linuxdo?...；复制地址栏的完整回调链接粘回插件。若仍直接进入 dashboard，说明规则没有在该标签页生效。", {
      code: "oauth_state_mismatch", status: 400, cause: error,
    });
  }
  if (/access_denied|user denied|denied by user/i.test(message)) {
    return new GatewayError("取消了 LinuxDo 授权。", { code: "oauth_denied", status: 200, cause: error });
  }
  if (/registration.*(disabled|closed)|(disabled|closed).*registration/i.test(message)) {
    return new GatewayError("当前站点关闭了新用户注册，无法用 LinuxDo 自动创建账号。", {
      code: "oauth_registration_disabled", status: 400, cause: error,
    });
  }
  if (/email.*already.*(use|taken)|already.*email/i.test(message)) {
    return new GatewayError("这个 LinuxDo 邮箱已经被本站其他账号占用，请先在站点处理绑定或改用密码登录。", {
      code: "oauth_email_in_use", status: 400, cause: error,
    });
  }
  if (/banned/i.test(message)) {
    return new GatewayError("该账号已被站点封禁。", { code: "oauth_banned", status: 403, cause: error });
  }
  if (/verification|two.?factor|2fa|two.?step/i.test(message)) {
    return new GatewayError("站点要求额外验证，当前插件暂不支持。请保留账号保护，在站点核对可用的登录方式。", {
      code: "verification_required", status: 400, cause: error,
    });
  }
  return error;
}

export class NewApiApi {
  /**
   * @param {{apiBase: () => string, timeoutMs: () => number, fetchImpl?: any, logger?: any}} deps
   */
  constructor(deps) {
    this.deps = deps;
  }

  /** @returns {string} */
  base() {
    const base = String(this.deps.apiBase?.() ?? "").replace(/\/+$/, "");
    if (!base || base === PLACEHOLDER_API_BASE) {
      throw new GatewayError("请先选择站点，不能向示例地址发送请求", { code: "unconfigured" });
    }
    return base;
  }

  /**
   * A password must not travel in the clear. Loopback is exempt: a local gateway is a test rig.
   * @throws {GatewayError} `insecure_transport`
   */
  assertSecurePassword() {
    let parsed;
    try {
      parsed = new URL(this.base());
    } catch {
      return;
    }
    if (parsed.protocol === "https:") return;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return;
    throw new GatewayError(
      "这个地址不是 HTTPS，密码不会以明文发送。把「站点地址」改成 https:// 开头的地址（本机地址除外）。",
      { code: "insecure_transport" },
    );
  }

  /**
   * One unauthenticated JSON call.
   * @param {string} path
   * @param {{method?: string, body?: any, headers?: Record<string,string>, signal?: AbortSignal}} [options]
   */
  async publicCall(path, options = {}) {
    const { payload } = await requestJson(`${this.base()}${path}`, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      timeoutMs: this.deps.timeoutMs(),
      signal: options.signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return payload;
  }

  /**
   * Ask the site to mail a reset link.
   *
   * New API does this over `GET /api/reset_password?email=…`, guarded by a critical rate limit and,
   * on deployments that enable it, Turnstile — which the plugin cannot solve, so a captcha answer
   * has to be translated into "go do this on the site's page".
   * @param {string} email
   * @param {AbortSignal} [signal]
   */
  async forgotPassword(email, signal) {
    this.assertSecurePassword();
    const payload = await this.publicCall(`/api/reset_password?email=${encodeURIComponent(email)}`, { signal });
    return payload ?? {};
  }

  /**
   * Consume the token from that mail.
   *
   * The stock handler takes `{email, token}` and mails a generated password; some builds accept a
   * chosen one as well. Sending `password` is therefore harmless on both and useful on one.
   * @param {{email: string, token: string, password?: string}} input
   * @param {AbortSignal} [signal]
   */
  async resetPassword(input, signal) {
    this.assertSecurePassword();
    const body = { email: input.email, token: input.token };
    if (typeof input.password === "string" && input.password !== "") body.password = input.password;
    const payload = await this.publicCall("/api/user/reset", { method: "POST", body, signal });
    return payload ?? {};
  }

  /**
   * One control-plane call with a bearer token.
   * @param {string} path
   * @param {{method?: string, body?: any, accessToken: string, signal?: AbortSignal, origin?: string}} options
   */
  async control(path, options) {
    const headers = {};
    if (typeof options.accessToken === "string" && options.accessToken !== "") {
      headers.Authorization = `Bearer ${options.accessToken}`;
    }
    // An empty token is only an error when the call needs one; sign-in itself is anonymous.
    if (typeof options.accessToken !== "string" || (options.accessToken === "" && options.allowAnonymous !== true)) {
      throw new GatewayError("登录状态已失效，需要重新登录。", { code: "re_auth_required", status: 401 });
    }
    // The refresh endpoint is guarded by an Origin check; a wrong Origin is a 403 rather than a
    // 401, so every control call that may touch a cookie carries the site's own origin.
    const origin = options.origin ?? this.#origin();
    if (origin !== undefined) headers.Origin = origin;
    const { payload, headers: responseHeaders } = await requestJson(`${this.base()}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      timeoutMs: this.deps.timeoutMs() * (options.upload === true ? 2 : 1),
      signal: options.signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return { payload, headers: responseHeaders };
  }

  #origin() {
    return originOf(this.base());
  }

  /** Site configuration every panel wants: currency, quota factor, registration state. */
  async siteStatus(signal) {
    return unwrap(await this.publicCall("/api/status", { signal })) ?? {};
  }

  /**
   * Ask New API for an OAuth state bound to LinuxDo login. The browser authorizes on
   * connect.linux.do; the site's own `/oauth/linuxdo` callback exchanges the code.
   * @param {AbortSignal} [signal]
   */
  async startLinuxDoOAuth(signal) {
    const status = await this.siteStatus(signal);
    if (status?.linuxdo_oauth !== true) {
      throw new GatewayError("当前站点没有开启 LinuxDo 登录，仍可使用账号密码登录。", {
        code: "linuxdo_disabled", status: 400,
      });
    }
    const clientId = typeof status?.linuxdo_client_id === "string" ? status.linuxdo_client_id.trim() : "";
    if (clientId === "") {
      throw new GatewayError("站点没有公开 LinuxDo 登录的应用标识，请稍后重试或改用密码登录。", {
        code: "linuxdo_misconfigured", status: 400,
      });
    }
    const payload = await this.publicCall("/api/oauth/state", {
      method: "POST",
      body: { provider: "linuxdo", intent: "login" },
      signal,
    });
    const data = unwrap(payload);
    const state = typeof data === "string"
      ? data.trim()
      : (typeof data?.flow_token === "string" ? data.flow_token.trim() : "");
    if (state === "" || state.length > 4096) {
      throw new GatewayError("站点没有返回 LinuxDo 授权状态，请稍后重试。", {
        code: "oauth_start_failed", status: 400,
      });
    }
    const expiresAt = Number(data?.expires_at) > 0 ? Number(data.expires_at) * 1000 : Date.now() + 10 * 60_000;
    const url = new URL(LINUXDO_AUTHORIZE_URL);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("state", state);
    return { authorizeUrl: url.toString(), state, expiresAt };
  }

  /**
   * Complete LinuxDo login after the user copied the site's callback URL containing code+state.
   * The state itself is checked and consumed by the route layer before this request is made.
   * @param {{code: string, state: string}} input
   * @param {AbortSignal} [signal]
   */
  async completeLinuxDoOAuth(input, signal) {
    const code = typeof input?.code === "string" ? input.code.trim() : "";
    const state = typeof input?.state === "string" ? input.state.trim() : "";
    if (code === "" || state === "") {
      throw new GatewayError("LinuxDo 回调链接缺少 code 或 state，请重新发起授权。", {
        code: "oauth_callback_invalid", status: 400,
      });
    }
    let payload;
    let headers;
    try {
      ({ payload, headers } = await this.control(
        `/api/oauth/linuxdo?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { method: "GET", accessToken: "", allowAnonymous: true, signal },
      ));
    } catch (error) {
      throw translateLinuxDoFailure(error);
    }
    const data = unwrap(payload);
    if (data === undefined || data === null) {
      throw new GatewayError("LinuxDo 登录被站点拒绝了，请重新授权或改用密码登录。", {
        code: "login_rejected", status: 200,
      });
    }
    if (data?.require_verification === true) {
      throw new GatewayError(
        "站点要求两步验证或其他安全验证，当前插件暂不支持。请保留账号保护，在站点核对可用的登录方式。",
        { code: "verification_required" },
      );
    }
    return loginResultFrom(data, headers, "");
  }

  /**
   * The model price table. Current New API releases require a signed-in bearer token here.
   *
   * The whole envelope is returned, because `group_ratio` and `usable_group` beside `data` decide
   * what a token is actually billed at, and a panel that shows prices without the ratio lies.
   * @param {{accessToken: string}} session
   * @param {AbortSignal} [signal]
   */
  async pricing(session, signal) {
    if (typeof session?.accessToken !== "string" || session.accessToken === "") {
      throw new GatewayError("查询模型价格需要先登录站点。", { code: "re_auth_required", status: 401 });
    }
    return (await this.control("/api/pricing", { accessToken: session.accessToken, signal })).payload;
  }

  /** Real-traffic model health aggregates; this endpoint does not run inference. */
  async performanceMetrics(session, signal) {
    if (typeof session?.accessToken !== "string" || session.accessToken === "") {
      throw new GatewayError("读取模型性能统计需要先登录站点。", { code: "re_auth_required", status: 401 });
    }
    return (await this.control("/api/perf-metrics/summary", { accessToken: session.accessToken, signal })).payload;
  }

  /** @returns {Promise<{enabled: boolean, kid?: string, publicKey?: string}>} */
  async passwordEncryptionKey(signal) {
    try {
      const data = unwrap(await this.publicCall("/api/user/login/encryption-key", { signal })) ?? {};
      if (data?.enabled === true && typeof data.kid === "string" && typeof data.public_key === "string") {
        return { enabled: true, kid: data.kid, publicKey: data.public_key };
      }
      return { enabled: false };
    } catch {
      // A site without the endpoint simply does not encrypt.
      return { enabled: false };
    }
  }

  /**
   * Sign in.
   * @param {string} username
   * @param {string} password
   * @param {AbortSignal} [signal]
   */
  async login(username, password, signal) {
    this.assertSecurePassword();
    const encryption = await this.passwordEncryptionKey(signal);
    const body = encryption.enabled
      ? {
        username,
        password_encrypted: encryptPassword(password, { kid: encryption.kid, publicKey: encryption.publicKey }),
        encryption_key_id: encryption.kid,
      }
      : { username, password };

    let payload;
    let headers;
    try {
      ({ payload, headers } = await this.control("/api/user/login", {
        method: "POST",
        body,
        accessToken: "",
        allowAnonymous: true,
        signal,
      }));
    } catch (error) {
      // Deployments differ on how they say "wrong password": most answer 200 with `success:false`,
      // some answer 401/403. Passing the raw status through handed the panel `http_401`, which it
      // does not recognise as a credential problem — so the 去重置密码 button never appeared on
      // exactly the failure that needs it. Give it the same code the 200 path uses.
      if (error instanceof GatewayError && (error.status === 401 || error.status === 403)) {
        throw new GatewayError(error.message, { code: "login_rejected", status: 200, steps: error.steps, cause: error });
      }
      throw error;
    }

    const data = unwrap(payload);
    if (data === undefined || data === null) {
      throw new GatewayError("登录被拒绝了。检查用户名和密码；如果账号被封禁，站点会拒绝所有登录。", {
        code: "login_rejected",
        status: 200,
      });
    }
    if (data?.require_verification === true) {
      throw new GatewayError(
        "站点要求两步验证或其他安全验证，当前插件暂不支持。请保留账号保护，在站点核对可用的登录方式。",
        { code: "verification_required" },
      );
    }
    return loginResultFrom(data, headers, username);
  }

  /**
   * Exchange the refresh cookie for a new access token.
   *
   * A separate path from `control` because this is the one call whose credential is the
   * `new_api_refresh` cookie rather than a bearer token, and the site guards it with an Origin
   * check — a wrong Origin answers 403, which is a different fix from a stale token.
   * @param {{refreshCookie: string, sid?: string}} session
   * @param {AbortSignal} [signal]
   */
  async refresh(session, signal) {
    const origin = this.#origin();
    let response;
    try {
      response = await requestJson(`${this.base()}/api/user/auth/refresh`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: session.refreshCookie,
          ...(origin === undefined ? {} : { Origin: origin }),
          ...(session.sid === undefined ? {} : { "X-Auth-Session": session.sid }),
        },
        body: {},
        timeoutMs: this.deps.timeoutMs(),
        signal,
        fetchImpl: this.deps.fetchImpl,
      });
    } catch (error) {
      // 403 is the Origin fence, 401 means the cookie is dead. Both arrive as thrown errors from
      // the envelope reader, and both need their own sentence; anything else is a real failure.
      if (error instanceof GatewayError && error.status === 403) {
        throw new GatewayError(
          "站点拒绝了刷新请求（Origin 校验失败）。把插件里的站点地址改成站点对外公开的地址，别用内网 IP 或反代域名。",
          { code: "refresh_origin_rejected", status: 403, cause: error },
        );
      }
      if (error instanceof GatewayError && error.status === 401) {
        throw new GatewayError(
          "登录已过期（刷新 cookie 失效或被站点撤销）。请打开 设置 → anyroutivity 重新登录。",
          { code: "re_auth_required", status: 401, cause: error },
        );
      }
      throw error;
    }

    const { payload, headers } = response;
    const data = unwrap(payload);
    if (typeof data?.access_token !== "string" || data.access_token === "") {
      throw new GatewayError(
        "登录已过期（刷新 cookie 失效或被站点撤销）。请打开 设置 → anyroutivity 重新登录。",
        { code: "re_auth_required", status: 401 },
      );
    }
    const rotated = findSetCookie(headers, REFRESH_COOKIE);
    const record = data.session ?? {};
    return {
      accessToken: data.access_token,
      accessExpiresAt: Number(data.access_expires_at) > 0
        ? Number(data.access_expires_at) * 1000
        : Date.now() + 14 * 60_000,
      refreshCookie: rotated === undefined ? session.refreshCookie : `${REFRESH_COOKIE}=${rotated.value}`,
      refreshExpiresAt: Number(record.expires_at) > 0
        ? Number(record.expires_at) * 1000
        : sessionRefreshExpiry(session),
      sid: typeof record.sid === "string" ? record.sid : session.sid,
      // Absent fields are omitted rather than written as `undefined`: a refresh that does not echo
      // the user must not erase the stored one.
      ...(data.user === undefined ? {} : { user: data.user }),
      username: String(data.user?.username ?? session.username ?? ""),
      userId: Number(data.user?.id) || session.userId,
      ...(typeof data.user?.email === "string" && data.user.email !== ""
        ? { email: data.user.email }
        : (session.email === undefined ? {} : { email: session.email })),
    };
  }

  /** Revoke this login session (best effort: a stale token still logs out locally). */
  async logout(session, signal) {
    await requestJson(`${this.base()}/api/user/auth/logout`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.accessToken}`,
        Cookie: session.refreshCookie,
        ...(session.sid === undefined ? {} : { "X-Auth-Session": session.sid }),
        ...(this.#origin() === undefined ? {} : { Origin: this.#origin() }),
      },
      body: {},
      timeoutMs: Math.min(10_000, this.deps.timeoutMs()),
      signal,
      fetchImpl: this.deps.fetchImpl,
    });
  }

  /** The account's own record: quota, used quota, request count. */
  async profile(session, signal) {
    const { payload } = await this.control("/api/user/self", { accessToken: session.accessToken, signal });
    return unwrap(payload);
  }

  /** Whether this account can check in today, plus the site's reward range and recent records. */
  async checkinStatus(session, signal, month) {
    const path = month ? `/api/user/checkin?month=${encodeURIComponent(month)}` : "/api/user/checkin";
    const { payload } = await this.control(path, { accessToken: session.accessToken, signal });
    return unwrap(payload) ?? {};
  }

  /** Perform today's check-in; the caller must only send this when the status says it is pending. */
  async checkin(session, signal) {
    const { payload } = await this.control("/api/user/checkin", {
      method: "POST", accessToken: session.accessToken, signal,
    });
    return unwrap(payload) ?? {};
  }

  /** Groups this account may mint tokens in, with their billing ratio. */
  async groups(session, signal) {
    const { payload } = await this.control("/api/user/self/groups", { accessToken: session.accessToken, signal });
    return unwrap(payload) ?? {};
  }

  /** Models the account itself may call, as ids. Cheaper than `/v1/models` and needs no key. */
  async userModels(session, signal) {
    const { payload } = await this.control("/api/user/models", { accessToken: session.accessToken, signal });
    const data = unwrap(payload);
    return Array.isArray(data) ? data.map(String) : [];
  }

  /** Tokens belonging to this account. **Keys come back masked** on v1.0.0. */
  async listKeys(session, signal) {
    // New API pages start at one. Ignoring total meant users with many
    // tokens could get a new dsh token on every sign-in.
    const items = [];
    const seen = new Set();
    for (let page = 1; ; page++) {
      const { payload } = await this.control(`/api/token/?p=${page}&page_size=100&size=100`, {
        accessToken: session.accessToken, signal,
      });
      const data = unwrap(payload);
      const rows = Array.isArray(data) ? data : data?.items ?? (data?.total === 0 ? [] : undefined);
      const pending = rows?.filter?.((row) => Number.isSafeInteger(Number(row?.id)) && Number(row.id) > 0 && !seen.has(Number(row.id)));
      if (!Array.isArray(pending) || pending.length !== rows.length || (Number(data.total) > items.length && pending.length === 0)) {
        throw new GatewayError("令牌列表不完整，未创建新令牌，请稍后重试", { code: "keys_unreadable" });
      }
      for (const row of pending) seen.add(Number(row.id));
      items.push(...pending);
      if (data.total == null || items.length >= Number(data.total)) break;
      if (page >= 25 || !Number.isSafeInteger(Number(data.total))) {
        throw new GatewayError("令牌列表过长或异常，请在站点核对令牌", { code: "keys_unreadable" });
      }
    }
    return items
      .filter((entry) => entry !== null && typeof entry === "object")
      .map((entry) => ({
      id: Number(entry.id),
      name: String(entry.name ?? ""),
      maskedKey: typeof entry.key === "string" ? entry.key : "",
      status: entry.status,
      groupId: entry.group ?? "",
      unlimited: entry.unlimited_quota === true,
      remainQuota: Number(entry.remain_quota) || 0,
      usedQuota: Number(entry.used_quota) || 0,
      modelLimitsEnabled: entry.model_limits_enabled === true,
      modelLimits: typeof entry.model_limits === "string" ? entry.model_limits : "",
      allowIps: typeof entry.allow_ips === "string" ? entry.allow_ips : "",
      crossedAt: Number(entry.accessed_time) || 0,
      createdAt: Number(entry.created_time) || 0,
    }))
      .filter((entry) => Number.isSafeInteger(entry.id) && entry.id > 0);
  }

  /**
   * The plaintext of one token.
   *
   * v1.0.0-rc.52 masks every listed key and exposes the plaintext only here, behind a
   * rate-limited POST. Reading the list and assuming `entry.key` was the token is exactly how
   * provisioning once stored `7XlB**********kg8B` and then failed every chat with 401.
   * @param {any} session @param {number} id
   */
  async revealKey(session, id, signal) {
    assertTokenId(id);
    const { payload } = await this.control(`/api/token/${id}/key`, {
      method: "POST",
      body: {},
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload);
    const key = typeof data?.key === "string" ? data.key : "";
    if (key === "" || isMaskedKey(key)) {
      throw new GatewayError("站点没有返回可用的令牌明文，请到站点后台复制后手动粘贴。", { code: "key_not_returned" });
    }
    return key.startsWith("sk-") ? key : `sk-${key}`;
  }

  /**
   * Create a token, then read its plaintext back.
   *
   * `unlimited_quota` is on by default: the account quota is what limits spending, and a
   * token-level cap silently cuts a user off mid-month.
   */
  async createKey(session, { name, groupId, modelLimits } = {}, signal) {
    const knownIds = new Set((await this.listKeys(session, signal)).map((entry) => entry.id));
    const body = {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: Array.isArray(modelLimits) && modelLimits.length > 0,
      model_limits: Array.isArray(modelLimits) && modelLimits.length > 0 ? modelLimits.join(",") : "",
      allow_user_quota_query: true,
    };
    if (groupId !== undefined && groupId !== null && groupId !== "") body.group = String(groupId);

    const { payload } = await this.control("/api/token/", {
      method: "POST",
      body,
      accessToken: session.accessToken,
      signal,
    }).catch((error) => {
      // `readEnvelope` rejects `{success:false}` before this point, so the create failure arrives
      // as a thrown `rejected`; re-labelling it here keeps the code the panel switches on.
      throw error instanceof GatewayError && error.code === "rejected"
        ? new GatewayError(`创建令牌失败：${error.message}`, { code: "key_create_failed", cause: error })
        : error;
    });
    void payload;

    // The create endpoint answers `{success:true}` and nothing else, so the id has to be found in
    // the list. Two rules keep that lookup from grabbing the wrong token:
    //
    // - only an id that did not exist before this call counts, and
    // - among those, only one with the name just created (highest id wins; names are not unique).
    //
    // There is deliberately no `?? listed[0]` fallback: adopting an unrelated token and recording
    // its id as "managed" is what let 删除插件建的令牌 destroy a token the user made by hand.
    const after = await this.listKeys(session, signal);
    const candidates = after
      .filter((entry) => !knownIds.has(entry.id))
      .filter((entry) => name === undefined || entry.name === name);
    const created = candidates.sort((left, right) => right.id - left.id)[0];
    if (created === undefined) {
      throw new GatewayError(
        "令牌创建命令发出去了，但在列表里找不到它。刷新一下面板；如果站点上多了同名令牌，删掉多余的再试。",
        { code: "key_not_listed" },
      );
    }
    const key = await this.revealKey(session, created.id, signal);
    return { id: created.id, name: created.name || name, key, groupId: created.groupId };
  }

  /** @param {any} session @param {number} id */
  async deleteKey(session, id, signal) {
    assertTokenId(id);
    await this.control(`/api/token/${id}`, { method: "DELETE", accessToken: session.accessToken, signal });
  }

  /** Recharge-option catalogue and whether redemption is on. */
  async topupInfo(session, signal) {
    const { payload } = await this.control("/api/user/topup/info", { accessToken: session.accessToken, signal });
    return unwrap(payload) ?? {};
  }

  /** Redeem a code. The gateway answers `success:false` for a wrong or spent code. */
  async redeem(session, code, signal) {
    let payload;
    try {
      ({ payload } = await this.control("/api/user/topup", {
        method: "POST",
        body: { key: code },
        accessToken: session.accessToken,
        signal,
      }));
    } catch (error) {
      throw error instanceof GatewayError && error.code === "rejected"
        ? new GatewayError(error.message, { code: "redeem_failed", cause: error })
        : error;
    }
    const raw = unwrap(payload);
    // `Number(null)` and `Number("")` are both 0, and reporting "+0 额度" after a successful redeem
    // would be a lie; an absent number is the honest answer.
    const added = raw === null || raw === "" || typeof raw === "boolean" ? undefined : Number(raw);
    return { added: Number.isFinite(added) ? added : undefined };
  }

  /** The account's own request log, newest first. */
  async logs(session, { page = 0, pageSize = 20, type, startAt, endAt } = {}, signal) {
    const params = new URLSearchParams({ p: String(page), page_size: String(pageSize) });
    if (Number.isFinite(type)) params.set("type", String(Math.trunc(type)));
    if (Number.isFinite(startAt)) params.set("start_timestamp", String(Math.trunc(startAt)));
    if (Number.isFinite(endAt)) params.set("end_timestamp", String(Math.trunc(endAt)));
    const { payload } = await this.control(`/api/log/self?${params.toString()}`, {
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload);
    const rows = Array.isArray(data) ? data : data?.items;
    const total = ledgerNumber(data?.total);
    if (!Array.isArray(rows) || (!rows.length && page === 0 && total > 0)) throw unreadableUsage();
    const items = rows.map((row) => {
      const created_at = ledgerTime(row?.created_at);
      return {
        id: ledgerNumber(row.id),
        created_at,
        type: ledgerNumber(row.type),
        model_name: typeof row.model_name === "string" ? row.model_name.slice(0, 256) : undefined,
        quota: ledgerNumber(row.quota),
        prompt_tokens: ledgerNumber(row.prompt_tokens),
        completion_tokens: ledgerNumber(row.completion_tokens),
        is_stream: typeof row.is_stream === "boolean" ? row.is_stream : undefined,
        content: typeof row.content === "string" && /error|失败/i.test(row.content) ? "error" : "",
      };
    });
    return {
      page: ledgerNumber(data.page) || 1,
      pageSize: ledgerNumber(data.page_size) || pageSize,
      total: Math.max(total ?? 0, items.length),
      items,
    };
  }

  /** Daily quota consumption, for the usage strip. */
  async quotaDates(session, { days = 14 } = {}, signal) {
    const span = Number.isFinite(days) ? Math.min(365, Math.max(1, Math.trunc(days))) : 14;
    const end = Math.floor(Date.now() / 1000);
    const start = end - span * 86400;
    const params = new URLSearchParams({ start_timestamp: String(start), end_timestamp: String(end) });
    const { payload } = await this.control(`/api/data/self?${params.toString()}`, {
      accessToken: session.accessToken,
      signal,
    });
    const data = unwrap(payload);
    if (!Array.isArray(data)) throw unreadableUsage();
    return data.map((row) => {
      const quota = ledgerNumber(row?.quota ?? row?.used_quota);
      if (quota === undefined) throw unreadableUsage();
      const created_at = ledgerTime(row.created_at ?? row.day ?? row.date ?? row.timestamp);
      return { created_at, quota };
    });
  }

  /** The account's invitation code, for the panel's "邀请" line. */
  async affCode(session, signal) {
    try {
      const { payload } = await this.control("/api/user/aff", { accessToken: session.accessToken, signal });
      const data = unwrap(payload);
      return typeof data === "string" && data !== "" ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /** `/v1/models` — plain OpenAI, and the API key is the credential here. */
  async gatewayModels(apiKey, signal, baseUrl) {
    const root = baseUrl ? String(baseUrl).replace(/\/+$/, "") : this.base();
    const { payload } = await requestJson(`${root}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs: this.deps.timeoutMs(),
      signal,
      fetchImpl: this.deps.fetchImpl,
    });
    return payload;
  }
}

/**
 * Refuse a token id that cannot be a real one before it is interpolated into a URL path.
 * @param {unknown} id
 */
function assertTokenId(id) {
  if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) {
    throw new GatewayError("令牌 id 不合法。", { code: "invalid_token_id" });
  }
}

/** @param {{refreshExpiresAt?: number}} session */
function sessionRefreshExpiry(session) {
  return Number(session.refreshExpiresAt) > 0 ? Number(session.refreshExpiresAt) : Date.now() + 29 * 24 * 3600_000;
}
