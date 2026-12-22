import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, extname } from "node:path";
import { GatewayError, writeFileAtomic } from "./util.js";

export const DEFAULT_ACCOUNT_ID = "default";
export const ACCOUNTS_FILE_VERSION = 1;

const MAX_ACCOUNTS = 50;
const ACCOUNT_ID = /^(?:default|a-[a-f0-9]{8,16})$/;

export function makeAccountId() {
  return `a-${randomBytes(6).toString("hex")}`;
}

function asText(value, max = 240) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text.slice(0, max) : null;
}

function asNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asTime(value) {
  const number = asNumber(value);
  return number === null ? null : number;
}

function asBoolean(value) {
  return typeof value === "boolean" ? value : null;
}

function pickBoolean(record, previous, key) {
  if (Object.prototype.hasOwnProperty.call(record, key)) return asBoolean(record[key]);
  return asBoolean(previous[key]);
}

function pickValue(record, previous, key, read) {
  if (Object.prototype.hasOwnProperty.call(record, key)) return read(record[key]);
  return read(previous[key]);
}

/**
 * The session store uses POSIX-style credential ids (`<scope>/<id>`). Keep the per-account
 * ids in the same alphabet and derive the credential reference from the configured base ref.
 */
export function accountSessionId(accountId, baseId = "session") {
  return accountId === DEFAULT_ACCOUNT_ID ? baseId : `${baseId}-${accountId}`;
}

export function accountApiKeyRef(baseRef, accountId) {
  if (accountId === DEFAULT_ACCOUNT_ID) return baseRef;
  const suffix = String(accountId).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return `${baseRef}_ACC_${suffix}`;
}

export function accountPanelPath(basePath, accountId) {
  if (accountId === DEFAULT_ACCOUNT_ID) return basePath;
  const extension = extname(basePath);
  const stem = extension ? basePath.slice(0, -extension.length) : basePath;
  return `${stem}--${accountId}${extension || ".json"}`;
}

function sanitizeMeta(input, id, previous = {}) {
  const record = input && typeof input === "object" ? input : {};
  // Only non-secret display/usage fields are persisted here. Access tokens, cookies and keys
  // remain exclusively in the credential service.
  return {
    id,
    username: asText(record.username) ?? asText(previous.username),
    email: asText(record.email) ?? asText(previous.email),
    userId: asNumber(record.userId) ?? previous.userId ?? null,
    createdAt: asTime(previous.createdAt) ?? Date.now(),
    lastUsedAt: asTime(record.lastUsedAt) ?? Date.now(),
    quota: asNumber(record.quota) ?? asNumber(previous.quota),
    usedQuota: asNumber(record.usedQuota) ?? asNumber(previous.usedQuota),
    requestCount: asNumber(record.requestCount) ?? asNumber(previous.requestCount),
    group: asText(record.group) ?? asText(previous.group),
    lastSyncAt: asTime(record.lastSyncAt) ?? asTime(previous.lastSyncAt),
    lastSyncError: Object.prototype.hasOwnProperty.call(record, "lastSyncError")
      ? asText(record.lastSyncError, 500)
      : asText(previous.lastSyncError, 500),
    checkinEnabled: pickBoolean(record, previous, "checkinEnabled"),
    checkinToday: pickBoolean(record, previous, "checkinToday"),
    checkinDate: pickValue(record, previous, "checkinDate", (value) => asText(value, 32)),
    checkinQuota: pickValue(record, previous, "checkinQuota", asNumber),
    checkinCount: pickValue(record, previous, "checkinCount", asNumber),
    checkinAt: pickValue(record, previous, "checkinAt", asTime),
    checkinError: pickValue(record, previous, "checkinError", (value) => asText(value, 300)),
  };
}

function normalizedMeta(raw) {
  if (!raw || typeof raw !== "object" || !ACCOUNT_ID.test(String(raw.id || ""))) return undefined;
  return sanitizeMeta(raw, raw.id);
}

/**
 * Registry of gateway accounts. Each account owns an isolated SessionStore, PanelStore, panel
 * sidecar and credential reference. The active account is persisted, so a restart (including a
 * model switch, which starts a fresh DSH host) resumes with the same selected account.
 */
