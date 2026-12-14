/**
 * Where probe verdicts live between runs.
 *
 * Probing costs credit: every model is one real request. Before this, a verdict lived only in
 * memory, so a restart (or the 30-minute sweep, when `healthProbe` is on) paid for the same answer
 * again and again. The result is a local file that stays valid for 72 hours.
 *
 * The user is not told about it: the panel behaves exactly as before, except that asking twice in
 * a day no longer spends tokens twice. Clicking 「探测一批」 is an explicit request and bypasses the
 * cache — that is the escape hatch when the cache disagrees with what the user sees on the site.
 *
 * What is stored are *failures* only: a model that probed fine has nothing to remember, and the
 * timestamp on the file is what says "this sweep is still current".
 * @module dsh-api/probe-cache
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** How long a probe result stays valid. Probed results cost credit; 72 hours is long enough to stop paying for the same answer. */
export const PROBE_TTL_MS = 72 * 60 * 60 * 1000;

/** @typedef {{ ok: false, reason?: string, status?: number, at: number }} Verdict */

/** Whether a recorded verdict is still inside the window. */
export function isFresh(at, now = Date.now()) {
  const when = Number(at);
  return Number.isFinite(when) && when > 0 && now - when < PROBE_TTL_MS;
}

export class ProbeCache {
  /**
   * @param {object} deps
   * @param {() => string} deps.path sidecar file
   * @param {{ info?: Function, warn?: Function }} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.logger = deps.logger ?? {};
    /** @type {{ at: number, verdicts: Record<string, Verdict> }} */
    this.state = { at: 0, verdicts: {} };
    this.loaded = false;
    this.loading = undefined;
  }

  async load() {
    if (this.loaded) return this.state;
    if (this.loading !== undefined) return this.loading;
    this.loading = (async () => {
      try {
        const parsed = JSON.parse(await readFile(this.deps.path(), "utf8"));
        if (parsed !== null && typeof parsed === "object") {
          const verdicts = {};
          if (parsed.verdicts !== null && typeof parsed.verdicts === "object" && !Array.isArray(parsed.verdicts)) {
            for (const [id, verdict] of Object.entries(parsed.verdicts)) {
              if (typeof id !== "string" || verdict === null || typeof verdict !== "object") continue;
              verdicts[id] = {
                ok: false,
                ...(typeof verdict.reason === "string" ? { reason: verdict.reason } : {}),
                ...(Number.isFinite(Number(verdict.status)) ? { status: Number(verdict.status) } : {}),
                at: Number.isFinite(Number(verdict.at)) ? Number(verdict.at) : 0,
              };
            }
          }
          this.state = { at: Number.isFinite(Number(parsed.at)) ? Number(parsed.at) : 0, verdicts };
        }
      } catch {
        // Absent or unreadable: no cache, which is the same as "never probed".
      }
      this.loaded = true;
      this.loading = undefined;
      return this.state;
    })();
    return this.loading;
  }

  /**
   * The cached verdicts when the sweep is still inside the window, otherwise undefined.
   * A verdict whose own timestamp has fallen out is dropped here rather than handed on.
   */
  fresh(now = Date.now()) {
    if (!isFresh(this.state.at, now)) return undefined;
    const live = new Map();
    for (const [id, verdict] of Object.entries(this.state.verdicts)) {
      if (isFresh(verdict.at === undefined ? this.state.at : verdict.at, now)) live.set(id, verdict);
    }
    return live;
  }

  /** Record a finished sweep. Only failures are kept — a passing model has nothing to remember. */
  async save(verdicts, now = Date.now()) {
    const stored = {};
    for (const [id, entry] of verdicts) {
      if (entry?.ok !== false) continue;
      stored[id] = {
        ok: false,
        ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
        ...(Number.isFinite(Number(entry.status)) ? { status: Number(entry.status) } : {}),
        at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : now,
      };
    }
    this.state = { at: now, verdicts: stored };
    await this.#write();
  }

  /** Drop the cache (logout, or a site change that makes the old answers meaningless). */
  async clear() {
    this.state = { at: 0, verdicts: {} };
    try {
      await this.#write();
    } catch (error) {
      this.logger.warn?.(`[dshapi] 清探测缓存失败：${error?.message ?? error}`);
    }
  }

  async #write() {
    const path = this.deps.path();
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(temp, path);
  }
}
