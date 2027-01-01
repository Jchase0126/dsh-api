/**
 * Plugin entry: wire the pieces the host provides to the ones this plugin owns.
 *
 * The layering is deliberate and is the point of this repository:
 *
 *   host services ──► index (this file) ──► routes / adapter / catalog / session
 *                                             │
 *                                             └── gateways/<name>/  ← swap this to change gateway
 *
 * Nothing above the `gateways/` layer knows what a "New API" is beyond the shape of the objects its
 * methods return.
 * @module dsh-api
 */
import { readFile, rm } from "node:fs/promises";
import { requireHostAccess } from "./host-access.js";
import { createProxyFetch, GatewayError, redactSecrets } from "./util.js";
import { probeModels, probeOrder } from "./model-status.js";
import { createRequire } from "node:module";
import {
  API_KEY_REF,
  PLUGIN_NAME,
  PROVIDER,
  SESSION_ID,
  SESSION_SCOPE,
  SETTINGS_NS,
} from "./constants.js";
import { ModelCatalog } from "./catalog.js";
import { SiteStore } from "./site-store.js";
import { NewApiAdapter } from "./adapter.js";
import { PanelStore } from "./panel-store.js";
import { SessionStore } from "./session.js";
import {
  AccountStore,
  DEFAULT_ACCOUNT_ID,
  accountApiKeyRef,
  accountPanelPath,
  accountSessionId,
} from "./accounts.js";
import { CheckinService } from "./checkin.js";
import { makeRoutes, ROUTE_PREFIX } from "./routes.js";
import { NewApiGateway } from "./gateways/newapi/index.js";
import { apiKeyRefFor, resolveConfig } from "./config.js";
import { Config } from "./schema.js";
import { moneyFromStatus } from "./pricing.js";

/** Read an optional host service without assuming it exists. */
function optional(ctx, name) {
  try {
    return ctx.get?.(name);
  } catch {
    return undefined;
  }
}

/**
 * The plugin's own version, read from its manifest once.
 *
 * A hardcoded copy drifts: the first release of this file declared `0.2.0` while `package.json`
 * said `0.1.0`, and the panel's 诊断 page reported the wrong one.
 */
