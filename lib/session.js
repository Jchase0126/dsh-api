/**
 * Durable login session and API key, stored in the host's credential store.
 *
 * The interesting part is not persistence, it is time: New API's control plane takes a **15-minute**
 * access token with a 30-day refresh cookie beside it. A plugin that stores the token and forgets
 * about it works for a quarter of an hour and then reports "未登录" forever, which is exactly what
 * a naive port does. `control()` here refreshes ahead of expiry and retries once on 401, so every
 * caller above this layer can treat the session as always valid.
 *
 * The session is stored as an opaque `grant` payload; only the gateway module interprets it.
 * @module dsh-api/session
 */
import { createHash } from "node:crypto";
import { ACCESS_TOKEN_LEAD_MS } from "./constants.js";
import { pickToken, assertUsableKey } from "./provision.js";
import { GatewayError } from "./util.js";

/**
 * A credential key must be exactly `<scope>/<id>`, each segment matching `/^[a-z][a-z0-9-]*$/`.
 * A second slash makes the host refuse the whole document at boot, so the profile goes inside
 * the scope half rather than adding a segment.
 * @param {string} scope @param {string} id @param {string} [profile]
 */
function recordKey(scope, id, profile) {
  const raw = String(profile ?? "");
  const safe = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw) || !raw
    ? raw
    : `p--${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
  return `${safe === "" ? scope : `${scope}-${safe}`}/${id}`;
}

/**
 * One sentence for one situation. It said "已过期" in three places and "已失效" in two, with the next
 * step present in only one of them, so the same state read like distinct problems.
 */
const RE_AUTH_MESSAGE = "登录已过期，重新登录一次即可（设置 → anyroutivity）。";

export class SessionStore {
  /**
   * @param {object} deps
   * @param {() => any} deps.credentials
   * @param {() => string} deps.apiKeyEnv
   * @param {() => string} [deps.keyGroup]
   * @param {() => string} [deps.profile]
   * @param {any} deps.api the gateway client, for refresh and key adoption
   * @param {() => string} [deps.keyName]
   * @param {any} [deps.logger]
   * @param {string} deps.scope credential scope, e.g. `llm-dshapi`
   * @param {string} deps.id credential id, e.g. `session`
   */
  constructor(deps) {
    this.deps = deps;
    this.blocked = false;
    this.signingOut = false;
    this.writes = Promise.resolve();
    this.cached = undefined;
    this.adopting = undefined;
    this.refreshing = undefined;
    /**
     * Which token the last successful `#adopt()` used: `{ id, name }`. The panel reports it when a
     * rebuild happens (e.g. after the plugin's own token was deleted) so the switch is visible
     * rather than silent.
     * @type {{ id: number | undefined, name: string } | undefined}
     */
    this.lastAdoption = undefined;
    /**
     * Bumped by `clear()`. Anything that was awaiting the network when the user logged out compares
     * against it before writing state back, so a slow refresh cannot resurrect a signed-out
     * session or re-store the key that logout just deleted.
     */
    this.epoch = 0;
  }

  /** @returns {Promise<any | undefined>} */
  async read() {
    await this.deps.ready?.();
    if (this.signingOut) return undefined;
    const base = this.deps.apiBase?.();
    if (this.cached !== undefined) {
      this.blocked = !!base && this.cached.siteBase !== base;
      return this.blocked ? undefined : this.cached;
    }
    const credentials = this.deps.credentials();
    if (!credentials) return undefined;
    const epoch = this.epoch;
    const profile = this.deps.profile?.();
    const key = recordKey(this.deps.scope, this.deps.id, profile);
    const record = await credentials.readRecord(key);
    let payload = record?.kind === "grant" ? record.payload : undefined;
    // A pre-profile grant may be migrated by exactly one profile. Modification is
    // atomic in the host. Never borrow a grant if the claim cannot be persisted.
    if (!payload && profile && this.deps.allowLegacy?.() !== false) {
      try {
        const legacy = recordKey(this.deps.scope, this.deps.id);
        const candidate = await credentials.readRecord(legacy);
        if (candidate?.kind === "grant" && candidate.payload && !candidate.payload.owner &&
            (!candidate.payload.siteBase || candidate.payload.siteBase === base)) {
          // Do not consume a one-time legacy claim for an unrelated site.
          if (base && !candidate.payload.siteBase && this.deps.acceptLegacySite &&
              !(await this.deps.acceptLegacySite(base))) {
            if (epoch === this.epoch) this.blocked = true;
            return undefined;
          }
          if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
          const claimed = await credentials.modifyRecord(legacy, async (current) => {
            if (current?.kind !== "grant" || current.payload?.owner ||
                (current.payload?.siteBase && current.payload.siteBase !== base)) return current;
            return { kind: "grant", payload: { ...current.payload, owner: profile } };
          });
          if (claimed?.payload?.owner === profile && epoch === this.epoch) {
            const saved = await credentials.modifyRecord(key, async (current) => current ?? claimed);
            payload = saved?.payload;
          }
        }
      } catch {
        if (epoch === this.epoch) this.blocked = true;
        return undefined;
      }
    }
    if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
    if (!payload || typeof payload !== "object") return undefined;
    if (base && !payload.siteBase) {
      // A legacy custom relay must match its on-disk catalogue before its
      // credentials can be reused. No network requests are used for this check.
      if (this.deps.acceptLegacySite && !(await this.deps.acceptLegacySite(base))) {
        if (epoch === this.epoch) this.blocked = true;
        return undefined;
      }
      if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
      payload = { ...payload, siteBase: base };
      await this.#queue(async () => {
        if (epoch === this.epoch) await credentials.modifyRecord(key, async (current) =>
          current?.payload?.accessToken === payload.accessToken ? { kind: "grant", payload } : current);
      });
    }
    if (epoch !== this.epoch) return undefined;
    this.cached = payload;
    this.blocked = Boolean(base && base !== payload.siteBase);
    return this.blocked ? undefined : this.cached;
  }

  // Keep delayed credential writes ordered with logout even when the host's
  // secret store is asynchronous. Never queue a network operation here.
  #queue(operation) {
    const pending = this.writes.then(operation);
    this.writes = pending.catch(() => {});
    return pending;
  }

  #jsonSafe(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /** @param {any} session */
  async write(session) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new GatewayError("当前运行环境没有凭据服务，无法保存登录状态", { code: "no_credentials_service" });
    }
    const epoch = this.epoch;
    const next = {
      ...session,
      siteBase: this.deps.apiBase?.(),
      // A session without an expiry is treated as already old, so the next call refreshes it
      // rather than trusting a token whose lifetime is unknown.
      accessExpiresAt: Number(session.accessExpiresAt) || 0,
      refreshExpiresAt: Number(session.refreshExpiresAt) || 0,
    };
    for (const key of Object.keys(next)) {
      if (next[key] === undefined) delete next[key];
    }
    const payload = this.#jsonSafe(next);
    await this.#queue(async () => {
      if (epoch !== this.epoch) return;
      await this.#credentialCall(() => credentials.modifyRecord(this.#key(), async () => ({ kind: "grant", payload })));
      if (epoch === this.epoch) {
        this.cached = payload;
        this.blocked = false;
        this.signingOut = false;
      }
    });
  }

  /** Patch a few fields of the stored session without replacing the rest. */
  async patch(fields) {
    const epoch = this.epoch;
    const current = await this.read();
    if (epoch !== this.epoch || current === undefined) return undefined;
    const next = { ...current, ...fields };
    await this.write(next);
    return next;
  }

  async clear() {
    // Make a slow or failed credential deletion fail closed immediately.
    // Another panel request must not read the old grant while it is on disk.
    const epoch = ++this.epoch;
    this.signingOut = true;
    this.removingKey = false;
    this.cached = undefined;
    this.adopting = undefined;
    this.refreshing = undefined;
    const credentials = this.deps.credentials();
    if (credentials === undefined) return;
    this.blocked = false;
    this.lastAdoption = undefined;
    await this.#queue(async () => {
      await credentials.deleteRecord(this.#key());
      const profile = this.deps.profile?.();
      if (profile) {
        const legacyKey = recordKey(this.deps.scope, this.deps.id);
        const legacy = await credentials.readRecord(legacyKey);
        if (legacy?.payload?.owner === profile) await credentials.deleteRecord(legacyKey);
      }
      await credentials.unset(this.deps.apiKeyEnv());
      if (epoch === this.epoch) {
        this.cached = undefined;
        this.signingOut = false;
      }
    });
  }

  /**
   * Make every read, refresh and in-flight write from before this point stale without touching the
   * stored credentials. Account switching uses this on both the old and the newly active store: the
   * next caller reloads from the credential service, while an old stream cannot write its result
   * into the new account's storage.
   */
  invalidate() {
    this.epoch++;
    this.cached = undefined;
    this.blocked = false;
    this.signingOut = false;
    this.adopting = undefined;
    this.refreshing = undefined;
    this.removingKey = false;
  }

  /**
   * Forget the API key but keep the login.
   *
   * Used when the plugin deletes the token it created: leaving the deleted `sk-…` in the credential
   * store means the panel still reports `hasKey: true` and every message fails 401 against a token
   * that no longer exists.
   */
  async clearApiKey() {
    const credentials = this.deps.credentials();
    this.adopting = undefined;
    if (credentials === undefined) return;
    const epoch = ++this.epoch;
    this.refreshing = undefined;
    this.lastAdoption = undefined;
    this.removingKey = true;
    await this.#queue(() => credentials.unset(this.deps.apiKeyEnv()));
    if (epoch === this.epoch) this.removingKey = false;
  }

  #key() {
    return recordKey(this.deps.scope, this.deps.id, this.deps.profile?.());
  }

  /**
   * A session whose access token is valid for at least `ACCESS_TOKEN_LEAD_MS` longer.
   *
   * Serialised: a panel that fires five calls on load must not start five refresh requests, and
   * the gateway rotates the refresh cookie on every one — five parallel refreshes means four of
   * them store a cookie that has already been superseded.
   * @param {AbortSignal} [signal]
   * @returns {Promise<any | undefined>}
   */
  async usable(signal) {
    const session = await this.read();
    if (session === undefined) return undefined;
    // An empty token means a previous refresh failed and marked the session dead. Sending it would
    // earn a 401 that then triggers another refresh attempt on the same dead cookie.
    if (typeof session.accessToken !== "string" || session.accessToken === "") {
      throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401 });
    }

    const fresh = Number(session.accessExpiresAt) - Date.now() > ACCESS_TOKEN_LEAD_MS;
    if (fresh) return session;
    if (typeof session.refreshCookie !== "string" || session.refreshCookie === "") {
      // A session with no refresh cookie cannot be renewed; report it as requiring sign-in
      // instead of sending a token that is about to expire.
      if (Number(session.accessExpiresAt) > Date.now()) return session;
      throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401 });
    }
    return this.#renewOnce(session, signal);
  }

  /**
   * Run one credential-store call, translating the failures users actually hit.
   *
   * The host's credential service answers with English technical sentences — most often a DSH_HOME
   * whose permissions are too wide (`… is readable beyond its owner (mode 777)`), which happens after
   * copying a home directory or running as another user. Passing that through leaves the user with an
   * English sentence and no idea that one `chmod 600` fixes it.
   * @template T
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  async #credentialCall(run) {
    try {
      return await run();
    } catch (error) {
      const said = String(error instanceof Error ? error.message : error);
      if (/readable beyond its owner|ownership|EACCES|permission denied/i.test(said)) {
        throw new GatewayError(
          `DSH 的凭据文件权限不对，插件存不了登录状态。在运行 DSH 的那台机器上执行 chmod 600 修一下：${said}`,
          { code: "credentials_permission", cause: error },
        );
      }
      throw new GatewayError(`凭据服务出错了，登录状态没能保存：${said}`, {
        code: "credentials_failed",
        cause: error,
      });
    }
  }

  /** @param {any} session @param {AbortSignal} [signal] */
  #renewOnce(session, signal) {
    if (this.refreshing === undefined) {
      const pending = this.#refresh(session, signal).finally(() => {
        if (this.refreshing === pending) this.refreshing = undefined;
      });
      this.refreshing = pending;
    }
    return this.refreshing;
  }

  async #refresh(session, signal) {
    const epoch = this.epoch;
    const base = this.deps.apiBase?.();
    try {
      const renewed = await this.deps.api.refresh(session, signal);
      const merged = { ...session, ...renewed };
      // Signed out while the request was in flight: discard the answer rather than write it back.
      if (epoch !== this.epoch || base !== this.deps.apiBase?.()) {
        throw new GatewayError("已退出登录。", { code: "re_auth_required", status: 401 });
      }
      await this.write(merged);
      if (epoch !== this.epoch || base !== this.deps.apiBase?.()) {
        throw new GatewayError("已退出登录。", { code: "re_auth_required", status: 401 });
      }
      this.deps.onRefresh?.(merged);
      this.deps.logger?.info?.("[dshapi] 访问令牌已续期");
      return merged;
    } catch (error) {
      if (error instanceof GatewayError && error.code === "re_auth_required") {
        // The refresh cookie is dead. Keep the record so the panel can say "登录已过期" instead of
        // showing the sign-in form as if nothing had ever happened, and let the user decide.
        if (epoch === this.epoch && base === this.deps.apiBase?.()) {
          this.cached = { ...session, accessToken: "", accessExpiresAt: 0 };
          await this.write(this.cached).catch(() => {});
        }
        throw new GatewayError(
          RE_AUTH_MESSAGE,
          { code: "re_auth_required", status: 401, cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * One control-plane call, with the bearer token and one retry after a refresh.
   *
   * The retry is unconditional on `401` and happens at most once: a second 401 means the freshly
   * minted token is also refused, which is a permission problem, not an expiry problem.
   * @param {(session: any, signal?: AbortSignal) => Promise<any>} run
   * @param {AbortSignal} [signal]
   */
  async control(run, signal, { replay = true } = {}) {
    const epoch = this.epoch;
    const base = this.deps.apiBase?.();
    const session = await this.usable(signal);
    if (session === undefined || epoch !== this.epoch || base !== this.deps.apiBase?.()) {
      throw new GatewayError("还没有登录 anyroutivity。打开 设置 → anyroutivity，使用站点账号密码登录。", {
        code: "not_logged_in",
      });
    }
    try {
      return await run(session, signal);
    } catch (error) {
      const unauthorized = error instanceof GatewayError
        && (error.status === 401 || error.code === "AUTH_UNAUTHORIZED");
      if (!replay || !unauthorized || epoch !== this.epoch || base !== this.deps.apiBase?.()) throw error;
      if (typeof session.refreshCookie !== "string" || session.refreshCookie === "") {
        throw new GatewayError(RE_AUTH_MESSAGE, { code: "re_auth_required", status: 401, cause: error });
      }

      // Join the in-flight refresh rather than starting a second one. The gateway rotates the
      // refresh cookie on every call, so two parallel refreshes mean one of them stores a cookie
      // that has already been superseded — which reads as "the session died for no reason".
      if (this.refreshing === undefined) {
        const current = await this.read();
        // Somebody else already renewed while this call was failing; use their token.
        if (epoch !== this.epoch || !current || base !== this.deps.apiBase?.()) throw error;
        if (typeof current.accessToken === "string"
          && current.accessToken !== ""
          && current.accessToken !== session.accessToken) {
          return run(current, signal);
        }
      }
      const renewed = await this.#renewOnce(session, signal);
      if (epoch !== this.epoch || base !== this.deps.apiBase?.()) throw error;
      return run(renewed, signal);
    }
  }

  /**
   * The API key for this profile, adopting one when the profile has none.
   *
   * Resolve the profile reference first, then a token of the configured name and group
   * listed by this account. Never probe a shared reference to guess who owns it.
   * @returns {Promise<string | undefined>}
   */
  async apiKey() {
    const epoch = this.epoch;
    if (this.deps.apiBase) await this.read();
    const base = this.deps.apiBase?.();
    if (this.removingKey || this.signingOut || this.blocked || epoch !== this.epoch || this.deps.unconfigured?.()) return undefined;
    const current = await this.#readRef(this.deps.apiKeyEnv());
    if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
    if (current !== undefined) return current;
    if (this.deps.adopt?.() === false) return undefined;
    if (this.adopting === undefined) {
      const pending = this.#adopt().catch(() => undefined).finally(() => {
        if (this.adopting === pending) this.adopting = undefined;
      });
      this.adopting = pending;
    }
    const adopted = await this.adopting;
    return epoch === this.epoch && base === this.deps.apiBase?.() ? adopted : undefined;
  }

  /** Which token the last adoption used, if any. @returns {{ id: number | undefined, name: string } | undefined} */
  adoption() {
    return this.lastAdoption;
  }

  /** The key, or an error that says which of the two situations this is. */
  async requireApiKey() {
    const key = await this.apiKey();
    if (key !== undefined) return key;
    const session = await this.read();
    if (session === undefined) {
      throw new GatewayError("还没有登录 anyroutivity。打开 设置 → anyroutivity，使用站点账号密码登录。", {
        code: "not_logged_in",
      });
    }
    throw new GatewayError("已登录，当前配置缺少 API 密钥。打开 设置 → anyroutivity，点「创建令牌」生成。", {
      code: "no_api_key",
    });
  }

  /** @param {string} ref */
  async #readRef(ref) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) return undefined;
    const resolved = await credentials.resolve(ref);
    const value = typeof resolved?.value === "string" ? resolved.value : undefined;
    return value === undefined || value === "" ? undefined : value;
  }

  /**
   * Take over a token this account already has.
   *
   * The plaintext has to come from the reveal endpoint, because the list is masked; a token that
   * cannot be revealed is skipped rather than stored as `7XlB**********kg8B`.
   */
  async #adopt() {
    const epoch = this.epoch;
    const base = this.deps.apiBase?.();
    // A catalog returning HTTP 200 only proves a key works, not who pays.
    // Reveal solely a matching token listed by this authenticated account.
    const keys = await this.control((session, signal) => this.deps.api.listKeys(session, signal));
    const candidate = pickToken({ keys, name: this.deps.keyName?.(), group: this.deps.keyGroup?.() });
    if (!candidate || epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
    const key = await this.control((session, signal) => this.deps.api.revealKey(session, candidate.id, signal));
    if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
    assertUsableKey(key);
    await this.setApiKey(key, candidate.groupId ?? "");
    if (epoch !== this.epoch || base !== this.deps.apiBase?.()) return undefined;
    this.lastAdoption = { id: candidate.id, name: String(candidate.name ?? candidate.id) };
    return key;
  }

  /** @param {string} value */
  async setApiKey(value, groupId) {
    const credentials = this.deps.credentials();
    if (credentials === undefined) {
      throw new GatewayError("当前运行环境没有凭据服务，无法保存 API Key", { code: "no_credentials_service" });
    }
    const epoch = this.epoch;
    await this.#queue(() => epoch === this.epoch
      ? this.#credentialCall(() => credentials.set(this.deps.apiKeyEnv(), value)) : undefined);
    if (groupId != null && this.cached && epoch === this.epoch && this.cached.tokenGroup !== String(groupId)) {
      await this.patch({ tokenGroup: String(groupId) });
    }
  }
}
