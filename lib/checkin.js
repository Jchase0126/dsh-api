/**
 * Per-account daily check-in for New API.
 *
 * The site exposes the operation as two control-plane calls: GET reports whether the account has
 * already checked in today, POST performs the check-in and returns the reward. We keep the
 * non-secret outcome on the account registry entry and never let one account's failure stop the
 * others. Every request has its own AbortSignal timeout so one slow site cannot freeze a sweep.
 * @module dsh-api/checkin
 */
import { redactSecrets } from "./util.js";

/** Minimum gap between automatic sweeps. Manual checks bypass this; they still join a running sweep. */
export const AUTO_CHECKIN_INTERVAL_MS = 30 * 60_000;

/** @param {unknown} error */
function errorMessage(error) {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = redactSecrets(raw).trim();
  return (cleaned === "" ? "签到失败" : cleaned).slice(0, 300);
}

/** New API may reject a POST with a business error when another client checked in first. */
function isAlreadyChecked(error) {
  return /already\s+checked\s+in\s+today|今日已签到|今天已签到|已签到/i.test(String(error?.message ?? ""));
}

/** @param {unknown} value */
function finite(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** @param {any} record */
function rewardOf(record) {
  return finite(record?.quota_awarded ?? record?.quota);
}

/** @param {any} record */
function dateOf(record) {
  return typeof record?.checkin_date === "string" && record.checkin_date.trim() !== ""
    ? record.checkin_date.trim()
    : null;
}

export class CheckinService {
  /**
   * @param {{gateway: any, accounts: any, cfg: () => any, logger?: any, now?: () => number}} deps
   */
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.current = undefined;
    this.lastAutomaticAt = undefined;
  }

  /**
   * Check every stored account once. Never rejects for an individual account failure; the outcome
   * is returned per account and mirrored into its metadata for the panel.
   * @param {{manual?: boolean}} [options]
   */
  async run({ manual = false } = {}) {
    const cfg = this.deps.cfg?.() ?? {};
    if (cfg.unconfigured === true) return { skipped: true, reason: "unconfigured", results: [] };
    if (!manual && cfg.autoCheckin === false) return { skipped: true, reason: "disabled", results: [] };
    if (typeof this.deps.gateway?.checkinStatus !== "function" || typeof this.deps.gateway?.checkin !== "function") {
      return { skipped: true, reason: "unsupported", results: [] };
    }
    if (this.current !== undefined) return this.current;
    const at = this.now();
    if (!manual && this.lastAutomaticAt !== undefined && at - this.lastAutomaticAt < AUTO_CHECKIN_INTERVAL_MS) {
      return { skipped: true, reason: "throttled", results: [] };
    }
    if (!manual) this.lastAutomaticAt = at;
    const pending = this.#checkAll().finally(() => {
      if (this.current === pending) this.current = undefined;
    });
    this.current = pending;
    return pending;
  }

  async #checkAll() {
    await this.deps.accounts.load();
    const results = [];
    for (const account of [...this.deps.accounts.list()]) {
      results.push(await this.#checkAccount(account.id));
    }
    return { skipped: false, results, at: this.now() };
  }

  /** Merge a patch onto the *current* registry entry so a concurrent sync is not overwritten. */
  async #patch(accountId, patch) {
    const account = this.deps.accounts.list().find((entry) => entry.id === accountId);
    if (account === undefined) return;
    try {
      await this.deps.accounts.updateMeta(accountId, { ...account, ...patch });
    } catch (error) {
      this.deps.logger?.warn?.(`[dshapi] 保存签到状态失败：${errorMessage(error).slice(0, 120)}`);
    }
  }

  async #checkAccount(accountId) {
    const timeoutMs = Math.min(30_000, Number(this.deps.cfg?.().controlTimeoutMs) || 12_000);
    const session = this.deps.accounts.sessionFor(accountId);
    try {
      const status = await session.control(
        (stored, signal) => this.deps.gateway.checkinStatus(stored, signal),
        AbortSignal.timeout(timeoutMs),
      );
      const stats = status?.stats && typeof status.stats === "object" ? status.stats : {};
      if (status?.enabled !== true) {
        await this.#patch(accountId, {
          checkinEnabled: false,
          checkinToday: null,
          checkinError: null,
          checkinAt: this.now(),
        });
        return { id: accountId, ok: true, skipped: true, reason: "disabled" };
      }
      const latest = Array.isArray(stats.records) ? stats.records.find((record) => record && typeof record === "object") : undefined;
      if (stats.checked_in_today === true) {
        const quota = rewardOf(latest);
        const date = dateOf(latest);
        await this.#patch(accountId, {
          checkinEnabled: true,
          checkinToday: true,
          ...(date === null ? {} : { checkinDate: date }),
          ...(quota === null ? {} : { checkinQuota: quota }),
          checkinError: null,
          checkinAt: this.now(),
        });
        return {
          id: accountId, ok: true, skipped: true, reason: "checked",
          ...(quota === null ? {} : { quotaAwarded: quota }),
        };
      }

      try {
        const awarded = await session.control(
          (stored, signal) => this.deps.gateway.checkin(stored, signal),
          AbortSignal.timeout(timeoutMs),
        );
        const quota = finite(awarded?.quota_awarded);
        const date = dateOf(awarded);
        const previousCount = finite(stats.total_checkins ?? stats.checkin_count);
        await this.#patch(accountId, {
          checkinEnabled: true,
          checkinToday: true,
          ...(date === null ? {} : { checkinDate: date }),
          ...(quota === null ? {} : { checkinQuota: quota }),
          ...(previousCount === null ? {} : { checkinCount: previousCount + 1 }),
          checkinError: null,
          checkinAt: this.now(),
        });
        return {
          id: accountId, ok: true, skipped: false, reason: "checked_in",
          ...(quota === null ? {} : { quotaAwarded: quota }),
        };
      } catch (error) {
        if (isAlreadyChecked(error)) {
          await this.#patch(accountId, {
            checkinEnabled: true, checkinToday: true, checkinError: null, checkinAt: this.now(),
          });
          return { id: accountId, ok: true, skipped: true, reason: "checked" };
        }
        const message = errorMessage(error);
        await this.#patch(accountId, {
          checkinEnabled: true,
          checkinToday: false,
          checkinError: message,
          checkinAt: this.now(),
        });
        return { id: accountId, ok: false, skipped: false, reason: "error", error: message };
      }
    } catch (error) {
      const message = errorMessage(error);
      // A network blip after a successful check-in must not wipe today's result: the site already
      // recorded the reward, and the next successful GET will refresh it.
      const existing = this.deps.accounts.list().find((entry) => entry.id === accountId);
      const alreadyToday = existing?.checkinToday === true;
      await this.#patch(accountId, {
        checkinError: message,
        checkinAt: this.now(),
        ...(alreadyToday ? {} : { checkinToday: false }),
      });
      return { id: accountId, ok: false, skipped: false, reason: "error", error: message };
    }
  }
}