function readVersion() {
  try {
    const require = createRequire(import.meta.url);
    return String(require("../package.json").version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

const VERSION = readVersion();

// Re-exported because the panel's tests read it directly; the rule itself lives in config.js.
export { apiKeyRefFor };


/** The legacy opt-in only fills an empty selection once. Never switch model or cost silently. */
export function nextDefaultModel({ applied, current, visible }) {
  if (applied || current?.provider || current?.model) return undefined;
  return visible?.find((model) => typeof model?.id === "string" && model.id !== "");
}

export function apply(ctx, rawConfig = {}) {
  /**
   * The plugin's own log, kept where the user can see it.
   *
   * Everything below logs through `logger`, which the host may route somewhere the panel cannot
   * read — in practice the startup log held a single `dsh web:` line, so "为什么没续上期" had no
   * evidence at all. This ring keeps the last few events for the diagnostics page.
   * @type {Array<{ at: number, level: string, text: string }>}
   */
  const events = [];
  let accountEpoch = () => 0;
  let eventsAccount = () => DEFAULT_ACCOUNT_ID;
  const record = (level, text) => {
    try {
      events.push({
        epoch: accountEpoch(),
        account: eventsAccount(),
        at: Date.now(),
        level,
        text: String(text).slice(0, 300),
      });
      if (events.length > 40) events.shift();
    } catch {
      // Never let bookkeeping break the call it is describing.
    }
  };
  const hostLogger = ctx.logger ?? { info() {}, warn() {} };
  const logger = {
    info: (text) => { const safe = redactSecrets(text); record("info", safe); hostLogger.info?.(safe); },
    warn: (text) => { const safe = redactSecrets(text); record("warn", safe); hostLogger.warn?.(safe); },
  };

  /** The profile this instance runs as, when the host says. */
  const profileName = () => {
    const context = optional(ctx, "profileContext");
    const name = context?.name;
    return typeof name === "string" && name !== "" ? name : process.env.DSH_PROFILE || undefined;
  };

  /**
   * The site address the user typed into the panel.
   *
   * It lives in the plugin's own sidecar rather than in the profile patch: the patch is hand-edited
   * and host-owned, and a fresh profile ships it with an `[]` marker that breaks parsing if appended
   * to naively. Reading it per call is what makes the address editable without a restart.
   */
  const siteStore = new SiteStore({ path: () => resolveConfig(rawConfig, profileName()).sitePath, logger });

  /**
   * Configuration is read fresh so a settings change applies to the next request.
   *
   * `apiBase` precedence: an explicit value in the profile patch (anything but the shipped
   * placeholder) wins, then the sidecar, then the placeholder — which `unconfigured` reports.
   */
  const cfg = () => {
    const resolved = resolveConfig(rawConfig, profileName());
    if (resolved.unconfigured !== true) return resolved;
    const stored = siteStore.apiBase();
    if (stored === undefined || stored === "") return resolved;
    return { ...resolved, apiBase: stored, unconfigured: false, apiBaseSource: "panel" };
  };

  const gateway = new NewApiGateway({
    apiBase: () => cfg().apiBase,
    fetchImpl: createProxyFetch(() => cfg().proxy),
    timeoutMs: () => Math.min(cfg().controlTimeoutMs, cfg().requestTimeoutMs ?? 300000),
    logger,
  });

  /**
   * The site's own facts, cached in memory.
   *
   * `/api/status` decides the currency, the quota factor and the site name; reading it on every
   * panel render would put a network call in front of every click.
   */
  let site = {};
  let siteBase;
  let siteFetchedAt = 0;
  let siteAttemptAt = 0;
  let siteInflight;

  // A slow response from site A must not determine currency, registration or
  // price conversion for site B. The placeholder is never a network target.
  const alignSite = () => {
    const base = cfg().apiBase;
    if (siteBase !== base) {
      siteBase = base;
      site = {};
      siteFetchedAt = 0;
      siteAttemptAt = 0;
      siteInflight = undefined;
    }
    return base;
  };

  const refreshSite = async () => {
    await siteStore.load();
    const base = alignSite();
    if (cfg().unconfigured) return;
    if (siteInflight !== undefined) return siteInflight;
    siteAttemptAt = Date.now();
    const pending = gateway.siteStatus(AbortSignal.timeout(8000)).then((raw) => {
      if (pending !== siteInflight || base !== cfg().apiBase) return;
      site = moneyFromStatus(raw);
      siteFetchedAt = Date.now();
    }).catch((error) => {
      logger.warn?.(`[dshapi] 读取站点配置失败：${String(error?.message ?? error).slice(0, 120)}`);
    }).finally(() => {
      if (siteInflight === pending) siteInflight = undefined;
    });
    siteInflight = pending;
    return pending;
  };

  const ensureSite = () => {
    alignSite();
    if (!cfg().unconfigured && Date.now() - siteFetchedAt > 10 * 60_000 &&
        Date.now() - siteAttemptAt >= 60_000) void refreshSite();
  };

  const awaitSite = async (budgetMs = 1500) => {
    await siteStore.load();
    alignSite();
    if (cfg().unconfigured || Date.now() - siteFetchedAt < 10 * 60_000) return;
    const task = siteInflight ?? (Date.now() - siteAttemptAt >= 60_000 ? refreshSite() : undefined);
    if (!task) return;
    let timer;
    try {
      await Promise.race([task, new Promise((resolve) => { timer = setTimeout(resolve, budgetMs); })]);
    } finally { clearTimeout(timer); }
  };

  const currentSite = () => {
    alignSite();
    const money = { ...site, known: siteFetchedAt > 0 };
    // An explicit configuration value wins over what the site says: an operator who pinned the
    // factor knows their deployment better than a status endpoint.
    if (cfg().quotaPerUnitOverride !== undefined) money.quotaPerUnit = cfg().quotaPerUnitOverride;
    if (cfg().currencySymbol !== "") money.symbol = cfg().currencySymbol;
    if (money.quotaPerUnit === undefined) money.quotaPerUnit = cfg().quotaPerUnit;
    if (money.rate === undefined) money.rate = 1;
    if (money.displayType === undefined) money.displayType = "TOKENS";
    return money;
  };

  const apiKeyRef = () => apiKeyRefFor(cfg().apiKeyEnv, profileName());

  const createAccountSession = (accountId) => new SessionStore({
    credentials: () => optional(ctx, "credentials"),
    apiKeyEnv: () => accountApiKeyRef(apiKeyRef(), accountId),
    apiBase: () => cfg().apiBase,
    ready: () => siteStore.load(),
    unconfigured: () => cfg().unconfigured,
    // Only the original/default slot may adopt 0.3.x legacy credentials. Additional accounts
    // always start from their own record and key reference.
    allowLegacy: () => accountId === DEFAULT_ACCOUNT_ID &&
      !cfg().unconfigured && cfg().apiKeyEnv === API_KEY_REF,
    acceptLegacySite: async (base) => {
      if (accountId !== DEFAULT_ACCOUNT_ID || cfg().unconfigured) return false;
      try { return JSON.parse(await readFile(cfg().modelsCachePath, "utf8")).base === base; }
      catch { return false; }
    },
    keyGroup: () => cfg().keyGroup,
    keyName: () => cfg().keyName,
    api: gateway,
    profile: profileName,
    logger,
    scope: SESSION_SCOPE,
    id: accountSessionId(accountId, SESSION_ID),
  });

  const createAccountPanel = (accountId) => new PanelStore({
    path: () => accountId === DEFAULT_ACCOUNT_ID
      ? cfg().panelPath
      : accountPanelPath(cfg().panelPath, accountId),
    // The 0.1.x allowlist lived in its own file; only the default account predates it.
    legacyPath: accountId === DEFAULT_ACCOUNT_ID ? () => cfg().selectionPath : undefined,
    sharedPath: accountId === DEFAULT_ACCOUNT_ID
      ? () => {
        const shared = cfg().sharedPanelPath;
        return shared === cfg().panelPath ? undefined : shared;
      }
      : undefined,
    logger,
  });

  const accounts = new AccountStore({
    path: () => cfg().accountsPath,
    apiBase: () => cfg().apiBase,
    createSession: createAccountSession,
    createPanel: createAccountPanel,
    removePanelData: async (accountId) => {
      if (accountId === DEFAULT_ACCOUNT_ID) return;
      await rm(accountPanelPath(cfg().panelPath, accountId), { force: true });
    },
    logger,
  });

  const checkin = new CheckinService({ gateway, accounts, cfg, logger });

  const activeAccountId = () => accounts.activeId ?? DEFAULT_ACCOUNT_ID;
  const activeApiKeyRef = () => accountApiKeyRef(apiKeyRef(), activeAccountId());
  // Keep the old public objects alive for routes, the catalog and the adapter. The proxies resolve
  // to the active account's store on every access, so switching is observable everywhere without
  // rebuilding the plugin or letting a stale closure keep writing to the previous account.
  const forward = (target) => new Proxy({}, {
    get(_self, property) {
      const value = target()[property];
      return typeof value === "function" ? value.bind(target()) : value;
    },
    set(_self, property, value) {
      target()[property] = value;
      return true;
    },
  });
  const session = forward(() => accounts.session());
  const panel = forward(() => accounts.panel());

  accountEpoch = () => accounts.session().epoch;
  eventsAccount = activeAccountId;

  const catalog = new ModelCatalog({
    api: gateway,
    pricing: (signal) => session.control((active, callSignal) => gateway.pricing(active, callSignal), signal),
    cachePath: () => cfg().modelsCachePath,
    apiBase: () => cfg().apiBase,
    apiKey: () => session.apiKey(),
    visibleModels: () => cfg().visibleModels,
    panel,
    contextWindow: () => cfg().contextWindow,
    defaultContextWindow: () => cfg().defaultContextWindow,
    defaultReasoningEffort: () => undefined,
    logger,
  });

  let modelProbePending;
  const probeModelsNow = (signal) => {
    if (modelProbePending !== undefined) return modelProbePending;
    const pending = (async () => {
      const base = cfg().apiBase;
      const accountKey = `${activeAccountId()}:${session.epoch}`;
      const apiKey = await session.requireApiKey();
      await catalog.load();
      const candidates = catalog.snapshot().models.map((model) => ({
        ...model,
        protocol: catalog.protocolFor(model.id),
      }));
      const models = probeOrder(candidates, panel.pinned(), 50);
      const checked = await probeModels({
        baseUrl: base, apiKey, models, timeoutMs: cfg().requestTimeoutMs, signal,
        fetchImpl: createProxyFetch(() => cfg().proxy),
      });
      if (`${activeAccountId()}:${session.epoch}` !== accountKey || cfg().apiBase !== base) {
        throw new GatewayError("账号或站点已切换，请刷新面板后重试", { code: "account_changed", status: 409 });
      }
      return models.map((model) => ({ ...model, ...(checked.get(model.id) ?? { ok: false, reason: "未完成检测" }) }));
    })().finally(() => { if (modelProbePending === pending) modelProbePending = undefined; });
    modelProbePending = pending;
    return pending;
  };

  /** Guards concurrent calls: `status` is polled, and two of them must not both save. */
  // Capture late-loading services in their own injection scopes.
  let connection;
  ctx.inject?.(["connection"], (child) => child.effect(() => {
    const active = optional(child, "connection") ?? child.connection;
    connection = active;
    return () => { if (connection === active) connection = undefined; };
  }, "dshapi: panel authentication"));

  let defaultModelService;
  ctx.inject?.(["agentDefaultModel"], (child) => child.effect(() => {
    const service = optional(child, "agentDefaultModel") ?? child.agentDefaultModel;
    defaultModelService = service;
    return () => { if (defaultModelService === service) defaultModelService = undefined; };
  }, "dshapi: default model"));

  let applyingDefaultModel = false;
  const applyDefaultModel = async () => {
    const service = defaultModelService;
    if (cfg().autoDefaultModel !== true || applyingDefaultModel ||
        typeof service?.currentSelection !== "function" || typeof service.saveSelection !== "function") return;
    applyingDefaultModel = true;
    try {
      await Promise.all([accounts.load(), catalog.load(), panel.load()]);
      if (panel.defaultModelApplied() || !await session.apiKey()) return;
      const target = nextDefaultModel({
        applied: panel.defaultModelApplied(),
        current: service.currentSelection(),
        visible: catalog.visible(),
      });
      if (!target) return;
      await service.saveSelection({ provider: PROVIDER, model: target.id });
      await panel.markDefaultModelApplied();
    } catch (error) {
      logger.warn?.(`[dshapi] 设置默认模型失败：${String(error?.message ?? error).slice(0, 120)}`);
    } finally {
      applyingDefaultModel = false;
    }
  };

  let activeAdapter;
  let adapterHandle;
  // DSH rebuilds the picker on llm/adapters-updated. Replacing the routes on
  // our own live registration publishes that event without touching credentials.
  const announceCatalog = () => {
    try { adapterHandle?.replace?.([PROVIDER]); }
    catch { /* the host may be tearing down the registration */ }
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["llm"], (llmCtx) => {
      const adapter = new NewApiAdapter({
        ctx: llmCtx,
        catalog,
        apiBase: () => cfg().apiBase,
        apiKeyEnv: activeApiKeyRef,
        fetchImpl: createProxyFetch(() => cfg().proxy),
        accountKey: () => `${activeAccountId()}:${accounts.session().epoch}`,
        session: () => session,
        timeoutMs: () => cfg().requestTimeoutMs,
        idleTimeoutMs: () => cfg().streamIdleTimeoutMs,
        transportRetries: () => cfg().retries,
        billableSessionTitles: () => cfg().billableSessionTitles,
        logger,
      });
      // `registerAdapter(providers, adapter)` takes an ARRAY of provider names. Handing it the bare
      // string iterated the characters — it tried to register "n", "e", "w"… and threw, so no
      // adapter existed for `newapi` at all: every chat answered
      // `no adapter registered for provider "newapi"` while the panel looked perfectly healthy.
      // The effect wrapper is what releases the route when the plugin unloads.
      llmCtx.effect(() => {
        let providers;
        try {
          providers = typeof llmCtx.llm.registerConfigurableProviders === "function"
            ? llmCtx.llm.registerConfigurableProviders([{
              provider: PROVIDER,
              displayName: "anyroutivity",
              settingsNs: SETTINGS_NS,
              settingsPath: [],
            }])
            : undefined;
          const handle = llmCtx.llm.registerAdapter([PROVIDER], adapter);
          activeAdapter = adapter;
          adapterHandle = handle;
          logger.info?.(`[dshapi] provider ${PROVIDER} 已注册`);
          return () => {
            if (adapterHandle === handle) adapterHandle = undefined;
            if (activeAdapter === adapter) activeAdapter = undefined;
            try { handle?.(); } catch { /* already released */ }
            try { providers?.(); } catch { /* already released */ }
          };
        } catch (error) {
          try { providers?.(); } catch { /* registration didn't complete */ }
          logger.warn?.(`[dshapi] provider 注册失败：${error?.message ?? error}`);
          return () => {};
        }
      }, "dshapi: provider");
    });
  }

  // `webServer` is provided by another plugin, so it may not exist yet; `ctx.inject` waits for it,
  // and the effect gives the routes a lifetime that ends with the plugin.
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (webCtx) => webCtx.effect(() => {
      const webServer = webCtx.webServer;
      if (webServer === undefined || typeof webServer.register !== "function") {
        logger.warn?.("[dshapi] 宿主的 webServer 不可用，面板路由未注册（设置页会显示 404）");
        return () => {};
      }
      const routes = makeRoutes({
        gateway,
        session,
        accounts,
        checkin,
        probeModels: probeModelsNow,
        catalog,
        panel,
        cfg,
        site: currentSite,
        ensureSite,
        awaitSite,
        siteStore,
        recentEvents: () => events.filter((event) => event.account === activeAccountId() &&
          event.epoch === session.epoch)
          .slice(-20).reverse().map(({ at, level, text }) => ({ at, level, text })),
        refreshSite,
        refreshCatalog: async (key, signal) => {
          const count = await catalog.refresh(key, signal);
          if (!count) return 0;
          // The price table is what gives the picker its context windows and prices, and it is a
          // different endpoint. Fetching it here means the model list is complete the moment a
          // login finishes, instead of after the next five-minute tick.
          void catalog.refreshPricing().catch(() => {});
          return count;
        },
        announceCatalog,
        applyDefaultModel,
        defaultModel: () => defaultModelService,
        recentStreams: () => activeAdapter?.recentStreams() ?? [],
        logger,
        version: VERSION,
      });
      const disposers = routes.map((route) => webServer.register(requireHostAccess(route, () => connection)));
      logger.info?.(`[dshapi] 面板路由已注册：${routes.length} 条（${ROUTE_PREFIX}）`);
      return () => disposers.forEach((dispose) => dispose?.());
    }));
  }

  if (typeof ctx.inject === "function") {
    ctx.inject(["systemPrompt"], (promptCtx) => {
      try {
        promptCtx.systemPrompt.section({
          id: "dshapi",
          title: "dsh-api 网关",
          content: () =>
            `已安装 dsh-apis。额度、令牌与模型目录在 设置 → anyroutivity 面板中。`
            + "用户问额度或充值入口时，让他们打开那个面板，不要猜数字。",
        });
      } catch {
        // A host without prompts is still a working host.
      }
    });
  }

  // Keep the catalogue and the site facts warm. One sweep at a time; a slow gateway must not stack
  // them, and nothing here runs before a key exists.
  ctx.effect(() => {
    let stopped = false;
    // One controller for everything this effect starts, so disposing the plugin also cancels the
    // requests it had in flight instead of letting them finish against a torn-down profile.
    const controller = new AbortController();

    const tickCatalog = async () => {
      if (stopped || cfg().unconfigured) return;
      const key = await session.apiKey().catch(() => undefined);
      if (key === undefined) return;
      if (!catalog.stale && catalog.models.length > 0) return;
      try {
        const count = await catalog.refresh(key, controller.signal);
        // The picker would otherwise keep the previous list until a page reload.
        if (count > 0 && !stopped) announceCatalog();
        if (count > 0) logger.info?.(`[dshapi] 目录已更新：${count} 个模型`);
      } catch {
        // Recorded on the catalogue and shown by the panel.
      }
    };

    const tickSite = async () => {
      if (stopped) return;
      if (Date.now() - siteFetchedAt < 30 * 60_000 && site.quotaPerUnit !== undefined) return;
      await refreshSite();
      if (stopped || cfg().unconfigured) return;
      // The price table only matters once there is something to price.
      if (catalog.models.length > 0 && catalog.pricingStale) {
        await catalog.refreshPricing(controller.signal).catch(() => {});
      }
    };

    const tickCheckin = async () => {
      if (stopped || cfg().unconfigured) return;
      try {
        await checkin.run({ manual: false });
      } catch (error) {
        logger.warn?.(`[dshapi] 自动签到失败：${String(error?.message ?? error).slice(0, 120)}`);
      }
    };

    // Read the sidecar before anything asks for the site: otherwise the first `/status` would
    // report the placeholder for a user who has already typed their address into the panel.
    void Promise.all([
      siteStore.load(),
      accounts.load().catch((error) => {
        logger.warn?.(`[dshapi] 读取多账号配置失败：${String(error?.message ?? error).slice(0, 120)}`);
      }),
    ]).then(() => {
      if (!stopped) {
        void refreshSite();
        void tickCheckin();
      }
    });

    const first = setTimeout(() => {
      ensureSite();
      void tickCatalog();
    }, 15_000);
    const timer = setInterval(() => {
      void tickSite();
      void tickCatalog();
      void tickCheckin();
    }, 5 * 60_000);
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, "dshapi: auto-sync");

  return { gateway, session, accounts, catalog, panel, routes: ROUTE_PREFIX };
}

/**
 * These exports are how Cordis recognises the module as a plugin: without `name` and `apply` it is
 * an ordinary ESM module, which is why it once loaded silently and registered nothing.
 */
export const name = PLUGIN_NAME;
export const inject = [];
export { Config, PROVIDER };