export class AccountStore {
  constructor(deps) {
    this.deps = deps;
    this.loaded = false;
    this.loading = undefined;
    this.accounts = [];
    this.activeId = undefined;
    this.sessions = new Map();
    this.panels = new Map();
    this.persisting = Promise.resolve();
  }

  get path() {
    return this.deps.path();
  }

  activeAccount() {
    return this.accounts.find((account) => account.id === this.activeId);
  }

  sessionFor(accountId) {
    if (!this.sessions.has(accountId)) this.sessions.set(accountId, this.deps.createSession(accountId));
    return this.sessions.get(accountId);
  }

  panelFor(accountId) {
    if (!this.panels.has(accountId)) this.panels.set(accountId, this.deps.createPanel(accountId));
    return this.panels.get(accountId);
  }

  session() {
    return this.sessionFor(this.activeId ?? DEFAULT_ACCOUNT_ID);
  }

  panel() {
    return this.panelFor(this.activeId ?? DEFAULT_ACCOUNT_ID);
  }

  list() {
    return this.accounts.map((account) => ({ ...account, active: account.id === this.activeId }));
  }

  async load() {
    if (this.loaded) return this;
    if (this.loading) return this.loading;
    this.loading = this.#load().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  async #load() {
    let raw;
    try {
      raw = JSON.parse(await readFile(this.path, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.deps.logger?.warn?.(`reading account registry failed: ${error?.message ?? error}`);
      }
    }

    if (raw && typeof raw === "object" && Array.isArray(raw.accounts)) {
      const seen = new Set();
      this.accounts = raw.accounts
        .map(normalizedMeta)
        .filter((account) => account && !seen.has(account.id) && seen.add(account.id))
        .slice(0, MAX_ACCOUNTS);
      this.activeId = this.accounts.some((account) => account.id === raw.activeId)
        ? raw.activeId
        : this.accounts[0]?.id;
      if (this.accounts.length > 0) {
        this.loaded = true;
        return this;
      }
      // An empty registry does not mean the default session is gone. This happens after a
      // snapshot/restore or an interrupted reload left the metadata file blank; recover the
      // legacy default slot from its credentials instead of showing "no accounts" while logged in.
    }

    // One-time migration from the pre-account registry: the existing session becomes the
    // default account. Nothing is rewritten until a later account mutation persists it.
    try {
      const existing = await this.sessionFor(DEFAULT_ACCOUNT_ID).read();
      if (existing) {
        this.accounts = [sanitizeMeta(existing, DEFAULT_ACCOUNT_ID)];
        this.activeId = DEFAULT_ACCOUNT_ID;
      }
    } catch (error) {
      this.deps.logger?.warn?.(`migrating legacy session metadata failed: ${error?.message ?? error}`);
    }
    this.loaded = true;
    return this;
  }

  async #persist() {
    const payload = {
      version: ACCOUNTS_FILE_VERSION,
      activeId: this.activeId ?? null,
      accounts: this.accounts.map((account) => ({ ...account })),
    };
    this.persisting = this.persisting.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFileAtomic(this.path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    });
    return this.persisting;
  }

  async addAccount(record, options = {}) {
    this.#assertIdle();
    const id = options.id ?? makeAccountId();
    if (!ACCOUNT_ID.test(id)) throw new GatewayError("账号标识无效", { code: "account_id_invalid", status: 400 });
    if (this.accounts.some((account) => account.id === id)) {
      throw new GatewayError("账号标识已存在", { code: "account_exists", status: 409 });
    }
    if (this.accounts.length >= MAX_ACCOUNTS) {
      throw new GatewayError(`最多管理 ${MAX_ACCOUNTS} 个账号`, { code: "account_limit", status: 400 });
    }
    const previous = this.activeId;
    this.accounts.push(sanitizeMeta(record, id));
    this.activeId = id;
    for (const accountId of new Set([previous, id])) {
      if (accountId) this.sessionFor(accountId).invalidate();
    }
    await this.#persist();
    return { ...this.accounts[this.accounts.length - 1], active: true };
  }

  /**
   * Register/update metadata after the normal single-account login flow succeeds. With accounts
   * already managed, `/auth` is treated as a login to the active account; if none is active it
   * creates/uses the default slot so pre-multi-account behavior stays intact.
   */
  async rememberActive(record) {
    this.#assertIdle();
    const id = this.activeId ?? DEFAULT_ACCOUNT_ID;
    const index = this.accounts.findIndex((account) => account.id === id);
    if (index >= 0) {
      this.accounts[index] = sanitizeMeta(record, id, this.accounts[index]);
    } else {
      this.accounts.push(sanitizeMeta(record, id));
    }
    this.activeId = id;
    await this.#persist();
    return { ...this.accounts.find((account) => account.id === id), active: true };
  }

  async updateMeta(accountId, patch) {
    const index = this.accounts.findIndex((account) => account.id === accountId);
    if (index < 0) return undefined;
    this.accounts[index] = sanitizeMeta(patch, accountId, this.accounts[index]);
    await this.#persist();
    return { ...this.accounts[index] };
  }

  async switchTo(accountId) {
    this.#assertIdle();
    const account = this.accounts.find((entry) => entry.id === accountId);
    if (!account) throw new GatewayError("找不到这个账号", { code: "account_not_found", status: 404 });
    if (this.activeId === accountId) return false;
    const previous = this.activeId;
    this.activeId = accountId;
    account.lastUsedAt = Date.now();
    for (const id of new Set([previous, accountId])) {
      if (id) this.sessionFor(id).invalidate();
    }
    await this.#persist();
    return true;
  }

  async remove(accountId) {
    this.#assertIdle();
    const index = this.accounts.findIndex((account) => account.id === accountId);
    if (index < 0) throw new GatewayError("找不到这个账号", { code: "account_not_found", status: 404 });
    const wasActive = this.activeId === accountId;
    await this.sessionFor(accountId).clear();
    this.sessionFor(accountId).invalidate();
    this.sessions.delete(accountId);
    this.panels.delete(accountId);
    if (accountId !== DEFAULT_ACCOUNT_ID) {
      await this.deps.removePanelData?.(accountId).catch((error) => {
        this.deps.logger?.warn?.(`removing account panel data failed: ${error?.message ?? error}`);
      });
    }
    this.accounts.splice(index, 1);
    if (wasActive) {
      this.activeId = this.accounts[0]?.id;
      if (this.activeId) this.sessionFor(this.activeId).invalidate();
    }
    await this.#persist();
    return { removedWasActive: wasActive, activeId: this.activeId ?? null };
  }

  async clearAll() {
    for (const account of [...this.accounts]) {
      const active = this.sessionFor(account.id);
      try {
        await active.clear();
      } catch (error) {
        this.deps.logger?.warn?.(`clearing account credentials failed: ${error?.message ?? error}`);
      }
      active.invalidate();
      this.sessions.delete(account.id);
      this.panels.delete(account.id);
      if (account.id !== DEFAULT_ACCOUNT_ID) {
        await this.deps.removePanelData?.(account.id).catch((error) => {
          this.deps.logger?.warn?.(`removing account panel data failed: ${error?.message ?? error}`);
        });
      }
    }
    this.accounts = [];
    this.activeId = undefined;
    this.sessions.clear();
    this.panels.clear();
    await this.#persist();
  }

  /** Remove a never-registered scratch slot after a failed add-account attempt. */
  async discard(accountId) {
    if (accountId === DEFAULT_ACCOUNT_ID || this.accounts.some((account) => account.id === accountId)) return;
    const session = this.sessions.get(accountId);
    if (session) {
      try { await session.clear(); } catch { /* best effort cleanup of a failed login */ }
      session.invalidate();
    }
    this.sessions.delete(accountId);
    this.panels.delete(accountId);
    await this.deps.removePanelData?.(accountId).catch((error) => {
      this.deps.logger?.warn?.(`removing discarded account panel data failed: ${error?.message ?? error}`);
    });
  }

  #assertIdle() {
    if (!this.loaded) throw new GatewayError("账号列表尚未加载", { code: "accounts_not_loaded", status: 503 });
  }
}
