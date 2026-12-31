/**
 * dsh-api browser UI — a New API console inside DSH.
 *
 * Design contract
 * ---------------
 * THESIS. A New API site is a multi-vendor model gateway: the user decides which trusted site to
 * connect, which models to surface in the picker, what each model costs, and when to top up.
 * Every price and balance is derived from the site's own `/api/pricing` and `/api/status` — nothing
 * is fabricated or guessed.
 *
 * OWN-WORLD. Binds exclusively to DSH's `--dsw-alias-*` surface, border, brand, and ink tokens so
 * light and dark themes stay native to the host. Uses container-aware responsive layout (320px to
 * wide), 14px host-aligned typography, tabular numerals for all quantities, and 1.5px stroke icons.
 *
 * SURFACES. Settings section (first-run site picker + sign-in + console + skeleton + recovery),
 * settings-nav icon, optional sidebar balance item, chat hero nudge, and composer balance pill.
 *
 * Everything is scoped under `[data-dshapi]` and registered through host slots.
 */
window.__ModuleLoader__.load({
  // The client module id must equal the package name; the host matches on it.
  id: "dsh-apis",
  factory: (require) => {
    const react = require("react");
    const h = react.createElement;
    const { useEffect, useMemo, useRef, useState } = react;

    // ---------------------------------------------------------------- api

    const PREFIX = "/api/dshapi";
    const PROVIDER_ID = "newapi";
    const SECTION_ID = "newapi";
    const SECTION_LABEL = "anyroutivity";
    const PUBLIC_SITE_URL = "https://ai.svpai.net";
    const PUBLIC_SITE_HOST = "ai.svpai.net";
    const PUBLIC_PRICING_URL = "https://ai.svpai.net/pricing";

    class ApiError extends Error {
      constructor(message, code, steps, status) {
        super(message);
        this.code = code;
        this.steps = Array.isArray(steps) ? steps : undefined;
        this.status = status;
      }
    }

    /** Default deadline for one panel request so a stalled route never hangs the UI. */
    const CALL_TIMEOUT_MS = 45000;

    async function call(path, options) {
      const method = (options && options.method) || "GET";
      const init = { method, headers: {} };
      if (options && options.body !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.body);
      } else if (method !== "GET") {
        // The route guard requires `application/json` on every non-GET request.
        init.headers["Content-Type"] = "application/json";
        init.body = "{}";
      }
      const limit = Number(options && options.timeoutMs) > 0 ? Number(options.timeoutMs) : CALL_TIMEOUT_MS;
      const controller = typeof AbortController === "function" ? new AbortController() : undefined;
      let timer;
      if (controller !== undefined) {
        init.signal = controller.signal;
        timer = setTimeout(() => controller.abort(), limit);
      }

      let response;
      try {
        response = await fetch(PREFIX + path, init);
      } catch (error) {
        const aborted = controller !== undefined && controller.signal.aborted;
        throw new ApiError(
          aborted
            ? "请求超时，已取消本次等待。站点响应较慢或网络不稳定，请稍后重试。"
            : "网络请求失败：" + String(error && error.message ? error.message : error),
          aborted ? "client_timeout" : undefined,
        );
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        if (response.status === 404) {
          throw new ApiError("插件后端未加载（/api/dshapi 返回 404）。请确认插件已启用并重启 DSH。", "host_missing");
        }
        throw new ApiError("HTTP " + response.status + "：响应不是有效 JSON（可能经过了异常代理）", "not_json");
      }

      if (!payload || payload.ok !== true) {
        throw new ApiError(
          payload && payload.error ? payload.error : "HTTP " + response.status,
          payload && payload.code,
          payload && payload.steps,
          response.status,
        );
      }
      return payload.data;
    }

    /** Snapshot guard fields from the currently displayed state for state-mutating POSTs. */
    function stateGuard(currentState) {
      const guard = {};
      if (currentState && currentState.apiBase !== null && currentState.apiBase !== undefined) {
        guard.expectedBase = currentState.apiBase;
      }
      if (currentState && currentState.userId !== null && currentState.userId !== undefined) {
        guard.expectedUserId = currentState.userId;
      }
      if (currentState && currentState.fence !== null && currentState.fence !== undefined) {
        guard.expectedFence = currentState.fence;
      }
      return guard;
    }

    function withGuard(currentState, body) {
      return { ...(body || {}), ...stateGuard(currentState) };
    }

    function isStaleContextError(err) {
      const code = err && typeof err.code === "string" ? err.code : "";
      return code === "site_changed"
        || code === "account_changed"
        || (err && err.status === 409 && (code === "" || code === "conflict"));
    }

    function isAuthExpiredError(err) {
      if (!err) return false;
      const code = typeof err.code === "string" ? err.code : "";
      return err.status === 401
        || code === "re_auth_required"
        || code === "not_logged_in"
        || code === "AUTH_TOKEN_EXPIRED"
        || code === "AUTH_SESSION_MISMATCH";
    }

    function staleContextMessage(err) {
      if (err && err.code === "site_changed") {
        return "站点已在其他页面切换，请先刷新面板后再操作（本次操作未执行）。";
      }
      if (err && err.code === "account_changed") {
        return "账号状态已变化，请先刷新面板后再操作（本次操作未执行）。";
      }
      return "页面状态已变化，请先刷新面板后再操作（本次操作未执行）。";
    }

    /** Map key-endpoint errors to safe fixed copy without echoing raw server exception text. */
    function safeKeyErrorMessage(err, fallback) {
      const code = err && typeof err.code === "string" ? err.code : "";
      if (code === "site_changed") return "站点已在其他页面切换，请先刷新面板后再试。";
      if (code === "account_changed") return "账号状态已变化，请先刷新面板后再试。";
      if (code === "account_busy") return "上一项账号操作尚未完成，请稍后重试。";
      if (isStaleContextError(err)) return "页面状态已变化，请先刷新面板后再试。";
      if (isAuthExpiredError(err)) return "当前登录已失效，请重新登录。";
      if (code === "no_api_key") return "当前账号尚未配置 API 令牌。";
      if (code === "no_credentials_service") return "当前 DSH 运行环境未启用凭据服务，无法访问令牌。";
      if (code === "key_unreadable") return "站点已有同名令牌，但暂时无法读取明文，请稍后重试。";
      if (code === "not_owned") return "当前令牌不是插件创建的，请前往站点控制台删除。";
      if (code === "client_timeout") return "请求超时，请稍后重试。";
      if (code === "host_missing") return "插件后端未加载，请确认插件已启用并重启 DSH。";
      if (code === "not_json") return "服务响应异常，请稍后重试。";
      return fallback;
    }

    /** Validate a server-supplied or constructed external URL before placing it in an href/open call. */
    function safeExternalUrl(raw) {
      if (typeof raw !== "string") return "";
      const trimmed = raw.trim();
      if (trimmed === "" || /\s/.test(trimmed)) return "";
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return "";
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
      if (parsed.username !== "" || parsed.password !== "") return "";
      const hostname = (parsed.hostname || "").toLowerCase();
      if (hostname === "") return "";
      const isLoopback = hostname === "localhost"
        || hostname === "127.0.0.1"
        || hostname === "::1"
        || hostname === "[::1]"
        || hostname.startsWith("127.");
      if (parsed.protocol === "http:" && !isLoopback) return "";
      return parsed.href;
    }

    /** Host name of a URL, for a compact label. */
    function hostLabel(url) {
      if (typeof url !== "string" || url.trim() === "") return "";
      try {
        return new URL(url).host;
      } catch {
        return url.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
      }
    }

    /** Trim trailing slash from a base URL for safe path joins. */
    function baseRoot(url) {
      return String(url || "").trim().replace(/\/+$/, "");
    }

    /** Normalize a site URL for equality comparison so saving the same site is never a no-op. */
    function normalizeSiteForCompare(url) {
      const raw = baseRoot(url).replace(/\/v1$/i, "");
      if (raw === "") return "";
      try {
        const parsed = new URL(raw);
        const proto = parsed.protocol.toLowerCase();
        const host = parsed.hostname.toLowerCase();
        const defaultPort = (proto === "https:" && parsed.port === "443")
          || (proto === "http:" && parsed.port === "80");
        const port = parsed.port && !defaultPort ? `:${parsed.port}` : "";
        const pathname = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
        return `${proto}//${host}${port}${pathname}`;
      } catch {
        return raw.toLowerCase();
      }
    }

    /** Safely join a configured http(s) site base URL with a site path such as /register or /console/topup. */
    function sitePathUrl(apiBase, pathname) {
      const root = baseRoot(apiBase).replace(/\/v1$/i, "");
      if (!/^https?:\/\//i.test(root)) return "";
      try {
        const parsed = new URL(root);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
        const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
        const suffix = pathname === "" ? "" : pathname.startsWith("/") ? pathname : `/${pathname}`;
        return `${parsed.origin}${cleanPath}${suffix}`;
      } catch {
        return "";
      }
    }

    /** True only when the connected site is strictly https://ai.svpai.net. */
    function isSvpaiPublicSite(apiBase) {
      const root = baseRoot(apiBase).replace(/\/v1$/i, "");
      if (!/^https:\/\//i.test(root)) return false;
      try {
        const parsed = new URL(root);
        const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
        return parsed.protocol === "https:"
          && parsed.hostname.toLowerCase() === PUBLIC_SITE_HOST
          && (parsed.port === "" || parsed.port === "443")
          && cleanPath === "";
      } catch {
        return false;
      }
    }

    /** Normalized default-model state reported by backend `/status`. */
    function readModelChoice(state) {
      const raw = state && state.modelChoice && typeof state.modelChoice === "object" ? state.modelChoice : null;
      const supported = raw !== null && raw.supported === true;
      const current = raw !== null && typeof raw.current === "string" && raw.current.trim() !== ""
        ? raw.current.trim()
        : null;
      const missing = raw !== null && raw.missing === true;
      return { supported, current, missing };
    }

    /** Real visible models eligible to be chosen as the DSH new-session default (`builtin !== true`). */
    function selectableDefaultModels(state) {
      const list = listOf(state && state.models && state.models.models);
      const seen = new Set();
      const out = [];
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.builtin === true) continue;
        const id = typeof entry.id === "string" ? entry.id.trim() : "";
        if (id === "" || seen.has(id)) continue;
        seen.add(id);
        out.push(entry);
      }
      return out;
    }

    /**
     * Inline validation for user-entered New API site URLs.
     * Rejects credentials, query strings, fragments, non-HTTPS remote URLs, and malformed inputs.
     */
    function validateSiteUrl(raw) {
      const trimmed = String(raw || "").trim();
      if (trimmed === "") return { ok: false, error: "请输入站点地址" };
      if (/\s/.test(trimmed)) return { ok: false, error: "站点地址不能包含空格" };
      if (!/^https?:\/\//i.test(trimmed)) {
        return { ok: false, error: "请以 https:// 开头填写站点地址（本机调试可用 http://）" };
      }
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: "地址格式无效，请填写如 https://api.example.com" };
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return { ok: false, error: "仅支持 https:// 或本机 http:// 地址" };
      }
      const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
      const authority = afterScheme.split(/[/?#]/)[0];
      if (parsed.username !== "" || parsed.password !== "" || authority.includes("@")) {
        return { ok: false, error: "站点地址不能包含用户名或密码" };
      }
      if (parsed.search !== "" || trimmed.includes("?")) {
        return { ok: false, error: "站点地址不能包含查询参数（?…）" };
      }
      if (parsed.hash !== "" || trimmed.includes("#")) {
        return { ok: false, error: "站点地址不能包含锚点（#…）" };
      }
      const hostname = (parsed.hostname || "").toLowerCase();
      if (hostname === "") {
        return { ok: false, error: "缺少有效的站点域名" };
      }
      const isLoopback = hostname === "localhost"
        || hostname === "127.0.0.1"
        || hostname === "::1"
        || hostname === "[::1]"
        || hostname.startsWith("127.");
      if (parsed.protocol === "http:" && !isLoopback) {
        return { ok: false, error: "非本机地址仅支持 HTTPS，以保护登录凭据" };
      }
      const normalized = trimmed.replace(/\/+$/, "").replace(/\/v1$/i, "");
      return { ok: true, url: normalized };
    }

    // -------------------------------------------------------------- store

    /**
     * One shared account view, polled once across settings panel, composer pill, and sidebar.
     */
    const statusStore = {
      state: null,
      error: "",
      inflight: null,
      timer: null,
      listeners: new Set(),

      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },

      emit() {
        for (const fn of [...this.listeners]) {
          try { fn(); } catch { /* a broken subscriber must not stop the others */ }
        }
      },

      async refresh() {
        if (this.inflight) return this.inflight;
        this.inflight = (async () => {
          try {
            this.state = await call("/status");
            this.error = "";
          } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
          } finally {
            this.inflight = null;
            this.emit();
          }
        })();
        return this.inflight;
      },

      startPolling() {
        if (this.timer !== null) return;
        this.timer = setInterval(() => {
          if (typeof document === "undefined" || document.visibilityState !== "hidden") {
            this.refresh();
          }
        }, 45000);
      },

      stopPolling() {
        if (this.timer === null) return;
        clearInterval(this.timer);
        this.timer = null;
      },

      accept(next) {
        if (next === undefined) return;
        this.state = next;
        this.error = "";
        this.emit();
      },
    };

    function useStatus() {
      const [snapshot, setSnapshot] = useState(() => ({ state: statusStore.state, error: statusStore.error }));

      useEffect(() => {
        const unsubscribe = statusStore.subscribe(() => {
          setSnapshot({ state: statusStore.state, error: statusStore.error });
        });
        statusStore.refresh();
        statusStore.startPolling();
        return () => {
          unsubscribe();
          if (statusStore.listeners.size === 0) statusStore.stopPolling();
        };
      }, []);

      return snapshot;
    }

    // --------------------------------------------------- host navigation

    let hostCtx = null;
    let hostSlots = null;

    const tabIntent = {
      pending: null,
      listeners: new Set(),
      request(tab) {
        this.pending = tab;
        for (const fn of [...this.listeners]) {
          try { fn(tab); } catch { /* ignore */ }
        }
      },
      consume() {
        const next = this.pending;
        this.pending = null;
        return next;
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },
    };

    /**
     * Open DSH Settings on the anyroutivity section.
     */
    function openPluginSettings(preferredTab) {
      if (preferredTab) tabIntent.request(preferredTab);

      try {
        if (hostSlots && typeof hostSlots.entries === "function") {
          const seat = hostSlots.entries("sidebar.settings")?.[0]?.store;
          if (seat && typeof seat.create === "function") {
            const instance = seat.create();
            if (instance?.actions && typeof instance.actions.openSection === "function") {
              instance.actions.openSection(SECTION_ID);
              return true;
            }
            if (instance?.actions && typeof instance.actions.open === "function") {
              instance.actions.open();
              return true;
            }
          }
        }
      } catch {
        // Fall through to the DOM route.
      }

      try {
        if (typeof document === "undefined") return false;
        const clickSectionRow = () => {
          const panel = document.querySelector('[data-shortcut-modal="settings"]');
          if (!panel) return false;
          const wanted = new Set([SECTION_LABEL, "dsh-api"]);
          const button = Array.from(panel.querySelectorAll("button")).find(
            (element) => wanted.has((element.textContent || "").trim()),
          );
          if (button) {
            button.click();
            return true;
          }
          return false;
        };

        if (clickSectionRow()) return true;
        const trigger = Array.from(
          document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]'),
        ).find((button) => button.getAttribute("aria-expanded") !== "true");
        if (!trigger) return false;
        trigger.click();
        setTimeout(() => { void clickSectionRow(); }, 80);
        return true;
      } catch {
        return false;
      }
    }

    // -------------------------------------------------------------- toast

    async function writeClipboard(value) {
      if (typeof value !== "string" || value === "") return false;
      if (
        typeof navigator !== "undefined"
        && navigator.clipboard
        && typeof navigator.clipboard.writeText === "function"
      ) {
        try {
          await navigator.clipboard.writeText(value);
          return true;
        } catch {
          // Fall through to compatibility fallback (e.g. non-HTTPS remote DSH).
        }
      }
      if (
        typeof document === "undefined"
        || !document.body
        || typeof document.createElement !== "function"
        || typeof document.execCommand !== "function"
      ) {
        return false;
      }
      const prevActive = document.activeElement;
      const el = document.createElement("textarea");
      el.value = value;
      el.setAttribute("readonly", "");
      el.setAttribute("aria-hidden", "true");
      el.tabIndex = -1;
      el.style.position = "fixed";
      el.style.left = "-9999px";
      el.style.top = "0";
      el.style.width = "1px";
      el.style.height = "1px";
      el.style.opacity = "0";
      el.style.pointerEvents = "none";
      document.body.appendChild(el);
      try {
        if (typeof el.focus === "function") {
          try { el.focus({ preventScroll: true }); } catch { el.focus(); }
        }
        if (typeof el.select === "function") el.select();
        if (typeof el.setSelectionRange === "function") el.setSelectionRange(0, value.length);
        return document.execCommand("copy") === true;
      } catch {
        return false;
      } finally {
        el.value = "";
        if (el.parentNode) el.parentNode.removeChild(el);
        if (typeof window !== "undefined" && typeof window.getSelection === "function") {
          try {
            const sel = window.getSelection();
            if (sel && typeof sel.removeAllRanges === "function") sel.removeAllRanges();
          } catch {
            // Ignore selection cleanup failures.
          }
        }
        if (prevActive && typeof prevActive.focus === "function") {
          try { prevActive.focus({ preventScroll: true }); } catch { try { prevActive.focus(); } catch {} }
        }
      }
    }

    async function copyText(value) {
      const ok = await writeClipboard(value);
      if (ok) {
        toastStore.push("已复制");
        return true;
      }
      toastStore.push("浏览器不允许访问剪贴板，请手动复制", "bad");
      return false;
    }

    /**
     * Single-slot non-stacking toast store. Replaces any prior message so banners never pile up
     * over interactive controls, and clears transient notices on tab/view changes.
     */
    const toastStore = {
      items: [],
      nextId: 1,
      listeners: new Set(),
      timers: new Map(),
      push(text, tone = "ok") {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        const item = { id: this.nextId++, text, tone };
        this.items = [item];
        this.emit();
        const ttl = tone === "bad" ? 4200 : 2200;
        const timer = setTimeout(() => this.dismiss(item.id), ttl);
        this.timers.set(item.id, timer);
      },
      dismiss(id) {
        const timer = this.timers.get(id);
        if (timer !== undefined) {
          clearTimeout(timer);
          this.timers.delete(id);
        }
        this.items = this.items.filter((item) => item.id !== id);
        this.emit();
      },
      clearTransient() {
        const remaining = [];
        for (const item of this.items) {
          if (item.tone === "bad") {
            remaining.push(item);
          } else {
            const timer = this.timers.get(item.id);
            if (timer !== undefined) {
              clearTimeout(timer);
              this.timers.delete(item.id);
            }
          }
        }
        if (remaining.length !== this.items.length) {
          this.items = remaining;
          this.emit();
        }
      },
      clear() {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.items = [];
        this.emit();
      },
      subscribe(fn) {
        this.listeners.add(fn);
        return () => { this.listeners.delete(fn); };
      },
      emit() {
        for (const fn of [...this.listeners]) {
          try { fn(); } catch { /* ignore */ }
        }
      },
    };

    function useToasts() {
      const [items, setItems] = useState(toastStore.items);
      useEffect(() => toastStore.subscribe(() => setItems(toastStore.items)), []);
      return items;
    }

    // --------------------------------------------------- section / tab state

    const TAB_KEY = "dsh-api:tab";
    const VALID_TABS = ["models", "account", "usage", "recharge", "diagnose", "feedback"];

    function readActiveTab() {
      try {
        const raw = window.localStorage.getItem(TAB_KEY);
        return VALID_TABS.includes(raw) ? raw : "models";
      } catch {
        return "models";
      }
    }

    function writeActiveTab(tab) {
      try {
        window.localStorage.setItem(TAB_KEY, tab);
      } catch {
        // Storage unavailable; session state still works in memory.
      }
    }

    const FILTER_KEY = "dsh-api:filter";

    function readFilter() {
      try {
        return window.localStorage.getItem(FILTER_KEY) || "all";
      } catch {
        return "all";
      }
    }

    // --------------------------------------------- active session provider

    function injectModelDirectory(sessionId) {
      try {
        const directories = typeof hostCtx?.get === "function"
          ? hostCtx.get("modelDirectories")
          : hostCtx?.modelDirectories;
        if (directories && typeof directories.directoryFor === "function" && sessionId !== undefined) {
          const directory = directories.directoryFor(sessionId);
          if (directory && directory.store) return { sessionId, directory: directory.store };
        }
      } catch {
        // Session-scoped service unavailable: fall back to the projection alone.
      }
      return sessionId !== undefined ? { sessionId } : {};
    }

    function safeSnapshot(directory) {
      try {
        return typeof directory?.getSnapshot === "function" ? directory.getSnapshot() : null;
      } catch {
        return null;
      }
    }

    function resolveActiveProvider(projection, dirState) {
      const candidate = dirState?.pending?.provider
        ?? projection?.next?.provider
        ?? projection?.lastUsed?.provider
        ?? dirState?.current?.provider;
      return typeof candidate === "string" && candidate !== "" ? candidate : undefined;
    }

    function useIsNewApiSession(props) {
      const directory = props?.directory;
      const [dirState, setDirState] = useState(() => safeSnapshot(directory));

      useEffect(() => {
        if (!directory || typeof directory.subscribe !== "function") {
          setDirState(null);
          return undefined;
        }
        setDirState(safeSnapshot(directory));
        return directory.subscribe(() => setDirState(safeSnapshot(directory)));
      }, [directory]);

      if (directory === undefined) return true;
      return resolveActiveProvider(undefined, dirState) === PROVIDER_ID;
    }

    // -------------------------------------------------------------- format

    /** A number, or NaN when absent (`Number(null)` must never turn into `0`). */
    function num(value) {
      if (value === null || value === undefined || value === "") return Number.NaN;
      const n = Number(value);
      return Number.isFinite(n) ? n : Number.NaN;
    }

    function listOf(value) {
      return Array.isArray(value) ? value.filter(Boolean) : [];
    }

    function clockOf(at) {
      const value = Number(at);
      if (!Number.isFinite(value) || value <= 0) return "";
      try {
        return new Date(value).toLocaleTimeString(undefined, { hour12: false });
      } catch {
        return "";
      }
    }

    function splitMoney(amount, minDecimals = 2) {
      const value = Number(amount);
      if (!Number.isFinite(value)) return "—";
      if (value === 0) return minDecimals > 0 ? `0.${"0".repeat(minDecimals)}` : "0";
      const abs = Math.abs(value);
      if (abs >= 1e12) return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
      const fixed = abs.toFixed(10);
      const parts = fixed.split(".");
      const intPart = parts[0];
      const trimmedFrac = (parts[1] || "").replace(/0+$/, "");
      if (intPart === "0" && trimmedFrac === "") {
        return value < 0 ? "-<0.0000000001" : "<0.0000000001";
      }
      const frac = trimmedFrac.length >= minDecimals
        ? trimmedFrac
        : trimmedFrac.padEnd(minDecimals, "0");
      const sign = value < 0 ? "-" : "";
      return frac === "" ? `${sign}${intPart}` : `${sign}${intPart}.${frac}`;
    }

    function isTokensMoney(moneyInfo) {
      return String((moneyInfo && moneyInfo.displayType) || "").toUpperCase() === "TOKENS";
    }

    function formatQuotaUnits(amount) {
      const value = Number(amount);
      if (!Number.isFinite(value)) return "—";
      if (value === 0) return "0";
      const abs = Math.abs(value);
      if (abs >= 1000 && Math.abs(value - Math.round(value)) < 1e-6) {
        return Math.round(value).toLocaleString("zh-CN");
      }
      return splitMoney(value, 0);
    }

    function formatQuotaAmount(rawQuota, moneyInfo) {
      const q = num(rawQuota);
      if (!Number.isFinite(q)) return "—";
      if (isTokensMoney(moneyInfo)) {
        return `${formatQuotaUnits(q)} 额度`;
      }
      const symbol = typeof moneyInfo?.symbol === "string" ? moneyInfo.symbol : "";
      const perUnit = num(moneyInfo?.quotaPerUnit) > 0 ? num(moneyInfo.quotaPerUnit) : 500000;
      const rate = num(moneyInfo?.rate) > 0 ? num(moneyInfo.rate) : 1;
      return `${symbol}${splitMoney((q / perUnit) * rate)}`;
    }

    function tokens(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return "—";
      if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`.replace(".0M", "M");
      if (n >= 1000) return `${Math.round(n / 1000)}K`;
      return String(n);
    }

    function formatDuration(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n < 0) return "—";
      if (n >= 10000) return `${(n / 1000).toFixed(1)} s`;
      return `${Math.round(n)} ms`;
    }

    function relativeTime(timestamp) {
      const at = Number(timestamp);
      if (!Number.isFinite(at) || at <= 0) return "—";
      const delta = Date.now() - at;
      if (delta < 60_000) return "刚刚";
      if (delta < 3_600_000) return `${Math.round(delta / 60_000)} 分钟前`;
      if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} 小时前`;
      if (delta < 30 * 86_400_000) return `${Math.round(delta / 86_400_000)} 天前`;
      return new Date(at).toLocaleDateString("zh-CN");
    }

    function epochSeconds(value) {
      if (typeof value !== "number" && typeof value !== "string") return 0;
      if (typeof value === "string" && value.trim() === "") return 0;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return 0;
      // Interface returns Unix timestamps in seconds; also tolerate millisecond timestamps.
      const ms = n >= 1e11 ? n : n * 1000;
      return ms <= 8.64e15 ? ms : 0;
    }

    function contextLabel(source) {
      switch (source) {
        case "config": return "配置强制";
        case "panel": return "手动设定";
        case "upstream": return "站点声明";
        case "site": return "站点标签";
        case "default": return "兜底值";
        default: return "";
      }
    }

    function currencyLabel(moneyInfo) {
      const type = String((moneyInfo && moneyInfo.displayType) || "").toUpperCase();
      const symbol = (moneyInfo && moneyInfo.symbol) || "";
      if (type === "CNY") return symbol ? `人民币（${symbol}）` : "人民币";
      if (type === "USD") return symbol ? `美元（${symbol}）` : "美元";
      if (symbol) return `站点币种（${symbol}）`;
      return "站点额度";
    }

    function titleBillingNote(state) {
      return state && state.billableSessionTitles === true
        ? "已启用模型生成标题，可能计费"
        : "会话标题默认本地生成";
    }

    function priceBasisSummary(moneyInfo) {
      const g = num(moneyInfo && moneyInfo.groupRatio);
      const hasGroup = Number.isFinite(g) && g > 0;
      const groupName = typeof (moneyInfo && moneyInfo.priceGroup) === "string" ? moneyInfo.priceGroup.trim() : "";
      const basis = moneyInfo && moneyInfo.priceBasis;
      const tokensSuffix = isTokensMoney(moneyInfo) ? " · 额度单位" : "";
      if (hasGroup && groupName !== "") {
        const prefix = basis === "token"
          ? `令牌分组 ${groupName}`
          : basis === "account"
            ? `账号分组 ${groupName}`
            : `分组 ${groupName}`;
        return `${prefix} \u00d7${splitMoney(g, 0)} · 参考价${tokensSuffix}`;
      }
      return `基础参考价 · 未含分组变化${tokensSuffix}`;
    }

    /** Per-million-token or per-call reference price derived from `/api/pricing` and group factor. */
    function modelPrice(entry, moneyInfo) {
      const perUnit = num(moneyInfo?.quotaPerUnit) > 0 ? num(moneyInfo.quotaPerUnit) : 500000;
      const rate = num(moneyInfo?.rate) > 0 ? num(moneyInfo.rate) : 1;
      const g = num(moneyInfo?.groupRatio) > 0 ? num(moneyInfo.groupRatio) : 1;
      const isTokens = isTokensMoney(moneyInfo);
      const symbol = isTokens ? "" : (typeof moneyInfo?.symbol === "string" ? moneyInfo.symbol : "");
      const rawPerCall = num(entry?.perCall);
      if (Number.isFinite(rawPerCall) && rawPerCall > 0) {
        if (isTokens) {
          const perCall = rawPerCall * perUnit * g;
          return {
            kind: "call",
            perCall,
            isTokens: true,
            text: `${formatQuotaUnits(perCall)} 额度 / 次`,
          };
        }
        const perCall = rawPerCall * rate * g;
        return {
          kind: "call",
          perCall,
          isTokens: false,
          text: `${symbol}${splitMoney(perCall)} / 次`,
        };
      }
      const billingInput = num(entry?.billing?.input);
      const billingOutput = num(entry?.billing?.output);
      if (Number.isFinite(billingInput) && billingInput >= 0
          && Number.isFinite(billingOutput) && billingOutput >= 0
          && (billingInput > 0 || billingOutput > 0)) {
        const scale = isTokens ? perUnit : rate;
        const input = billingInput * scale * g;
        const output = billingOutput * scale * g;
        const rawCached = num(entry?.billing?.cached);
        const cached = Number.isFinite(rawCached) && rawCached >= 0 ? rawCached * scale * g : undefined;
        const format = (value) => isTokens ? formatQuotaUnits(value) : `${symbol}${splitMoney(value)}`;
        const inputText = format(input);
        const outputText = format(output);
        const cachedText = cached === undefined ? undefined : format(cached);
        const expression = typeof entry?.billing?.expression === "string" ? entry.billing.expression : undefined;
        return {
          kind: "tokens",
          input,
          output,
          ...(cached === undefined ? {} : { cached, cachedText }),
          isTokens,
          inputText,
          outputText,
          unitText: isTokens ? "额度/1M" : "/1M",
          ...(expression === undefined ? {} : { expression }),
          text: `${inputText} / ${outputText}`,
        };
      }
      const ratio = num(entry?.ratio);
      if (!Number.isFinite(ratio) || ratio <= 0) return { kind: "none", isTokens, text: "—" };
      const completionRatio = num(entry?.completionRatio) > 0 ? num(entry.completionRatio) : 1;
      if (isTokens) {
        const input = 1_000_000 * ratio * g;
        const output = input * completionRatio;
        const inputText = formatQuotaUnits(input);
        const outputText = formatQuotaUnits(output);
        const rawCached = num(entry?.cacheRatio);
        const cached = Number.isFinite(rawCached) && rawCached >= 0 ? 1_000_000 * ratio * rawCached * g : undefined;
        return {
          kind: "tokens",
          input,
          output,
          ...(cached === undefined ? {} : { cached, cachedText: formatQuotaUnits(cached) }),
          isTokens: true,
          inputText,
          outputText,
          unitText: "额度/1M",
          text: `${inputText} / ${outputText} 额度`,
        };
      }
      const input = (1_000_000 / perUnit) * ratio * rate * g;
      const output = input * completionRatio;
      const inputText = `${symbol}${splitMoney(input)}`;
      const outputText = `${symbol}${splitMoney(output)}`;
      const rawCached = num(entry?.cacheRatio);
      const cached = Number.isFinite(rawCached) && rawCached >= 0 ? input * rawCached : undefined;
      return {
        kind: "tokens",
        input,
        output,
        ...(cached === undefined ? {} : { cached, cachedText: `${symbol}${splitMoney(cached)}` }),
        isTokens: false,
        inputText,
        outputText,
        unitText: "/1M",
        text: `${inputText} / ${outputText}`,
      };
    }

    /** Shared balance derivation for hero, composer badge, sidebar item, and nudge (never multiplied by groupRatio). */
    function balanceOf(state) {
      const moneyInfo = (state && state.money) || {};
      const isTokens = isTokensMoney(moneyInfo);
      const symbol = isTokens ? "" : (typeof moneyInfo.symbol === "string" ? moneyInfo.symbol : "");
      const perUnit = num(moneyInfo.quotaPerUnit) > 0 ? num(moneyInfo.quotaPerUnit) : 500000;
      const rate = num(moneyInfo.rate) > 0 ? num(moneyInfo.rate) : 1;
      const quota = num(state && state.quota);
      const used = num(state && state.usedQuota);
      const credit = Number.isFinite(quota) ? (quota / perUnit) * rate : Number.NaN;
      const spent = Number.isFinite(used) ? (used / perUnit) * rate : Number.NaN;
      const known = Number.isFinite(quota);
      const spentKnown = Number.isFinite(used);
      const creditText = !known
        ? "—"
        : isTokens
          ? `${formatQuotaUnits(quota)} 额度`
          : `${symbol}${splitMoney(credit)}`;
      const spentText = !spentKnown
        ? "—"
        : isTokens
          ? `${formatQuotaUnits(used)} 额度`
          : `${symbol}${splitMoney(spent)}`;
      return {
        symbol,
        isTokens,
        quota,
        used,
        credit,
        spent,
        creditText,
        spentText,
        known,
        spentKnown,
        low: known && (isTokens ? (quota > 0 && quota < perUnit) : (credit > 0 && credit < 1)),
        empty: known && quota <= 0,
      };
    }

    // -------------------------------------------------------------- styles

    const STYLE_ID = "dshapi-styles-v2";

    const STYLES_CSS = `
[data-dshapi] {
  --da-ink: var(--dsw-alias-label-primary, #111418);
  --da-surface: var(--dsw-alias-bg-layer-1, #ffffff);
  --da-inset: var(--dsw-alias-bg-module-platform, #f3f4f6);
  --da-card: var(--dsw-alias-card-fill, #f8f9fb);
  --da-tile: var(--dsw-alias-card-tile-fill, #ffffff);
  --da-ink-2: color-mix(in srgb, var(--da-ink) 82%, var(--da-surface));
  --da-ink-3: color-mix(in srgb, var(--da-ink) 68%, var(--da-surface));
  --da-ink-4: color-mix(in srgb, var(--da-ink) 60%, var(--da-surface));
  --da-border-1: color-mix(in srgb, var(--da-ink) 14%, var(--da-surface));
  --da-border-2: color-mix(in srgb, var(--da-ink) 23%, var(--da-surface));
  --da-separator: color-mix(in srgb, var(--da-ink) 10%, var(--da-surface));
  --da-brand-raw: var(--dsw-alias-brand-primary-new-colorprimary-new-color, var(--dsw-alias-link, #2563eb));
  --da-brand: color-mix(in srgb, var(--da-brand-raw) 65%, #0b2460);
  --da-brand-hover: color-mix(in srgb, var(--da-brand-raw) 55%, #071947);
  --da-brand-active: color-mix(in srgb, var(--da-brand-raw) 48%, #051236);
  --da-brand-ink: #ffffff;
  --da-accent-ink: color-mix(in srgb, var(--da-brand-raw) 56%, var(--da-ink));
  --da-link: var(--da-accent-ink);
  --da-focus: var(--da-accent-ink);
  --da-good-raw: var(--dsw-alias-state-success-primary, #107c41);
  --da-warn-raw: var(--dsw-alias-state-warn-primary, #d97706);
  --da-bad-raw: var(--dsw-alias-state-error-primary, #c6281c);
  --da-good: color-mix(in srgb, var(--da-good-raw) 56%, var(--da-ink));
  --da-warn: color-mix(in srgb, var(--da-warn-raw) 46%, var(--da-ink));
  --da-bad: color-mix(in srgb, var(--da-bad-raw) 62%, var(--da-ink));
  --da-toast-bad-bg: #b42318;
  --da-hover: var(--dsw-alias-interactive-bg-hover, rgba(15, 17, 21, 0.04));
  --da-hover-solid: var(--dsw-alias-interactive-bg-hover-solid, rgba(15, 17, 21, 0.08));
  --da-skeleton: var(--dsw-alias-bg-skeleton, rgba(15, 17, 21, 0.06));
  --da-radius-lg: 10px;
  --da-radius-md: 8px;
  --da-radius-sm: 6px;
  --da-radius-xs: 4px;
  --da-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  color: var(--da-ink);
  font-size: 14px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
  min-width: 0;
}

[data-dshapi] * { box-sizing: border-box; }
[data-dshapi] svg { flex-shrink: 0; }

[data-dshapi] .da-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  width: 100%;
  container-type: inline-size;
}

/* ---------------------------------------------------------------- hero */

[data-dshapi] .da-hero {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: var(--da-radius-lg);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  min-width: 0;
}

[data-dshapi] .da-hero-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  flex-wrap: nowrap;
}

[data-dshapi] .da-hero-id {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

[data-dshapi] .da-hero-mark {
  width: 24px;
  height: 24px;
  border-radius: var(--da-radius-sm);
  background: color-mix(in srgb, var(--da-brand-raw) 12%, var(--da-surface));
  color: var(--da-accent-ink);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}

[data-dshapi] .da-hero-titles {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

[data-dshapi] .da-hero-name {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--da-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 0 1 auto;
}

[data-dshapi] .da-hero-host {
  font-family: var(--da-mono);
  font-size: 12.5px;
  line-height: 1.35;
  color: var(--da-ink-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
  min-width: 0;
  flex: 0 1 auto;
}

[data-dshapi] .da-hero-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}

[data-dshapi] .da-hero-balance {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  flex-wrap: nowrap;
  padding-top: 8px;
  border-top: 1px solid var(--da-separator);
  min-width: 0;
}

[data-dshapi] .da-amount {
  display: flex;
  align-items: baseline;
  gap: 4px 8px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 auto;
}

[data-dshapi] .da-amount-primary {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
[data-dshapi] .da-amount-primary .da-chip {
  align-self: center;
}

[data-dshapi] .da-amount-value {
  font-size: 21px;
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.2;
  color: var(--da-ink);
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-amount-sub {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  flex-wrap: wrap;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--da-ink-3);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-hero-cta {
  flex: 0 0 auto;
}

[data-dshapi] .da-hero-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 14px;
  font-size: 12.5px;
  color: var(--da-ink-3);
  min-width: 0;
}

[data-dshapi] .da-hero-meta-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-hero-meta-label {
  flex: 0 0 auto;
  white-space: nowrap;
}

[data-dshapi] .da-hero-meta-item strong {
  flex: 0 1 auto;
  min-width: 0;
  font-weight: 500;
  color: var(--da-ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

[data-dshapi] .da-hero-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  font-size: 12.5px;
  color: var(--da-ink-2);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-hero-notice > span:first-child {
  flex: 1 1 160px;
  min-width: 0;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-hero-notice.is-warn {
  background: color-mix(in srgb, var(--da-warn-raw) 10%, var(--da-surface));
  color: var(--da-warn);
}

/* ------------------------------------------------------------- controls */

[data-dshapi] .da-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 34px;
  padding: 0 13px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-tile);
  color: var(--da-ink);
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 500;
  font-variant-numeric: inherit;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  max-width: 100%;
  transition: background 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
}

[data-dshapi] .da-btn:hover:not(:disabled) { background: var(--da-hover-solid); }
[data-dshapi] .da-btn:active:not(:disabled) { transform: translateY(0.5px); }
[data-dshapi] .da-btn:disabled { opacity: 0.48; cursor: not-allowed; }

[data-dshapi] .da-btn.is-primary {
  background: var(--da-brand);
  border-color: transparent;
  color: var(--da-brand-ink);
  font-weight: 500;
}

[data-dshapi] .da-btn.is-primary:hover:not(:disabled) {
  background: var(--da-brand-hover);
}

[data-dshapi] .da-btn.is-primary:active:not(:disabled) {
  background: var(--da-brand-active);
}

[data-dshapi] .da-btn.is-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--da-ink-2);
  padding: 0 8px;
}

[data-dshapi] .da-btn.is-ghost:hover:not(:disabled) {
  background: var(--da-hover);
  color: var(--da-ink);
}

[data-dshapi] .da-btn.is-danger {
  color: var(--da-bad);
  border-color: color-mix(in oklab, var(--da-bad) 34%, var(--da-border-2));
  background: transparent;
}

[data-dshapi] .da-btn.is-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(198, 40, 28, 0.08));
}

[data-dshapi] .da-btn.is-sm { height: 28px; padding: 0 10px; font-size: 12.5px; }
[data-dshapi] .da-btn.is-ghost.is-sm { padding: 0 7px; }
[data-dshapi] .da-btn.is-icon { width: 28px; padding: 0; }
[data-dshapi] .da-btn.is-lg { height: 38px; font-size: 14px; }
[data-dshapi] .da-btn.is-block {
  width: 100%;
  height: auto;
  min-height: 34px;
  padding-top: 6px;
  padding-bottom: 6px;
  white-space: normal;
  text-align: center;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
[data-dshapi] .da-btn.is-lg.is-block { min-height: 38px; }

[data-dshapi] .da-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
  width: 100%;
}

[data-dshapi] .da-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--da-ink-2);
}

[data-dshapi] .da-hint {
  font-size: 12.5px;
  color: var(--da-ink-3);
  line-height: 1.5;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

[data-dshapi] .da-field-error {
  font-size: 12.5px;
  color: var(--da-bad);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-field-ok {
  font-size: 12.5px;
  color: var(--da-good);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-input-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  position: relative;
}

[data-dshapi] .da-input {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  height: 36px;
  padding: 0 11px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-surface);
  color: var(--da-ink);
  font-family: inherit;
  font-size: 14px;
  font-variant-numeric: inherit;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

[data-dshapi] .da-input::placeholder { color: var(--da-ink-4); }
[data-dshapi] .da-input:focus { border-color: var(--da-brand); }
[data-dshapi] .da-input:focus-visible {
  outline: none;
  border-color: var(--da-brand);
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--da-brand) 16%, transparent);
}
[data-dshapi] .da-input[aria-invalid="true"] {
  border-color: var(--da-bad);
}
[data-dshapi] .da-input[aria-invalid="true"]:focus-visible {
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--da-bad) 16%, transparent);
}
[data-dshapi] .da-input.is-mono { font-family: var(--da-mono); font-size: 13px; }
[data-dshapi] .da-input.is-sm { height: 30px; font-size: 13px; padding: 0 9px; }
[data-dshapi] .da-input.has-trailing { padding-right: 34px; }

[data-dshapi] .da-input-trailing {
  position: absolute;
  right: 5px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: var(--da-ink-3);
  cursor: pointer;
}
[data-dshapi] .da-input-trailing:hover {
  background: var(--da-hover);
  color: var(--da-ink);
}

[data-dshapi] .da-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--da-link);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.4;
  text-decoration: none;
  cursor: pointer;
  border-radius: 2px;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-link:hover { text-decoration: underline; text-underline-offset: 3px; }

[data-dshapi] .da-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

[data-dshapi] .da-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

[data-dshapi] .da-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

[data-dshapi] .da-kv {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

[data-dshapi] .da-kv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 0;
  border-bottom: 1px solid var(--da-separator);
  min-width: 0;
}
[data-dshapi] .da-kv-row > .da-label {
  flex: 0 0 auto;
  white-space: nowrap;
}
[data-dshapi] .da-kv-row:first-child { padding-top: 2px; }
[data-dshapi] .da-kv-row:last-child { border-bottom: none; padding-bottom: 2px; }

[data-dshapi] .da-kv-value {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  font-size: 13.5px;
  color: var(--da-ink);
  text-align: right;
  overflow-wrap: anywhere;
  word-break: break-word;
}
[data-dshapi] .da-kv-value .da-hero-host {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* ---------------------------------------------------------------- tabs */

[data-dshapi] .da-tabs {
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: var(--da-radius-md);
  background: var(--da-inset);
  border: 1px solid var(--da-border-1);
  overflow-x: auto;
  scrollbar-width: none;
}
[data-dshapi] .da-tabs::-webkit-scrollbar { display: none; }

[data-dshapi] .da-tabpanel { display: contents; }

[data-dshapi] .da-tab {
  flex: 1 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: none;
  border-radius: var(--da-radius-sm);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  font-variant-numeric: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease;
}

[data-dshapi] .da-tab:hover { color: var(--da-ink); }
[data-dshapi] .da-tab[aria-selected="true"] {
  background: var(--da-surface);
  color: var(--da-ink);
  font-weight: 600;
  box-shadow: 0 1px 2px var(--dsw-alias-bg-mask-2, rgba(15, 17, 21, 0.08));
}

[data-dshapi] .da-tab-count {
  font-size: 12px;
  font-weight: 500;
  color: var(--da-ink-3);
}

[data-dshapi] .da-tab-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--da-warn);
  flex: 0 0 auto;
}

/* ---------------------------------------------------------------- card */

[data-dshapi] .da-card {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 14px 15px;
  border-radius: var(--da-radius-md);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  min-width: 0;
}

[data-dshapi] .da-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px 8px;
  flex-wrap: wrap;
  min-width: 0;
}

[data-dshapi] .da-card-head > .da-inline {
  flex: 0 0 auto;
  margin-left: auto;
  flex-wrap: wrap;
}

[data-dshapi] .da-card-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 7px;
  flex: 1 1 140px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--da-ink);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-card-head:has(> .da-inline) .da-card-title {
  padding-top: 2px;
}

[data-dshapi] .da-card-heading {
  flex: 0 0 auto;
  white-space: nowrap;
}

[data-dshapi] .da-card-note {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--da-ink-3);
  font-weight: 400;
  overflow-wrap: anywhere;
  word-break: break-word;
}
[data-dshapi] .da-card-note.is-warn { color: var(--da-warn); font-weight: 500; }
[data-dshapi] .da-card-note.is-bad { color: var(--da-bad); font-weight: 500; }

[data-dshapi] .da-card-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  margin: 0;
  padding: 4px 2px;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  font-variant-numeric: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: background 140ms ease;
}
[data-dshapi] .da-card-toggle:hover { background: var(--da-hover); }

[data-dshapi] .da-card-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--da-ink-3);
  flex: 0 0 auto;
}

/* ---------------------------------------------------------- disclosure */

[data-dshapi] .da-disclosure {
  padding-top: 8px;
  border-top: 1px solid var(--da-separator);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-disclosure-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  margin: 0;
  padding: 5px 4px;
  border-radius: var(--da-radius-xs);
  list-style: none;
  cursor: pointer;
  min-width: 0;
  transition: background 140ms ease;
}
[data-dshapi] .da-disclosure-summary::-webkit-details-marker { display: none; }
[data-dshapi] .da-disclosure-summary:hover { background: var(--da-hover); }

[data-dshapi] .da-disclosure-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 500;
  color: var(--da-ink-2);
  flex: 0 0 auto;
}

[data-dshapi] .da-disclosure-chevron {
  display: inline-flex;
  align-items: center;
  color: var(--da-ink-3);
  transition: transform 140ms ease;
}
[data-dshapi] .da-disclosure[open] > .da-disclosure-summary .da-disclosure-chevron {
  transform: rotate(90deg);
}

[data-dshapi] .da-disclosure-meta {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: right;
}

[data-dshapi] .da-disclosure-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
  padding: 9px 11px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  min-width: 0;
}

/* ---------------------------------------------------------------- chips */

[data-dshapi] .da-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border-radius: var(--da-radius-xs);
  background: var(--da-inset);
  color: var(--da-ink-2);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  max-width: 100%;
  line-height: 1;
}

[data-dshapi] .da-chip.is-accent {
  background: color-mix(in srgb, var(--da-brand-raw) 12%, var(--da-surface));
  color: var(--da-accent-ink);
}
[data-dshapi] .da-chip.is-good {
  background: color-mix(in srgb, var(--da-good-raw) 11%, var(--da-surface));
  color: var(--da-good);
}
[data-dshapi] .da-chip.is-warn {
  background: color-mix(in srgb, var(--da-warn-raw) 12%, var(--da-surface));
  color: var(--da-warn);
}
[data-dshapi] .da-chip.is-bad {
  background: color-mix(in srgb, var(--da-bad-raw) 11%, var(--da-surface));
  color: var(--da-bad);
}

/* ---------------------------------------------------------- models list */

[data-dshapi] .da-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-search {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-surface);
  color: var(--da-ink-3);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

[data-dshapi] .da-search:focus-within {
  border-color: var(--da-brand);
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--da-brand) 14%, transparent);
}

[data-dshapi] .da-search input {
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--da-ink);
  font-family: inherit;
  font-size: 13.5px;
  font-variant-numeric: inherit;
}

[data-dshapi] .da-search input::placeholder { color: var(--da-ink-4); }
[data-dshapi] .da-search input:focus,
[data-dshapi] .da-search input:focus-visible { outline: none; }

[data-dshapi] .da-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

[data-dshapi] .da-filter {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-1);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  font-variant-numeric: inherit;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, border-color 140ms ease;
}

[data-dshapi] .da-filter:hover { background: var(--da-hover); color: var(--da-ink); }
[data-dshapi] .da-filter[aria-pressed="true"] {
  background: color-mix(in srgb, var(--da-brand-raw) 13%, var(--da-surface));
  border-color: color-mix(in srgb, var(--da-brand-raw) 36%, var(--da-border-1));
  color: var(--da-accent-ink);
  font-weight: 600;
}

[data-dshapi] .da-models-meta {
  flex-wrap: wrap;
  gap: 6px 10px;
}

[data-dshapi] .da-price-basis {
  display: inline-flex;
  align-items: center;
  color: var(--da-ink-3);
  font-size: 12px;
  font-weight: 400;
  line-height: 1.4;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-models {
  display: flex;
  flex-direction: column;
  border-radius: var(--da-radius-md);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  overflow: hidden;
  min-width: 0;
}

[data-dshapi] .da-model {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 11px 13px;
  border-bottom: 1px solid var(--da-separator);
  background: transparent;
  transition: background 120ms ease;
  min-width: 0;
}
[data-dshapi] .da-model:last-child { border-bottom: none; }
[data-dshapi] .da-model:hover { background: var(--da-hover); }

[data-dshapi] .da-model.is-off { background: color-mix(in oklab, var(--da-inset) 50%, transparent); }
[data-dshapi] .da-model.is-off .da-model-id,
[data-dshapi] .da-model.is-off .da-price-num { color: var(--da-ink-3); }

[data-dshapi] .da-model-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
}

[data-dshapi] .da-model-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 auto;
}

[data-dshapi] .da-model-title-row {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

[data-dshapi] .da-pin-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-left: -3px;
  padding: 0;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: var(--da-ink-4);
  cursor: pointer;
  flex: 0 0 auto;
  transition: color 120ms ease, background 120ms ease;
}
[data-dshapi] .da-pin-btn:hover { background: var(--da-hover-solid); color: var(--da-ink); }
[data-dshapi] .da-pin-btn.is-pinned { color: var(--da-warn); }

[data-dshapi] .da-model-id {
  font-family: var(--da-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--da-ink);
  overflow-wrap: anywhere;
  min-width: 0;
}

[data-dshapi] .da-model-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  padding-left: 22px;
}

[data-dshapi] .da-ctx-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  margin-left: -6px;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
[data-dshapi] .da-ctx-btn:hover { background: var(--da-hover-solid); color: var(--da-ink); }
[data-dshapi] .da-ctx-btn.is-custom { color: var(--da-accent-ink); }
[data-dshapi] .da-ctx-btn svg { opacity: 0.72; }
[data-dshapi] .da-ctx-btn:hover svg { opacity: 1; }

[data-dshapi] .da-cap {
  font-size: 12.5px;
  color: var(--da-ink-3);
  white-space: nowrap;
}

[data-dshapi] .da-model-side {
  display: flex;
  align-items: center;
  gap: 14px;
  flex: 0 0 auto;
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-price-grid {
  display: grid;
  grid-template-columns: 16px minmax(64px, 1fr) auto;
  align-items: baseline;
  column-gap: 6px;
  row-gap: 1px;
  min-width: 132px;
  padding: 0;
  font-family: var(--da-mono);
  font-size: 12.5px;
  line-height: 1.4;
  flex: 0 1 auto;
  max-width: 100%;
}

[data-dshapi] .da-price-dir {
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  color: var(--da-ink-3);
  text-align: left;
}
[data-dshapi] .da-price-dir.is-in { color: var(--da-ink-2); }
[data-dshapi] .da-price-dir.is-out { color: var(--da-ink-3); }
[data-dshapi] .da-price-dir.is-cache { color: var(--da-ink-3); }

[data-dshapi] .da-price-num {
  color: var(--da-ink);
  font-weight: 600;
  text-align: right;
  white-space: nowrap;
  overflow-wrap: anywhere;
}
[data-dshapi] .da-price-num.is-out {
  color: var(--da-ink-2);
  font-weight: 500;
}
[data-dshapi] .da-price-num.is-cache {
  color: var(--da-ink-2);
  font-weight: 500;
}
[data-dshapi] .da-price-num.is-call {
  color: var(--da-ink);
  font-weight: 600;
}

[data-dshapi] .da-price-unit {
  font-size: 12px;
  color: var(--da-ink-3);
  text-align: left;
  white-space: nowrap;
}

[data-dshapi] .da-price-single {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  min-width: 132px;
  padding: 0;
  line-height: 1.4;
  text-align: right;
  flex: 0 1 auto;
  max-width: 100%;
}

[data-dshapi] .da-price-call-line {
  display: inline-flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 3px;
  flex-wrap: wrap;
  font-family: var(--da-mono);
  font-size: 12.5px;
}

[data-dshapi] .da-price-empty {
  min-width: 132px;
  text-align: right;
  font-size: 12px;
  color: var(--da-ink-3);
}

[data-dshapi] .da-ctx-editor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  margin-left: 22px;
  padding: 8px 10px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
}

[data-dshapi] .da-row-action {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border: none;
  border-radius: var(--da-radius-xs);
  background: transparent;
  color: var(--da-link);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease;
}
[data-dshapi] .da-row-action:hover:not(:disabled) {
  background: var(--da-hover-solid);
  text-decoration: underline;
  text-underline-offset: 2px;
}
[data-dshapi] .da-row-action:disabled { opacity: 0.45; cursor: not-allowed; }

/* ----------------------------------------------------- default selector */

[data-dshapi] .da-default-bar {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px;
  border-radius: var(--da-radius-md);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  min-width: 0;
}

[data-dshapi] .da-default-bar.is-guide {
  border-color: color-mix(in oklab, var(--da-brand) 30%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-brand) 4%, var(--da-surface));
}

[data-dshapi] .da-default-bar.is-warn {
  border-color: color-mix(in oklab, var(--da-warn) 34%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-warn) 6%, var(--da-surface));
}

[data-dshapi] .da-default-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

[data-dshapi] .da-default-title {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 6px;
  flex: 1 1 150px;
  min-width: 0;
  max-width: 100%;
  font-size: 13px;
  font-weight: 600;
  color: var(--da-ink);
}

[data-dshapi] .da-default-title > span:first-child {
  flex: 0 0 auto;
  white-space: nowrap;
}

[data-dshapi] .da-default-id {
  font-family: var(--da-mono);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--da-ink);
  padding: 1px 6px;
  border-radius: var(--da-radius-xs);
  background: var(--da-inset);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

[data-dshapi] .da-default-id.is-missing {
  color: var(--da-warn);
  text-decoration: line-through;
}

[data-dshapi] .da-default-unset {
  font-size: 12.5px;
  font-weight: 400;
  color: var(--da-ink-3);
}

[data-dshapi] .da-select {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-surface);
  color: var(--da-ink);
  font-family: var(--da-mono);
  font-size: 13px;
  color-scheme: inherit;
  cursor: pointer;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

[data-dshapi] .da-select:disabled { opacity: 0.55; cursor: not-allowed; }
[data-dshapi] .da-select:focus { border-color: var(--da-brand); }
[data-dshapi] .da-select:focus-visible {
  outline: none;
  border-color: var(--da-brand);
  box-shadow: 0 0 0 3px color-mix(in oklab, var(--da-brand) 16%, transparent);
}
[data-dshapi] .da-select option {
  background: var(--da-surface);
  color: var(--da-ink);
}

[data-dshapi] .da-default-confirm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 11px;
  border-radius: var(--da-radius-sm);
  border: 1px solid color-mix(in oklab, var(--da-brand) 28%, var(--da-border-1));
  background: var(--da-inset);
  min-width: 0;
}

[data-dshapi] .da-default-confirm.is-in-row {
  margin-top: 2px;
  margin-left: 22px;
}

[data-dshapi] .da-default-confirm-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--da-ink);
  overflow-wrap: anywhere;
}

/* ---------------------------------------------------------- onboarding */

[data-dshapi] .da-steps {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  font-size: 12.5px;
  color: var(--da-ink-3);
  padding: 0 2px;
}

[data-dshapi] .da-step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

[data-dshapi] .da-step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 1px solid var(--da-border-2);
  font-size: 12px;
  font-weight: 600;
  color: var(--da-ink-3);
  flex: 0 0 auto;
}

[data-dshapi] .da-step.is-active {
  color: var(--da-ink);
  font-weight: 600;
}
[data-dshapi] .da-step.is-active .da-step-num {
  background: var(--da-brand);
  border-color: var(--da-brand);
  color: var(--da-brand-ink);
}
[data-dshapi] .da-step.is-done {
  color: var(--da-ink-2);
}
[data-dshapi] .da-step.is-done .da-step-num {
  border-color: color-mix(in oklab, var(--da-good) 45%, transparent);
  background: color-mix(in oklab, var(--da-good) 12%, transparent);
  color: var(--da-good);
}
[data-dshapi] .da-step-sep {
  color: var(--da-ink-4);
  user-select: none;
}

[data-dshapi] .da-site-reset {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 8px;
  border-top: 1px solid var(--da-separator);
}

/* --------------------------------------------------------------- switch */

[data-dshapi] .da-switch {
  position: relative;
  flex: 0 0 auto;
  width: 32px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 999px;
  background: var(--da-border-2);
  cursor: pointer;
  transition: background 150ms ease;
}

[data-dshapi] .da-switch[aria-checked="true"] { background: var(--da-brand); }

[data-dshapi] .da-switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--dsw-alias-switch-thumb, #ffffff);
  box-shadow: 0 1px 2px var(--dsw-alias-bg-mask-2, rgba(15, 17, 21, 0.24));
  transition: transform 150ms ease;
}

[data-dshapi] .da-switch[aria-checked="true"]::after { transform: translateX(14px); }

/* --------------------------------------------------------------- alerts */

[data-dshapi] .da-alert {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 9px 11px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-1);
  background: var(--da-inset);
  font-size: 13px;
  line-height: 1.5;
  color: var(--da-ink-2);
  min-width: 0;
}

[data-dshapi] .da-alert > svg { margin-top: 3px; }

[data-dshapi] .da-alert.is-error {
  border-color: color-mix(in srgb, var(--da-bad-raw) 30%, var(--da-border-1));
  background: color-mix(in srgb, var(--da-bad-raw) 8%, var(--da-surface));
  color: var(--da-bad);
}

[data-dshapi] .da-alert.is-warn {
  border-color: color-mix(in srgb, var(--da-warn-raw) 32%, var(--da-border-1));
  background: color-mix(in srgb, var(--da-warn-raw) 9%, var(--da-surface));
  color: var(--da-warn);
}

[data-dshapi] .da-alert.is-good {
  border-color: color-mix(in srgb, var(--da-good-raw) 30%, var(--da-border-1));
  background: color-mix(in srgb, var(--da-good-raw) 9%, var(--da-surface));
  color: var(--da-good);
}

[data-dshapi] .da-alert-body { flex: 1 1 160px; min-width: 0; overflow-wrap: anywhere; }
[data-dshapi] .da-alert-title { font-weight: 600; margin-bottom: 1px; }

/* ------------------------------------------------------------- findings */

[data-dshapi] .da-check {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 0;
  border-bottom: 1px solid var(--da-separator);
  min-width: 0;
}
[data-dshapi] .da-check:first-child { padding-top: 2px; }
[data-dshapi] .da-check:last-child { border-bottom: none; padding-bottom: 2px; }

[data-dshapi] .da-check-mark {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  margin-top: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
}

[data-dshapi] .da-check-mark.is-ok {
  background: color-mix(in srgb, var(--da-good-raw) 13%, var(--da-surface));
  color: var(--da-good);
}
[data-dshapi] .da-check-mark.is-warn {
  background: color-mix(in srgb, var(--da-warn-raw) 14%, var(--da-surface));
  color: var(--da-warn);
}
[data-dshapi] .da-check-mark.is-bad {
  background: color-mix(in srgb, var(--da-bad-raw) 12%, var(--da-surface));
  color: var(--da-bad);
}

[data-dshapi] .da-check-body { flex: 1 1 auto; min-width: 0; }
[data-dshapi] .da-check-label { font-size: 13.5px; font-weight: 500; color: var(--da-ink); }
[data-dshapi] .da-check-detail { font-size: 12.5px; color: var(--da-ink-3); overflow-wrap: anywhere; }

/* ---------------------------------------------------------------- table */

[data-dshapi] .da-table-wrap {
  position: relative;
  width: 100%;
  overflow-x: auto;
  min-width: 0;
  border-radius: var(--da-radius-xs);
  scrollbar-width: thin;
  scrollbar-color: var(--da-border-2) transparent;
  background:
    linear-gradient(90deg, var(--da-surface) 30%, transparent) left center,
    linear-gradient(270deg, var(--da-surface) 30%, transparent) right center,
    radial-gradient(farthest-side at 0 50%, color-mix(in oklab, var(--da-ink) 14%, transparent), transparent) left center,
    radial-gradient(farthest-side at 100% 50%, color-mix(in oklab, var(--da-ink) 14%, transparent), transparent) right center;
  background-repeat: no-repeat;
  background-size: 28px 100%, 28px 100%, 10px 100%, 10px 100%;
  background-attachment: local, local, scroll, scroll;
}

[data-dshapi] .da-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

[data-dshapi] .da-table th {
  text-align: left;
  font-weight: 500;
  font-size: 12px;
  color: var(--da-ink-3);
  padding: 5px 6px;
  border-bottom: 1px solid var(--da-separator);
  white-space: nowrap;
}

[data-dshapi] .da-table td {
  padding: 7px 6px;
  border-bottom: 1px solid var(--da-separator);
  color: var(--da-ink-2);
  vertical-align: middle;
}

[data-dshapi] .da-table tr:last-child td { border-bottom: none; }
[data-dshapi] .da-table td.da-col-time,
[data-dshapi] .da-table td.da-col-result { white-space: nowrap; }
[data-dshapi] .da-table td.is-mono {
  font-family: var(--da-mono);
  font-size: 12px;
  color: var(--da-ink);
  min-width: 110px;
  overflow-wrap: anywhere;
  word-break: break-word;
}
[data-dshapi] .da-table td.is-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
[data-dshapi] .da-table td.da-col-cost { font-weight: 500; color: var(--da-ink); }

/* ----------------------------------------------------------------- bars */

[data-dshapi] .da-bar-chart {
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-bars {
  display: grid;
  grid-template-columns: repeat(14, minmax(0, 1fr));
  align-items: end;
  gap: 4px;
  width: 100%;
  min-width: 0;
  height: 60px;
  padding-top: 6px;
  border-bottom: 1px solid var(--da-separator);
}

[data-dshapi] .da-bar-slot {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  height: 100%;
  min-width: 0;
  border-radius: 3px 3px 0 0;
  transition: background 120ms ease;
}
[data-dshapi] .da-bar-slot:hover {
  background: var(--da-hover);
}

[data-dshapi] .da-bar {
  width: 100%;
  max-width: 28px;
  min-height: 3px;
  border-radius: 3px 3px 0 0;
  background: color-mix(in oklab, var(--da-brand) 58%, transparent);
  transition: background 140ms ease;
}
[data-dshapi] .da-bar-slot:hover .da-bar,
[data-dshapi] .da-bar:hover {
  background: var(--da-brand);
}

[data-dshapi] .da-bar-tick {
  width: 100%;
  max-width: 28px;
  height: 2px;
  border-radius: 1px;
}
[data-dshapi] .da-bar-tick.is-empty {
  background: color-mix(in srgb, var(--da-ink) 12%, transparent);
}
[data-dshapi] .da-bar-tick.is-zero {
  background: var(--da-ink-4);
}
[data-dshapi] .da-bar-tick.is-negative {
  height: 3px;
  border-radius: 1.5px;
  background: var(--da-warn-raw);
}
[data-dshapi] .da-bar-tick.is-invalid {
  background: repeating-linear-gradient(90deg, var(--da-bad-raw) 0 2px, transparent 2px 4px);
}

[data-dshapi] .da-bar-axis {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 8px;
  font-size: 12px;
  color: var(--da-ink-3);
  margin-top: 5px;
  min-width: 0;
}
[data-dshapi] .da-bar-axis > span {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-bar-legend {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--da-ink-3);
  min-width: 0;
}

[data-dshapi] .da-bar-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-bar-legend-swatch {
  width: 10px;
  height: 3px;
  border-radius: 1.5px;
  flex: 0 0 auto;
}
[data-dshapi] .da-bar-legend-swatch.is-negative {
  background: var(--da-warn-raw);
}
[data-dshapi] .da-bar-legend-swatch.is-invalid {
  height: 2px;
  background: repeating-linear-gradient(90deg, var(--da-bad-raw) 0 2px, transparent 2px 4px);
}

[data-dshapi] .da-bar-details {
  margin-top: 8px;
}

[data-dshapi] .da-bar-detail-body {
  gap: 4px;
  padding: 7px 10px;
}

[data-dshapi] .da-bar-detail-note {
  font-size: 12px;
  color: var(--da-warn);
  line-height: 1.45;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--da-separator);
  overflow-wrap: anywhere;
}

[data-dshapi] .da-bar-detail-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

[data-dshapi] .da-bar-detail-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 2px 10px;
  padding: 4px 0;
  border-bottom: 1px solid var(--da-separator);
  font-size: 12px;
  line-height: 1.45;
  min-width: 0;
}
[data-dshapi] .da-bar-detail-row:first-child { padding-top: 0; }
[data-dshapi] .da-bar-detail-row:last-child { border-bottom: none; padding-bottom: 0; }

[data-dshapi] .da-bar-detail-date {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  color: var(--da-ink-2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex: 0 0 auto;
}

[data-dshapi] .da-bar-detail-today {
  font-size: 11px;
  font-weight: 500;
  color: var(--da-accent-ink);
}

[data-dshapi] .da-bar-detail-value {
  display: inline-flex;
  align-items: baseline;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 5px;
  margin-left: auto;
  font-family: var(--da-mono);
  font-weight: 500;
  color: var(--da-ink);
  text-align: right;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
[data-dshapi] .da-bar-detail-value.is-empty {
  font-family: inherit;
  font-weight: 400;
  color: var(--da-ink-3);
}
[data-dshapi] .da-bar-detail-value.is-zero {
  font-weight: 400;
  color: var(--da-ink-3);
}
[data-dshapi] .da-bar-detail-value.is-negative {
  color: var(--da-warn);
}
[data-dshapi] .da-bar-detail-value.is-invalid {
  font-family: inherit;
  font-weight: 500;
  color: var(--da-bad);
}

[data-dshapi] .da-bar-detail-tag {
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  color: var(--da-warn);
  white-space: nowrap;
}

@container (max-width: 400px) {
  [data-dshapi] .da-bars { gap: 2px; }
}

@media (max-width: 440px) {
  [data-dshapi] .da-bars { gap: 2px; }
}

@media (prefers-reduced-motion: reduce) {
  [data-dshapi] .da-bar-slot,
  [data-dshapi] .da-bar { transition: none; }
}

@media (forced-colors: active) {
  [data-dshapi] .da-bar { background: Highlight; }
  [data-dshapi] .da-bar-tick.is-empty { background: GrayText; }
  [data-dshapi] .da-bar-tick.is-zero { background: CanvasText; }
  [data-dshapi] .da-bar-tick.is-negative,
  [data-dshapi] .da-bar-legend-swatch.is-negative { background: Mark; }
  [data-dshapi] .da-bar-tick.is-invalid,
  [data-dshapi] .da-bar-legend-swatch.is-invalid { background: CanvasText; }
}

/* ------------------------------------------------------ connect & login */

[data-dshapi] .da-onboard-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 2px 2px 4px;
  min-width: 0;
}

[data-dshapi] .da-onboard-brand {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
  flex: 1 1 auto;
}

[data-dshapi] .da-brand-badge {
  width: 34px;
  height: 34px;
  border-radius: var(--da-radius-md);
  background: color-mix(in srgb, var(--da-brand-raw) 12%, var(--da-surface));
  color: var(--da-accent-ink);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  margin-top: 1px;
}

[data-dshapi] .da-login-title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  color: var(--da-ink);
}

[data-dshapi] .da-login-sub {
  font-size: 13.5px;
  color: var(--da-ink-2);
  line-height: 1.5;
}

[data-dshapi] .da-site-grid {
  display: flex;
  flex-direction: column;
  border-radius: var(--da-radius-lg);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  overflow: hidden;
  min-width: 0;
}

[data-dshapi] .da-site-option {
  display: flex;
  flex-direction: column;
  gap: 11px;
  padding: 15px 16px;
  background: transparent;
  min-width: 0;
}

[data-dshapi] .da-site-option + .da-site-option {
  border-top: 1px solid var(--da-separator);
}

[data-dshapi] .da-site-option-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  min-width: 0;
}

[data-dshapi] .da-site-option-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--da-ink);
}

[data-dshapi] .da-site-option-sub {
  font-size: 12.5px;
  color: var(--da-ink-3);
  margin-top: 2px;
}

[data-dshapi] .da-site-domain-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  min-width: 0;
}

[data-dshapi] .da-site-domain {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--da-mono);
  font-size: 13px;
  font-weight: 500;
  color: var(--da-ink-2);
  overflow-wrap: anywhere;
}

[data-dshapi] .da-site-input-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
[data-dshapi] .da-site-input-row .da-field {
  flex: 1 1 auto;
  min-width: 0;
}
[data-dshapi] .da-site-input-action {
  margin-top: 22px;
  flex: 0 0 auto;
}

[data-dshapi] .da-site-facts {
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 13px;
  color: var(--da-ink-2);
  line-height: 1.5;
}

[data-dshapi] .da-site-bar-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  flex: 0 0 auto;
}

[data-dshapi] .da-pricing-link {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  max-width: 100%;
}

[data-dshapi] .da-default-note-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px 12px;
  flex-wrap: wrap;
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-default-note-row > .da-hint {
  flex: 1 1 180px;
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-login-card {
  display: flex;
  flex-direction: column;
  gap: 13px;
  padding: 16px;
  border-radius: var(--da-radius-lg);
  border: 1px solid var(--da-border-1);
  background: var(--da-surface);
  min-width: 0;
}

[data-dshapi] .da-site-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--da-separator);
  min-width: 0;
}

[data-dshapi] .da-site-bar-info {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1 1 auto;
}

[data-dshapi] .da-site-editor {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-signin-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  min-width: 0;
}

[data-dshapi] .da-legal-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  padding: 8px 10px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  font-size: 12.5px;
  color: var(--da-ink-2);
  line-height: 1.45;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-register-bar {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-top: 11px;
  border-top: 1px solid var(--da-separator);
  font-size: 13px;
  color: var(--da-ink-2);
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-register-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
}

[data-dshapi] .da-footnote {
  font-size: 12.5px;
  color: var(--da-ink-3);
  line-height: 1.55;
  padding: 0 2px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* ----------------------------------------------------------- recharge */

[data-dshapi] .da-topup-facts {
  display: flex;
  flex-direction: column;
  padding-top: 4px;
  border-top: 1px solid var(--da-separator);
}
[data-dshapi] .da-topup-facts .da-kv-row { padding: 5px 0; }
[data-dshapi] .da-topup-facts .da-label,
[data-dshapi] .da-topup-facts .da-kv-value { font-size: 13px; }

[data-dshapi] .da-topup-pending {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 11px 12px;
  border-radius: var(--da-radius-sm);
  border: 1px solid color-mix(in oklab, var(--da-brand) 32%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-brand) 7%, transparent);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-recharge-receipt {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--da-radius-lg);
  border: 1px solid color-mix(in oklab, var(--da-good-raw) 38%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-good-raw) 6%, var(--da-surface));
  min-width: 0;
}

[data-dshapi] .da-recharge-receipt.is-warn {
  border-color: color-mix(in oklab, var(--da-warn-raw) 42%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-warn-raw) 7%, var(--da-surface));
}

[data-dshapi] .da-recharge-receipt-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-recharge-receipt-badge {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--da-good);
  background: color-mix(in oklab, var(--da-good-raw) 14%, transparent);
}

[data-dshapi] .da-recharge-receipt.is-warn .da-recharge-receipt-badge {
  color: var(--da-warn);
  background: color-mix(in oklab, var(--da-warn-raw) 16%, transparent);
}

[data-dshapi] .da-recharge-receipt-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--da-ink);
  line-height: 1.3;
  min-width: 0;
  overflow-wrap: anywhere;
}

[data-dshapi] .da-recharge-receipt-facts {
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--da-separator);
  border-bottom: 1px solid var(--da-separator);
  padding: 4px 0;
}

[data-dshapi] .da-recharge-receipt-facts .da-kv-row {
  padding: 5px 0;
}

[data-dshapi] .da-recharge-receipt-delta {
  color: var(--da-good);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

[data-dshapi] .da-recharge-receipt-balance {
  color: var(--da-ink);
  font-size: 16px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

[data-dshapi] .da-recharge-receipt-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

[data-dshapi] .da-recharge-receipt-primary {
  flex: 1 1 180px;
}

[data-dshapi] .da-code-box {
  display: flex;
  align-items: center;
  height: 32px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-inset);
  color: var(--da-ink);
  font-family: var(--da-mono);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

[data-dshapi] .da-key-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

[data-dshapi] .da-key-bar.is-revealed {
  flex-wrap: wrap;
  align-items: flex-start;
}

[data-dshapi] .da-code-box.da-key-value {
  min-height: 36px;
  height: auto;
  padding: 7px 10px;
  line-height: 1.45;
  flex: 1 1 160px;
}

[data-dshapi] .da-code-box.da-key-value.is-revealed {
  flex: 1 1 100%;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  word-break: break-all;
  user-select: all;
  -webkit-user-select: all;
  background: var(--da-surface);
  border-color: color-mix(in oklab, var(--da-brand) 44%, var(--da-border-2));
}

[data-dshapi] .da-key-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

[data-dshapi] .da-key-bar.is-revealed .da-key-actions {
  margin-left: auto;
}

[data-dshapi] .da-btn.da-key-eye {
  min-width: 36px;
  width: 36px;
  height: 36px;
  padding: 0;
  flex-shrink: 0;
}

[data-dshapi] .da-btn.da-key-copy {
  height: 36px;
  padding: 0 12px;
  flex-shrink: 0;
  white-space: nowrap;
}

[data-dshapi] .da-key-reveal-note {
  font-size: 12px;
  color: var(--da-warn);
  line-height: 1.45;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
}

[data-dshapi] .da-key-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding-top: 8px;
  border-top: 1px solid var(--da-separator);
  min-width: 0;
}

[data-dshapi] .da-confirm-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-2);
  background: var(--da-inset);
  min-width: 0;
  max-width: 100%;
}

[data-dshapi] .da-confirm-box.is-danger {
  border-color: color-mix(in oklab, var(--da-bad) 36%, var(--da-border-1));
  background: color-mix(in oklab, var(--da-bad) 6%, var(--da-inset));
}

[data-dshapi] .da-confirm-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

/* -------------------------------------------------------------- events */

[data-dshapi] .da-events {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 200px;
  overflow-y: auto;
  min-width: 0;
  border-radius: var(--da-radius-xs);
  scrollbar-width: thin;
  scrollbar-color: var(--da-border-2) transparent;
}

[data-dshapi] .da-event {
  display: grid;
  grid-template-columns: 6px 60px minmax(0, 1fr);
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
  min-width: 0;
}

[data-dshapi] .da-event-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--da-good);
  align-self: center;
}
[data-dshapi] .da-event-dot.is-warn { background: var(--da-warn); }
[data-dshapi] .da-event-time { color: var(--da-ink-3); white-space: nowrap; }
[data-dshapi] .da-event-text { color: var(--da-ink-2); overflow-wrap: anywhere; }

/* -------------------------------------------------------------- pre/skel */

[data-dshapi] .da-pre {
  margin: 0;
  padding: 10px 12px;
  border-radius: var(--da-radius-sm);
  background: var(--da-inset);
  font-family: var(--da-mono);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--da-ink-2);
}

[data-dshapi] .da-skel {
  border-radius: var(--da-radius-md);
  background: var(--da-skeleton);
  animation: da-pulse 1.4s ease-in-out infinite;
}

@keyframes da-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

@keyframes da-spin {
  to { transform: rotate(360deg); }
}

/* ---------------------------------------------------------------- toasts */

[data-dshapi] .da-toasts {
  position: sticky;
  bottom: 8px;
  display: flex;
  justify-content: center;
  pointer-events: none;
  z-index: 4;
  margin-top: -4px;
}

[data-dshapi] .da-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: min(100%, 460px);
  padding: 7px 12px;
  border-radius: 999px;
  background: var(--dsw-alias-toast-bg, #1f2328);
  color: var(--dsw-alias-toast-label, #ffffff);
  font-size: 12.5px;
  line-height: 1.4;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  pointer-events: auto;
  box-shadow: 0 4px 14px var(--dsw-alias-bg-mask-1, rgba(15, 17, 21, 0.18));
}

[data-dshapi] .da-toast.is-bad {
  border-radius: var(--da-radius-md);
  background: var(--da-toast-bad-bg);
  color: #ffffff;
}

/* ---------------------------------------------------- sidebar & composer */

[data-dshapi] .da-sidebar {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border-radius: var(--da-radius-sm);
  border: 1px solid var(--da-border-1);
  background: transparent;
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: 12px;
  font-variant-numeric: inherit;
  cursor: pointer;
  text-align: left;
  transition: background 140ms ease, color 140ms ease;
}

[data-dshapi] .da-sidebar:hover { background: var(--da-hover); color: var(--da-ink); }

[data-dshapi] .da-sidebar-value {
  margin-left: auto;
  font-family: var(--da-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--da-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 62%;
}
[data-dshapi] .da-sidebar-value.is-muted { font-family: inherit; font-weight: 500; color: var(--da-ink-3); }
[data-dshapi] .da-sidebar-value.is-low { color: var(--da-warn); }

[data-dshapi] .da-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--da-border-2);
  background: var(--da-tile);
  color: var(--da-ink-2);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease;
}

[data-dshapi] .da-pill:hover { background: var(--da-hover-solid); color: var(--da-ink); }
[data-dshapi] .da-pill.is-warn {
  color: var(--da-warn);
  border-color: color-mix(in oklab, var(--da-warn) 38%, transparent);
}

[data-dshapi] .da-nudge {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 10px;
  border-radius: var(--da-radius-sm);
  border: 1px solid color-mix(in srgb, var(--da-warn-raw) 32%, var(--da-border-1));
  background: color-mix(in srgb, var(--da-warn-raw) 9%, var(--da-surface));
  color: var(--da-ink-2);
  font-size: 12.5px;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}

/* ------------------------------------------------------- focus & a11y */

[data-dshapi] :is(
  button,
  summary,
  a[href],
  textarea,
  select,
  .da-btn,
  .da-tab,
  .da-filter,
  .da-switch,
  .da-sidebar,
  .da-pill,
  .da-pin-btn,
  .da-ctx-btn,
  .da-row-action,
  .da-link,
  .da-card-toggle,
  .da-disclosure-summary,
  .da-table-wrap,
  .da-events
):focus-visible {
  outline: 2px solid var(--da-focus);
  outline-offset: 2px;
}

[data-dshapi] .da-toast button:focus-visible { outline-color: currentColor; }

@media (forced-colors: active) {
  [data-dshapi] :is(button, a[href], input, select, summary, .da-table-wrap, .da-events):focus-visible {
    outline: 2px solid Highlight;
  }
}

@media (prefers-reduced-motion: reduce) {
  [data-dshapi] .da-skel { animation: none; }
  [data-dshapi] .da-disclosure-chevron,
  [data-dshapi] .da-switch,
  [data-dshapi] .da-switch::after { transition: none; }
}

/* ----------------------------------------- responsive (pane & viewport) */

@container (max-width: 480px) {
  [data-dshapi] .da-model-head { flex-wrap: wrap; align-items: flex-start; }
  [data-dshapi] .da-model-side {
    width: 100%;
    justify-content: space-between;
    padding-left: 0;
    padding-top: 4px;
  }
  [data-dshapi] .da-price-grid,
  [data-dshapi] .da-price-single,
  [data-dshapi] .da-price-empty { min-width: 0; }
  [data-dshapi] .da-price-single { align-items: flex-start; text-align: left; }
  [data-dshapi] .da-price-empty { text-align: left; }
  [data-dshapi] .da-price-num { white-space: normal; }
  [data-dshapi] .da-row,
  [data-dshapi] .da-card-head,
  [data-dshapi] .da-alert { flex-wrap: wrap; }
}

@container (max-width: 440px) {
  [data-dshapi] .da-hero { padding: 10px 12px; gap: 7px; }
  [data-dshapi] .da-hero-mark { width: 22px; height: 22px; }
  [data-dshapi] .da-hero-titles {
    flex-direction: column;
    align-items: flex-start;
    gap: 0;
  }
  [data-dshapi] .da-hero-name { font-size: 13.5px; line-height: 1.25; max-width: 100%; }
  [data-dshapi] .da-hero-host { font-size: 12px; line-height: 1.25; max-width: 100%; }
  [data-dshapi] .da-hero-actions .da-btn.is-sm { height: 28px; padding: 0 7px; font-size: 12px; }
  [data-dshapi] .da-hero-actions .da-btn.is-icon { width: 28px; padding: 0; }
  [data-dshapi] .da-amount { flex-direction: column; align-items: flex-start; gap: 2px; }
  [data-dshapi] .da-amount-value { font-size: 19px; }
  [data-dshapi] .da-hero-cta .da-btn.is-sm { height: 30px; padding: 0 10px; font-size: 12.5px; }
  [data-dshapi] .da-site-input-row { flex-direction: column; align-items: stretch; }
  [data-dshapi] .da-site-input-action { margin-top: 0; width: 100%; }
  [data-dshapi] .da-key-bar { flex-wrap: wrap; gap: 8px; }
  [data-dshapi] .da-code-box.da-key-value { flex: 1 1 150px; min-height: 38px; }
  [data-dshapi] .da-code-box.da-key-value.is-revealed { flex: 1 1 100%; }
  [data-dshapi] .da-key-actions { gap: 8px; margin-left: auto; }
  [data-dshapi] .da-btn.da-key-eye { min-width: 40px; width: 40px; height: 38px; }
  [data-dshapi] .da-btn.da-key-copy { height: 38px; padding: 0 14px; }
  [data-dshapi] .da-recharge-receipt { padding: 12px; gap: 10px; }
  [data-dshapi] .da-recharge-receipt-actions { flex-direction: column; align-items: stretch; }
  [data-dshapi] .da-recharge-receipt-primary { flex: none; width: 100%; }
  [data-dshapi] .da-recharge-receipt-actions .da-btn { width: 100%; }
}

@container (max-width: 420px) {
  [data-dshapi] .da-table.is-responsive {
    display: block;
    width: 100%;
    min-width: 0;
  }
  [data-dshapi] .da-table.is-responsive thead {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  [data-dshapi] .da-table.is-responsive tbody {
    display: flex;
    flex-direction: column;
  }
  [data-dshapi] .da-table.is-responsive tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 5px 8px;
    align-items: center;
    padding: 9px 2px;
    border-bottom: 1px solid var(--da-separator);
    min-width: 0;
  }
  [data-dshapi] .da-table.is-responsive tr:first-child { padding-top: 2px; }
  [data-dshapi] .da-table.is-responsive tr:last-child { border-bottom: none; padding-bottom: 2px; }
  [data-dshapi] .da-table.is-responsive td {
    display: flex;
    align-items: baseline;
    gap: 5px;
    padding: 0;
    border-bottom: none;
    min-width: 0;
    max-width: 100%;
    white-space: normal;
    text-align: left;
  }
  [data-dshapi] .da-table.is-responsive td.da-col-model {
    grid-row: 1;
    grid-column: 1 / -1;
    min-width: 0;
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.4;
    color: var(--da-ink);
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-cost {
    grid-row: 2;
    grid-column: 1;
    flex-wrap: wrap;
    font-family: var(--da-mono);
    font-size: 13px;
    font-weight: 600;
    color: var(--da-ink);
    overflow-wrap: anywhere;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-cost::before {
    content: attr(data-label);
    font-family: inherit;
    font-size: 12px;
    font-weight: 400;
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-result {
    grid-row: 2;
    grid-column: 2;
    justify-self: end;
    align-items: center;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-time {
    grid-row: 3;
    grid-column: 1;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-tokens {
    grid-row: 3;
    grid-column: 2;
    justify-self: end;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-tokens::before {
    content: attr(data-label);
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-result {
    grid-row: 2;
    grid-column: 1;
    flex-wrap: wrap;
    align-items: center;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-duration {
    grid-row: 2;
    grid-column: 2;
    justify-self: end;
    font-size: 12.5px;
    font-weight: 500;
    color: var(--da-ink);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-duration::before {
    content: attr(data-label);
    font-size: 12px;
    font-weight: 400;
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-time {
    grid-row: 3;
    grid-column: 1;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-chunks {
    grid-row: 3;
    grid-column: 2;
    justify-self: end;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-chunks::before {
    content: attr(data-label);
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
}

@container (max-width: 400px) {
  [data-dshapi] .da-hero-balance { flex-wrap: wrap; }
  [data-dshapi] .da-toolbar { flex-wrap: wrap; }
  [data-dshapi] .da-search { flex: 1 1 180px; }
  [data-dshapi] .da-tab { flex: 0 0 auto; padding: 0 9px; }
  [data-dshapi] .da-filter { height: 30px; padding: 0 11px; }
  [data-dshapi] .da-row-action { min-height: 28px; padding: 3px 8px; }
  [data-dshapi] .da-kv-row { flex-wrap: wrap; gap: 4px 10px; }
  [data-dshapi] .da-kv-value { text-align: left; justify-content: flex-start; }
  [data-dshapi] .da-model-side { flex-wrap: wrap; gap: 8px; }
  [data-dshapi] .da-price-grid { font-size: 12px; grid-template-columns: 14px auto auto; }
  [data-dshapi] .da-ctx-editor,
  [data-dshapi] .da-default-confirm.is-in-row { margin-left: 0; }
}

@media (max-width: 560px) {
  [data-dshapi] .da-model-head { flex-wrap: wrap; align-items: flex-start; }
  [data-dshapi] .da-model-side {
    width: 100%;
    justify-content: space-between;
    padding-left: 0;
    padding-top: 4px;
  }
  [data-dshapi] .da-price-grid,
  [data-dshapi] .da-price-single,
  [data-dshapi] .da-price-empty { min-width: 0; }
  [data-dshapi] .da-price-single { align-items: flex-start; text-align: left; }
  [data-dshapi] .da-price-empty { text-align: left; }
  [data-dshapi] .da-price-num { white-space: normal; }
  [data-dshapi] .da-row,
  [data-dshapi] .da-card-head,
  [data-dshapi] .da-alert { flex-wrap: wrap; }
}

@media (max-width: 480px) {
  [data-dshapi] .da-hero { padding: 10px 12px; gap: 7px; }
  [data-dshapi] .da-hero-mark { width: 22px; height: 22px; }
  [data-dshapi] .da-hero-titles {
    flex-direction: column;
    align-items: flex-start;
    gap: 0;
  }
  [data-dshapi] .da-hero-name { font-size: 13.5px; line-height: 1.25; max-width: 100%; }
  [data-dshapi] .da-hero-host { font-size: 12px; line-height: 1.25; max-width: 100%; }
  [data-dshapi] .da-hero-actions .da-btn.is-sm { height: 28px; padding: 0 7px; font-size: 12px; }
  [data-dshapi] .da-hero-actions .da-btn.is-icon { width: 28px; padding: 0; }
  [data-dshapi] .da-hero-balance { flex-wrap: wrap; }
  [data-dshapi] .da-amount { flex-direction: column; align-items: flex-start; gap: 2px; }
  [data-dshapi] .da-amount-value { font-size: 19px; }
  [data-dshapi] .da-site-input-row { flex-direction: column; align-items: stretch; }
  [data-dshapi] .da-site-input-action { margin-top: 0; width: 100%; }
  [data-dshapi] .da-key-bar { flex-wrap: wrap; gap: 8px; }
  [data-dshapi] .da-code-box.da-key-value { flex: 1 1 150px; min-height: 38px; }
  [data-dshapi] .da-code-box.da-key-value.is-revealed { flex: 1 1 100%; }
  [data-dshapi] .da-key-actions { gap: 8px; margin-left: auto; }
  [data-dshapi] .da-btn.da-key-eye { min-width: 40px; width: 40px; height: 38px; }
  [data-dshapi] .da-btn.da-key-copy { height: 38px; padding: 0 14px; }
  [data-dshapi] .da-filter { height: 30px; padding: 0 11px; }
  [data-dshapi] .da-row-action { min-height: 28px; padding: 3px 8px; }
  [data-dshapi] .da-model-side { flex-wrap: wrap; gap: 8px; padding-left: 0; }
  [data-dshapi] .da-ctx-editor,
  [data-dshapi] .da-default-confirm.is-in-row { margin-left: 0; }
  [data-dshapi] .da-recharge-receipt { padding: 12px; gap: 10px; }
  [data-dshapi] .da-recharge-receipt-actions { flex-direction: column; align-items: stretch; }
  [data-dshapi] .da-recharge-receipt-primary { flex: none; width: 100%; }
  [data-dshapi] .da-recharge-receipt-actions .da-btn { width: 100%; }
}

@media (max-width: 440px) {
  [data-dshapi] .da-table.is-responsive {
    display: block;
    width: 100%;
    min-width: 0;
  }
  [data-dshapi] .da-table.is-responsive thead {
    position: absolute;
    top: 0;
    left: 0;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  [data-dshapi] .da-table.is-responsive tbody {
    display: flex;
    flex-direction: column;
  }
  [data-dshapi] .da-table.is-responsive tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 5px 8px;
    align-items: center;
    padding: 9px 2px;
    border-bottom: 1px solid var(--da-separator);
    min-width: 0;
  }
  [data-dshapi] .da-table.is-responsive tr:first-child { padding-top: 2px; }
  [data-dshapi] .da-table.is-responsive tr:last-child { border-bottom: none; padding-bottom: 2px; }
  [data-dshapi] .da-table.is-responsive td {
    display: flex;
    align-items: baseline;
    gap: 5px;
    padding: 0;
    border-bottom: none;
    min-width: 0;
    max-width: 100%;
    white-space: normal;
    text-align: left;
  }
  [data-dshapi] .da-table.is-responsive td.da-col-model {
    grid-row: 1;
    grid-column: 1 / -1;
    min-width: 0;
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.4;
    color: var(--da-ink);
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-cost {
    grid-row: 2;
    grid-column: 1;
    flex-wrap: wrap;
    font-family: var(--da-mono);
    font-size: 13px;
    font-weight: 600;
    color: var(--da-ink);
    overflow-wrap: anywhere;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-cost::before {
    content: attr(data-label);
    font-family: inherit;
    font-size: 12px;
    font-weight: 400;
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-result {
    grid-row: 2;
    grid-column: 2;
    justify-self: end;
    align-items: center;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-time {
    grid-row: 3;
    grid-column: 1;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-tokens {
    grid-row: 3;
    grid-column: 2;
    justify-self: end;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-usage.is-responsive td.da-col-tokens::before {
    content: attr(data-label);
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-result {
    grid-row: 2;
    grid-column: 1;
    flex-wrap: wrap;
    align-items: center;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-duration {
    grid-row: 2;
    grid-column: 2;
    justify-self: end;
    font-size: 12.5px;
    font-weight: 500;
    color: var(--da-ink);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-duration::before {
    content: attr(data-label);
    font-size: 12px;
    font-weight: 400;
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-time {
    grid-row: 3;
    grid-column: 1;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-chunks {
    grid-row: 3;
    grid-column: 2;
    justify-self: end;
    font-size: 12px;
    color: var(--da-ink-3);
    white-space: nowrap;
  }
  [data-dshapi] .da-table-stream.is-responsive td.da-col-chunks::before {
    content: attr(data-label);
    color: var(--da-ink-3);
    flex: 0 0 auto;
    white-space: nowrap;
  }
}
`;

    function installStyles(doc) {
      if (!doc || typeof doc.getElementById !== "function") return () => {};
      const existing = doc.getElementById(STYLE_ID);
      if (existing) return () => {};
      const style = doc.createElement("style");
      style.id = STYLE_ID;
      style.textContent = STYLES_CSS;
      (doc.head || doc.documentElement).appendChild(style);
      return () => {
        try { style.remove(); } catch { /* ignore */ }
      };
    }

    // ---------------------------------------------------------------- icons

    function Svg({ size = 15, className, style, children }) {
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          className,
          style,
          "aria-hidden": "true",
          focusable: "false",
        },
        children,
      );
    }

    function NewApiIcon({ size = 16 }) {
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" },
        h("rect", { x: 1.5, y: 3, width: 13, height: 10, rx: 2.5, stroke: "currentColor", strokeWidth: 1.4 }),
        h("path", { d: "M4.5 7.6h2M4.5 10.2h4.5M9.2 7.6h2.3", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" }),
      );
    }

    function IconRefresh({ size = 14, spinning = false }) {
      return h(
        "svg",
        {
          width: size, height: size, viewBox: "0 0 16 16", fill: "none",
          stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round",
          "aria-hidden": "true", focusable: "false",
          style: spinning ? { animation: "da-spin 0.9s linear infinite" } : undefined,
        },
        h("path", { d: "M13.2 8a5.2 5.2 0 1 1-1.5-3.7" }),
        h("path", { d: "M13.4 2.6v3.2h-3.2" }),
      );
    }

    function IconSearch({ size = 14 }) {
      return h(Svg, { size }, h("circle", { cx: 7, cy: 7, r: 4.4 }), h("path", { d: "M10.4 10.4 14 14" }));
    }

    function IconCheck({ size = 12 }) {
      return h(Svg, { size }, h("path", { d: "M3 8.4 6.2 11.6 13 4.8" }));
    }

    function IconClose({ size = 12 }) {
      return h(Svg, { size }, h("path", { d: "M4 4l8 8M12 4l-8 8" }));
    }

    function IconCopy({ size = 13 }) {
      return h(
        Svg,
        { size },
        h("rect", { x: 5.5, y: 5.5, width: 8, height: 8, rx: 2 }),
        h("path", { d: "M10.5 5.5v-1a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h1" }),
      );
    }

    function IconEye({ size = 14, open = false }) {
      return open
        ? h(Svg, { size }, h("path", { d: "M1.6 8S4 3.6 8 3.6 14.4 8 14.4 8 12 12.4 8 12.4 1.6 8 1.6 8Z" }), h("circle", { cx: 8, cy: 8, r: 2 }))
        : h(Svg, { size }, h("path", { d: "M6.2 3.9A6.6 6.6 0 0 1 8 3.6c4 0 6.4 4.4 6.4 4.4a13 13 0 0 1-2 2.6" }), h("path", { d: "M4 5.2A12.6 12.6 0 0 0 1.6 8S4 12.4 8 12.4c.9 0 1.7-.2 2.4-.6" }), h("path", { d: "M2.4 2.4l11.2 11.2" }));
    }

    function IconExternal({ size = 13 }) {
      return h(Svg, { size }, h("path", { d: "M9 2.6h4.4V7" }), h("path", { d: "M13.4 2.6 7.6 8.4" }), h("path", { d: "M11.4 9.6v2.6a2 2 0 0 1-2 2H4.2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2.6" }));
    }

    function IconAlert({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M8 2.8 14.2 13H1.8L8 2.8Z" }), h("path", { d: "M8 6.6v3" }), h("circle", { cx: 8, cy: 11.3, r: 0.6, fill: "currentColor", stroke: "none" }));
    }

    function IconInfo({ size = 14 }) {
      return h(Svg, { size }, h("circle", { cx: 8, cy: 8, r: 6 }), h("path", { d: "M8 7.2v3.6" }), h("circle", { cx: 8, cy: 5.4, r: 0.6, fill: "currentColor", stroke: "none" }));
    }

    function IconCoins({ size = 14 }) {
      return h(
        Svg,
        { size },
        h("ellipse", { cx: 8, cy: 4.4, rx: 5, ry: 2.2 }),
        h("path", { d: "M3 4.4v3.2c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V4.4" }),
        h("path", { d: "M3 7.6v3.2c0 1.2 2.2 2.2 5 2.2s5-1 5-2.2V7.6" }),
      );
    }

    function IconLogout({ size = 14 }) {
      return h(Svg, { size }, h("path", { d: "M6.4 13.4H4a2 2 0 0 1-2-2V4.6a2 2 0 0 1 2-2h2.4" }), h("path", { d: "M10.4 11 13.4 8l-3-3" }), h("path", { d: "M13.4 8H6.4" }));
    }

    function IconChevron({ size = 12, open = false }) {
      return h(
        Svg,
        { size, style: { transform: open ? "rotate(90deg)" : "none", transition: "transform 140ms ease" } },
        h("path", { d: "M6 3.6 10.4 8 6 12.4" }),
      );
    }

    function IconStar({ size = 13, filled = false }) {
      return h(
        "svg",
        {
          width: size, height: size, viewBox: "0 0 16 16",
          fill: filled ? "currentColor" : "none",
          stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round",
          "aria-hidden": "true", focusable: "false",
        },
        h("path", { d: "M8 2.2 9.7 5.7l3.8.5-2.8 2.7.7 3.8L8 10.9l-3.4 1.8.7-3.8-2.8-2.7 3.8-.5L8 2.2Z" }),
      );
    }

    function IconEdit({ size = 11 }) {
      return h(
        Svg,
        { size },
        h("path", { d: "M11.2 2.5a1.5 1.5 0 0 1 2.1 2.1L5.8 12.1l-3 .8.8-3 7.6-7.4Z" }),
      );
    }

    function IconGlobe({ size = 15 }) {
      return h(
        Svg,
        { size },
        h("circle", { cx: 8, cy: 8, r: 5.8 }),
        h("path", { d: "M2.4 8h11.2M8 2.2c1.6 1.6 2.4 3.6 2.4 5.8S9.6 12.2 8 13.8C6.4 12.2 5.6 10.2 5.6 8S6.4 3.8 8 2.2Z" }),
      );
    }

    function IconServer({ size = 15 }) {
      return h(
        Svg,
        { size },
        h("rect", { x: 2.2, y: 2.5, width: 11.6, height: 4.4, rx: 1.3 }),
        h("rect", { x: 2.2, y: 9.1, width: 11.6, height: 4.4, rx: 1.3 }),
        h("circle", { cx: 4.8, cy: 4.7, r: 0.6, fill: "currentColor", stroke: "none" }),
        h("circle", { cx: 4.8, cy: 11.3, r: 0.6, fill: "currentColor", stroke: "none" }),
      );
    }

    function IconArrowLeft({ size = 13 }) {
      return h(Svg, { size }, h("path", { d: "M12.5 8H3.5M7 4.5 3.5 8 7 11.5" }));
    }

    // ----------------------------------------------------------- primitives

    function Button({ variant = "default", size = "md", block = false, iconOnly = false, className, children, ...rest }) {
      const classes = ["da-btn"];
      if (variant === "primary") classes.push("is-primary");
      else if (variant === "ghost") classes.push("is-ghost");
      else if (variant === "danger") classes.push("is-danger");
      if (size === "sm") classes.push("is-sm");
      else if (size === "lg") classes.push("is-lg");
      if (iconOnly) classes.push("is-icon");
      if (block) classes.push("is-block");
      if (className) classes.push(className);
      return h("button", { type: "button", className: classes.join(" "), ...rest }, children);
    }

    function TextField({ label, hint, error, trailing, mono = false, size = "md", className, ...rest }) {
      const classes = ["da-input"];
      if (mono) classes.push("is-mono");
      if (size === "sm") classes.push("is-sm");
      if (trailing !== undefined) classes.push("has-trailing");
      if (className) classes.push(className);
      const hasError = typeof error === "string" && error !== "";
      return h(
        "label",
        { className: "da-field" },
        label === undefined ? null : h("span", { className: "da-label" }, label),
        h(
          "span",
          { className: "da-input-wrap" },
          h("input", { className: classes.join(" "), "aria-invalid": hasError ? "true" : undefined, ...rest }),
          trailing === undefined ? null : trailing,
        ),
        hasError
          ? h("span", { className: "da-field-error", role: "alert" }, error)
          : hint === undefined || hint === ""
            ? null
            : h("span", { className: "da-hint" }, hint),
      );
    }

    function Alert({ tone = "info", title, children, action, onDismiss }) {
      const classes = ["da-alert"];
      if (tone === "error") classes.push("is-error");
      else if (tone === "warn") classes.push("is-warn");
      else if (tone === "good") classes.push("is-good");
      return h(
        "div",
        { className: classes.join(" "), role: tone === "error" ? "alert" : "status" },
        tone === "error" || tone === "warn" ? h(IconAlert, { size: 14 })
          : tone === "good" ? h(IconCheck, { size: 13 })
            : h(IconInfo, { size: 14 }),
        h(
          "div",
          { className: "da-alert-body" },
          title === undefined ? null : h("div", { className: "da-alert-title" }, title),
          children,
        ),
        action === undefined ? null : action,
        onDismiss === undefined ? null
          : h(Button, { variant: "ghost", size: "sm", iconOnly: true, onClick: onDismiss, "aria-label": "关闭提示", title: "关闭提示" }, h(IconClose, { size: 11 })),
      );
    }

    function Chip({ tone = "default", children, title }) {
      const classes = ["da-chip"];
      if (tone !== "default") classes.push(`is-${tone}`);
      return h("span", { className: classes.join(" "), title }, children);
    }

    function Switch({ checked, onChange, label, disabled }) {
      return h("button", {
        type: "button",
        role: "switch",
        "aria-checked": checked ? "true" : "false",
        "aria-label": label,
        disabled,
        className: "da-switch",
        onClick: () => onChange(!checked),
      });
    }

    function Card({ title, note, noteTone, actions, collapsible = false, open = true, onToggle, children, className }) {
      const titleNode = title === undefined
        ? null
        : h("span", { className: "da-card-heading" }, title);
      const noteNode = note === undefined
        ? null
        : h("span", { className: ["da-card-note", noteTone ? `is-${noteTone}` : ""].filter(Boolean).join(" ") }, note);

      const head = collapsible
        ? h(
          "button",
          {
            type: "button",
            className: "da-card-toggle",
            "aria-expanded": open ? "true" : "false",
            onClick: onToggle,
          },
          h("span", { className: "da-card-title" }, titleNode, noteNode),
          h("span", { className: "da-card-chevron", "aria-hidden": "true" }, h(IconChevron, { size: 12, open })),
        )
        : title === undefined && actions === undefined
          ? null
          : h(
            "div",
            { className: "da-card-head" },
            h("div", { className: "da-card-title" }, titleNode, noteNode),
            actions === undefined ? null : h("div", { className: "da-inline" }, actions),
          );

      return h(
        "section",
        { className: ["da-card", className].filter(Boolean).join(" ") },
        head,
        collapsible && !open ? null : children,
      );
    }

    function Toasts({ items, onDismiss }) {
      if (items.length === 0) return null;
      return h(
        "div",
        { className: "da-toasts", "aria-live": "polite" },
        items.map((item) => h(
          "div",
          { key: item.id, className: item.tone === "bad" ? "da-toast is-bad" : "da-toast" },
          item.tone === "bad" ? h(IconAlert, { size: 13 }) : h(IconCheck, { size: 12 }),
          h("span", { style: { flex: 1, minWidth: 0 } }, item.text),
          h("button", {
            type: "button",
            onClick: () => onDismiss(item.id),
            "aria-label": "关闭通知",
            title: "关闭通知",
            style: { background: "transparent", border: "none", borderRadius: 4, color: "inherit", cursor: "pointer", opacity: 0.85, padding: 2, display: "flex" },
          }, h(IconClose, { size: 11 })),
        )),
      );
    }

    function Skeleton() {
      return h(
        "div",
        { className: "da-root", "aria-busy": "true", "aria-label": "正在读取账户" },
        h("div", { className: "da-skel", style: { height: 92 } }),
        h("div", { className: "da-skel", style: { height: 36, borderRadius: 8 } }),
        h("div", { className: "da-skel", style: { height: 150 } }),
      );
    }

    /** Failure codes indicating wrong credentials where password reset is actionable. */
    const AUTH_PROBLEM_CODES = new Set([
      "login_rejected",
      "invalid_password",
      "invalid_username",
      "wrong_password",
      "auth",
      "unauthorized",
    ]);

    // ------------------------------------------------------------- sign-in

    /** Safe external link to the public site's model/pricing catalog (only rendered for ai.svpai.net). */
    function PublicPricingLink({ label = "先看模型与价格" }) {
      const href = safeExternalUrl(PUBLIC_PRICING_URL);
      if (href === "") return null;
      return h(
        "a",
        {
          className: "da-link da-pricing-link",
          href,
          target: "_blank",
          rel: "noopener noreferrer",
          referrerPolicy: "no-referrer",
        },
        label,
        h(IconExternal, { size: 12 }),
      );
    }

    function OnboardingSteps({ activeStep }) {
      const steps = [
        { id: 1, label: "选站" },
        { id: 2, label: "登录" },
        { id: 3, label: "选模型" },
      ];
      return h(
        "ol",
        { className: "da-steps", "aria-label": "首次连接步骤", style: { listStyle: "none", margin: 0 } },
        steps.map((step, index) => {
          const done = step.id < activeStep;
          const active = step.id === activeStep;
          const cls = `da-step${active ? " is-active" : done ? " is-done" : ""}`;
          return h(
            "li",
            { key: step.id, className: cls, "aria-current": active ? "step" : undefined },
            index > 0 ? h("span", { className: "da-step-sep", "aria-hidden": "true" }, "→") : null,
            h("span", { className: "da-step-num", "aria-hidden": "true" }, done ? h(IconCheck, { size: 9 }) : String(step.id)),
            h("span", null, step.label),
          );
        }),
      );
    }

    function SignInView({
      state,
      error,
      siteError: externalSiteError = "",
      onClearSiteError,
      onAuth,
      onSaveSite,
      onRefreshStatus,
      onStaleContext,
    }) {
      const safeState = state || {};
      const isUnconfigured = safeState.unconfigured === true;
      const isConfigLocked = safeState.apiBaseSource === "config";
      const canChangeSite = !isConfigLocked && typeof onSaveSite === "function";

      const [pickingSite, setPickingSite] = useState(false);
      const [customSite, setCustomSite] = useState("");
      const [savingTarget, setSavingTarget] = useState("");
      const [customFieldError, setCustomFieldError] = useState("");
      const [localSiteError, setLocalSiteError] = useState("");
      const [refreshingSite, setRefreshingSite] = useState(false);
      const [siteRefreshError, setSiteRefreshError] = useState("");

      const [username, setUsername] = useState("");
      const [password, setPassword] = useState("");
      const [busy, setBusy] = useState(false);
      const [problem, setProblem] = useState("");
      const [problemTone, setProblemTone] = useState("");
      const [problemStale, setProblemStale] = useState(false);
      const [showPassword, setShowPassword] = useState(false);
      const expired = safeState.expired === true;

      /** In-card recovery flow; `null` means normal sign-in form. */
      const [reset, setReset] = useState(null);

      // Clear credentials, recovery state, and errors whenever the target site changes or resets.
      useEffect(() => {
        setUsername("");
        setPassword("");
        setShowPassword(false);
        setReset(null);
        setProblem("");
        setProblemTone("");
        setProblemStale(false);
        setCustomSite("");
        setCustomFieldError("");
        setLocalSiteError("");
        setSiteRefreshError("");
      }, [safeState.apiBase, isUnconfigured]);

      const clearSiteErrors = () => {
        setCustomFieldError("");
        setLocalSiteError("");
        setSiteRefreshError("");
        if (typeof onClearSiteError === "function") onClearSiteError();
      };

      const enterSitePicker = () => {
        toastStore.clearTransient();
        setUsername("");
        setPassword("");
        setShowPassword(false);
        setReset(null);
        setProblem("");
        setProblemTone("");
        setProblemStale(false);
        clearSiteErrors();
        setPickingSite(true);
      };

      const leaveSitePicker = () => {
        setPickingSite(false);
        clearSiteErrors();
      };

      const refreshSiteMeta = async () => {
        if (refreshingSite) return;
        setRefreshingSite(true);
        setSiteRefreshError("");
        try {
          const result = await call("/site/refresh", { method: "POST", body: withGuard(safeState), timeoutMs: 30000 });
          if (result && result.state) {
            statusStore.accept(result.state);
            if (result.state.site && result.state.site.known === true) {
              toastStore.push("已读取站点配置");
            } else {
              setSiteRefreshError("仍未能读取该站点的公开配置，可稍后再试或直接登录。");
            }
          }
        } catch (failure) {
          if (isStaleContextError(failure)) {
            const msg = staleContextMessage(failure);
            setSiteRefreshError(msg);
            if (typeof onStaleContext === "function") onStaleContext(msg);
          } else {
            setSiteRefreshError(failure instanceof Error ? failure.message : String(failure));
          }
        } finally {
          setRefreshingSite(false);
        }
      };

      const currentNormalized = isUnconfigured ? "" : normalizeSiteForCompare(safeState.apiBase);
      const isCurrentPublic = !isUnconfigured && isSvpaiPublicSite(safeState.apiBase);

      const chooseSite = async (rawUrl, targetKey) => {
        if (!onSaveSite || savingTarget !== "") return;
        let urlToSave = "";
        if (targetKey === "clear") {
          urlToSave = "";
        } else if (targetKey === "custom") {
          const check = validateSiteUrl(rawUrl);
          if (!check.ok) {
            setCustomFieldError(check.error);
            return;
          }
          if (!isUnconfigured && normalizeSiteForCompare(check.url) === currentNormalized) {
            setCustomFieldError("与当前站点相同，请输入其他站点地址，或点击右上角「返回登录」");
            return;
          }
          urlToSave = check.url;
        } else {
          if (!isUnconfigured && normalizeSiteForCompare(rawUrl) === currentNormalized) {
            leaveSitePicker();
            return;
          }
          urlToSave = rawUrl;
        }
        setSavingTarget(targetKey);
        clearSiteErrors();
        try {
          const saved = await onSaveSite(urlToSave, { silent: targetKey !== "clear" });
          if (saved !== false) {
            setCustomSite("");
            setUsername("");
            setPassword("");
            setShowPassword(false);
            setReset(null);
            setProblem("");
            setProblemTone("");
            setProblemStale(false);
            setPickingSite(false);
          }
        } catch (failure) {
          const msg = isStaleContextError(failure)
            ? staleContextMessage(failure)
            : (failure instanceof Error ? failure.message : String(failure));
          if (targetKey === "custom") setCustomFieldError(msg);
          else setLocalSiteError(msg);
        } finally {
          setSavingTarget("");
        }
      };

      const openReset = () => {
        setProblem("");
        setProblemStale(false);
        setPassword("");
        setShowPassword(false);
        setReset({ step: "email", busy: false, message: "", error: "", stale: false, token: "", password: "" });
      };

      const sendReset = async () => {
        if (reset === null || reset.busy) return;
        if (username.trim() === "") {
          setReset({ ...reset, error: "请先填写账号绑定的邮箱，重置链接只能发送至邮箱", stale: false });
          return;
        }
        setReset({ ...reset, busy: true, error: "", stale: false });
        try {
          const result = await call("/password/forgot", {
            method: "POST",
            body: withGuard(safeState, { email: username.trim() }),
          });
          setReset((prev) => ({
            ...prev,
            busy: false,
            step: "token",
            stale: false,
            message: (result && result.message) || "如果该邮箱已注册，重置邮件已发出。",
          }));
        } catch (failure) {
          const stale = isStaleContextError(failure);
          const msg = stale ? staleContextMessage(failure) : (failure instanceof Error ? failure.message : String(failure));
          if (stale && typeof onStaleContext === "function") onStaleContext(msg);
          setReset((prev) => ({
            ...prev,
            busy: false,
            stale,
            error: msg,
          }));
        }
      };

      const submitReset = async () => {
        if (reset === null || reset.busy) return;
        setReset({ ...reset, busy: true, error: "", stale: false });
        try {
          const result = await call("/password/reset", {
            method: "POST",
            body: withGuard(safeState, { email: username.trim(), token: reset.token.trim(), newPassword: reset.password }),
          });
          setReset(null);
          setPassword("");
          toastStore.push((result && result.message) || "密码重置成功，请使用新密码登录");
        } catch (failure) {
          const stale = isStaleContextError(failure);
          const msg = stale ? staleContextMessage(failure) : (failure instanceof Error ? failure.message : String(failure));
          if (stale && typeof onStaleContext === "function") onStaleContext(msg);
          setReset((prev) => ({
            ...prev,
            busy: false,
            stale,
            error: msg,
          }));
        }
      };

      const submit = async () => {
        if (busy) return;
        if (username.trim() === "") { setProblem("请输入用户名或邮箱"); setProblemStale(false); return; }
        if (password === "") { setProblem("请输入密码"); setProblemStale(false); return; }
        setBusy(true);
        setProblem("");
        setProblemTone("");
        setProblemStale(false);
        try {
          await onAuth({ username: username.trim(), password });
          setPassword("");
        } catch (failure) {
          const stale = isStaleContextError(failure);
          const msg = stale ? staleContextMessage(failure) : (failure instanceof Error ? failure.message : String(failure));
          setProblem(msg);
          setProblemTone(failure && failure.code ? String(failure.code) : "");
          setProblemStale(stale);
        } finally {
          setBusy(false);
        }
      };

      const host = hostLabel(safeState.apiBase);
      const siteObj = safeState.site || {};
      const siteName = siteObj.name ? siteObj.name : "";
      const siteHomeUrl = safeExternalUrl(sitePathUrl(safeState.apiBase, ""));
      const serverRegisterUrl = typeof safeState.registerUrl === "string" && safeState.registerUrl.trim() !== ""
        ? safeState.registerUrl
        : (typeof siteObj.registerUrl === "string" && siteObj.registerUrl.trim() !== "" ? siteObj.registerUrl : "");
      const registerUrl = serverRegisterUrl !== ""
        ? safeExternalUrl(serverRegisterUrl)
        : safeExternalUrl(sitePathUrl(safeState.apiBase, "/register"));
      const resetPageUrl = safeExternalUrl(safeState.resetPasswordUrl);
      const siteKnown = typeof siteObj.known === "boolean"
        ? siteObj.known
        : Boolean(siteObj.name || siteObj.version || siteObj.registerEnabled === true);
      const registerEnabled = siteObj.registerEnabled === true;
      const hasPasswordRegFlag = typeof siteObj.passwordRegisterEnabled === "boolean";
      const passwordRegisterEnabled = hasPasswordRegFlag ? siteObj.passwordRegisterEnabled : registerEnabled;
      const registerRestricted = siteObj.registerRestricted === true || siteObj.inviteOnly === true;
      const termsEnabled = siteObj.termsEnabled === true;
      const privacyEnabled = siteObj.privacyEnabled === true;
      const termsUrl = termsEnabled
        ? safeExternalUrl(siteObj.termsUrl || sitePathUrl(safeState.apiBase, "/user-agreement"))
        : "";
      const privacyUrl = privacyEnabled
        ? safeExternalUrl(siteObj.privacyUrl || sitePathUrl(safeState.apiBase, "/privacy-policy"))
        : "";
      const titleNote = titleBillingNote(safeState);

      // First-run connection choice (or explicit site switch before login):
      // Never render credential inputs before the user actively selects a trusted site.
      if (isUnconfigured || (pickingSite && canChangeSite)) {
        const publicError = localSiteError || (customFieldError === "" ? externalSiteError : "");
        return h(
          "div",
          { className: "da-root" },
          !expired ? h(OnboardingSteps, { activeStep: 1 }) : null,

          h(
            "div",
            { className: "da-onboard-head" },
            h(
              "div",
              { className: "da-onboard-brand" },
              h("span", { className: "da-brand-badge", "aria-hidden": "true" }, h(NewApiIcon, { size: 18 })),
              h(
                "div",
                { className: "da-stack", style: { gap: 2 } },
                h("div", { className: "da-login-title" }, isUnconfigured ? "连接 anyroutivity" : "切换站点"),
                h(
                  "div",
                  { className: "da-login-sub" },
                  isUnconfigured
                    ? "接入兼容 New API 的站点，在 DSH 内统一查看报价、选用模型与核对用量。先选择要连接的站点。"
                    : `当前站点 ${host || safeState.apiBase}。切换后将清空当前已填内容并需重新登录。`,
                ),
              ),
            ),
            !isUnconfigured && pickingSite
              ? h(Button, { size: "sm", variant: "ghost", disabled: savingTarget !== "", onClick: leaveSitePicker },
                h(IconArrowLeft, { size: 13 }), "返回登录")
              : null,
          ),

          h(
            "div",
            { className: "da-site-grid" },
            h(
              "div",
              { className: "da-site-option" },
              h(
                "div",
                { className: "da-site-option-top" },
                h(
                  "div",
                  null,
                  h(
                    "div",
                    { className: "da-site-option-head" },
                    h(IconGlobe, { size: 15 }),
                    "SVP AI 公共站",
                    isCurrentPublic ? h(Chip, { tone: "accent" }, "当前站点") : null,
                  ),
                  h("div", { className: "da-site-option-sub" }, "作者运营 · 可选"),
                ),
                h(PublicPricingLink, { label: "先看模型与价格" }),
              ),
              h(
                "div",
                { className: "da-site-domain-row" },
                h(
                  "div",
                  { className: "da-stack", style: { gap: 3, flex: "1 1 200px" } },
                  h("div", { className: "da-site-domain" }, PUBLIC_SITE_URL),
                  h("div", { className: "da-site-facts" }, "账号凭据与模型请求发往此站点，按所选模型费率计费。"),
                ),
                isCurrentPublic
                  ? h(Button, {
                    variant: "default",
                    size: "md",
                    disabled: savingTarget !== "",
                    onClick: leaveSitePicker,
                  }, "继续登录此站")
                  : h(Button, {
                    variant: "primary",
                    size: "md",
                    disabled: savingTarget !== "" || !onSaveSite,
                    onClick: () => chooseSite(PUBLIC_SITE_URL, "public"),
                  }, savingTarget === "public" ? "连接中…" : isUnconfigured ? "连接公共站" : "切换至公共站"),
              ),
            ),

            h(
              "div",
              { className: "da-site-option" },
              h(
                "div",
                { className: "da-site-option-top" },
                h(
                  "div",
                  null,
                  h("div", { className: "da-site-option-head" }, h(IconServer, { size: 15 }), "自建 New API"),
                  h("div", { className: "da-site-option-sub" }, "自有或团队站点，凭据与请求仅发往你填写的地址"),
                ),
              ),
              h(
                "div",
                { className: "da-site-input-row" },
                h(TextField, {
                  label: "站点地址",
                  mono: true,
                  value: customSite,
                  placeholder: "https://api.example.com",
                  error: customFieldError,
                  hint: "需 HTTPS（本机除外），末尾 /v1 自动去除",
                  onChange: (event) => {
                    setCustomSite(event.target.value);
                    if (customFieldError !== "" || externalSiteError !== "") clearSiteErrors();
                  },
                  onKeyDown: (event) => {
                    if (event.key === "Enter") chooseSite(customSite, "custom");
                  },
                }),
                h(Button, {
                  variant: "primary",
                  size: "md",
                  className: "da-site-input-action",
                  disabled: savingTarget !== "" || customSite.trim() === "" || !onSaveSite,
                  onClick: () => chooseSite(customSite, "custom"),
                }, savingTarget === "custom" ? "连接中…" : isUnconfigured ? "连接自建站" : "切换至自建站"),
              ),
            ),
          ),

          !isUnconfigured && pickingSite
            ? h(
              "div",
              { className: "da-row", style: { padding: "0 2px" } },
              h("span", { className: "da-hint" }, "也可清除当前保存的站点地址，回到未配置状态。"),
              h(Button, {
                size: "sm",
                variant: "ghost",
                disabled: savingTarget !== "",
                onClick: () => chooseSite("", "clear"),
              }, savingTarget === "clear" ? "清除中…" : "清除已选站点"),
            )
            : null,

          publicError === "" ? null : h(Alert, { tone: "error" }, publicError),
          error === "" ? null : h(Alert, { tone: "warn" }, error),

          h(
            "div",
            { className: "da-footnote" },
            `选站、拉取目录与诊断不调用模型。实际对话与上下文压缩按所选站点计费（${titleNote}）。`,
          ),
        );
      }

      return h(
        "div",
        { className: "da-root" },
        !expired && reset === null ? h(OnboardingSteps, { activeStep: 2 }) : null,

        h(
          "div",
          { className: "da-login-card" },
          h(
            "div",
            { className: "da-site-bar" },
            h(
              "div",
              { className: "da-site-bar-info" },
              h("span", { className: "da-hero-mark", "aria-hidden": "true" }, h(IconGlobe, { size: 14 })),
              h(
                "div",
                { style: { minWidth: 0, flex: 1 } },
                siteName !== ""
                  ? h("div", { className: "da-hero-name" }, siteName)
                  : null,
                h("div", { className: "da-hero-host", title: safeState.apiBase }, host || safeState.apiBase || "未指定站点"),
              ),
            ),
            h(
              "div",
              { className: "da-site-bar-actions" },
              isCurrentPublic ? h(PublicPricingLink, { label: "先看模型与价格" }) : null,
              isConfigLocked
                ? h(Chip, { title: "当前站点由 profile 配置文件指定，面板无法修改" }, "配置锁定")
                : canChangeSite
                  ? h(Button, { size: "sm", variant: "ghost", onClick: enterSitePicker }, "切换站点")
                  : null,
            ),
          ),

          h(
            "div",
            { className: "da-stack", style: { gap: 3 } },
            h("div", { className: "da-login-title" },
              reset !== null ? "找回密码" : expired ? "登录已过期" : "登录站点账号"),
            h(
              "div",
              { className: "da-login-sub" },
              reset !== null
                ? `本次密码重置仅针对当前站点 ${host || "已配置站点"}。`
                : expired
                  ? `当前站点（${host}）会话已失效，重新登录即可恢复，已有令牌不受影响。`
                  : `登录 ${host || "当前站点"} 并同步模型目录。密码仅用于本次验证，不会存下来。`,
            ),
          ),

          // Keep exact structure for test/edges.mjs [18]: account field hides when reset opens.
          reset === null
            ? h("div", null,
              h(TextField, {
                label: "用户名或邮箱",
                value: username,
                autoComplete: "username",
                placeholder: "站点上的账号",
                onChange: (event) => setUsername(event.target.value),
                onKeyDown: (event) => { if (event.key === "Enter") submit(); },
              })
            )
            : null,

          reset === null
            ? h("div", null,
              h(TextField, {
                label: "密码",
                value: password,
                type: showPassword ? "text" : "password",
                autoComplete: "current-password",
                placeholder: "站点登录密码",
                onChange: (event) => setPassword(event.target.value),
                onKeyDown: (event) => { if (event.key === "Enter") submit(); },
                trailing: h(
                  "button",
                  {
                    type: "button",
                    className: "da-input-trailing",
                    onClick: () => setShowPassword((value) => !value),
                    "aria-label": showPassword ? "隐藏密码" : "显示密码",
                  },
                  h(IconEye, { size: 14, open: showPassword }),
                ),
              }),
            )
            : null,

          reset === null && problem !== ""
            ? h(Alert, {
              tone: "error",
              action: problemStale && typeof onRefreshStatus === "function"
                ? h(Button, { size: "sm", variant: "default", onClick: onRefreshStatus }, "刷新面板")
                : AUTH_PROBLEM_CODES.has(problemTone)
                  ? h(Button, { size: "sm", variant: "ghost", onClick: openReset }, "找回密码")
                  : undefined,
            }, problem)
            : null,

          error === "" ? null : h(Alert, { tone: "warn" }, error),

          reset === null && (termsUrl !== "" || privacyUrl !== "")
            ? h(
              "div",
              { className: "da-legal-bar" },
              h("span", null, "站点条款："),
              termsUrl !== ""
                ? h("a", {
                  className: "da-link",
                  href: termsUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, "用户协议", h(IconExternal, { size: 12 }))
                : null,
              privacyUrl !== ""
                ? h("a", {
                  className: "da-link",
                  href: privacyUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, "隐私政策", h(IconExternal, { size: 12 }))
                : null,
              h("span", { className: "da-hint" }, "请自行查阅，插件不会代替你同意条款。"),
            )
            : null,

          reset === null
            ? h(Button, { variant: "primary", size: "lg", block: true, disabled: busy, onClick: submit }, busy ? "登录中…" : "登录")
            : [
              reset.step === "email"
                ? [
                  h(TextField, {
                    key: "reset-email",
                    label: "账号绑定的邮箱",
                    value: username,
                    autoComplete: "email",
                    placeholder: "name@example.com",
                    onChange: (event) => setUsername(event.target.value),
                    onKeyDown: (event) => { if (event.key === "Enter") sendReset(); },
                  }),
                  h("div", { key: "reset-hint", className: "da-hint" },
                    `重置链接将发送至你在 ${host || "当前站点"} 绑定的邮箱。`),
                  h(Button, { key: "reset-send", variant: "primary", size: "lg", block: true, disabled: reset.busy, onClick: sendReset },
                    reset.busy ? "发送中…" : "发送重置链接"),
                ]
                : [
                  h(Alert, { key: "reset-ok", tone: "good", title: "重置邮件已请求" },
                    reset.message || "如果该邮箱已注册，重置链接已经发出。"),
                  h(TextField, {
                    key: "reset-token",
                    label: "邮件里的重置码",
                    hint: "可直接粘贴整条重置链接，插件会自动提取 token",
                    mono: true,
                    value: reset.token,
                    autoComplete: "one-time-code",
                    onChange: (event) => setReset({ ...reset, token: event.target.value }),
                  }),
                  h(TextField, {
                    key: "reset-pw",
                    label: "新密码（可选）",
                    hint: "部分站点会通过邮件直接发放新密码，若是这样请留空并用邮件密码登录",
                    type: "password",
                    value: reset.password,
                    autoComplete: "new-password",
                    onChange: (event) => setReset({ ...reset, password: event.target.value }),
                  }),
                  h(Button, {
                    key: "reset-submit",
                    variant: "primary",
                    size: "lg",
                    block: true,
                    disabled: reset.busy || reset.token.trim() === "",
                    onClick: submitReset,
                  }, reset.busy ? "提交中…" : "提交重置码"),
                ],
              reset.error === "" ? null : h(Alert, {
                key: "reset-err",
                tone: "error",
                action: reset.stale && typeof onRefreshStatus === "function"
                  ? h(Button, { size: "sm", variant: "default", onClick: onRefreshStatus }, "刷新面板")
                  : undefined,
              }, reset.error),
              h(
                "div",
                { key: "reset-actions", className: "da-row" },
                h(Button, { variant: "ghost", size: "sm", onClick: () => { setReset(null); setProblem(""); } },
                  h(IconArrowLeft, { size: 12 }), "返回登录"),
                resetPageUrl !== ""
                  ? h("a", {
                    className: "da-link",
                    href: resetPageUrl,
                    target: "_blank",
                    rel: "noopener noreferrer",
                  }, "去站点重置页", h(IconExternal, { size: 12 }))
                  : null,
              ),
            ],

          reset === null && siteObj.linuxdoOAuth === true
            ? h(LinuxDoOAuthControl, { key: "linuxdo-login", mode: "login", state: safeState })
            : null,

          reset === null
            ? h(
              "div",
              { className: "da-signin-links" },
              h("button", { type: "button", className: "da-link", onClick: openReset }, "忘记密码？"),
              resetPageUrl !== ""
                ? h("a", {
                  className: "da-link",
                  href: resetPageUrl,
                  target: "_blank",
                  rel: "noopener noreferrer",
                }, "站点重置页", h(IconExternal, { size: 12 }))
                : null,
            )
            : null,

          reset === null
            ? (!siteKnown
              ? h(
                "div",
                { className: "da-register-bar" },
                h(
                  "div",
                  { className: "da-row" },
                  h("span", null, "注册状态暂未知（未能读取站点公开配置）。"),
                  h(Button, {
                    size: "sm",
                    variant: "default",
                    disabled: refreshingSite,
                    onClick: refreshSiteMeta,
                  }, h(IconRefresh, { size: 12, spinning: refreshingSite }), refreshingSite ? "读取中…" : "重试读取"),
                ),
                siteRefreshError !== ""
                  ? h("span", { className: "da-field-error", role: "alert" }, siteRefreshError)
                  : null,
                registerUrl !== ""
                  ? h(
                    "div",
                    { className: "da-register-row" },
                    h("span", { className: "da-hint" }, "如需新账号，可在浏览器确认该站是否开放注册："),
                    h("a", {
                      className: "da-link",
                      href: registerUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                    }, "打开站点注册页", h(IconExternal, { size: 12 })),
                  )
                  : null,
              )
              : registerEnabled && passwordRegisterEnabled && !registerRestricted && registerUrl !== ""
                ? h(
                  "div",
                  { className: "da-register-bar" },
                  h(
                    "div",
                    { className: "da-register-row" },
                    h("span", null, "还没有该站账号？"),
                    h("a", {
                      className: "da-link",
                      href: registerUrl,
                      target: "_blank",
                      rel: "noopener noreferrer",
                    }, "前往站点注册", h(IconExternal, { size: 12 })),
                  ),
                  h("span", { className: "da-hint" }, "在浏览器完成注册后，回到此处登录同一账号。"),
                )
                : registerEnabled && (!passwordRegisterEnabled || registerRestricted) && registerUrl !== ""
                  ? h(
                    "div",
                    { className: "da-register-bar" },
                    h(
                      "div",
                      { className: "da-register-row" },
                      h("span", null, !passwordRegisterEnabled ? "该站限制密码注册，需前往站点完成：" : "该站注册受限（可能需邀请码或审核）："),
                      h("a", {
                        className: "da-link",
                        href: registerUrl,
                        target: "_blank",
                        rel: "noopener noreferrer",
                      }, "查看站点注册页", h(IconExternal, { size: 12 })),
                    ),
                    h("span", { className: "da-hint" },
                      !passwordRegisterEnabled
                        ? "在浏览器按站点支持的方式开号并设置密码后，再回到此处登录。"
                        : "按站点说明在外部完成注册后，回到此处登录。"),
                  )
                  : h(
                    "div",
                    { className: "da-register-bar" },
                    h(
                      "div",
                      { className: "da-register-row" },
                      h("span", null, "当前站点未开放自助注册。"),
                      siteHomeUrl !== ""
                        ? h("a", {
                          className: "da-link",
                          href: siteHomeUrl,
                          target: "_blank",
                          rel: "noopener noreferrer",
                        }, "查看站点说明", h(IconExternal, { size: 12 }))
                        : null,
                    ),
                    h("span", { className: "da-hint" }, "请联系站点管理员获取账号后再回到此处登录。"),
                  ))
            : null,
        ),

        reset === null
          ? h(
            "div",
            { className: "da-footnote" },
            `刷新目录与诊断不调用模型。实际对话与上下文压缩按当前站点计费（${titleNote}）。`,
          )
          : null,
      );
    }

    /**
     * LinuxDo OAuth needs a real browser for the provider consent page (connect.linux.do is behind
     * its own challenge). The plugin asks the backend for a one-time state, opens a normal browser
     * link in a new tab, and accepts the final callback URL pasted back by the user. No provider
     * token is handled by this UI; the plugin backend exchanges the code with the site.
     */
    function LinuxDoOAuthControl({ mode = "login", state, onDone }) {
      const site = state && state.site ? state.site : {};
      const [flow, setFlow] = useState(null);
      const [pasted, setPasted] = useState("");
      const [busy, setBusy] = useState(false);
      const [problem, setProblem] = useState("");
      if (site.linuxdoOAuth !== true) return null;

      const start = async () => {
        if (busy) return;
        setBusy(true);
        setProblem("");
        try {
          const result = await call("/oauth/linuxdo/start", {
            method: "POST",
            body: withGuard(state, { mode }),
            timeoutMs: 60000,
          });
          const url = safeExternalUrl(result && result.authorizeUrl);
          if (url === "") throw new Error("站点没有返回安全的 LinuxDo 授权地址");
          setFlow({ authorizeUrl: url, expiresAt: result.expiresAt });
          setPasted("");
        } catch (failure) {
          setProblem(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy(false);
        }
      };

      const finish = async () => {
        if (busy || pasted.trim() === "") return;
        setBusy(true);
        setProblem("");
        try {
          const result = await call("/oauth/linuxdo/complete", {
            method: "POST",
            body: withGuard(state, { callbackUrl: pasted.trim() }),
            timeoutMs: 120000,
          });
          if (result && result.state) statusStore.accept(result.state);
          toastStore.push(mode === "add" ? "LinuxDo 账号已添加并切换" : "LinuxDo 登录成功");
          setFlow(null);
          setPasted("");
          if (typeof onDone === "function") onDone(result);
        } catch (failure) {
          setProblem(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setBusy(false);
        }
      };

      if (!flow) {
        return h(Button, {
          variant: "default",
          size: mode === "add" ? "sm" : "lg",
          block: true,
          disabled: busy,
          onClick: start,
        }, busy ? "正在连接 LinuxDo…" : mode === "add" ? "用 LinuxDo 添加账号" : "使用 LinuxDo 登录");
      }

      return h("div", {
        className: "da-stack",
        style: { gap: 10, padding: 12, border: "1px solid rgba(127,127,127,.28)", borderRadius: 10 },
      },
        h("div", { style: { fontWeight: 600 } }, "LinuxDo 授权"),
        h("div", { className: "da-hint" },
          "先不要登录：官方回调页会自动消耗一次性 state。请在即将打开授权链接的同一个浏览器标签页里按 F12 →「网络 / Network」。新版 Chrome/Edge 在底部的「请求条件 / Request conditions」点添加条件并选择 Block，旧版在「请求屏蔽 / Request blocking」里添加；pattern 填 *://anyrouter.top/api/oauth/linuxdo*（注意必须带开头的 *://）。然后再打开授权页完成 LinuxDo 授权。拦截成功时页面会报网络错误或停在 /oauth/linuxdo?...，不会进入 dashboard；请复制地址栏里的整条回调链接粘贴到这里。若还是直接进入 dashboard，说明规则没在这个标签页生效，或打开链接的不是这个标签页。若提示 state 不匹配，请重新点上方 LinuxDo 按钮获取新链接。插件只读取链接中的 code 和 state，不会打开你粘贴的地址。"),
        h("div", { className: "da-row", style: { flexWrap: "wrap", gap: 8 } },
          h("a", {
            className: "da-link",
            href: flow.authorizeUrl,
            target: "_blank",
            rel: "noopener noreferrer",
          }, "打开 LinuxDo 授权页", h(IconExternal, { size: 12 })),
          h(Button, {
            size: "sm",
            variant: "ghost",
            onClick: () => { void copyText(flow.authorizeUrl); },
          }, "复制授权链接"),
        ),
        h(TextField, {
          label: "授权后的回调链接",
          mono: true,
          value: pasted,
          placeholder: "https://anyrouter.top/oauth/linuxdo?code=…&state=…",
          onChange: (event) => setPasted(event.target.value),
          onKeyDown: (event) => { if (event.key === "Enter") void finish(); },
        }),
        problem === "" ? null : h(Alert, { tone: "error" }, problem),
        h("div", { className: "da-row", style: { flexWrap: "wrap", gap: 8 } },
          h(Button, {
            variant: "primary",
            size: "md",
            disabled: busy || pasted.trim() === "",
            onClick: () => { void finish(); },
          }, busy ? "处理中…" : "完成登录"),
          h(Button, {
            variant: "ghost",
            size: "sm",
            disabled: busy,
            onClick: () => { setFlow(null); setPasted(""); setProblem(""); },
          }, "取消"),
        ),
      );
    }

    // ---------------------------------------------------------------- hero

    function HeroSummary({ state, activeTab = "", busy, onRefresh, onOpenSettings, onGoRecharge, onGoAccount, onCreateKey }) {
      const safeState = state || {};
      const { creditText, spentText, known: hasQuota, spentKnown, low, empty } = balanceOf(safeState);
      const siteName = safeState.site && safeState.site.name ? safeState.site.name : "New API";
      const showRechargeCta = activeTab !== "recharge" && typeof onGoRecharge === "function";

      return h(
        "section",
        { className: "da-hero" },
        h(
          "div",
          { className: "da-hero-top" },
          h(
            "div",
            { className: "da-hero-id" },
            h("span", { className: "da-hero-mark", "aria-hidden": "true" }, h(NewApiIcon, { size: 14 })),
            h(
              "div",
              { className: "da-hero-titles" },
              h("span", { className: "da-hero-name", title: siteName }, siteName),
              h("span", { className: "da-hero-host", title: safeState.apiBase }, hostLabel(safeState.apiBase) || "—"),
            ),
          ),
          h(
            "div",
            { className: "da-hero-actions" },
            h(Button, {
              variant: "ghost", size: "sm", onClick: onRefresh, disabled: busy,
              title: "刷新账户额度与模型目录（不调用模型）", "aria-label": "刷新账户与模型",
            }, h(IconRefresh, { size: 12, spinning: busy }), "刷新"),
            onOpenSettings === undefined ? null
              : h(Button, {
                variant: "ghost", size: "sm", iconOnly: true, onClick: onOpenSettings,
                title: "打开站点控制台", "aria-label": "打开站点控制台",
              }, h(IconExternal, { size: 13 })),
          ),
        ),

        h(
          "div",
          { className: "da-hero-balance" },
          h(
            "div",
            { className: "da-amount" },
            h(
              "span",
              { className: "da-amount-primary" },
              h("span", { className: "da-amount-value" }, hasQuota ? creditText : "—"),
              empty
                ? h(Chip, { tone: "warn" }, "需充值")
                : low
                  ? h(Chip, { tone: "warn" }, "偏低")
                  : null,
            ),
            h(
              "span",
              { className: "da-amount-sub" },
              hasQuota
                ? [
                  h("span", { key: "lbl" }, "剩余额度"),
                  spentKnown ? h("span", { key: "used" }, `· 已用 ${spentText}`) : null,
                ]
                : "额度暂不可读",
            ),
          ),
          showRechargeCta
            ? h(
              "div",
              { className: "da-hero-cta" },
              h(Button, {
                size: "sm",
                variant: empty ? "primary" : "default",
                onClick: onGoRecharge,
              }, h(IconCoins, { size: 13 }), "去充值"),
            )
            : null,
        ),

        h(
          "div",
          { className: "da-hero-meta" },
          h(
            "span",
            { className: "da-hero-meta-item" },
            h("span", { className: "da-hero-meta-label" }, "账号"),
            h("strong", { title: safeState.username || "" }, safeState.username || "—"),
          ),
          safeState.group
            ? h(
              "span",
              { className: "da-hero-meta-item" },
              h("span", { className: "da-hero-meta-label" }, "分组"),
              h("strong", { title: safeState.group }, safeState.group),
            )
            : null,
        ),

        safeState.loggedIn === true && safeState.hasKey === false
          ? h(
            "div",
            { className: "da-hero-notice is-warn", role: "status" },
            h("span", null, !hasQuota
              ? "尚未配置 API 令牌且额度暂不可读"
              : "尚未配置 API 令牌，模型暂不可调用"),
            h(
              "span",
              { className: "da-inline", style: { flexWrap: "wrap" } },
              typeof onCreateKey === "function"
                ? h(Button, { size: "sm", variant: "primary", disabled: busy, onClick: onCreateKey }, "获取令牌")
                : null,
              activeTab !== "account" && typeof onGoAccount === "function"
                ? h(Button, { size: "sm", variant: "ghost", onClick: onGoAccount }, "令牌设置")
                : null,
            ),
          )
          : !hasQuota && safeState.loggedIn === true
            ? h(
              "div",
              { className: "da-hero-notice", role: "status" },
              h("span", null, "未能读取额度，不代表余额不足"),
              typeof onRefresh === "function"
                ? h(Button, { size: "sm", variant: "ghost", onClick: onRefresh, disabled: busy }, "重试")
                : null,
            )
            : null,
      );
    }

    // ---------------------------------------------------------- models tab

    const MODEL_PAGE = 12;

    const MODEL_FILTERS = [
      { id: "all", label: "全部" },
      { id: "shown", label: "已显示" },
      { id: "vision", label: "识图" },
      { id: "reasoning", label: "思考" },
      { id: "cheap", label: "低成本" },
      { id: "image", label: "出图" },
    ];

    function DefaultConfirmBox({ modelId, priceLabel = "", isImageOnly = false, titleNote = "会话标题默认本地生成", inRow = false, busy, pending, error = "", onConfirm, onCancel }) {
      return h(
        "div",
        { className: `da-default-confirm${inRow ? " is-in-row" : ""}`, role: "region", "aria-label": `确认设置默认模型 ${modelId}` },
        h("div", { className: "da-default-confirm-title" },
          "将新会话默认设为 ", h("code", { className: "da-default-id" }, modelId), "？"),
        priceLabel !== ""
          ? h("div", { className: "da-hint" }, `当前参考价 ${priceLabel}`)
          : null,
        isImageOnly
          ? h(Alert, { tone: "warn" }, "该模型主要用于出图，不推荐作为聊天默认模型。")
          : null,
        h("div", { className: "da-hint" },
          `仅替换新会话默认，不影响已打开对话。本次只保存设置，后续实际对话按站点费率计费（${titleNote}）。`),
        error === "" ? null : h(Alert, { tone: "error" }, error),
        h(
          "div",
          { className: "da-inline", style: { flexWrap: "wrap" } },
          h(Button, {
            size: "sm",
            variant: "primary",
            disabled: busy || pending,
            onClick: onConfirm,
          }, busy ? "保存中…" : "确认设为新会话默认"),
          h(Button, {
            size: "sm",
            variant: "ghost",
            disabled: busy,
            onClick: onCancel,
          }, "取消"),
        ),
      );
    }

    function ModelRow({
      model,
      shown,
      pinned,
      contextOverride,
      moneyInfo,
      titleNote = "会话标题默认本地生成",
      onToggle,
      onPin,
      onSaveContext,
      isCurrentDefault = false,
      isMissingDefault = false,
      canSetRowDefault = false,
      confirmingDefault = false,
      defaultBusy = false,
      defaultError = "",
      pending = false,
      onRequestDefault,
      onConfirmDefault,
      onCancelDefault,
    }) {
      const [editing, setEditing] = useState(false);
      const [draft, setDraft] = useState("");
      if (model === null || model === undefined || typeof model.id !== "string") return null;
      const price = modelPrice(model, moneyInfo);
      const ctxSource = contextLabel(model.contextSource);
      const hasCtx = Number(model.contextWindow) > 0;
      const ctxText = hasCtx ? tokens(model.contextWindow) : "窗口未知";
      const isImageOnly = model.imageOut === true && model.reasoning !== true && model.tools !== true;

      const startEdit = () => {
        setDraft(String(contextOverride ?? model.contextWindow ?? ""));
        setEditing(true);
      };

      const commit = async () => {
        const value = Number(draft);
        if (draft.trim() === "") {
          await onSaveContext(model.id, undefined);
          setEditing(false);
          return;
        }
        if (!Number.isFinite(value) || value < 1024) {
          toastStore.push("上下文窗口需不小于 1024", "bad");
          return;
        }
        await onSaveContext(model.id, Math.trunc(value));
        setEditing(false);
      };

      const resetContext = async () => {
        await onSaveContext(model.id, undefined);
        setEditing(false);
      };

      const capabilities = [];
      if (model.vision === true) capabilities.push("识图");
      if (model.reasoning === true) capabilities.push("思考");
      if (model.tools === true) capabilities.push("工具");
      if (model.imageOut === true) capabilities.push(isImageOnly ? "仅出图" : "出图");

      const confirmPriceLabel = price.kind === "tokens"
        ? `输入 ${price.inputText} / 输出 ${price.outputText} ${price.unitText || "/1M"}`
        : price.kind === "call"
          ? `${price.text}（按次计费）`
          : "";

      return h(
        "div",
        { className: `da-model${shown ? "" : " is-off"}` },
        h(
          "div",
          { className: "da-model-head" },
          h(
            "div",
            { className: "da-model-main" },
            h(
              "div",
              { className: "da-model-title-row" },
              h("button", {
                type: "button",
                className: `da-pin-btn${pinned ? " is-pinned" : ""}`,
                onClick: () => onPin(model.id, !pinned),
                title: pinned ? "取消收藏置顶（仅调列表顺序，不改默认模型）" : "收藏置顶（仅调列表顺序，不改默认模型）",
                "aria-label": pinned ? `取消收藏置顶 ${model.id}` : `收藏置顶 ${model.id}`,
                "aria-pressed": pinned ? "true" : "false",
              }, h(IconStar, { size: 12, filled: pinned })),
              h("span", { className: "da-model-id", title: model.description || model.id }, model.id),
              isCurrentDefault ? h(Chip, { tone: "accent" }, "新会话默认") : null,
              !isCurrentDefault && isMissingDefault ? h(Chip, { tone: "warn" }, "默认已失效") : null,
            ),
            h(
              "div",
              { className: "da-model-facts" },
              h("button", {
                type: "button",
                className: `da-ctx-btn${contextOverride !== undefined ? " is-custom" : ""}`,
                onClick: startEdit,
                title: ctxSource ? `上下文窗口（${ctxSource}），点击修改` : "点击修改上下文窗口",
                "aria-label": `修改 ${model.id} 上下文窗口${ctxSource ? `（${ctxSource}）` : ""}`,
              },
                hasCtx ? `${ctxText} 上下文${contextOverride !== undefined ? " · 已改" : ""}` : ctxText,
                h(IconEdit, { size: 11 })),
              capabilities.length > 0
                ? h("span", { className: "da-cap" }, capabilities.join(" · "))
                : null,
              canSetRowDefault && !isCurrentDefault && typeof onRequestDefault === "function"
                ? h("button", {
                  type: "button",
                  className: "da-row-action",
                  disabled: defaultBusy || pending,
                  "aria-expanded": confirmingDefault ? "true" : "false",
                  onClick: () => onRequestDefault(model.id),
                }, confirmingDefault ? "收起确认" : "设为默认")
                : null,
            ),
          ),

          h(
            "div",
            { className: "da-model-side" },
            price.kind === "tokens"
              ? h(
                "div",
                {
                  className: "da-price-grid",
                  title: price.expression !== undefined
                    ? `动态计费（输入 / 输出 / 缓存读取）：${price.expression}`
                    : price.isTokens ? "每百万 Token 参考额度（输入 / 输出 / 缓存读取）" : "每百万 Token 参考价（输入 / 输出 / 缓存读取）",
                },
                h("span", { className: "da-price-dir is-in" }, "入"),
                h("span", { className: "da-price-num is-in" }, price.inputText),
                h("span", { className: "da-price-unit" }, price.unitText || "/1M"),
                h("span", { className: "da-price-dir is-out" }, "出"),
                h("span", { className: "da-price-num is-out" }, price.outputText),
                h("span", { className: "da-price-unit" }, price.unitText || "/1M"),
                ...(price.cachedText === undefined ? [] : [
                  h("span", { key: "cached-dir", className: "da-price-dir is-cache" }, "缓"),
                  h("span", { key: "cached-num", className: "da-price-num is-cache" }, price.cachedText),
                  h("span", { key: "cached-unit", className: "da-price-unit" }, price.unitText || "/1M"),
                ]),
              )
              : price.kind === "call"
                ? h(
                  "div",
                  { className: "da-price-single", title: price.isTokens ? "单次调用参考额度" : "单次调用参考价" },
                  h(
                    "span",
                    { className: "da-price-call-line" },
                    h("span", { className: "da-price-num is-call" }, price.text),
                  ),
                  h("span", { className: "da-price-unit" }, "按次计费"),
                )
                : h("span", { className: "da-price-empty" }, "未标价"),
            h(Switch, { checked: shown, onChange: () => onToggle(model.id, !shown), label: `显示 ${model.id}` }),
          ),
        ),

        editing
          ? h(
            "div",
            { className: "da-ctx-editor" },
            h("input", {
              className: "da-input is-sm is-mono",
              style: { width: 120, flex: "0 1 136px" },
              value: draft,
              inputMode: "numeric",
              "aria-label": `${model.id} 的上下文窗口`,
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter") commit();
                if (event.key === "Escape") setEditing(false);
              },
              autoFocus: true,
            }),
            h(Button, { size: "sm", variant: "primary", onClick: commit }, "保存"),
            contextOverride !== undefined
              ? h(Button, { size: "sm", variant: "ghost", onClick: resetContext }, "恢复站点值")
              : null,
            h(Button, { size: "sm", variant: "ghost", onClick: () => setEditing(false) }, "取消"),
            h("span", { className: "da-hint", style: { flex: "1 1 180px", minWidth: 0 } },
              `${ctxSource ? `当前来源 ${ctxSource}，` : ""}填大于实际容量的值可能导致长对话被拒收。`),
          )
          : null,

        confirmingDefault && canSetRowDefault && !isCurrentDefault
          ? h(DefaultConfirmBox, {
            modelId: model.id,
            priceLabel: confirmPriceLabel,
            isImageOnly: model.imageOut === true,
            titleNote,
            inRow: true,
            busy: defaultBusy,
            pending,
            error: defaultError,
            onConfirm: onConfirmDefault,
            onCancel: onCancelDefault,
          })
          : null,
      );
    }

    function ModelsTab({
      state,
      pending,
      onRefreshModels,
      onSaveVisible,
      onSavePinned,
      onSaveContext,
      onSetDefaultModel,
      onGoRecharge,
      onGoAccount,
      onCreateKey,
    }) {
      const safeState = state || {};
      const snapshot = safeState.models || {};
      const all = listOf(snapshot.all).filter((model) => typeof model.id === "string");
      const panel = safeState.panel || {};
      const allowlist = listOf(panel.visible).filter((id) => typeof id === "string");
      const pinned = listOf(panel.pinned).filter((id) => typeof id === "string");
      const overrides = panel.contextOverrides !== null && typeof panel.contextOverrides === "object"
        ? panel.contextOverrides
        : {};
      const moneyInfo = safeState.money || {};
      const titleNote = titleBillingNote(safeState);
      const priceNote = priceBasisSummary(moneyInfo);
      const bal = balanceOf(safeState);
      const isPublicSite = isSvpaiPublicSite(safeState.apiBase);
      const modelChoice = readModelChoice(safeState);
      const selectableModels = useMemo(() => selectableDefaultModels(safeState), [safeState.models]);
      const selectableIds = useMemo(() => new Set(selectableModels.map((model) => model.id)), [selectableModels]);
      const chatSelectable = useMemo(() => selectableModels.filter((model) => model.imageOut !== true), [selectableModels]);
      const imageSelectable = useMemo(() => selectableModels.filter((model) => model.imageOut === true), [selectableModels]);
      const hasImageModels = useMemo(() => all.some((model) => model.imageOut === true), [all]);
      const canSetDefault = safeState.loggedIn === true
        && safeState.hasKey === true
        && !bal.empty
        && selectableModels.length > 0
        && modelChoice.supported === true
        && typeof onSetDefaultModel === "function";

      const [query, setQuery] = useState("");
      const [filter, setFilter] = useState(readFilter);
      const [showAll, setShowAll] = useState(false);

      const [defaultBarOpen, setDefaultBarOpen] = useState(false);
      const [defaultDraftId, setDefaultDraftId] = useState("");
      const [defaultConfirmSource, setDefaultConfirmSource] = useState("");
      const [defaultBusy, setDefaultBusy] = useState(false);
      const [defaultError, setDefaultError] = useState("");
      const [defaultNotice, setDefaultNotice] = useState("");
      const defaultSubmitLock = useRef(false);

      useEffect(() => {
        try { window.localStorage.setItem(FILTER_KEY, filter); } catch { /* ignore */ }
      }, [filter]);

      useEffect(() => { setShowAll(false); }, [query, filter]);

      // Clear any in-progress default selection whenever the account or site changes.
      useEffect(() => {
        setDefaultBarOpen(false);
        setDefaultDraftId("");
        setDefaultConfirmSource("");
        setDefaultError("");
        setDefaultNotice("");
      }, [safeState.apiBase, safeState.username, safeState.userId]);

      // Clear draft if preconditions no longer hold or the drafted model is no longer eligible.
      useEffect(() => {
        if (!canSetDefault) {
          setDefaultBarOpen(false);
          setDefaultDraftId("");
          setDefaultConfirmSource("");
          setDefaultError("");
        } else if (defaultDraftId !== "" && !selectableIds.has(defaultDraftId)) {
          setDefaultDraftId("");
          setDefaultConfirmSource("");
        }
      }, [canSetDefault, selectableIds, defaultDraftId]);

      const shownIds = useMemo(
        () => new Set(allowlist.length === 0 ? all.map((model) => model.id) : allowlist),
        [allowlist, all],
      );

      const rows = useMemo(() => {
        const pinnedRank = new Map(pinned.map((id, index) => [id, index]));
        const needle = query.trim().toLowerCase();
        const g = num(moneyInfo && moneyInfo.groupRatio) > 0 ? num(moneyInfo.groupRatio) : 1;

        const sortScore = (model) => {
          const p = modelPrice(model, moneyInfo);
          if (p.kind === "tokens" && Number.isFinite(p.input)) return p.input;
          if (p.kind === "call" && Number.isFinite(p.perCall)) return p.perCall;
          return Number.MAX_SAFE_INTEGER;
        };

        const matches = (model) => {
          if (needle !== "") {
            const haystack = [
              model.id,
              model.name,
              model.description,
              Array.isArray(model.tags) ? model.tags.join(" ") : "",
              model.vision === true ? "识图" : "",
              model.reasoning === true ? "思考" : "",
              model.tools === true ? "工具" : "",
              model.imageOut === true ? "出图 仅出图 绘图" : "",
            ].filter((part) => typeof part === "string" && part !== "").join(" ").toLowerCase();
            if (!haystack.includes(needle)) return false;
          }
          switch (filter) {
            case "shown": return shownIds.has(model.id);
            case "vision": return model.vision === true;
            case "reasoning": return model.reasoning === true;
            case "image": return model.imageOut === true;
            case "cheap": {
              if (model.imageOut === true) return false;
              const r = num(model.ratio);
              return Number.isFinite(r) && r > 0 && r * g <= 1.2;
            }
            default: return true;
          }
        };

        return all
          .filter(matches)
          .sort((left, right) => {
            const leftPin = pinnedRank.get(left.id);
            const rightPin = pinnedRank.get(right.id);
            if (leftPin !== undefined || rightPin !== undefined) return (leftPin ?? 9999) - (rightPin ?? 9999);
            if (filter !== "image") {
              const leftImage = left.imageOut === true ? 1 : 0;
              const rightImage = right.imageOut === true ? 1 : 0;
              if (leftImage !== rightImage) return leftImage - rightImage;
            }
            const leftPrice = sortScore(left);
            const rightPrice = sortScore(right);
            if (leftPrice !== rightPrice) return leftPrice - rightPrice;
            return String(left.id).localeCompare(String(right.id));
          });
      }, [all, filter, moneyInfo, pinned, query, shownIds]);

      const toggle = (id, next) => {
        const current = new Set(allowlist.length === 0 ? all.map((model) => model.id) : allowlist);
        if (next) current.add(id);
        else current.delete(id);
        const ids = [...current];
        onSaveVisible(ids.length === all.length ? [] : ids);
      };

      const selectEvery = () => onSaveVisible([]);
      const hideEvery = () => {
        const keep = rows[0] ?? all[0];
        onSaveVisible(keep === undefined ? [] : [keep.id]);
      };

      const cancelDefault = () => {
        if (defaultBusy) return;
        setDefaultDraftId("");
        setDefaultConfirmSource("");
        setDefaultError("");
      };

      const toggleDefaultBar = () => {
        if (defaultBusy) return;
        setDefaultError("");
        setDefaultNotice("");
        if (defaultBarOpen) {
          setDefaultBarOpen(false);
          setDefaultDraftId("");
          setDefaultConfirmSource("");
        } else {
          setDefaultBarOpen(true);
          setDefaultDraftId("");
          setDefaultConfirmSource("");
        }
      };

      const requestRowDefault = (id) => {
        if (!canSetDefault || defaultBusy || pending) return;
        setDefaultError("");
        setDefaultNotice("");
        setDefaultBarOpen(false);
        if (defaultConfirmSource === "row" && defaultDraftId === id) {
          setDefaultDraftId("");
          setDefaultConfirmSource("");
        } else {
          setDefaultDraftId(id);
          setDefaultConfirmSource("row");
        }
      };

      const confirmSetDefault = async () => {
        if (!canSetDefault || defaultSubmitLock.current || defaultBusy || pending) return;
        const targetId = defaultDraftId;
        if (targetId === "" || !selectableIds.has(targetId)) return;
        if (!modelChoice.missing && modelChoice.current === targetId) return;
        defaultSubmitLock.current = true;
        setDefaultBusy(true);
        setDefaultError("");
        try {
          const result = await onSetDefaultModel(targetId);
          const nextId = (result && result.modelChoice && typeof result.modelChoice.current === "string" && result.modelChoice.current !== "")
            ? result.modelChoice.current
            : targetId;
          setDefaultBarOpen(false);
          setDefaultDraftId("");
          setDefaultConfirmSource("");
          toastStore.clear();
          setDefaultNotice(`已将新会话默认设为 ${nextId}，新开对话生效，已打开对话请在输入框模型选择器的 newapi 分组手动选。`);
        } catch (failure) {
          const msg = isStaleContextError(failure)
            ? staleContextMessage(failure)
            : (failure instanceof Error ? failure.message : String(failure));
          toastStore.clear();
          setDefaultError(msg);
        } finally {
          defaultSubmitLock.current = false;
          setDefaultBusy(false);
        }
      };

      const visibleCount = allowlist.length === 0
        ? all.length
        : allowlist.filter((id) => all.some((model) => model.id === id)).length;
      const displayedRows = showAll ? rows : rows.slice(0, MODEL_PAGE);
      const isFiltered = query.trim() !== "" || filter !== "all";
      const defaultBarTone = modelChoice.missing || safeState.hasKey === false
        ? " is-warn"
        : (canSetDefault && modelChoice.current === null) || bal.empty
          ? " is-guide"
          : "";
      const isSameAsCurrent = !modelChoice.missing && defaultDraftId !== "" && defaultDraftId === modelChoice.current;
      const draftedModel = defaultDraftId !== ""
        ? selectableModels.find((model) => model.id === defaultDraftId) || all.find((model) => model.id === defaultDraftId) || null
        : null;
      const draftedPrice = draftedModel ? modelPrice(draftedModel, moneyInfo) : { kind: "none" };
      const draftedPriceLabel = draftedPrice.kind === "tokens"
        ? `输入 ${draftedPrice.inputText} / 输出 ${draftedPrice.outputText} ${draftedPrice.unitText || "/1M"}`
        : draftedPrice.kind === "call"
          ? `${draftedPrice.text}（按次计费）`
          : "";
      const blockedReason = !modelChoice.supported
        ? "直接去对话输入框的模型选择器，在 newapi 分组选用模型。下方开关控制可见列表。"
        : safeState.hasKey !== true
          ? "获取 API 令牌后即可同步目录，并在对话输入框的 newapi 分组选用模型。"
          : bal.empty
            ? "当前余额为 0，可先看下方报价，充值后到对话输入框的 newapi 分组选用。"
            : "刷新目录并开启下方列表显示后，即可在对话输入框的 newapi 分组选用或设默认。";
      const activeFilters = MODEL_FILTERS.filter((option) => option.id !== "image" || hasImageModels || filter === "image");

      return h(
        "div",
        { className: "da-stack" },
        snapshot.needsRecharge === true
          ? h(Alert, {
            tone: "warn",
            title: "站点提示余额不足，未能拉取目录",
            action: h(Button, { size: "sm", onClick: onGoRecharge }, "去充值"),
          }, "充值完成后回到这里刷新目录即可。")
          : snapshot.error
            ? h(Alert, {
              tone: "warn",
              title: "模型目录同步失败",
              action: h(Button, { size: "sm", onClick: onRefreshModels, disabled: pending }, "重试"),
            }, String(snapshot.error.message || snapshot.error))
            : null,

        h(
          "section",
          { className: `da-default-bar${defaultBarTone}`, "aria-label": "新会话默认模型" },
          h(
            "div",
            { className: "da-default-head" },
            h(
              "div",
              { className: "da-default-title" },
              h("span", null, "新会话默认"),
              modelChoice.missing
                ? [
                  h(Chip, { key: "miss", tone: "warn" }, "需重选"),
                  modelChoice.current ? h("code", { key: "cur", className: "da-default-id is-missing" }, modelChoice.current) : null,
                ]
                : modelChoice.current !== null
                  ? h("code", { className: "da-default-id" }, modelChoice.current)
                  : h("span", { className: "da-default-unset" },
                    canSetDefault
                      ? "未设置"
                      : safeState.hasKey !== true
                        ? "需先配令牌"
                        : bal.empty
                          ? "需先充值"
                          : "在对话输入框选择"),
            ),
            canSetDefault
              ? h(Button, {
                size: "sm",
                variant: defaultBarOpen ? "ghost" : (modelChoice.missing || modelChoice.current === null ? "primary" : "default"),
                disabled: defaultBusy || pending,
                "aria-expanded": defaultBarOpen ? "true" : "false",
                onClick: toggleDefaultBar,
              }, defaultBarOpen ? "收起" : modelChoice.missing ? "重新选择" : modelChoice.current !== null ? "更换" : "选择默认模型")
              : safeState.hasKey !== true && (typeof onCreateKey === "function" || typeof onGoAccount === "function")
                ? h(Button, {
                  size: "sm",
                  variant: "primary",
                  disabled: pending,
                  onClick: typeof onCreateKey === "function" ? onCreateKey : onGoAccount,
                }, "获取令牌")
                : bal.empty && typeof onGoRecharge === "function"
                  ? h(Button, {
                    size: "sm",
                    variant: "primary",
                    onClick: onGoRecharge,
                  }, h(IconCoins, { size: 12 }), "去充值 / 兑换")
                  : null,
          ),

          defaultNotice === ""
            ? h(
              "div",
              { className: "da-default-note-row" },
              h(
                "span",
                { className: "da-hint" },
                canSetDefault
                  ? (modelChoice.missing
                    ? "原默认模型已不在目录，可直接去对话输入框的模型选择器在 newapi 分组选一个，或在此重设。"
                    : modelChoice.current !== null
                      ? "不改默认也能直接去对话输入框的模型选择器，在 newapi 分组选用。新会话默认仅对新对话生效。"
                      : "不用改默认，可直接去对话输入框的模型选择器，在 newapi 分组选用。下方开关控制可见列表。")
                  : (modelChoice.missing
                    ? `原默认模型已失效。${blockedReason}`
                    : blockedReason),
              ),
              bal.empty && isPublicSite ? h(PublicPricingLink, { label: "先看模型与价格" }) : null,
            )
            : h(Alert, { tone: "good", onDismiss: () => setDefaultNotice("") }, defaultNotice),

          canSetDefault && defaultBarOpen
            ? h(
              "div",
              { className: "da-stack", style: { gap: 8, paddingTop: 2 } },
              h(
                "label",
                { className: "da-field" },
                h("span", { className: "da-label" }, "从当前可见模型中选择（不会自动预选）"),
                h(
                  "select",
                  {
                    className: "da-select",
                    value: defaultConfirmSource === "bar" ? defaultDraftId : "",
                    disabled: defaultBusy || pending,
                    "aria-label": "选择新会话默认模型",
                    onChange: (event) => {
                      const nextId = event.target.value;
                      setDefaultError("");
                      setDefaultDraftId(nextId);
                      setDefaultConfirmSource(nextId === "" ? "" : "bar");
                    },
                  },
                  h("option", { value: "" }, "请选择一个模型…"),
                  chatSelectable.length > 0 && imageSelectable.length > 0
                    ? [
                      h(
                        "optgroup",
                        { key: "chat", label: "对话模型" },
                        chatSelectable.map((model) => h(
                          "option",
                          { key: model.id, value: model.id },
                          !modelChoice.missing && modelChoice.current === model.id
                            ? `${model.id}（当前默认）`
                            : model.id,
                        )),
                      ),
                      h(
                        "optgroup",
                        { key: "image", label: "仅出图模型（不推荐作聊天默认）" },
                        imageSelectable.map((model) => h(
                          "option",
                          { key: model.id, value: model.id },
                          !modelChoice.missing && modelChoice.current === model.id
                            ? `${model.id}（仅出图 · 当前默认）`
                            : `${model.id}（仅出图）`,
                        )),
                      ),
                    ]
                    : selectableModels.map((model) => h(
                      "option",
                      { key: model.id, value: model.id },
                      `${model.id}${model.imageOut === true ? "（仅出图）" : ""}${!modelChoice.missing && modelChoice.current === model.id ? "（当前默认）" : ""}`,
                    )),
                ),
              ),
              defaultConfirmSource === "bar" && defaultDraftId !== ""
                ? (isSameAsCurrent
                  ? h("div", { className: "da-hint" }, "该模型已是当前新会话默认，无需重复保存。")
                  : h(DefaultConfirmBox, {
                    modelId: defaultDraftId,
                    priceLabel: draftedPriceLabel,
                    isImageOnly: Boolean(draftedModel && draftedModel.imageOut === true),
                    titleNote,
                    inRow: false,
                    busy: defaultBusy,
                    pending,
                    error: defaultError,
                    onConfirm: confirmSetDefault,
                    onCancel: cancelDefault,
                  }))
                : null,
            )
            : null,
        ),

        h(
          "div",
          { className: "da-toolbar" },
          h(
            "div",
            { className: "da-search" },
            h(IconSearch, { size: 14 }),
            h("input", {
              value: query,
              placeholder: "搜索模型名或能力",
              "aria-label": "搜索模型",
              onChange: (event) => setQuery(event.target.value),
            }),
            query === ""
              ? null
              : h("button", {
                type: "button",
                onClick: () => setQuery(""),
                "aria-label": "清空搜索",
                style: { background: "none", border: "none", borderRadius: 4, color: "var(--da-ink-3)", cursor: "pointer", display: "flex", padding: 0 },
              }, h(IconClose, { size: 11 })),
          ),
          h(Button, {
            size: "md",
            onClick: onRefreshModels,
            disabled: pending,
            title: "从站点重新拉取模型目录与价格（不调用模型）",
          }, h(IconRefresh, { size: 13, spinning: pending }), "刷新目录"),
        ),

        h(
          "div",
          { className: "da-row" },
          h(
            "div",
            { className: "da-filters", role: "group", "aria-label": "筛选模型" },
            activeFilters.map((option) => h(
              "button",
              {
                key: option.id,
                type: "button",
                className: "da-filter",
                "aria-pressed": filter === option.id ? "true" : "false",
                onClick: () => setFilter(option.id),
              },
              option.label,
            )),
          ),
          h(
            "span",
            { className: "da-inline" },
            h(Button, { size: "sm", variant: "ghost", onClick: selectEvery, disabled: pending || all.length === 0 }, "全选"),
            h(Button, { size: "sm", variant: "ghost", onClick: hideEvery, disabled: pending || all.length === 0 }, "只留第一个"),
          ),
        ),

        h(
          "div",
          { className: "da-row da-models-meta" },
          h("span", { className: "da-hint" },
            isFiltered
              ? `匹配 ${rows.length} 项 · 对话可见 ${visibleCount}`
              : `对话可见 ${visibleCount} / ${all.length}`),
          h(
            "span",
            { className: "da-inline", style: { flexWrap: "wrap", justifyContent: "flex-end" } },
            h("span", { className: "da-price-basis" }, priceNote),
            rows.length > MODEL_PAGE
              ? h(Button, { size: "sm", variant: "ghost", onClick: () => setShowAll(!showAll) },
                showAll ? "收起" : `展开全部 ${rows.length} 个`)
              : null,
          ),
        ),

        rows.length === 0
          ? h(
            "div",
            { className: "da-card", style: { alignItems: "center", textAlign: "center", padding: "18px 14px" } },
            h("div", { className: "da-hint" },
              all.length === 0
                ? (safeState.hasKey === false
                  ? "尚未配置 API 令牌，暂无法同步站点模型目录。"
                  : "暂未同步到站点列出的模型。")
                : "当前筛选条件下没有匹配的模型。"),
            h(
              "div",
              { className: "da-inline", style: { flexWrap: "wrap", justifyContent: "center" } },
              isFiltered
                ? h(Button, { size: "sm", onClick: () => { setQuery(""); setFilter("all"); } }, "重置筛选")
                : safeState.hasKey === false
                  ? [
                    typeof onCreateKey === "function"
                      ? h(Button, { key: "ck", size: "sm", variant: "primary", disabled: pending, onClick: onCreateKey }, "获取令牌")
                      : null,
                    typeof onGoAccount === "function"
                      ? h(Button, { key: "ga", size: "sm", variant: typeof onCreateKey === "function" ? "default" : "primary", onClick: onGoAccount }, "前往账号页")
                      : null,
                  ]
                  : [
                    h(Button, { key: "rf", size: "sm", variant: "primary", disabled: pending, onClick: onRefreshModels },
                      h(IconRefresh, { size: 12, spinning: pending }), "刷新目录"),
                    bal.empty && typeof onGoRecharge === "function"
                      ? h(Button, { key: "rc", size: "sm", variant: "default", onClick: onGoRecharge }, "去充值")
                      : null,
                  ],
            ),
          )
          : h(
            "div",
            { className: "da-models" },
            displayedRows.map((model) => {
              const isCurrent = !modelChoice.missing && modelChoice.current === model.id;
              const isMissing = modelChoice.missing && modelChoice.current === model.id;
              const canRowDefault = canSetDefault && selectableIds.has(model.id);
              const confirmingRow = defaultConfirmSource === "row" && defaultDraftId === model.id;
              return h(ModelRow, {
                key: model.id,
                model,
                shown: shownIds.has(model.id),
                pinned: pinned.includes(model.id),
                contextOverride: overrides[model.id],
                moneyInfo,
                titleNote,
                isCurrentDefault: isCurrent,
                isMissingDefault: isMissing,
                canSetRowDefault: canRowDefault,
                confirmingDefault: confirmingRow,
                defaultBusy,
                defaultError: confirmingRow ? defaultError : "",
                pending,
                onRequestDefault: requestRowDefault,
                onConfirmDefault: confirmSetDefault,
                onCancelDefault: cancelDefault,
                onToggle: toggle,
                onPin: (id, next) => {
                  const set = new Set(pinned);
                  if (next) set.add(id); else set.delete(id);
                  onSavePinned([...set]);
                },
                onSaveContext,
              });
            }),
          ),

        rows.length > MODEL_PAGE && !showAll
          ? h(Button, { variant: "default", block: true, onClick: () => setShowAll(true) },
            `显示其余 ${rows.length - MODEL_PAGE} 个模型（共 ${rows.length} 个）`)
          : null,

        h(
          "div",
          { className: "da-footnote" },
          "目录仅表示站点列出，单价为参考换算价，实际扣费以站点结算为准。",
        ),
      );
    }

    // --------------------------------------------------------- account tab

    function ProvisionReport({ steps }) {
      const items = listOf(steps).filter((step) => step && typeof step.label === "string");
      if (items.length === 0) return null;
      return h(
        "div",
        { className: "da-stack", style: { gap: 0 } },
        items.map((step) => h(
          "div",
          { key: step.id, className: "da-check" },
          h("span", {
            className: `da-check-mark ${step.ok ? "is-ok" : step.tone === "warn" ? "is-warn" : "is-bad"}`,
            "aria-hidden": "true",
          }, step.ok ? h(IconCheck, { size: 11 }) : h(IconAlert, { size: 11 })),
          h(
            "div",
            { className: "da-check-body" },
            h("div", { className: "da-check-label" }, step.label),
            step.detail === undefined ? null : h("div", { className: "da-check-detail" }, String(step.detail)),
          ),
        )),
      );
    }

    const KEY_REVEAL_TTL_MS = 8000;

    function AccountTab({
      state,
      pending,
      steps,
      freshSteps = false,
      onDismissFreshSteps,
      onReveal,
      onRebuild,
      onDeleteKey,
      onLogout,
      onOpenConsole,
      onSaveSite,
      onAddAccount,
      onSwitchAccount,
      onRemoveAccount,
      onSyncAccounts,
      onCheckinAccounts,
    }) {
      const safeState = state || {};
      const accountList = Array.isArray(safeState.accounts) ? safeState.accounts : [];
      const managedKeyId = safeState.panel && safeState.panel.managedKeyId;
      const ownsKey = Number.isSafeInteger(managedKeyId) && managedKeyId > 0;
      const isConfigLocked = safeState.apiBaseSource === "config";
      const [revealed, setRevealed] = useState("");
      const [revealing, setRevealing] = useState(false);
      const [copying, setCopying] = useState(false);
      const [editingSite, setEditingSite] = useState(false);
      const [siteDraft, setSiteDraft] = useState("");
      const [siteFieldError, setSiteFieldError] = useState("");
      const [siteBusy, setSiteBusy] = useState(false);
      const [confirming, setConfirming] = useState("");
      const [stepsOpen, setStepsOpen] = useState(() => Boolean(freshSteps));
      const [addingAccount, setAddingAccount] = useState(false);
      const [newUsername, setNewUsername] = useState("");
      const [newPassword, setNewPassword] = useState("");
      const [accountToRemove, setAccountToRemove] = useState("");
      const keyMasked = safeState.keyMasked || "";
      const hasKey = safeState.hasKey === true;

      const secretScopeKey = [
        safeState.loggedIn === true ? "1" : "0",
        typeof safeState.apiBase === "string" ? safeState.apiBase : "",
        safeState.userId !== null && safeState.userId !== undefined ? String(safeState.userId) : "",
        typeof safeState.username === "string" ? safeState.username : "",
        hasKey ? "1" : "0",
        typeof safeState.keyName === "string" ? safeState.keyName : "",
        keyMasked,
        ownsKey ? String(managedKeyId) : "",
        safeState.fence !== null && safeState.fence !== undefined ? String(safeState.fence) : "",
      ].join("\u001f");

      const mountedRef = useRef(true);
      const scopeGenRef = useRef(0);
      const revealGenRef = useRef(0);
      const scopeRef = useRef(secretScopeKey);
      const prevScopeRef = useRef(secretScopeKey);
      const revealedRef = useRef("");
      const revealTimerRef = useRef(null);
      const inFlightFetchRef = useRef(null);
      const revealPendingRef = useRef(false);
      const copyPendingRef = useRef(false);
      const onRevealRef = useRef(onReveal);
      const hideRevealedRef = useRef(null);
      const invalidateSecretRef = useRef(null);

      scopeRef.current = secretScopeKey;
      revealedRef.current = revealed;
      onRevealRef.current = onReveal;

      hideRevealedRef.current = (unmounting = false) => {
        revealGenRef.current += 1;
        if (revealTimerRef.current !== null) {
          clearTimeout(revealTimerRef.current);
          revealTimerRef.current = null;
        }
        revealPendingRef.current = false;
        revealedRef.current = "";
        if (!unmounting && mountedRef.current) {
          setRevealed((prev) => (prev === "" ? prev : ""));
          setRevealing((prev) => (prev ? false : prev));
        }
      };

      invalidateSecretRef.current = (unmounting = false) => {
        scopeGenRef.current += 1;
        if (hideRevealedRef.current) hideRevealedRef.current(unmounting);
        inFlightFetchRef.current = null;
        copyPendingRef.current = false;
        if (!unmounting && mountedRef.current) {
          setCopying((prev) => (prev ? false : prev));
        }
      };

      const invalidateSecret = () => {
        if (invalidateSecretRef.current) invalidateSecretRef.current(false);
      };

      const hideRevealed = () => {
        if (hideRevealedRef.current) hideRevealedRef.current(false);
      };

      useEffect(() => {
        if (freshSteps) setStepsOpen(true);
      }, [freshSteps]);

      useEffect(() => {
        scopeRef.current = secretScopeKey;
        if (prevScopeRef.current !== secretScopeKey) {
          prevScopeRef.current = secretScopeKey;
          if (invalidateSecretRef.current) invalidateSecretRef.current(false);
          setConfirming("");
          setEditingSite(false);
          setSiteDraft("");
          setSiteFieldError("");
        }
      }, [secretScopeKey]);

      useEffect(() => {
        mountedRef.current = true;
        const onWindowHide = () => {
          if (invalidateSecretRef.current) invalidateSecretRef.current(false);
        };
        const onVisibilityChange = () => {
          if (typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden")) {
            if (invalidateSecretRef.current) invalidateSecretRef.current(false);
          }
        };
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("blur", onWindowHide);
          window.addEventListener("pagehide", onWindowHide);
        }
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVisibilityChange);
        }
        return () => {
          mountedRef.current = false;
          if (invalidateSecretRef.current) invalidateSecretRef.current(true);
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("blur", onWindowHide);
            window.removeEventListener("pagehide", onWindowHide);
          }
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", onVisibilityChange);
          }
        };
      }, []);

      const fetchSecretOnce = (scopeGen, scope) => {
        const existing = inFlightFetchRef.current;
        if (existing && existing.scopeGen === scopeGen && existing.scope === scope) {
          return existing.promise;
        }
        const fn = onRevealRef.current;
        if (typeof fn !== "function") {
          return Promise.reject(new ApiError("reveal_unavailable", "reveal_unavailable"));
        }
        const promise = Promise.resolve()
          .then(() => fn())
          .finally(() => {
            if (inFlightFetchRef.current && inFlightFetchRef.current.promise === promise) {
              inFlightFetchRef.current = null;
            }
          });
        inFlightFetchRef.current = { scopeGen, scope, promise };
        return promise;
      };

      const runSaveSite = async () => {
        if (!onSaveSite || siteBusy || isConfigLocked) return;
        const check = validateSiteUrl(siteDraft);
        if (!check.ok) {
          setSiteFieldError(check.error);
          return;
        }
        if (normalizeSiteForCompare(check.url) === normalizeSiteForCompare(safeState.apiBase)) {
          setSiteFieldError("当前已连接该站点，请输入其他站点地址");
          return;
        }
        invalidateSecret();
        setSiteFieldError("");
        setSiteBusy(true);
        try {
          const ok = await onSaveSite(check.url);
          if (ok) {
            setEditingSite(false);
            setSiteDraft("");
            setConfirming("");
          }
        } catch (failure) {
          setSiteFieldError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setSiteBusy(false);
        }
      };

      const runClearSite = async () => {
        if (!onSaveSite || siteBusy || isConfigLocked) return;
        invalidateSecret();
        setSiteFieldError("");
        setSiteBusy(true);
        try {
          const ok = await onSaveSite("");
          if (ok) {
            setEditingSite(false);
            setSiteDraft("");
            setConfirming("");
          }
        } catch (failure) {
          setSiteFieldError(failure instanceof Error ? failure.message : String(failure));
        } finally {
          setSiteBusy(false);
        }
      };

      const reveal = async () => {
        if (revealedRef.current !== "") {
          hideRevealed();
          return;
        }
        if (!hasKey || pending || revealPendingRef.current) return;
        const scopeGen = scopeGenRef.current;
        const revealGen = revealGenRef.current;
        const scope = scopeRef.current;
        revealPendingRef.current = true;
        setRevealing(true);
        try {
          const value = await fetchSecretOnce(scopeGen, scope);
          if (
            !mountedRef.current
            || scopeGenRef.current !== scopeGen
            || revealGenRef.current !== revealGen
            || scopeRef.current !== scope
          ) {
            return;
          }
          if (typeof value !== "string" || value === "") {
            toastStore.push("暂时无法读取 API 令牌，请稍后重试", "bad");
            return;
          }
          revealedRef.current = value;
          setRevealed(value);
          if (revealTimerRef.current !== null) {
            clearTimeout(revealTimerRef.current);
            revealTimerRef.current = null;
          }
          revealTimerRef.current = setTimeout(() => {
            revealTimerRef.current = null;
            if (
              mountedRef.current
              && scopeGenRef.current === scopeGen
              && revealGenRef.current === revealGen
              && scopeRef.current === scope
            ) {
              if (hideRevealedRef.current) hideRevealedRef.current(false);
            }
          }, KEY_REVEAL_TTL_MS);
        } catch (error) {
          if (
            !mountedRef.current
            || scopeGenRef.current !== scopeGen
            || revealGenRef.current !== revealGen
            || scopeRef.current !== scope
          ) {
            return;
          }
          toastStore.push(safeKeyErrorMessage(error, "暂时无法显示 API 令牌，请稍后重试"), "bad");
        } finally {
          if (scopeGenRef.current === scopeGen && revealGenRef.current === revealGen) {
            revealPendingRef.current = false;
            if (mountedRef.current) setRevealing(false);
          }
        }
      };

      const copyKey = async () => {
        if (!hasKey || pending || copyPendingRef.current) return;
        const scopeGen = scopeGenRef.current;
        const scope = scopeRef.current;
        copyPendingRef.current = true;
        setCopying(true);
        try {
          const value = await fetchSecretOnce(scopeGen, scope);
          if (!mountedRef.current || scopeGenRef.current !== scopeGen || scopeRef.current !== scope) return;
          if (typeof value !== "string" || value === "") {
            toastStore.push("暂时无法读取 API 令牌，请点击眼睛图标查看", "bad");
            return;
          }
          const copied = await writeClipboard(value);
          if (!mountedRef.current || scopeGenRef.current !== scopeGen || scopeRef.current !== scope) return;
          if (copied) {
            if (revealedRef.current !== "") hideRevealed();
            toastStore.push("已复制 API 令牌");
          } else {
            toastStore.push("无法写入剪贴板，请点击眼睛图标手动查看并复制", "bad");
          }
        } catch (error) {
          if (!mountedRef.current || scopeGenRef.current !== scopeGen || scopeRef.current !== scope) return;
          toastStore.push(
            safeKeyErrorMessage(error, "暂时无法复制 API 令牌，请稍后重试或点击眼睛图标查看"),
            "bad",
          );
        } finally {
          if (scopeGenRef.current === scopeGen) {
            copyPendingRef.current = false;
            if (mountedRef.current) setCopying(false);
          }
        }
      };

      const accessAt = num(safeState.accessExpiresAt);
      const refreshAt = num(safeState.refreshExpiresAt);
      const accessMs = accessAt > 0 ? accessAt - Date.now() : null;
      const refreshMs = refreshAt > 0 ? refreshAt - Date.now() : null;
      const accessSummary = accessMs === null
        ? null
        : accessMs <= 60_000
          ? "下次请求时自动续期"
          : accessMs < 3_600_000
            ? `约 ${Math.ceil(accessMs / 60_000)} 分钟后自动续期`
            : `约 ${Math.round(accessMs / 3_600_000)} 小时后自动续期`;
      const accessDetail = accessMs === null
        ? null
        : accessMs <= 60_000
          ? "短期令牌即将到期，下次请求时自动续期"
          : accessMs < 3_600_000
            ? `约 ${Math.ceil(accessMs / 60_000)} 分钟后到期（自动续期）`
            : `约 ${Math.round(accessMs / 3_600_000)} 小时后到期（自动续期）`;
      const refreshDetail = refreshMs === null
        ? null
        : refreshMs <= 0
          ? "到期后需重新登录"
          : refreshMs < 86_400_000
            ? "不足 1 天"
            : `预计剩余 ${Math.round(refreshMs / 86_400_000)} 天`;

      const stepItems = listOf(steps).filter((step) => step && typeof step.label === "string");
      const failedSteps = stepItems.filter((step) => !step.ok);
      const okStepCount = stepItems.length - failedSteps.length;
      const hasBadStep = failedSteps.some((step) => step.tone !== "warn");
      const stepsSummary = failedSteps.length === 0
        ? `${stepItems.length} 步全部完成`
        : `${okStepCount} 步完成，${failedSteps.length} 步待处理`;
      const stepsNoteTone = failedSteps.length === 0 ? undefined : hasBadStep ? "bad" : "warn";

      const toggleSteps = () => {
        const next = !stepsOpen;
        setStepsOpen(next);
        if (!next && freshSteps && typeof onDismissFreshSteps === "function") {
          onDismissFreshSteps();
        }
      };

      const currentHost = hostLabel(safeState.apiBase);
      const isRevealed = revealed !== "";

      return h(
        "div",
        { className: "da-stack" },
        stepItems.length === 0
          ? null
          : h(
            Card,
            {
              title: "上次登录记录",
              note: stepsSummary,
              noteTone: stepsNoteTone,
              collapsible: true,
              open: stepsOpen,
              onToggle: toggleSteps,
            },
            h(ProvisionReport, { steps: stepItems }),
          ),

        h(
          Card,
          { title: "账号与站点", note: safeState.site && safeState.site.version ? `站点 ${safeState.site.version}` : undefined },
          h(
            "div",
            { className: "da-kv" },
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "用户名"),
              h("span", { className: "da-kv-value", style: { fontWeight: 500 } }, safeState.username || "—")),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "邮箱"),
              h("span", { className: "da-kv-value" }, safeState.email || "未绑定")),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "用户组"),
              h("span", { className: "da-kv-value" },
                h(Chip, { tone: "accent" }, safeState.group || "default"),
                h("span", { className: "da-hint" }, "决定分组费率"))),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "当前站点"),
              h("span", { className: "da-kv-value" },
                h("span", { className: "da-hero-host", title: safeState.apiBase }, currentHost || "—"),
                isConfigLocked
                  ? h(Chip, { title: "由当前 DSH profile 配置文件指定，面板无法覆盖" }, "配置锁定")
                  : h(Button, {
                    size: "sm",
                    variant: "ghost",
                    onClick: () => {
                      setEditingSite((v) => !v);
                      setSiteDraft("");
                      setSiteFieldError("");
                      if (confirming === "clear-site") setConfirming("");
                    },
                    disabled: pending || siteBusy,
                  }, editingSite ? "收起" : "切换站点"))),
          ),

          isConfigLocked
            ? h("div", { className: "da-hint" },
              "站点地址当前由当前 DSH 的 profile 配置固定，面板无法修改。如需改回面板管理，请移除配置中的 apiBase 覆盖。")
            : null,

          editingSite && !isConfigLocked
            ? h(
              "div",
              { className: "da-site-editor" },
              h("div", { className: "da-hint" },
                "切换或清除站点会清空当前 DSH 凭据库中的登录态与当前 DSH 配置中的模型设置（不会删除站点上的令牌），切换后需重新登录。"),
              h(TextField, {
                label: "新站点地址",
                mono: true,
                size: "sm",
                value: siteDraft,
                placeholder: "https://api.example.com",
                error: siteFieldError,
                onChange: (event) => { setSiteDraft(event.target.value); if (siteFieldError !== "") setSiteFieldError(""); },
                onKeyDown: (event) => { if (event.key === "Enter") runSaveSite(); },
              }),
              h(
                "div",
                { className: "da-row" },
                h("span", { className: "da-inline", style: { flexWrap: "wrap" } },
                  h(Button, {
                    size: "sm",
                    variant: "primary",
                    disabled: siteBusy || pending || siteDraft.trim() === "",
                    onClick: runSaveSite,
                  }, siteBusy ? "切换中…" : "确认切换"),
                  h(Button, {
                    size: "sm",
                    variant: "ghost",
                    disabled: siteBusy,
                    onClick: () => { setEditingSite(false); setSiteDraft(""); setSiteFieldError(""); if (confirming === "clear-site") setConfirming(""); },
                  }, "取消")),
                normalizeSiteForCompare(safeState.apiBase) !== normalizeSiteForCompare(PUBLIC_SITE_URL)
                  ? h(Button, {
                    size: "sm",
                    variant: "ghost",
                    disabled: siteBusy || pending,
                    onClick: () => { setSiteDraft(PUBLIC_SITE_URL); setSiteFieldError(""); },
                  }, `填入 ${PUBLIC_SITE_HOST}`)
                  : null,
              ),
              h(
                "div",
                { className: "da-site-reset" },
                confirming === "clear-site"
                  ? h(
                    "div",
                    {
                      className: "da-confirm-box is-danger",
                      role: "region",
                      "aria-label": "确认清除站点配置",
                      onKeyDown: (event) => { if (event.key === "Escape") setConfirming(""); },
                    },
                    h("div", { className: "da-hint" },
                      "将清除当前 DSH 配置中保存的站点地址，并清除当前 DSH 凭据库中的登录态（不会删除站点上的令牌），返回「SVP AI 公共站 / 自建 New API」选择页。"),
                    h("div", { className: "da-confirm-actions" },
                      h(Button, {
                        size: "sm",
                        variant: "danger",
                        disabled: siteBusy || pending,
                        onClick: runClearSite,
                      }, siteBusy ? "清除中…" : "确认清除并返回选站"),
                      h(Button, {
                        size: "sm",
                        variant: "ghost",
                        disabled: siteBusy,
                        onClick: () => setConfirming(""),
                      }, "取消")),
                  )
                  : h(
                    "div",
                    { className: "da-row" },
                    h("span", { className: "da-hint" }, "回到「公共站 / 自建站」初始选择？"),
                    h(Button, {
                      size: "sm",
                      variant: "danger",
                      disabled: siteBusy || pending,
                      onClick: () => setConfirming("clear-site"),
                    }, "清除站点并返回选站"),
                  ),
              ),
            )
            : null,

          accessSummary === null ? null : h(
            "details",
            { className: "da-disclosure" },
            h(
              "summary",
              { className: "da-disclosure-summary" },
              h("span", { className: "da-disclosure-label" },
                h("span", { className: "da-disclosure-chevron", "aria-hidden": "true" }, h(IconChevron, { size: 12 })),
                "会话凭据详情"),
              h("span", { className: "da-hint da-disclosure-meta" }, accessSummary),
            ),
            h(
              "div",
              { className: "da-disclosure-body" },
              h("div", { className: "da-row" },
                h("span", { className: "da-label" }, "短期访问令牌"),
                h("span", { className: "da-hint" }, accessDetail)),
              refreshDetail === null ? null : h("div", { className: "da-row" },
                h("span", { className: "da-label" }, "刷新凭据"),
                h("span", { className: "da-hint" }, refreshDetail)),
            ),
          ),
        ),

        h(
          Card,
          {
            title: "API 令牌",
            note: safeState.keyName ? `名称 ${safeState.keyName}` : undefined,
            actions: hasKey
              ? (confirming === "refetch"
                ? h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消")
                : h(Button, {
                  size: "sm",
                  variant: "ghost",
                  disabled: pending,
                  onClick: () => setConfirming("refetch"),
                }, "重新获取"))
              : undefined,
          },
          hasKey
            ? h(
              "div",
              { className: "da-stack", style: { gap: 8 } },
              h(
                "div",
                { className: `da-key-bar${isRevealed ? " is-revealed" : ""}` },
                h(
                  "code",
                  {
                    className: `da-code-box da-key-value${isRevealed ? " is-revealed" : ""}`,
                    onKeyDown: isRevealed ? (event) => { if (event.key === "Escape") hideRevealed(); } : undefined,
                  },
                  isRevealed ? revealed : keyMasked,
                ),
                h(
                  "div",
                  { className: "da-key-actions" },
                  h(Button, {
                    size: "sm",
                    variant: "default",
                    iconOnly: true,
                    className: "da-key-eye",
                    onClick: reveal,
                    onKeyDown: isRevealed ? (event) => { if (event.key === "Escape") hideRevealed(); } : undefined,
                    disabled: !isRevealed && (revealing || pending || !hasKey),
                    "aria-label": isRevealed ? "隐藏 API 令牌" : "显示 API 令牌",
                    "aria-pressed": isRevealed ? "true" : "false",
                    title: isRevealed ? "隐藏 API 令牌" : "显示 API 令牌（8 秒后自动隐藏）",
                  }, h(IconEye, { size: 16, open: isRevealed })),
                  h(Button, {
                    size: "sm",
                    variant: "primary",
                    className: "da-key-copy",
                    disabled: copying || pending || !hasKey,
                    onClick: copyKey,
                    "aria-label": "复制 API 令牌",
                    title: "直接复制 API 令牌（保持掩码不显示明文）",
                  }, h(IconCopy, { size: 13 }), copying ? "复制中…" : "复制"),
                ),
              ),
              isRevealed
                ? h("div", { className: "da-key-reveal-note", role: "status" },
                  "明文会在 8 秒后自动隐藏，点眼睛、切屏或离开此页也会立即隐藏。")
                : null,
              confirming === "refetch"
                ? h(
                  "div",
                  {
                    className: "da-confirm-box",
                    role: "region",
                    "aria-label": "确认重新获取 API 令牌",
                    onKeyDown: (event) => { if (event.key === "Escape") setConfirming(""); },
                  },
                  h("div", { className: "da-hint" },
                    "重新获取会更新本地凭据库，不会作废旧令牌，如需作废请到站点控制台删除。"),
                  h("div", { className: "da-confirm-actions" },
                    h(Button, {
                      size: "sm",
                      variant: "primary",
                      disabled: pending,
                      onClick: () => {
                        setConfirming("");
                        invalidateSecret();
                        if (typeof onRebuild === "function") onRebuild();
                      },
                    }, "确认获取"),
                    h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消")),
                )
                : null,
              h("div", { className: "da-hint" },
                ownsKey
                  ? "由插件创建，仅用于调用模型，保存在当前 DSH 凭据库并按 profile 隔离。"
                  : "复用账号已有令牌，保存在 DSH 凭据库。请到站点控制台管理。"),
            )
            : h(Alert, {
              tone: "warn",
              action: h(Button, {
                size: "sm",
                variant: "primary",
                disabled: pending,
                onClick: () => {
                  invalidateSecret();
                  if (typeof onRebuild === "function") onRebuild();
                },
              }, "获取 API 令牌"),
            }, "当前账号尚未配置 API 令牌。获取时会优先复用站点上可用的同名令牌，若不存在再新建，并自动同步模型目录。"),

          confirming === "key" && hasKey && ownsKey
            ? h(
              "div",
              {
                className: "da-confirm-box is-danger",
                role: "region",
                "aria-label": "确认删除插件创建的 API 令牌",
                onKeyDown: (event) => { if (event.key === "Escape") setConfirming(""); },
              },
              h("div", { className: "da-hint" },
                "将删除站点上插件创建的这条令牌，并清除 DSH 凭据库中保存的令牌，删除后立即失效且无法恢复。"),
              h("div", { className: "da-confirm-actions" },
                h(Button, {
                  size: "sm",
                  variant: "danger",
                  disabled: pending || !hasKey || !ownsKey,
                  onClick: () => {
                    if (!hasKey || !ownsKey) return;
                    setConfirming("");
                    invalidateSecret();
                    if (typeof onDeleteKey === "function") onDeleteKey();
                  },
                }, "确认删除"),
                h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消")),
            )
            : null,

          h("div", { className: "da-key-footer" },
            h(Button, { size: "sm", variant: "ghost", onClick: onOpenConsole }, h(IconExternal, { size: 12 }), "站点令牌管理"),
            h(Button, {
              size: "sm",
              variant: "danger",
              disabled: pending || !hasKey || !ownsKey,
              onClick: () => {
                if (!hasKey || !ownsKey) return;
                setConfirming(confirming === "key" ? "" : "key");
              },
              title: ownsKey
                ? "仅删除插件自己创建的令牌"
                : "复用账号已有令牌，不是插件创建的，请到站点控制台管理",
            }, "删掉插件建的令牌"),
          ),
        ),

        h(
          Card,
          {
            title: "多账号管理",
            note: "各账号的会话、令牌与模型筛选分开保存，切换后新对话使用所选账号；"
              + (safeState.autoCheckin === false ? "自动签到已关闭，仍可随时手动签到" : "每日自动签到已开启"),
            actions: h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
              h(Button, {
                size: "sm",
                variant: "ghost",
                disabled: pending || accountList.length === 0,
                onClick: () => { if (typeof onCheckinAccounts === "function") onCheckinAccounts(); },
                title: "立即为所有已保存账号检查并尝试今日签到",
              }, "立即签到"),
              h(Button, {
                size: "sm",
                variant: "ghost",
                disabled: pending || accountList.length === 0,
                onClick: () => { if (typeof onSyncAccounts === "function") onSyncAccounts(); },
              }, h(IconRefresh, { size: 13 }), "同步余额"),
              h(Button, {
                size: "sm",
                variant: "default",
                disabled: pending,
                onClick: () => setAddingAccount((open) => !open),
              }, addingAccount ? "收起" : "添加账号")),
          },
          accountList.length === 0
            ? h("div", { className: "da-hint" }, "暂无已保存的账号。登录后会出现在这里，也可以点「添加账号」登录另一个账号。")
            : h("div", null, accountList.map((account) => h("div", {
              key: account.id,
              className: "da-row",
              style: {
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
                padding: "7px 0",
                borderBottom: "1px solid rgba(127,127,127,.16)",
              },
            },
              h("div", { style: { flex: "1 1 180px", minWidth: 0 } },
                h("div", { style: { fontWeight: 600, overflowWrap: "anywhere" } },
                  account.username || account.email || account.id,
                  account.active ? h("span", { style: { marginLeft: "8px" } }, h(Chip, { tone: "good" }, "当前")) : null),
                h("div", { className: "da-hint" },
                  [
                    account.email && account.email !== account.username ? account.email : "",
                    account.quota !== null && account.quota !== undefined ? `额度 ${account.quota}` : "",
                    account.group ? `分组 ${account.group}` : "",
                    account.lastSyncAt ? `同步于 ${new Date(account.lastSyncAt).toLocaleString()}` : "",
                  ].filter(Boolean).join(" · ")),
                account.lastSyncError
                  ? h("div", { className: "da-field-error", role: "status" }, `同步失败：${account.lastSyncError}`)
                  : null,
                account.checkinEnabled === false
                  ? h("div", { className: "da-hint" }, "签到：站点未开启")
                  : account.checkinToday === true
                    ? h("div", { className: "da-hint" },
                      `签到：今日已签到${account.checkinDate ? `（${account.checkinDate}）` : ""}`
                      + `${account.checkinQuota !== null && account.checkinQuota !== undefined
                        ? ` · 奖励 +${formatQuotaAmount(account.checkinQuota, safeState.money)}`
                        : ""}`
                      + (account.checkinError ? "（上次巡检失败）" : ""))
                    : account.checkinError
                      ? h("div", { className: "da-field-error", role: "status" }, `签到失败：${account.checkinError}`)
                      : account.checkinEnabled === true
                        ? h("div", { className: "da-hint" }, "签到：今日尚未签到")
                        : null),
              account.active ? null : h(Button, {
                size: "sm",
                variant: "default",
                disabled: pending,
                onClick: () => { if (typeof onSwitchAccount === "function") onSwitchAccount(account.id); },
              }, "切换"),
              h(Button, {
                size: "sm",
                variant: "danger",
                disabled: pending,
                onClick: () => { setAccountToRemove(account.id); setConfirming("account-remove"); },
              }, "移除")))),

          addingAccount
            ? h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "flex-end", paddingTop: "10px" } },
              h("div", { style: { flex: "1 1 160px", minWidth: 0 } },
                h(TextField, {
                  label: "用户名或邮箱",
                  value: newUsername,
                  autoComplete: "username",
                  onChange: (event) => setNewUsername(event.target.value),
                })),
              h("div", { style: { flex: "1 1 140px", minWidth: 0 } },
                h(TextField, {
                  label: "密码",
                  type: "password",
                  value: newPassword,
                  autoComplete: "current-password",
                  onChange: (event) => setNewPassword(event.target.value),
                })),
              h(Button, {
                size: "sm",
                variant: "primary",
                disabled: pending || newUsername.trim() === "" || newPassword === "",
                onClick: async () => {
                  if (typeof onAddAccount !== "function") return;
                  const ok = await onAddAccount({ username: newUsername.trim(), password: newPassword });
                  if (ok === true) {
                    setNewUsername("");
                    setNewPassword("");
                    setAddingAccount(false);
                  }
                },
              }, pending ? "登录中…" : "添加并切换"))
            : null,

          addingAccount && state.site && state.site.linuxdoOAuth === true
            ? h("div", { style: { paddingTop: "10px" } },
              h(LinuxDoOAuthControl, {
                mode: "add",
                state,
                onDone: () => {
                  setAddingAccount(false);
                  setNewUsername("");
                  setNewPassword("");
                },
              }))
            : null,

          confirming === "account-remove"
            ? h("div", {
              className: "da-confirm-box is-danger",
              role: "region",
              "aria-label": "确认移除账号",
              onKeyDown: (event) => { if (event.key === "Escape") { setConfirming(""); setAccountToRemove(""); } },
            },
              h("div", { className: "da-hint" }, "移除会清除这个账号保存在 DSH 凭据库中的会话和 API 令牌，不会删除站点账号。"),
              h("div", { className: "da-confirm-actions" },
                h(Button, {
                  size: "sm",
                  variant: "danger",
                  disabled: pending,
                  onClick: async () => {
                    const target = accountToRemove;
                    setConfirming("");
                    setAccountToRemove("");
                    if (typeof onRemoveAccount === "function") await onRemoveAccount(target);
                  },
                }, "确认移除"),
                h(Button, {
                  size: "sm",
                  variant: "ghost",
                  onClick: () => { setConfirming(""); setAccountToRemove(""); },
                }, "取消")))
            : null,
        ),

        h(
          Card,
          {
            title: "退出或切换账号",
            actions: confirming === "logout"
              ? h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消")
              : h(Button, { size: "sm", variant: "danger", disabled: pending, onClick: () => setConfirming("logout") },
                h(IconLogout, { size: 13 }), "退出登录"),
          },
          confirming === "logout"
            ? h(
              "div",
              {
                className: "da-confirm-box is-danger",
                role: "region",
                "aria-label": "确认退出登录",
                onKeyDown: (event) => { if (event.key === "Escape") setConfirming(""); },
              },
              h("div", { className: "da-hint" },
                "仅退出当前账号并清除 DSH 凭据库中保存的会话和令牌，不会删除站点账号或令牌。"),
              h("div", { className: "da-confirm-actions" },
                h(Button, {
                  size: "sm",
                  variant: "danger",
                  disabled: pending,
                  onClick: () => {
                    setConfirming("");
                    invalidateSecret();
                    if (typeof onLogout === "function") onLogout();
                  },
                }, "确认退出"),
                h(Button, { size: "sm", variant: "ghost", onClick: () => setConfirming("") }, "取消")),
            )
            : h("div", { className: "da-hint" }, "仅清除 DSH 凭据库中保存的会话和令牌，不会删除站点上的令牌。退出后可切换账号或更换站点。"),
        ),
      );
    }

    // ----------------------------------------------------------- usage tab

    function logChip(entry) {
      const type = Number(entry && entry.type);
      if (type === 5) return h(Chip, { tone: "bad" }, "失败");
      if (type === 6) return h(Chip, { tone: "warn" }, "退款");
      if (type === 1) return h(Chip, { tone: "accent" }, "充值");
      if (type === 2) {
        const content = String((entry && entry.content) || "").toLowerCase();
        if (content.includes("error") || content.includes("失败")) return h(Chip, { tone: "bad" }, "失败");
        return h(Chip, { tone: "good" }, "正常");
      }
      return h(Chip, null, "记录");
    }

    const USAGE_WINDOW_DAYS = 14;

    function strictFiniteQuota(value) {
      if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
      if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : Number.NaN;
      }
      return Number.NaN;
    }

    function formatSignedQuotaAmount(rawQuota, moneyInfo) {
      const q = strictFiniteQuota(rawQuota);
      if (!Number.isFinite(q)) return "—";
      if (q < 0) return `-${formatQuotaAmount(Math.abs(q), moneyInfo)}`;
      return formatQuotaAmount(q === 0 ? 0 : q, moneyInfo);
    }

    function formatLocalCalendarDate(year, month, day) {
      return `${year}/${String(month + 1).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
    }

    function localCalendarKey(year, month, day) {
      return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }

    function buildDailyUsageSeries(rawDaily, todayYear, todayMonth, todayDate) {
      const slots = [];
      const slotByKey = new Map();
      for (let offset = USAGE_WINDOW_DAYS - 1; offset >= 0; offset -= 1) {
        // Local noon avoids DST spring-forward/fall-back midnight shifts while preserving the exact local calendar day.
        const date = new Date(todayYear, todayMonth, todayDate - offset, 12, 0, 0, 0);
        const year = date.getFullYear();
        const month = date.getMonth();
        const day = date.getDate();
        const key = localCalendarKey(year, month, day);
        const slot = {
          key,
          label: formatLocalCalendarDate(year, month, day),
          isToday: offset === 0,
          quota: 0,
          recordCount: 0,
          hasNegativeEntry: false,
          hasInvalid: false,
          status: "empty",
        };
        slots.push(slot);
        slotByKey.set(key, slot);
      }

      const list = Array.isArray(rawDaily) ? rawDaily : [];
      let invalidCount = 0;
      let undatedInvalidCount = 0;

      for (const row of list) {
        if (row === null || typeof row !== "object") {
          invalidCount += 1;
          undatedInvalidCount += 1;
          continue;
        }
        const rawTime = row.created_at !== undefined
          ? row.created_at
          : (row.day ?? row.date ?? row.timestamp);
        const at = epochSeconds(rawTime);
        if (at <= 0) {
          invalidCount += 1;
          undatedInvalidCount += 1;
          continue;
        }
        const parsedDate = new Date(at);
        if (!Number.isFinite(parsedDate.getTime())) {
          invalidCount += 1;
          undatedInvalidCount += 1;
          continue;
        }
        const key = localCalendarKey(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate());
        const slot = slotByKey.get(key);
        if (slot === undefined) continue;

        const rawQuota = row.quota !== undefined ? row.quota : row.used_quota;
        const quota = strictFiniteQuota(rawQuota);
        if (!Number.isFinite(quota)) {
          slot.hasInvalid = true;
          invalidCount += 1;
          continue;
        }
        const nextTotal = slot.quota + quota;
        if (!Number.isFinite(nextTotal)) {
          slot.hasInvalid = true;
          invalidCount += 1;
          continue;
        }
        slot.quota = nextTotal === 0 ? 0 : nextTotal;
        slot.recordCount += 1;
        if (quota < 0) slot.hasNegativeEntry = true;
      }

      let totalQuota = 0;
      let positivePeak = 0;
      let validDayCount = 0;
      let hasNegativeAdjustment = false;

      for (const slot of slots) {
        if (slot.hasInvalid) {
          slot.status = "invalid";
          continue;
        }
        if (slot.recordCount === 0) {
          slot.status = "empty";
          continue;
        }
        validDayCount += 1;
        totalQuota += slot.quota;
        if (slot.hasNegativeEntry) hasNegativeAdjustment = true;
        if (slot.quota > 0) {
          slot.status = "positive";
          if (slot.quota > positivePeak) positivePeak = slot.quota;
        } else if (slot.quota < 0) {
          slot.status = "negative";
        } else {
          slot.status = "zero";
        }
      }

      const totalFinite = Number.isFinite(totalQuota);
      return {
        slots,
        totalQuota: totalFinite ? (totalQuota === 0 ? 0 : totalQuota) : Number.NaN,
        positivePeak,
        validDayCount,
        undatedInvalidCount,
        hasNegativeAdjustment,
        hasInvalid: invalidCount > 0 || !totalFinite,
        hasValidWindowRecords: validDayCount > 0,
      };
    }

    function UsageTab({ usage, loading, error = "", authExpired = false, onLoad, onReturnSignIn, moneyInfo }) {
      useEffect(() => {
        if (typeof onLoad === "function") onLoad();
      }, []);

      const hasUsage = usage !== null && usage !== undefined;
      const effectiveMoney = (hasUsage && usage.money) || moneyInfo;
      const dailyAvailable = hasUsage ? usage.dailyAvailable !== false : false;
      const logsAvailable = hasUsage ? usage.logsAvailable !== false : false;
      const logs = hasUsage && usage.logs ? usage.logs : {};
      const items = logsAvailable ? listOf(logs.items) : [];
      const rawDaily = hasUsage && dailyAvailable ? usage.daily : undefined;
      const dailyMalformed = hasUsage && dailyAvailable && rawDaily !== undefined && !Array.isArray(rawDaily);

      const now = new Date();
      const todayYear = now.getFullYear();
      const todayMonth = now.getMonth();
      const todayDate = now.getDate();

      const dailySeries = useMemo(
        () => buildDailyUsageSeries(Array.isArray(rawDaily) ? rawDaily : [], todayYear, todayMonth, todayDate),
        [rawDaily, todayYear, todayMonth, todayDate],
      );

      const dailyUnreadable = dailyMalformed || (!dailySeries.hasValidWindowRecords && dailySeries.hasInvalid);
      const dailyCanRenderChart = hasUsage && dailyAvailable && !dailyUnreadable && dailySeries.hasValidWindowRecords;
      const dailyNote = loading
        ? "读取中…"
        : hasUsage && (!dailyAvailable || dailyUnreadable)
          ? "暂不可查"
          : dailyCanRenderChart
            ? (dailySeries.hasInvalid
              ? "部分日期暂不可查 · 按本地日期"
              : `合计 ${formatSignedQuotaAmount(dailySeries.totalQuota, effectiveMoney)} · 按本地日期`)
            : undefined;
      const dailyNoteTone = !loading
        && hasUsage
        && (!dailyAvailable || dailyUnreadable || (dailyCanRenderChart && dailySeries.hasInvalid))
        ? "warn"
        : undefined;
      const showTopError = error !== "" && !hasUsage;

      return h(
        "div",
        { className: "da-stack" },
        showTopError
          ? h(Alert, {
            tone: "error",
            title: authExpired ? "登录已失效，无法读取用量" : "用量读取失败",
            action: authExpired && typeof onReturnSignIn === "function"
              ? h(Button, { size: "sm", variant: "primary", onClick: onReturnSignIn }, "返回登录")
              : typeof onLoad === "function"
                ? h(Button, { size: "sm", onClick: onLoad, disabled: loading }, "重试")
                : undefined,
          }, error)
          : error !== ""
            ? h(Alert, {
              tone: "warn",
              title: authExpired ? "登录已失效（当前显示上次结果）" : "用量刷新失败（当前显示上次结果）",
              action: authExpired && typeof onReturnSignIn === "function"
                ? h(Button, { size: "sm", variant: "primary", onClick: onReturnSignIn }, "返回登录")
                : typeof onLoad === "function"
                  ? h(Button, { size: "sm", onClick: onLoad, disabled: loading }, "重试")
                  : undefined,
            }, error)
            : null,

        h(
          Card,
          {
            title: "近 14 天消耗",
            note: dailyNote,
            noteTone: dailyNoteTone,
            actions: h(Button, {
              size: "sm", variant: "ghost", iconOnly: true, onClick: onLoad, disabled: loading,
              "aria-label": "刷新用量", title: "刷新用量",
            }, h(IconRefresh, { size: 13, spinning: loading })),
          },
          loading && !hasUsage
            ? h("div", { className: "da-hint" }, "正在读取站点用量统计…")
            : !hasUsage
              ? h(
                "div",
                { className: "da-row" },
                h("span", { className: "da-hint" }, "按天消耗暂不可查（尚未获取到站点汇总数据），可重试。"),
                typeof onLoad === "function"
                  ? h(Button, { size: "sm", variant: "default", onClick: onLoad, disabled: loading }, "重试")
                  : null,
              )
              : !dailyAvailable || dailyUnreadable
                ? h(
                  "div",
                  { className: "da-row" },
                  h("span", { className: "da-hint" },
                    !dailyAvailable
                      ? "按天消耗暂不可查（站点未返回按天汇总，不代表无消耗），可重试。"
                      : "按天消耗暂不可查（站点返回数据异常，不代表无消耗），可重试。"),
                  typeof onLoad === "function"
                    ? h(Button, { size: "sm", variant: "default", onClick: onLoad, disabled: loading }, "重试")
                    : null,
                )
                : !dailySeries.hasValidWindowRecords
                  ? h("div", { className: "da-hint" }, "近 14 天暂无消耗记录。")
                  : h(
                    "div",
                    { className: "da-bar-chart" },
                    h(
                      "div",
                      {
                        className: "da-bars",
                        role: "list",
                        "aria-label": `近 14 天按日消耗（${dailySeries.slots[0].label} 至 ${dailySeries.slots[dailySeries.slots.length - 1].label}，按本地日期）`,
                      },
                      dailySeries.slots.map((day) => {
                        const dateText = day.isToday ? `${day.label}（今天）` : day.label;
                        const amountText = day.status === "empty"
                          ? "无记录"
                          : day.status === "invalid"
                            ? "暂不可查"
                            : formatSignedQuotaAmount(day.quota, effectiveMoney);
                        const title = day.status === "negative"
                          ? `${dateText} · ${amountText}（负数调整）`
                          : (day.status === "positive" || day.status === "zero") && day.hasNegativeEntry
                            ? `${dateText} · ${amountText}（含负数调整）`
                            : `${dateText} · ${amountText}`;
                        const ariaLabel = day.status === "empty"
                          ? `${dateText}，无消耗记录`
                          : day.status === "invalid"
                            ? `${dateText}，数据暂不可查`
                            : day.status === "negative"
                              ? `${dateText}，负数调整 ${amountText}`
                              : `${dateText}，消耗 ${amountText}${day.hasNegativeEntry ? "，含负数调整" : ""}`;
                        const barHeight = day.status === "positive" && dailySeries.positivePeak > 0
                          ? Math.min(100, Math.max(6, Math.round((day.quota / dailySeries.positivePeak) * 100)))
                          : 0;
                        return h(
                          "div",
                          {
                            key: day.key,
                            role: "listitem",
                            className: `da-bar-slot is-${day.status}${day.isToday ? " is-today" : ""}`,
                            "data-date": day.key,
                            "data-status": day.status,
                            title,
                            "aria-label": ariaLabel,
                          },
                          day.status === "positive"
                            ? h("div", {
                              className: "da-bar",
                              style: { height: `${barHeight}%` },
                              "aria-hidden": "true",
                            })
                            : h("span", {
                              className: `da-bar-tick is-${day.status}`,
                              "aria-hidden": "true",
                            }),
                        );
                      }),
                    ),
                    h(
                      "div",
                      { className: "da-bar-axis" },
                      h("span", null, dailySeries.slots[0].label),
                      h("span", null, `${dailySeries.slots[dailySeries.slots.length - 1].label}（今天）`),
                    ),
                    dailySeries.hasNegativeAdjustment || dailySeries.hasInvalid
                      ? h(
                        "div",
                        { className: "da-bar-legend" },
                        dailySeries.hasNegativeAdjustment
                          ? h(
                            "span",
                            { className: "da-bar-legend-item" },
                            h("span", { className: "da-bar-legend-swatch is-negative", "aria-hidden": "true" }),
                            dailySeries.hasInvalid ? "含负数调整" : "含负数调整（已计入合计）",
                          )
                          : null,
                        dailySeries.hasInvalid
                          ? h(
                            "span",
                            { className: "da-bar-legend-item" },
                            h("span", { className: "da-bar-legend-swatch is-invalid", "aria-hidden": "true" }),
                            "部分记录异常，未按 0 计入",
                          )
                          : null,
                      )
                      : null,
                    h(
                      "details",
                      { className: "da-disclosure da-bar-details" },
                      h(
                        "summary",
                        { className: "da-disclosure-summary" },
                        h(
                          "span",
                          { className: "da-disclosure-label" },
                          h("span", { className: "da-disclosure-chevron", "aria-hidden": "true" }, h(IconChevron, { size: 12 })),
                          "按日明细",
                        ),
                        h(
                          "span",
                          { className: "da-hint da-disclosure-meta" },
                          [
                            `${dailySeries.validDayCount} 天有记录`,
                            dailySeries.hasNegativeAdjustment ? "含负数调整" : "",
                            dailySeries.hasInvalid ? "含异常" : "",
                          ].filter(Boolean).join(" · "),
                        ),
                      ),
                      h(
                        "div",
                        { className: "da-disclosure-body da-bar-detail-body" },
                        dailySeries.undatedInvalidCount > 0
                          ? h(
                            "div",
                            { className: "da-bar-detail-note" },
                            `另有 ${dailySeries.undatedInvalidCount} 条记录缺少有效时间，未按 0 计入。`,
                          )
                          : null,
                        h(
                          "ul",
                          { className: "da-bar-detail-list", "aria-label": "近 14 天按日消耗明细" },
                          [...dailySeries.slots].reverse().map((day) => {
                            const amountText = day.status === "empty"
                              ? "无记录"
                              : day.status === "invalid"
                                ? "暂不可查"
                                : formatSignedQuotaAmount(day.quota, effectiveMoney);
                            const tagText = day.status === "negative"
                              ? "负数调整"
                              : (day.status === "positive" || day.status === "zero") && day.hasNegativeEntry
                                ? "含调整"
                                : "";
                            return h(
                              "li",
                              { key: day.key, className: `da-bar-detail-row is-${day.status}` },
                              h(
                                "span",
                                { className: "da-bar-detail-date" },
                                day.label,
                                day.isToday ? h("span", { className: "da-bar-detail-today" }, "今天") : null,
                              ),
                              h(
                                "span",
                                { className: `da-bar-detail-value is-${day.status}` },
                                amountText,
                                tagText !== "" ? h("span", { className: "da-bar-detail-tag" }, tagText) : null,
                              ),
                            );
                          }),
                        ),
                      ),
                    ),
                  ),
        ),

        h(
          Card,
          {
            title: "最近请求",
            note: loading
              ? "读取中…"
              : hasUsage && !logsAvailable
                ? "暂不可查"
                : logsAvailable && num(logs.total) > 0
                  ? `共 ${Number(logs.total).toLocaleString("zh-CN")} 条`
                  : undefined,
            noteTone: !loading && hasUsage && !logsAvailable ? "warn" : undefined,
          },
          loading && !hasUsage
            ? h("div", { className: "da-hint" }, "正在读取调用记录…")
            : !hasUsage
              ? h(
                "div",
                { className: "da-row" },
                h("span", { className: "da-hint" }, "调用记录暂不可查（尚未获取到站点日志），可重试。"),
                typeof onLoad === "function"
                  ? h(Button, { size: "sm", variant: "default", onClick: onLoad, disabled: loading }, "重试")
                  : null,
              )
              : !logsAvailable
                ? h(
                  "div",
                  { className: "da-row" },
                  h("span", { className: "da-hint" }, "最近请求暂不可查（站点未返回调用日志，不代表 0 条记录），可重试。"),
                  typeof onLoad === "function"
                    ? h(Button, { size: "sm", variant: "default", onClick: onLoad, disabled: loading }, "重试")
                    : null,
                )
                : items.length === 0
                  ? h("div", { className: "da-hint" }, "近期暂无调用记录。")
                  : h(
                    "div",
                    { className: "da-table-wrap", tabIndex: 0, role: "region", "aria-label": "最近请求记录" },
                    h(
                      "table",
                      { className: "da-table da-table-usage is-responsive" },
                      h("thead", null, h(
                        "tr",
                        null,
                        h("th", { scope: "col" }, "时间"),
                        h("th", { scope: "col" }, "模型"),
                        h("th", { scope: "col", style: { textAlign: "right" } }, "Token"),
                        h("th", { scope: "col", style: { textAlign: "right" } }, "费用"),
                        h("th", { scope: "col" }, "结果"),
                      )),
                      h(
                        "tbody",
                        null,
                        items.slice(0, 30).map((entry, index) => {
                          const row = entry || {};
                          const tokensIn = num(row.prompt_tokens);
                          const tokensOut = num(row.completion_tokens);
                          const hasTokens = Number.isFinite(tokensIn) || Number.isFinite(tokensOut);
                          const totalTokens = (Number.isFinite(tokensIn) ? tokensIn : 0) + (Number.isFinite(tokensOut) ? tokensOut : 0);
                          const quota = num(row.quota);
                          return h(
                            "tr",
                            { key: row.id ?? index },
                            h("td", { className: "da-col-time", "data-label": "时间" }, relativeTime(epochSeconds(row.created_at))),
                            h("td", { className: "is-mono da-col-model", "data-label": "模型" }, String(row.model_name ?? "—")),
                            h("td", { className: "is-num da-col-tokens", "data-label": "Token" }, hasTokens ? totalTokens.toLocaleString("zh-CN") : "—"),
                            h("td", { className: "is-num da-col-cost", "data-label": "费用" }, Number.isFinite(quota) ? formatQuotaAmount(quota, effectiveMoney) : "—"),
                            h("td", { className: "da-col-result", "data-label": "结果" }, logChip(row)),
                          );
                        }),
                      ),
                    ),
                  ),
        ),

        h(
          "div",
          { className: "da-footnote" },
          "以上为当前账号在站点的全部近期用量（包含其他客户端或网页端调用），由站点统计，可能存在短暂延迟。",
        ),
      );
    }

    // -------------------------------------------------------- recharge tab

    function snapshotAccountBalance(state) {
      const safe = state || {};
      const bal = balanceOf(safe);
      return {
        apiBase: normalizeSiteForCompare(safe.apiBase),
        userId: safe.userId !== undefined && safe.userId !== null && String(safe.userId) !== "" ? String(safe.userId) : "",
        username: typeof safe.username === "string" ? safe.username.trim() : "",
        quota: bal.known ? bal.quota : Number.NaN,
      };
    }

    function isSameAccountContext(before, afterState) {
      if (!before || !afterState || afterState.loggedIn !== true) return false;
      const afterBase = normalizeSiteForCompare(afterState.apiBase);
      if (before.apiBase === "" || afterBase === "" || before.apiBase !== afterBase) return false;
      const afterId = afterState.userId !== undefined && afterState.userId !== null && String(afterState.userId) !== ""
        ? String(afterState.userId)
        : "";
      if (before.userId !== "" || afterId !== "") {
        return before.userId !== "" && before.userId === afterId;
      }
      const afterUser = typeof afterState.username === "string" ? afterState.username.trim() : "";
      return before.username !== "" && before.username === afterUser;
    }

    function RechargeTab({ state, topup, loading, error = "", authExpired = false, onLoad, onRefreshBalance, onRedeem, onGoModels, onReturnSignIn, moneyInfo }) {
      useEffect(() => {
        if (typeof onLoad === "function") onLoad();
      }, []);

      const [code, setCode] = useState("");
      const [busy, setBusy] = useState(false);
      const [redeemError, setRedeemError] = useState("");
      const [receipt, setReceipt] = useState(null);
      const [awaitingPayment, setAwaitingPayment] = useState(false);
      const [checkoutBaseline, setCheckoutBaseline] = useState(null);
      const [refreshNote, setRefreshNote] = useState("");
      const [refreshNoteTone, setRefreshNoteTone] = useState("info");
      const [syncingBalance, setSyncingBalance] = useState(false);
      const [affOpen, setAffOpen] = useState(false);

      const safeState = state || {};
      const effectiveMoney = (topup && topup.money) || moneyInfo;
      const contextKey = `${normalizeSiteForCompare(safeState.apiBase)}|${safeState.userId ?? ""}|${safeState.username || ""}|${safeState.loggedIn === true ? "1" : "0"}`;
      const contextKeyRef = useRef(contextKey);
      contextKeyRef.current = contextKey;

      useEffect(() => {
        setCode("");
        setRedeemError("");
        setReceipt(null);
        setAwaitingPayment(false);
        setCheckoutBaseline(null);
        setRefreshNote("");
        setRefreshNoteTone("info");
        setAffOpen(false);
      }, [safeState.apiBase, safeState.userId, safeState.username, safeState.loggedIn]);

      const info = topup && topup.info ? topup.info : null;
      const affCode = typeof (topup && topup.aff) === "string" ? topup.aff.trim() : "";
      const explicitAffFlag = [
        topup && topup.affEnabled,
        topup && topup.enableAff,
        topup && topup.aff_enabled,
        info && info.aff_enabled,
        info && info.enable_aff,
        safeState.site && safeState.site.affEnabled,
        safeState.site && safeState.site.enableAff,
        safeState.site && safeState.site.aff_enabled,
        effectiveMoney && effectiveMoney.affEnabled,
      ].find((value) => typeof value === "boolean");
      const isPublicSite = isSvpaiPublicSite(safeState.apiBase);
      const showAff = (explicitAffFlag === undefined ? true : explicitAffFlag === true) && affCode !== "";
      const serverInviteRaw = topup && (typeof topup.inviteUrl === "string" ? topup.inviteUrl : (typeof topup.affUrl === "string" ? topup.affUrl : ""));
      const inviteUrl = !showAff
        ? ""
        : serverInviteRaw && serverInviteRaw.trim() !== ""
          ? safeExternalUrl(serverInviteRaw)
          : isPublicSite
            ? safeExternalUrl(`${PUBLIC_SITE_URL}/register?aff=${encodeURIComponent(affCode)}`)
            : "";
      const hasServerTopupUrl = topup !== null && topup !== undefined && typeof topup.topupUrl === "string" && topup.topupUrl.trim() !== "";
      const fallbackTopupUrl = safeExternalUrl(
        isPublicSite ? `${PUBLIC_SITE_URL}/wallet` : sitePathUrl(safeState.apiBase, "/console/topup"),
      );
      const topupUrl = hasServerTopupUrl ? safeExternalUrl(topup.topupUrl) : fallbackTopupUrl;
      const options = info && Array.isArray(info.amount_options)
        ? info.amount_options.filter((n) => Number.isFinite(Number(n)))
        : [];
      const payMethods = info && Array.isArray(info.pay_methods)
        ? info.pay_methods.map((method) => (typeof method === "string" ? method : method && method.name)).filter(Boolean)
        : [];
      const minTopup = num(info && info.min_topup);
      const priceRatio = num(effectiveMoney && effectiveMoney.priceRatio);
      const displayUnit = currencyLabel(effectiveMoney);
      const siteName = safeState.site && safeState.site.name ? safeState.site.name : hostLabel(safeState.apiBase);
      const onlineDisabled = info !== null && info.enable_online_topup === false;

      const openCheckout = () => {
        if (topupUrl === "") {
          toastStore.push("当前站点未提供安全的充值链接", "bad");
          return;
        }
        window.open(topupUrl, "_blank", "noopener,noreferrer");
        setCheckoutBaseline(snapshotAccountBalance(safeState));
        setAwaitingPayment(true);
        setRefreshNote("");
        setRefreshNoteTone("info");
      };

      const returnToRechargeForm = () => {
        setReceipt(null);
        setRedeemError("");
        setRefreshNote("");
        setRefreshNoteTone("info");
        setAwaitingPayment(false);
        setCheckoutBaseline(null);
      };

      const handleRefreshBalance = async () => {
        if (syncingBalance) return;
        const startKey = contextKey;
        const before = checkoutBaseline || snapshotAccountBalance(safeState);
        setSyncingBalance(true);
        try {
          let refreshed;
          if (typeof onRefreshBalance === "function") {
            refreshed = await onRefreshBalance();
          } else {
            await statusStore.refresh();
            if (typeof onLoad === "function") await onLoad();
            refreshed = { ok: !statusStore.error, state: statusStore.state, error: statusStore.error || "" };
          }
          if (contextKeyRef.current !== startKey) return;
          const refreshError = refreshed && typeof refreshed.error === "string"
            ? refreshed.error
            : (statusStore.error || "");
          const afterState = (refreshed && refreshed.state) || (refreshError === "" ? statusStore.state : null);

          if (refreshError !== "") {
            toastStore.clear();
            if (receipt !== null) {
              setReceipt((prev) => (prev ? { ...prev, refreshFailed: true, refreshError } : null));
            } else if (awaitingPayment) {
              setRefreshNote(refreshError);
              setRefreshNoteTone("bad");
            } else {
              toastStore.push(refreshError, "bad");
            }
            return;
          }

          const afterBal = afterState ? balanceOf(afterState) : { known: false, creditText: "", quota: Number.NaN };
          const afterMoney = (afterState && afterState.money) || effectiveMoney;

          if (receipt !== null) {
            if (receipt.refreshFailed) {
              if (isSameAccountContext(receipt.account, afterState)) {
                toastStore.clear();
                setReceipt((prev) => (prev ? {
                  ...prev,
                  refreshFailed: false,
                  refreshError: "",
                  balanceKnown: afterBal.known,
                  balanceText: afterBal.known ? afterBal.creditText : "",
                } : null));
              } else {
                setReceipt(null);
              }
            }
            return;
          }

          const grew = isSameAccountContext(before, afterState)
            && Number.isFinite(before.quota)
            && afterBal.known
            && afterBal.quota > before.quota;

          if (grew) {
            const delta = afterBal.quota - before.quota;
            toastStore.clear();
            setAwaitingPayment(false);
            setCheckoutBaseline(null);
            setRefreshNote("");
            setRefreshNoteTone("info");
            setRedeemError("");
            setReceipt({
              kind: "balance-updated",
              addedText: `+${formatQuotaAmount(delta, afterMoney)}`,
              balanceKnown: true,
              balanceText: afterBal.creditText,
              refreshFailed: false,
              refreshError: "",
              account: snapshotAccountBalance(afterState),
            });
          } else if (awaitingPayment) {
            toastStore.clear();
            setRefreshNoteTone("info");
            setRefreshNote(afterBal.known
              ? `已刷新，余额暂未变化（当前 ${afterBal.creditText}），如刚完成充值请稍后再试。`
              : "已刷新，当前余额暂不可读，请稍后再试。");
          } else {
            toastStore.push(afterBal.known ? `额度已同步，当前 ${afterBal.creditText}` : "状态已刷新，额度暂不可读");
          }
        } catch (failure) {
          if (contextKeyRef.current !== startKey) return;
          const msg = failure instanceof Error ? failure.message : String(failure);
          toastStore.clear();
          if (receipt !== null) {
            setReceipt((prev) => (prev ? { ...prev, refreshFailed: true, refreshError: msg } : null));
          } else if (awaitingPayment) {
            setRefreshNote(msg);
            setRefreshNoteTone("bad");
          } else {
            toastStore.push(msg, "bad");
          }
        } finally {
          setSyncingBalance(false);
        }
      };

      const redeem = async () => {
        if (code.trim() === "" || busy) return;
        const startKey = contextKey;
        const beforeAccount = snapshotAccountBalance(safeState);
        setBusy(true);
        setRedeemError("");
        setRefreshNote("");
        setRefreshNoteTone("info");
        try {
          // Exact assignment preserved for test/client-load.mjs [8c].
          const redeemed = await onRedeem(code.trim());
          if (contextKeyRef.current !== startKey) return;
          const added = num(redeemed && redeemed.added);
          if (Number.isFinite(added) && added <= 0) {
            toastStore.clear();
            setReceipt(null);
            setRedeemError("兑换码已提交，但未增加额度（可能已使用或面额为 0）");
            return;
          }
          setCode("");
          setAwaitingPayment(false);
          setCheckoutBaseline(null);
          toastStore.clear();
          const refreshFailed = Boolean(redeemed && redeemed.refreshFailed);
          const refreshError = redeemed && typeof redeemed.refreshError === "string" ? redeemed.refreshError : "";
          const nextState = !refreshFailed && redeemed && redeemed.state ? redeemed.state : null;
          const sameContext = nextState
            ? (beforeAccount.apiBase === "" || isSameAccountContext(beforeAccount, nextState))
            : false;
          const trustedState = sameContext ? nextState : null;
          const nextMoney = (trustedState && trustedState.money) || effectiveMoney;
          const nextBal = trustedState ? balanceOf(trustedState) : { known: false, creditText: "" };
          const addedText = Number.isFinite(added) && added > 0
            ? `+${formatQuotaAmount(added, nextMoney)}`
            : "";
          setReceipt({
            kind: "redeem",
            addedText,
            balanceKnown: !refreshFailed && nextBal.known,
            balanceText: !refreshFailed && nextBal.known ? nextBal.creditText : "",
            refreshFailed,
            refreshError,
            account: beforeAccount,
          });
        } catch (failure) {
          if (contextKeyRef.current !== startKey) return;
          const msg = isStaleContextError(failure)
            ? staleContextMessage(failure)
            : (failure instanceof Error ? failure.message : String(failure));
          toastStore.clear();
          setReceipt(null);
          setRedeemError(msg);
        } finally {
          setBusy(false);
        }
      };

      const hasFacts = payMethods.length > 0
        || (Number.isFinite(minTopup) && minTopup > 0)
        || options.length > 0
        || (Number.isFinite(priceRatio) && priceRatio > 0);
      const liveBal = balanceOf(safeState);
      const receiptBalanceText = receipt !== null && !receipt.refreshFailed && receipt.balanceKnown
        ? (liveBal.known ? liveBal.creditText : receipt.balanceText)
        : "";

      return h(
        "div",
        { className: "da-stack" },
        error !== ""
          ? h(Alert, {
            tone: "warn",
            title: authExpired ? "登录已失效，未能读取充值配置" : "未能读取站点充值配置",
            action: authExpired && typeof onReturnSignIn === "function"
              ? h(Button, { size: "sm", variant: "primary", onClick: onReturnSignIn }, "返回登录")
              : typeof onLoad === "function"
                ? h(Button, { size: "sm", onClick: onLoad, disabled: loading }, "重试")
                : undefined,
          }, authExpired ? `${error}。请返回重新登录。` : `${error}。仍可直接前往站点收银台或使用兑换码。`)
          : null,

        receipt !== null
          ? h(
            "section",
            {
              className: `da-recharge-receipt${receipt.refreshFailed ? " is-warn" : ""}`,
              role: "status",
              "aria-label": receipt.kind === "balance-updated" ? "余额已更新" : "兑换结果",
            },
            h(
              "div",
              { className: "da-recharge-receipt-head" },
              h(
                "span",
                { className: "da-recharge-receipt-badge", "aria-hidden": "true" },
                receipt.refreshFailed ? h(IconAlert, { size: 13 }) : h(IconCheck, { size: 13 }),
              ),
              h(
                "div",
                { className: "da-recharge-receipt-title" },
                receipt.kind === "balance-updated"
                  ? "余额已更新"
                  : receipt.refreshFailed
                    ? "已兑换，等待核对余额"
                    : (receipt.addedText !== "" || receiptBalanceText !== "" ? "额度已到账" : "兑换已完成"),
              ),
            ),
            h(
              "div",
              { className: "da-kv da-recharge-receipt-facts" },
              receipt.addedText !== ""
                ? h("div", { className: "da-kv-row" },
                  h("span", { className: "da-label" }, receipt.kind === "balance-updated" ? "余额增加" : "本次增加"),
                  h("span", { className: "da-kv-value da-recharge-receipt-delta" }, receipt.addedText))
                : null,
              h("div", { className: "da-kv-row" },
                h("span", { className: "da-label" }, "当前余额"),
                receiptBalanceText !== ""
                  ? h("span", { className: "da-kv-value da-recharge-receipt-balance" }, receiptBalanceText)
                  : h("span", { className: "da-kv-value", style: { color: "var(--da-ink-3)" } },
                    receipt.refreshFailed ? "待刷新核对" : "暂未读取")),
              safeState.username
                ? h("div", { className: "da-kv-row" },
                  h("span", { className: "da-label" }, "当前账号"),
                  h("span", { className: "da-kv-value" }, safeState.username))
                : null,
            ),
            h(
              "div",
              { className: "da-hint" },
              receipt.refreshFailed
                ? "兑换已处理，但刷新余额失败，请稍后点刷新额度核对，不要重复兑换。"
                : receipt.kind === "balance-updated"
                  ? "当前余额较之前有所增加，具体订单状态以站点记录为准。可在模型页选模型，或回对话输入框的 newapi 分组选用。"
                  : "下一步可去模型页选一个模型，或直接回对话输入框的 newapi 分组选用。",
            ),
            h(
              "div",
              { className: "da-recharge-receipt-actions" },
              h(Button, {
                variant: "primary",
                size: "lg",
                className: "da-recharge-receipt-primary",
                onClick: () => { if (typeof onGoModels === "function") onGoModels(); },
              }, "去选模型"),
              receipt.refreshFailed
                ? h(Button, {
                  variant: "default",
                  size: "lg",
                  disabled: syncingBalance,
                  onClick: handleRefreshBalance,
                }, h(IconRefresh, { size: 13, spinning: syncingBalance }), syncingBalance ? "刷新中…" : "刷新额度")
                : null,
              h(Button, {
                variant: receipt.refreshFailed ? "ghost" : "default",
                size: "lg",
                onClick: returnToRechargeForm,
              }, "继续充值"),
            ),
          )
          : [
            h(
              Card,
              {
                key: "checkout",
                title: "去站点收银台",
                note: loading ? "读取中…" : undefined,
                actions: h(Button, {
                  size: "sm", variant: "ghost", onClick: handleRefreshBalance, disabled: loading || syncingBalance,
                  "aria-label": "刷新额度", title: "同步最新余额与充值配置",
                }, h(IconRefresh, { size: 13, spinning: loading || syncingBalance }), "刷新额度"),
              },
              onlineDisabled
                ? h(Alert, { tone: "warn" }, "当前站点未开启在线充值，请使用下方兑换码或联系站点管理员。")
                : awaitingPayment
                  ? h(
                    "div",
                    { className: "da-topup-pending", role: "status" },
                    h("div", { style: { fontWeight: 600, fontSize: 13.5, color: "var(--da-ink)" } }, "等待刷新额度"),
                    h("div", { className: "da-hint" },
                      `请在新打开的站点收银台登录同一账号（${safeState.username || "当前账号"}）完成充值，返回后点下方按钮刷新额度。`),
                    refreshNote !== ""
                      ? h("div", {
                        className: refreshNoteTone === "bad" ? "da-field-error" : "da-hint",
                        role: refreshNoteTone === "bad" ? "alert" : "status",
                      }, refreshNote)
                      : null,
                    h(
                      "div",
                      { className: "da-inline", style: { flexWrap: "wrap" } },
                      h(Button, {
                        variant: "primary",
                        size: "sm",
                        disabled: syncingBalance,
                        onClick: handleRefreshBalance,
                      }, h(IconRefresh, { size: 12, spinning: syncingBalance }), syncingBalance ? "刷新中…" : "我已完成，刷新额度"),
                      h(Button, {
                        variant: "ghost",
                        size: "sm",
                        onClick: openCheckout,
                      }, h(IconExternal, { size: 12 }), "重新打开"),
                      h(Button, {
                        variant: "ghost",
                        size: "sm",
                        onClick: () => {
                          setAwaitingPayment(false);
                          setCheckoutBaseline(null);
                          setRefreshNote("");
                          setRefreshNoteTone("info");
                        },
                      }, "取消"),
                    ),
                  )
                  : h(Button, {
                    variant: "primary",
                    size: "lg",
                    block: true,
                    disabled: topupUrl === "",
                    onClick: openCheckout,
                    title: topupUrl || "站点未提供有效的充值链接",
                  }, h(IconCoins, { size: 15 }), `前往站点收银台${siteName ? `（${siteName}）` : ""}`, h(IconExternal, { size: 13 })),

              h(
                "div",
                { className: "da-kv da-topup-facts" },
                h("div", { className: "da-kv-row" },
                  h("span", { className: "da-label" }, "账户显示单位"),
                  h("span", { className: "da-kv-value" }, displayUnit)),
                payMethods.length > 0
                  ? h("div", { className: "da-kv-row" },
                    h("span", { className: "da-label" }, "支付方式"),
                    h("span", { className: "da-kv-value" }, payMethods.join(" / ")))
                  : null,
                Number.isFinite(minTopup) && minTopup > 0
                  ? h("div", { className: "da-kv-row" },
                    h("span", { className: "da-label" }, "起充面额"),
                    h("span", { className: "da-kv-value" }, `${minTopup} 站点单位（非实付金额）`))
                  : null,
                Number.isFinite(priceRatio) && priceRatio > 0
                  ? h("div", { className: "da-kv-row" },
                    h("span", { className: "da-label" }, "标称换算比"),
                    h("span", { className: "da-kv-value" }, `${priceRatio} / 站点单位（未含支付币种）`))
                  : null,
                options.length > 0
                  ? h("div", { className: "da-kv-row" },
                    h("span", { className: "da-label" }, "常见面额"),
                    h("span", { className: "da-kv-value" }, `${options.slice(0, 8).join(" / ")} 站点单位`))
                  : null,
                !hasFacts && !loading && topupUrl !== ""
                  ? h("div", { className: "da-kv-row" },
                    h("span", { className: "da-label" }, "收银台地址"),
                    h("span", { className: "da-kv-value" }, h("span", { className: "da-hero-host", title: topupUrl }, topupUrl)))
                  : null,
              ),

              h(
                "div",
                { className: "da-default-note-row" },
                h("span", { className: "da-hint" },
                  `跳转后需登录同一账号（${safeState.username || "当前账号"}）。支付在站点独立完成，实际支付币种、金额与到账额度以收银台结算页为准。`),
                isPublicSite ? h(PublicPricingLink, { label: "查看模型与价格" }) : null,
              ),
            ),

            h(
              Card,
              { key: "redeem", title: "已有兑换码", note: "站内发放的卡密或额度码" },
              info !== null && info.enable_redemption === false
                ? h("div", { className: "da-hint" }, "当前站点未开启兑换码功能。")
                : h(
                  "div",
                  { className: "da-stack", style: { gap: 6 } },
                  h(
                    "div",
                    { className: "da-inline" },
                    h("input", {
                      className: "da-input is-mono",
                      value: code,
                      placeholder: "输入站点发放的兑换码",
                      "aria-label": "兑换码",
                      "aria-invalid": redeemError !== "" ? "true" : undefined,
                      onChange: (event) => {
                        setCode(event.target.value);
                        if (redeemError !== "") setRedeemError("");
                      },
                      onKeyDown: (event) => { if (event.key === "Enter") redeem(); },
                    }),
                    h(Button, {
                      variant: onlineDisabled ? "primary" : "default",
                      size: "md",
                      style: { height: 36 },
                      disabled: busy || code.trim() === "",
                      onClick: redeem,
                    }, busy ? "兑换中…" : "兑换"),
                  ),
                  redeemError !== ""
                    ? h("div", { className: "da-field-error", role: "alert" }, redeemError)
                    : null,
                ),
            ),

            !showAff
              ? null
              : h(
                Card,
                {
                  key: "aff",
                  title: "邀请信息",
                  note: "可选",
                  collapsible: true,
                  open: affOpen,
                  onToggle: () => setAffOpen((open) => !open),
                },
                h("div", { className: "da-inline" },
                  h("code", { className: "da-code-box", title: affCode }, affCode),
                  h(Button, {
                    size: "sm",
                    variant: "default",
                    onClick: () => copyText(affCode),
                    "aria-label": "复制邀请码",
                    title: "复制邀请码",
                  }, h(IconCopy, { size: 13 }), inviteUrl !== "" ? "复制码" : "复制"),
                ),
                inviteUrl === ""
                  ? null
                  : h("div", { className: "da-inline" },
                    h("code", { className: "da-code-box", title: inviteUrl }, inviteUrl),
                    h(Button, {
                      size: "sm",
                      variant: "default",
                      onClick: () => copyText(inviteUrl),
                      "aria-label": "复制邀请地址",
                      title: "复制站点邀请链接",
                    }, h(IconCopy, { size: 13 }), "复制链接"),
                  ),
                h("div", { className: "da-hint" },
                  isPublicSite
                    ? "当前公共站账号的邀请码与链接。网页查看需登录同一账号，具体规则以站点最新说明为准。"
                    : "仅展示当前自建站返回的邀请码，不代表该站存在返利活动，实际规则以站点说明为准。"),
              ),
          ],
      );
    }

    // -------------------------------------------------------- diagnose tab

    const OUTCOME_LABEL = {
      ok: "正常结束",
      retried: "重试后成功",
      interrupted: "中途断开",
      failed: "失败",
      aborted: "已取消",
    };

    function DiagnoseTab({ state, diagnose, loading, onRun, streams }) {
      const safeState = state || {};
      const checks = listOf(diagnose && diagnose.checks).filter((check) => check && typeof check.label === "string");
      const recent = listOf(streams).filter((entry) => entry && typeof entry === "object");
      const events = listOf(diagnose && diagnose.events).filter((entry) => entry && typeof entry.text === "string");

      return h(
        "div",
        { className: "da-stack" },
        diagnose && diagnose.failed
          ? h(Alert, {
            tone: "error",
            title: "自检执行失败",
            action: h(Button, { size: "sm", onClick: onRun, disabled: loading }, "重试"),
          }, String(diagnose.error || "请检查插件后端与网络连接"))
          : null,

        h(
          Card,
          {
            title: "连接自检",
            note: loading ? "检查中…" : diagnose && diagnose.summary ? diagnose.summary : undefined,
            noteTone: diagnose && diagnose.ok === false ? "warn" : undefined,
            actions: h(Button, { size: "sm", variant: "primary", onClick: onRun, disabled: loading },
              h(IconRefresh, { size: 12, spinning: loading }), loading ? "检查中…" : "重新检查"),
          },
          h("div", { className: "da-hint" }, "仅检查登录态、令牌、额度与目录接口，不调用模型。实际对话与上下文压缩按站点计费。"),
          checks.length === 0
            ? h("div", { className: "da-hint" }, loading ? "正在逐项检查…" : "暂无检查结果，点击右上角「重新检查」。")
            : h(
              "div",
              null,
              checks.map((check) => h(
                "div",
                { key: check.id, className: "da-check" },
                h("span", {
                  className: `da-check-mark ${check.ok ? "is-ok" : check.tone === "warn" ? "is-warn" : "is-bad"}`,
                  "aria-hidden": "true",
                }, check.ok ? h(IconCheck, { size: 11 }) : h(IconAlert, { size: 11 })),
                h(
                  "div",
                  { className: "da-check-body" },
                  h("div", { className: "da-check-label" }, check.label),
                  check.detail === undefined || check.detail === null || check.detail === ""
                    ? null
                    : h("div", { className: "da-check-detail" }, String(check.detail)),
                ),
              )),
            ),
        ),

        h(
          Card,
          { title: "最近流式请求", note: recent.length > 0 ? `近 ${recent.length} 次` : undefined },
          recent.length === 0
            ? h("div", { className: "da-hint" }, "本次运行尚未记录到流式对话请求。")
            : h(
              "div",
              { className: "da-table-wrap", tabIndex: 0, role: "region", "aria-label": "最近流式请求记录" },
              h(
                "table",
                { className: "da-table da-table-stream is-responsive" },
                h("thead", null, h(
                  "tr",
                  null,
                  h("th", { scope: "col" }, "时间"),
                  h("th", { scope: "col" }, "模型"),
                  h("th", { scope: "col" }, "结果"),
                  h("th", { scope: "col", style: { textAlign: "right" } }, "分片"),
                  h("th", { scope: "col", style: { textAlign: "right" } }, "耗时"),
                )),
                h(
                  "tbody",
                  null,
                  [...recent].reverse().map((entry, index) => h(
                    "tr",
                    { key: index },
                    h("td", { className: "da-col-time", "data-label": "时间" }, relativeTime(entry.at)),
                    h("td", { className: "is-mono da-col-model", "data-label": "模型" }, String(entry.model ?? "—")),
                    h("td", { className: "da-col-result", "data-label": "结果" },
                      h(Chip, {
                        tone: entry.outcome === "ok"
                          ? "good"
                          : entry.outcome === "retried" || entry.outcome === "aborted"
                            ? "warn"
                            : "bad",
                      }, OUTCOME_LABEL[entry.outcome] ?? String(entry.outcome ?? "—")),
                      entry.code ? h("span", { className: "da-hint" }, ` ${entry.code}`) : null),
                    h("td", { className: "is-num da-col-chunks", "data-label": "分片" }, String(entry.chunks ?? 0)),
                    h("td", { className: "is-num da-col-duration", "data-label": "耗时" }, formatDuration(entry.ms)),
                  )),
                ),
              ),
            ),
        ),

        h(
          Card,
          { title: "最近事件", note: events.length === 0 ? undefined : `共 ${events.length} 条` },
          events.length === 0
            ? h("div", { className: "da-hint" }, "暂无事件记录。登录、续期与重试会记录在此。")
            : h("div", { className: "da-events", tabIndex: 0, role: "region", "aria-label": "最近事件列表" }, events.map((entry, index) => h(
              "div",
              { className: "da-event", key: `event-${index}` },
              h("span", { className: `da-event-dot${entry.level === "warn" ? " is-warn" : ""}` }),
              h("span", { className: "da-event-time" }, clockOf(entry.at)),
              h("span", { className: "da-event-text" }, entry.text),
            ))),
        ),

        h(
          Card,
          { title: "当前生效配置" },
          h(
            "div",
            { className: "da-kv" },
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "站点地址"),
              h("span", { className: "da-kv-value" }, h("span", { className: "da-hero-host", title: safeState.apiBase }, safeState.apiBase || "—"))),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "令牌名称"),
              h("span", { className: "da-kv-value" }, safeState.keyName || "—")),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "额度换算"),
              h("span", { className: "da-kv-value" }, `1 单位 = ${(num(safeState.money && safeState.money.quotaPerUnit) || 500000).toLocaleString("zh-CN")} 额度`)),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "显示货币"),
              h("span", { className: "da-kv-value" }, `${(safeState.money && safeState.money.symbol) || ""} ${(safeState.money && safeState.money.displayType) || "TOKENS"}`.trim())),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "会话标题"),
              h("span", { className: "da-kv-value" }, titleBillingNote(safeState))),
            h("div", { className: "da-kv-row" },
              h("span", { className: "da-label" }, "插件版本"),
              h("span", { className: "da-kv-value" }, h("span", { className: "da-hero-host" }, safeState.version || "—"))),
          ),
        ),
      );
    }

    // -------------------------------------------------------- feedback tab

    function FeedbackTab({ state }) {
      const [copied, setCopied] = useState(false);
      const safeState = state || {};
      const email = safeState.feedbackEmail || "";
      const body = [
        `插件版本：${safeState.version || "unknown"}`,
        `站点：${safeState.apiBase || "unknown"}`,
        `站点版本：${(safeState.site && safeState.site.version) || "unknown"}`,
        `站点列出模型数：${listOf(safeState.models && safeState.models.all).length || listOf(safeState.models && safeState.models.models).length}`,
        `浏览器：${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`,
      ].join("\n");
      const mailto = `mailto:${email}?subject=${encodeURIComponent("dsh-api 反馈")}&body=${encodeURIComponent("\n\n---\n" + body)}`;

      const copyDiagnostics = async () => {
        const ok = await copyText(body);
        if (ok) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2000);
        }
      };

      return h(
        "div",
        { className: "da-stack" },
        h(
          Card,
          { title: "问题反馈" },
          h("div", { className: "da-hint" }, "提交问题时附上以下环境摘要，便于定位（不含账号、密码或令牌）。"),
          h("pre", { className: "da-pre" }, body),
          h("div", { className: "da-inline", style: { flexWrap: "wrap" } },
            email === "" ? null : h(Button, {
              variant: "primary",
              size: "sm",
              onClick: () => window.open(mailto, "_blank", "noopener"),
            }, h(IconExternal, { size: 12 }), "发送邮件"),
            h(Button, { size: "sm", variant: email === "" ? "primary" : "default", onClick: copyDiagnostics },
              h(IconCopy, { size: 12 }), copied ? "已复制" : "复制环境摘要"),
          ),
          email === "" ? null : h("div", { className: "da-hero-host" }, email),
        ),
        h(
          "div",
          { className: "da-footnote" },
          "密码仅用于登录验证且不落盘，非本机地址强制 HTTPS，令牌存于当前 DSH 凭据库并按 profile 隔离。",
        ),
      );
    }

    // ------------------------------------------------------------- section

    const TABS = [
      { id: "models", label: "模型" },
      { id: "account", label: "账号" },
      { id: "usage", label: "用量" },
      { id: "recharge", label: "充值" },
      { id: "diagnose", label: "诊断" },
      { id: "feedback", label: "反馈" },
    ];

    function SectionInner(props) {
      const fixtures = props && props.fixtures ? props.fixtures : undefined;
      const { state, error } = useStatus();
      const toasts = useToasts();

      const [tab, setTab] = useState(readActiveTab);
      const [pending, setPending] = useState("");
      const [steps, setSteps] = useState(null);
      const [freshSteps, setFreshSteps] = useState(false);
      const [diagnose, setDiagnose] = useState(fixtures && fixtures.diagnose ? fixtures.diagnose : null);
      const [diagnoseLoading, setDiagnoseLoading] = useState(false);
      const [usage, setUsage] = useState(fixtures && fixtures.usage ? fixtures.usage : null);
      const [usageLoading, setUsageLoading] = useState(false);
      const [usageError, setUsageError] = useState("");
      const [usageAuthExpired, setUsageAuthExpired] = useState(false);
      const [topup, setTopup] = useState(fixtures && fixtures.topup ? fixtures.topup : null);
      const [topupLoading, setTopupLoading] = useState(false);
      const [topupError, setTopupError] = useState("");
      const [topupAuthExpired, setTopupAuthExpired] = useState(false);
      const [siteError, setSiteError] = useState("");
      const [staleNotice, setStaleNotice] = useState("");
      const [authExpiredNotice, setAuthExpiredNotice] = useState("");

      useEffect(() => {
        setStaleNotice("");
        setAuthExpiredNotice("");
        setUsageAuthExpired(false);
        setTopupAuthExpired(false);
      }, [state && state.apiBase, state && state.userId, state && state.loggedIn]);

      const handleStaleFailure = (failure) => {
        if (!isStaleContextError(failure)) return false;
        const msg = staleContextMessage(failure);
        setStaleNotice(msg);
        return true;
      };

      const handleAuthExpiredFailure = (failure, options) => {
        if (!isAuthExpiredError(failure)) return false;
        const msg = options && options.safeMessage
          ? "当前登录已失效，请返回重新登录。"
          : (failure instanceof Error && failure.message
            ? failure.message
            : "当前登录已失效，请返回重新登录。");
        setAuthExpiredNotice(msg);
        statusStore.refresh();
        return true;
      };

      const returnToSignIn = async () => {
        setAuthExpiredNotice("");
        setStaleNotice("");
        setUsageAuthExpired(false);
        setTopupAuthExpired(false);
        toastStore.clearTransient();
        await statusStore.refresh();
        if (statusStore.state && statusStore.state.loggedIn === true) {
          statusStore.accept({ ...statusStore.state, loggedIn: false, expired: true });
        }
      };

      const refreshPanelState = async () => {
        setStaleNotice("");
        setSiteError("");
        await statusStore.refresh();
        if (statusStore.error) {
          toastStore.push(statusStore.error, "bad");
        } else {
          toastStore.push("面板状态已刷新");
        }
      };

      useEffect(() => tabIntent.subscribe((next) => {
        if (VALID_TABS.includes(next)) {
          toastStore.clearTransient();
          setTab(next);
        }
      }), []);

      useEffect(() => {
        const pendingTab = tabIntent.consume();
        if (pendingTab !== null && VALID_TABS.includes(pendingTab)) setTab(pendingTab);
      }, []);

      const selectTab = (next) => {
        toastStore.clearTransient();
        setTab(next);
        writeActiveTab(next);
      };

      const run = async (name, action, options) => {
        setPending(name);
        try {
          const result = await action();
          if (options && options.onResult) options.onResult(result);
          return result;
        } catch (failure) {
          if (handleAuthExpiredFailure(failure, options)) {
            toastStore.push("登录已失效，请重新登录", "bad");
          } else if (handleStaleFailure(failure)) {
            toastStore.push(staleContextMessage(failure), "bad");
          } else {
            const msg = options && typeof options.formatError === "function"
              ? options.formatError(failure)
              : (failure instanceof Error ? failure.message : String(failure));
            toastStore.push(msg, "bad");
          }
          return undefined;
        } finally {
          setPending("");
        }
      };

      const accept = (result) => {
        if (result && result.state) {
          setStaleNotice("");
          statusStore.accept(result.state);
        }
      };

      /** Shared site-save action for first-run connection, sign-in switch, clear-to-unconfigured, and account tab. */
      const onSaveSite = async (apiBase, options) => {
        if (state && state.apiBaseSource === "config") {
          const msg = "站点地址由 profile 配置文件指定，面板无法修改或清除。";
          setSiteError(msg);
          if (!(options && options.silent)) toastStore.push(msg, "bad");
          return false;
        }
        const nextBase = typeof apiBase === "string" ? apiBase.trim() : "";
        if (
          nextBase !== ""
          && state
          && state.unconfigured !== true
          && normalizeSiteForCompare(nextBase) === normalizeSiteForCompare(state.apiBase)
        ) {
          const msg = "当前已连接此站点，请输入其他站点地址。";
          setSiteError(msg);
          if (!(options && options.silent)) toastStore.push(msg, "bad");
          return false;
        }
        setSiteError("");
        setPending("site");
        try {
          const saved = await call("/site/base", {
            method: "POST",
            body: withGuard(state, { apiBase: nextBase }),
            timeoutMs: 30000,
          });
          accept(saved);
          setSteps(null);
          setFreshSteps(false);
          setUsage(null);
          setUsageError("");
          setTopup(null);
          setTopupError("");
          setDiagnose(null);
          toastStore.clearTransient();
          if (!(options && options.silent)) {
            if (nextBase === "") {
              toastStore.push("已清除站点配置，请重新选择接入站点");
            } else {
              toastStore.push(saved && saved.changed === false ? "站点地址未发生变化" : "站点已切换，请重新登录");
            }
          }
          return true;
        } catch (failure) {
          const stale = handleStaleFailure(failure);
          const msg = stale ? staleContextMessage(failure) : (failure instanceof Error ? failure.message : String(failure));
          setSiteError(msg);
          if (!(options && options.silent)) toastStore.push(msg, "bad");
          return false;
        } finally {
          setPending("");
        }
      };

      /** Explicit user-confirmed new-session default model save. Never called automatically. */
      const setDefaultModel = async (id) => {
        setPending("default");
        try {
          const result = await call("/models/default", {
            method: "POST",
            body: withGuard(state, { id, confirm: true }),
            timeoutMs: 30000,
          });
          if (result && result.ok === false) {
            throw new ApiError("设置新会话默认模型失败");
          }
          if (result && result.state) {
            setStaleNotice("");
            statusStore.accept(result.state);
          } else if (result && result.modelChoice && statusStore.state) {
            statusStore.accept({ ...statusStore.state, modelChoice: result.modelChoice });
          }
          return result;
        } catch (failure) {
          handleAuthExpiredFailure(failure);
          handleStaleFailure(failure);
          throw failure;
        } finally {
          setPending("");
        }
      };

      const createOrRebuildKey = () => run("key", async () => {
        const result = await call("/key", { method: "POST", body: withGuard(state), timeoutMs: 60000 });
        accept(result);
        if (result && result.reused === true) {
          toastStore.push("已重新获取并复用站点上的同名令牌，并同步目录");
        } else if (result && result.reused === false) {
          toastStore.push("已新建 API 令牌并同步目录");
        } else {
          toastStore.push("已获取 API 令牌并同步目录");
        }
      }, {
        safeMessage: true,
        formatError: (failure) => safeKeyErrorMessage(failure, "获取 API 令牌失败，请稍后重试。"),
      });

      const login = async (input) => {
        let result;
        try {
          result = await call("/auth", {
            method: "POST",
            body: withGuard(state, input),
            timeoutMs: 90000,
          });
        } catch (failure) {
          handleStaleFailure(failure);
          const failedSteps = listOf(failure && failure.steps);
          if (failedSteps.length > 0) {
            setSteps(failedSteps);
            setFreshSteps(true);
            selectTab("account");
          }
          throw failure;
        }
        const steps_ = listOf(result && result.steps);
        setSteps(steps_.length === 0 ? null : steps_);
        setFreshSteps(steps_.length > 0);
        statusStore.accept(result && result.state);
        const failed = steps_.filter((step) => !step.ok);
        if (failed.length === 0) {
          const nextState = result && result.state ? result.state : {};
          const nextBal = balanceOf(nextState);
          const nextMc = readModelChoice(nextState);
          selectTab("models");
          if (nextBal.known && nextBal.empty) {
            toastStore.push("已登录，当前余额为 0，请先充值");
          } else if (nextMc.supported && nextMc.current === null && nextState.hasKey === true) {
            toastStore.push("登录成功，可在对话输入框的 newapi 分组选模型");
          } else {
            toastStore.push("登录成功，对话中可选用 newapi 下的模型");
          }
        } else {
          selectTab("account");
          toastStore.push(`登录完成，仍有 ${failed.length} 项待处理（${failed[0].label}）`, "bad");
        }
      };

      const loadDiagnose = async () => {
        setDiagnoseLoading(true);
        try {
          const result = await call("/diagnose");
          setDiagnose(result);
        } catch (failure) {
          handleAuthExpiredFailure(failure);
          setDiagnose({ checks: [], error: failure instanceof Error ? failure.message : String(failure), failed: true });
          toastStore.push(failure instanceof Error ? failure.message : String(failure), "bad");
        } finally {
          setDiagnoseLoading(false);
        }
      };

      const loadUsage = async () => {
        if (usageLoading) return;
        setUsageLoading(true);
        setUsageError("");
        setUsageAuthExpired(false);
        try {
          setUsage(await call("/usage"));
        } catch (failure) {
          const expiredErr = handleAuthExpiredFailure(failure);
          setUsageAuthExpired(expiredErr);
          const msg = failure instanceof Error ? failure.message : String(failure);
          setUsageError(msg);
        } finally {
          setUsageLoading(false);
        }
      };

      const loadTopup = async () => {
        if (topupLoading) return;
        setTopupLoading(true);
        setTopupError("");
        setTopupAuthExpired(false);
        try {
          setTopup(await call("/topup"));
        } catch (failure) {
          const expiredErr = handleAuthExpiredFailure(failure);
          setTopupAuthExpired(expiredErr);
          const msg = failure instanceof Error ? failure.message : String(failure);
          setTopupError(msg);
        } finally {
          setTopupLoading(false);
        }
      };

      const refreshBalance = async () => {
        if (statusStore.inflight) await statusStore.inflight;
        await statusStore.refresh();
        await loadTopup();
        return {
          ok: !statusStore.error,
          state: statusStore.state,
          error: statusStore.error || "",
        };
      };

      useEffect(() => {
        if (fixtures !== undefined) return;
        if (state === null || state === undefined) return;
        if (state.loggedIn !== true) return;
        if (tab === "diagnose" && diagnose === null) loadDiagnose();
      }, [tab, state, diagnose]);

      if (state === null && error === "") return h(Skeleton);

      if (state === null || state === undefined) {
        return h(
          "div",
          { className: "da-root", "data-dshapi": "" },
          h(Alert, {
            tone: "error",
            title: "无法连接插件后端",
            action: h(Button, { size: "sm", variant: "primary", onClick: () => statusStore.refresh() }, "重试"),
          }, error),
        );
      }

      if (state.loggedIn !== true) {
        return h(
          "div",
          { className: "da-root", "data-dshapi": "" },
          staleNotice !== ""
            ? h(Alert, {
              tone: "warn",
              title: "页面状态已变化",
              action: h(Button, { size: "sm", variant: "primary", onClick: refreshPanelState }, "刷新面板"),
            }, staleNotice)
            : null,
          h(SignInView, {
            state,
            error,
            siteError,
            onClearSiteError: () => setSiteError(""),
            onAuth: login,
            onSaveSite,
            onRefreshStatus: refreshPanelState,
            onStaleContext: (msg) => setStaleNotice(msg),
          }),
          h(Toasts, { items: toasts, onDismiss: (id) => toastStore.dismiss(id) }),
        );
      }

      const modelCount = listOf(state.models && state.models.all).length || listOf(state.models && state.models.models).length;

      return h(
        "div",
        { className: "da-root", "data-dshapi": "", "data-plugin": "dsh-api" },
        authExpiredNotice !== ""
          ? h(Alert, {
            tone: "warn",
            title: "登录已失效",
            action: h(Button, { size: "sm", variant: "primary", onClick: returnToSignIn }, "返回登录"),
          }, authExpiredNotice)
          : staleNotice !== ""
            ? h(Alert, {
              tone: "warn",
              title: "页面状态已变化",
              action: h(Button, { size: "sm", variant: "primary", onClick: refreshPanelState }, "刷新面板"),
            }, staleNotice)
            : null,
        h(HeroSummary, {
          state,
          activeTab: tab,
          busy: pending !== "",
          onRefresh: () => run("refresh", async () => {
            const result = await call("/models/refresh", { method: "POST", body: withGuard(state), timeoutMs: 60000 });
            accept(result);
            await statusStore.refresh();
            toastStore.push(`已同步 ${num(result && result.count) || 0} 个模型`);
          }),
          onOpenSettings: () => {
            const url = safeExternalUrl(sitePathUrl(state.apiBase, "/console"));
            if (url !== "") window.open(url, "_blank", "noopener,noreferrer");
          },
          onGoRecharge: () => selectTab("recharge"),
          onGoAccount: () => selectTab("account"),
          onCreateKey: createOrRebuildKey,
        }),

        h(
          "div",
          { className: "da-tabs", role: "tablist", "aria-label": "dsh-api 面板" },
          TABS.map((entry, index) => h(
            "button",
            {
              key: entry.id,
              type: "button",
              role: "tab",
              id: `dshapi-tab-${entry.id}`,
              "aria-controls": `dshapi-panel-${entry.id}`,
              tabIndex: tab === entry.id ? 0 : -1,
              className: "da-tab",
              "aria-selected": tab === entry.id ? "true" : "false",
              onClick: () => selectTab(entry.id),
              onKeyDown: (event) => {
                let nextIndex = -1;
                if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
                else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
                else if (event.key === "Home") nextIndex = 0;
                else if (event.key === "End") nextIndex = TABS.length - 1;
                if (nextIndex === -1) return;
                event.preventDefault();
                const next = TABS[nextIndex];
                selectTab(next.id);
                const node = event.currentTarget?.parentElement?.querySelector?.(`#dshapi-tab-${next.id}`);
                node?.focus?.();
              },
            },
            entry.label,
            entry.id === "models" ? h("span", { className: "da-tab-count" }, String(modelCount)) : null,
            entry.id === "account" && state.hasKey === false ? h("span", { className: "da-tab-dot", "aria-hidden": "true" }) : null,
          )),
        ),

        h(
          "div",
          {
            className: "da-tabpanel",
            role: "tabpanel",
            id: `dshapi-panel-${tab}`,
            "aria-labelledby": `dshapi-tab-${tab}`,
          },
          tab === "models"
            ? h(ModelsTab, {
              state,
              pending: pending !== "",
              onRefreshModels: () => run("models", async () => {
                const result = await call("/models/refresh", { method: "POST", body: withGuard(state), timeoutMs: 60000 });
                accept(result);
                toastStore.push(`已同步 ${num(result && result.count) || 0} 个模型`);
              }),
              onSaveVisible: (ids) => run("visible", async () => {
                const result = await call("/models/visible", { method: "POST", body: withGuard(state, { ids }) });
                accept(result);
              }),
              onSavePinned: (ids) => run("pinned", async () => {
                const result = await call("/models/pinned", { method: "POST", body: withGuard(state, { ids }) });
                accept(result);
              }),
              onSaveContext: (id, value) => run("context", async () => {
                const result = await call("/models/context", { method: "POST", body: withGuard(state, { id, contextWindow: value }) });
                accept(result);
                toastStore.push(value === undefined ? "已恢复站点窗口值" : "上下文窗口已保存");
              }),
              onSetDefaultModel: setDefaultModel,
              onGoRecharge: () => selectTab("recharge"),
              onGoAccount: () => selectTab("account"),
              onCreateKey: createOrRebuildKey,
            })
            : null,

          tab === "account"
            ? h(AccountTab, {
              state,
              pending: pending !== "",
              steps,
              freshSteps,
              onDismissFreshSteps: () => setFreshSteps(false),
              onReveal: async () => {
                try {
                  const result = await call("/key/reveal", { method: "POST", body: withGuard(state) });
                  return result && typeof result.key === "string" ? result.key : "";
                } catch (failure) {
                  handleAuthExpiredFailure(failure, { safeMessage: true });
                  handleStaleFailure(failure);
                  throw failure;
                }
              },
              onRebuild: createOrRebuildKey,
              onDeleteKey: () => run("delete", async () => {
                const result = await call("/key/delete", { method: "POST", body: withGuard(state) });
                accept(result);
                if (result && result.adopted && result.adopted.name) {
                  toastStore.push(`已删除插件令牌，已改用账号已有令牌「${result.adopted.name}」`);
                } else if (result && result.rebuilt === false) {
                  toastStore.push("已删除插件令牌，当前账号暂无其它可用令牌", "bad");
                } else {
                  toastStore.push("已删除插件创建的令牌");
                }
              }, {
                safeMessage: true,
                formatError: (failure) => safeKeyErrorMessage(failure, "删除插件令牌失败，请稍后重试。"),
              }),
              onSaveSite,
              onLogout: () => run("logout", async () => {
                const result = await call("/logout", { method: "POST", body: withGuard(state) });
                accept(result);
                setSteps(null);
                setFreshSteps(false);
                setUsage(null);
                setUsageError("");
                setTopup(null);
                setTopupError("");
                setDiagnose(null);
                setSiteError("");
                toastStore.clearTransient();
                toastStore.push("已退出登录");
              }),
              onOpenConsole: () => {
                const url = safeExternalUrl(sitePathUrl(state.apiBase, "/console/token"));
                if (url !== "") window.open(url, "_blank", "noopener,noreferrer");
              },
              onAddAccount: async (input) => {
                const result = await run("account-add", async () => {
                  const response = await call("/accounts/add", {
                    method: "POST",
                    body: withGuard(state, input),
                    timeoutMs: 90000,
                  });
                  accept(response);
                  setSteps(null);
                  setFreshSteps(false);
                  setUsage(null);
                  setUsageError("");
                  setTopup(null);
                  setTopupError("");
                  setDiagnose(null);
                  setSiteError("");
                  toastStore.clearTransient();
                  toastStore.push(`已添加账号 ${input.username} 并切换`);
                  return response;
                }, { safeMessage: true });
                return Boolean(result);
              },
              onSwitchAccount: (id) => run("account-switch", async () => {
                const result = await call("/accounts/switch", {
                  method: "POST",
                  body: withGuard(state, { id }),
                  timeoutMs: 60000,
                });
                accept(result);
                setSteps(null);
                setFreshSteps(false);
                setUsage(null);
                setUsageError("");
                setTopup(null);
                setTopupError("");
                setDiagnose(null);
                setSiteError("");
                toastStore.clearTransient();
                toastStore.push("已切换账号，新对话将使用所选账号");
              }),
              onRemoveAccount: (id) => run("account-remove", async () => {
                const result = await call("/accounts/remove", {
                  method: "POST",
                  body: withGuard(state, { id }),
                  timeoutMs: 60000,
                });
                accept(result);
                setSteps(null);
                setFreshSteps(false);
                setUsage(null);
                setUsageError("");
                setTopup(null);
                setTopupError("");
                setDiagnose(null);
                setSiteError("");
                toastStore.clearTransient();
                toastStore.push("已移除账号的本地凭据");
              }),
              onSyncAccounts: () => run("account-sync", async () => {
                const result = await call("/accounts/sync", {
                  method: "POST",
                  body: withGuard(state),
                  timeoutMs: 120000,
                });
                accept(result);
                const rows = Array.isArray(result && result.results) ? result.results : [];
                const failed = rows.filter((row) => !row.ok).length;
                if (failed > 0) {
                  toastStore.push(`已同步 ${rows.length - failed} 个账号，${failed} 个账号同步失败`, "bad");
                } else {
                  toastStore.push(`已同步 ${rows.length} 个账号的余额`);
                }
              }),
              onCheckinAccounts: () => run("account-checkin", async () => {
                const result = await call("/accounts/checkin", {
                  method: "POST",
                  body: withGuard(state),
                  timeoutMs: 120000,
                });
                accept(result);
                const rows = Array.isArray(result && result.results) ? result.results : [];
                const checked = rows.filter((row) => row.ok && !row.skipped);
                const already = rows.filter((row) => row.ok && row.skipped && row.reason === "checked");
                const disabled = rows.filter((row) => row.ok && row.skipped && row.reason === "disabled");
                const failed = rows.filter((row) => !row.ok);
                const reward = checked.reduce((sum, row) => sum + (Number(row.quotaAwarded) || 0), 0);
                const parts = [];
                if (checked.length > 0) parts.push(`已签到 ${checked.length} 个${reward > 0 ? `，获得 ${formatQuotaAmount(reward, state.money)}` : ""}`);
                if (already.length > 0) parts.push(`${already.length} 个今日已签`);
                if (disabled.length > 0) parts.push(`${disabled.length} 个站点未开启签到`);
                if (failed.length > 0) parts.push(`${failed.length} 个失败`);
                const message = parts.length > 0 ? `签到完成：${parts.join("，")}` : "没有可签到的账号";
                if (failed.length > 0) toastStore.push(message, "bad");
                else toastStore.push(message);
              }),
            })
            : null,

          tab === "usage"
            ? h(UsageTab, {
              usage,
              loading: usageLoading,
              error: usageError,
              authExpired: usageAuthExpired,
              onLoad: loadUsage,
              onReturnSignIn: returnToSignIn,
              moneyInfo: state.money,
            })
            : null,

          tab === "recharge"
            ? h(RechargeTab, {
              state,
              topup,
              loading: topupLoading,
              error: topupError,
              authExpired: topupAuthExpired,
              onLoad: loadTopup,
              onRefreshBalance: refreshBalance,
              onGoModels: () => selectTab("models"),
              onReturnSignIn: returnToSignIn,
              // Deliberately NOT wrapped in `run()` so RechargeTab owns both success and error feedback.
              onRedeem: async (code) => {
                let result;
                try {
                  result = await call("/topup/redeem", { method: "POST", body: withGuard(state, { code }) });
                } catch (failure) {
                  handleAuthExpiredFailure(failure);
                  handleStaleFailure(failure);
                  throw failure;
                }
                if (result && result.state) accept(result);
                if (statusStore.inflight) await statusStore.inflight;
                await statusStore.refresh();
                const refreshError = statusStore.error || "";
                return {
                  ...(result && typeof result === "object" ? result : {}),
                  state: refreshError === "" && statusStore.state ? statusStore.state : (result && result.state ? result.state : undefined),
                  refreshFailed: refreshError !== "",
                  refreshError,
                };
              },
              moneyInfo: state.money,
            })
            : null,

          tab === "diagnose"
            ? h(DiagnoseTab, {
              state,
              diagnose,
              loading: diagnoseLoading,
              streams: diagnose && Array.isArray(diagnose.streams) ? diagnose.streams : [],
              onRun: loadDiagnose,
            })
            : null,

          tab === "feedback" ? h(FeedbackTab, { state }) : null,
        ),

        h(Toasts, { items: toasts, onDismiss: (id) => toastStore.dismiss(id) }),
      );
    }

    function Section(props) {
      return h("div", { "data-dshapi": "" }, h(SectionInner, props));
    }

    // ---------------------------------------------------------- sidebar card

    function SidebarCardInner() {
      const { state } = useStatus();
      if (state === null || state === undefined) return null;
      const { creditText, known, empty, low } = balanceOf(state);
      const signedOut = state.loggedIn !== true;

      // Keep signed-out and unknown-balance states clickable so the panel always stays reachable.
      if (signedOut || !known) {
        const label = state.unconfigured === true
          ? "未连接"
          : state.expired === true
            ? "已过期"
            : signedOut
              ? "未登录"
              : "额度未知";
        return h(
          "button",
          {
            type: "button",
            className: "da-sidebar",
            onClick: () => openPluginSettings("account"),
            title: "打开 anyroutivity 面板",
          },
          h(NewApiIcon, { size: 14 }),
          h("span", null, SECTION_LABEL),
          h("span", { className: "da-sidebar-value is-muted" }, label),
        );
      }

      const tone = empty || low ? " is-low" : "";

      return h(
        "button",
        {
          type: "button",
          className: "da-sidebar",
          onClick: () => openPluginSettings("models"),
          title: "打开 anyroutivity 面板查看额度与模型",
        },
        h(NewApiIcon, { size: 14 }),
        h("span", null, SECTION_LABEL),
        h("span", { className: `da-sidebar-value${tone}` }, creditText),
      );
    }

    function SidebarCard() {
      const { state } = useStatus();
      if (state !== null && state !== undefined && state.showSidebarQuota === false) return null;
      return h("div", { "data-dshapi": "" }, h(SidebarCardInner));
    }

    // ------------------------------------------------------- composer badge

    function BalanceBadgeInner(props) {
      const active = useIsNewApiSession(props);
      const { state } = useStatus();
      if (!active || state === null || state === undefined) return null;

      if (state.unconfigured === true) {
        return h(
          "button",
          { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("account") },
          "连接 anyroutivity",
        );
      }

      if (state.loggedIn !== true) {
        return h(
          "button",
          { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("account") },
          state.expired === true ? "重新登录网关" : "登录 anyroutivity",
        );
      }

      if (state.hasKey === false) {
        return h(
          "button",
          { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("account") },
          "缺少 API 令牌",
        );
      }

      const { creditText, known, empty, low } = balanceOf(state);
      const tone = !known ? "" : empty || low ? " is-warn" : "";

      return h(
        "button",
        {
          type: "button",
          className: `da-pill${tone}`,
          onClick: () => openPluginSettings(known ? "recharge" : "models"),
          title: known ? "打开 anyroutivity 面板查看额度与充值" : "额度暂不可读，点击打开面板刷新",
        },
        h(IconCoins, { size: 12 }),
        known ? creditText : "额度未知",
      );
    }

    function BalanceBadge(props) {
      return h("div", { "data-dshapi": "" }, h(BalanceBadgeInner, props));
    }

    // ------------------------------------------------------------ login nudge

    function LoginNudgeInner(props) {
      const active = useIsNewApiSession(props);
      const { state } = useStatus();
      if (!active || state === null || state === undefined) return null;

      if (state.unconfigured === true) {
        return h(
          "div",
          { className: "da-nudge", "data-dshapi": "" },
          h(IconAlert, { size: 14 }),
          h("span", { style: { flex: 1 } }, "尚未选择 anyroutivity 站点，请先连接站点后再使用。"),
          h("button", { type: "button", className: "da-pill", onClick: () => openPluginSettings("account") }, "去连接"),
        );
      }

      if (state.loggedIn !== true) {
        return h(
          "div",
          { className: "da-nudge", "data-dshapi": "" },
          h(IconAlert, { size: 14 }),
          h("span", { style: { flex: 1 } },
            state.expired === true
              ? "anyroutivity 登录已过期，请重新登录以恢复同步。"
              : "尚未登录 anyroutivity 站点，模型目录为空。"),
          h("button", { type: "button", className: "da-pill", onClick: () => openPluginSettings("account") }, "去登录"),
        );
      }

      if (state.hasKey === false) {
        return h(
          "div",
          { className: "da-nudge", "data-dshapi": "" },
          h(IconAlert, { size: 14 }),
          h("span", { style: { flex: 1 } }, "当前账号尚未配置 API 令牌，模型暂不可调用。"),
          h("button", { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("account") }, "去获取"),
        );
      }

      const { known, empty } = balanceOf(state);
      if (!known || !empty) return null;

      return h(
        "div",
        { className: "da-nudge", "data-dshapi": "" },
        h(IconAlert, { size: 14 }),
        h("span", { style: { flex: 1 } }, "当前账户余额为 0，请充值后再发起对话。"),
        h("button", { type: "button", className: "da-pill is-warn", onClick: () => openPluginSettings("recharge") }, "去充值"),
      );
    }

    function LoginNudge(props) {
      return h("div", { "data-dshapi": "" }, h(LoginNudgeInner, props));
    }

    // ------------------------------------------------------------- register

    const inject = ["slots"];

    function apply(ctx) {
      if (ctx === null || ctx === undefined) return;
      hostCtx = ctx;
      hostSlots = ctx.slots ?? null;

      ctx.effect(() => () => {
        statusStore.stopPolling();
        toastStore.clear();
        hostCtx = null;
        hostSlots = null;
      }, "dshapi: runtime state");

      ctx.effect(
        () => (typeof document === "undefined" ? () => {} : installStyles(document)),
        "dshapi: styles",
      );

      try {
        ctx.slots.inject("settings.section", () => ctx.slots.register(
          { name: "settings.section", id: SECTION_ID, order: 300, label: () => SECTION_LABEL },
          Section,
        ));
      } catch (error) {
        console.warn("[dsh-api] 设置页注册失败：", error);
      }

      try {
        ctx.slots.inject("settings.section.icon", () => ctx.slots.register(
          { name: "settings.section.icon", id: SECTION_ID },
          NewApiIcon,
        ));
      } catch {
        // Older hosts without per-section icons fall back to the default glyph.
      }

      try {
        ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register(
          { name: "sidebar.footer.action", id: "dshapi-quota" },
          SidebarCard,
        ));
      } catch {
        // The sidebar slot is optional.
      }

      try {
        ctx.slots.inject("conversation.hero.options", () => ctx.slots.register(
          { name: "conversation.hero.options", id: "dshapi-login", inject: injectModelDirectory },
          LoginNudge,
        ));
      } catch {
        // Older hosts simply do not show the reminder.
      }

      try {
        ctx.slots.inject("conversation.input.right", () => ctx.slots.register(
          { name: "conversation.input.right", id: "dshapi-balance", inject: injectModelDirectory },
          BalanceBadge,
        ));
      } catch {
        // Older hosts without the composer slot keep the panel only.
      }
    }

    const exports_ = {
      apply,
      inject,
      Section,
      ModelsTab,
      AccountTab,
      UsageTab,
      RechargeTab,
      DiagnoseTab,
      FeedbackTab,
      HeroSummary,
      SignInView,
      statusStore,
      toastStore,
      BalanceBadge,
      BalanceBadgeInner,
      LoginNudge,
      LoginNudgeInner,
      SidebarCard,
      SidebarCardInner,
      NewApiIcon,
      __sections: { readActiveTab, writeActiveTab, VALID_TABS, readFilter, resolveActiveProvider },
    };
    return exports_;
  },
});
