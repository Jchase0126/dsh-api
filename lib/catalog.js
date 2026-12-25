/**
 * Model catalogue: what exists, what it can do, and how big its window is.
 *
 * Three sources, each with a job:
 *
 * - `/v1/models` with the API key — the authority on **which ids this key can call**;
 * - `/api/pricing` — the authority on **capability and price**, because it carries the site's own
 *   tags and ratios;
 * - this file's own resolution chain — forced config → panel override → upstream field → site
 *   fact → default.
 *
 * Only the last two steps are gateway-specific and both are injectable, so a different gateway
 * brings its own facts without touching this file.
 * @module dsh-api/catalog
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { CATALOG_TTL_MS, PRICING_TTL_MS, REASONING_HINTS, effortsFor } from "./constants.js";
import { GatewayError, writeFileAtomic } from "./util.js";

/** @param {string} text @param {number} limit */
function truncate(text, limit) {
  const said = String(text);
  return said.length > limit ? `${said.slice(0, limit)}…` : said;
}

/**
 * @typedef {object} ModelFacts
 * @property {string} id
 * @property {string[]} tags
 * @property {number} [contextWindow] from a `1M`-style tag
 * @property {boolean} [vision]
 * @property {boolean} [tools]
 * @property {boolean} [reasoning]
 * @property {boolean} [imageOut]
 * @property {number} [ratio] site token ratio, USD-per-token × quotaPerUnit
 * @property {number} [completionRatio]
 * @property {number} [cacheRatio]
 * @property {number} [perCall] fixed price for a per-call model
 * @property {{input: number, output: number, cached?: number, expression?: string}} [billing]
 *   USD-per-million-token coefficients from a `tiered_expr` pricing row
 * @property {string} [description]
 * @property {string} [icon]
 * @property {number} [vendorId]
 * @property {string[]} [groups]
 * @property {string[]} [endpoints]
 */

/**
 * @typedef {object} ModelRecord
 * @property {string} id
 * @property {string} [name]
 * @property {number} [contextWindow]
 * @property {number} [maxTokens]
 * @property {boolean} [vision]
 */

/**
 * Read whatever shape `/v1/models` answers with.
 *
 * Sites in the wild answer `{data:[…]}`, a bare array, `{models:[…]}`, or a list of strings.
 * `supported_endpoint_types` decides whether a model can serve `/v1/chat/completions` at all: an
 * image model listed with only `image` would otherwise appear in the chat picker and fail.
 * @param {any} payload
 * @returns {ModelRecord[]}
 */
export function normalizeModels(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : [];

  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const id = typeof entry === "string" ? entry : entry?.id;
    if (typeof id !== "string" || id === "" || seen.has(id)) continue;
    seen.add(id);

    /** @type {ModelRecord} */
    const record = { id };
    if (typeof entry === "object" && entry !== null) {
      if (Number(entry.context_length) > 0) record.contextWindow = Number(entry.context_length);
      if (Number(entry.max_tokens) > 0) record.maxTokens = Number(entry.max_tokens);
      if (Number(entry.max_output_tokens) > 0 && record.maxTokens === undefined) {
        record.maxTokens = Number(entry.max_output_tokens);
      }
      if (entry.supports_vision === true) record.vision = true;
      if (typeof entry.owned_by === "string" && entry.owned_by !== "") record.ownedBy = entry.owned_by;
      if (Array.isArray(entry.supported_endpoint_types)) {
        record.endpoints = entry.supported_endpoint_types.map(String);
      }
      if (typeof entry.name === "string" && entry.name !== "") record.name = entry.name;
    }
    out.push(record);
  }
  return out;
}

/**
 * Whether a record can serve an OpenAI chat completion.
 *
 * `supported_endpoint_types` is a list of endpoint *shapes*, not routes: `openai` means
 * `/v1/chat/completions`, `anthropic` means `/v1/messages`, and `gemini` means Gemini's native
 * protocol, which this plugin does not speak. Absent means the site never said, which is not a
 * refusal.
 * @param {ModelRecord} record
 */
export function servesChat(record, fact) {
  const endpoints = Array.isArray(record?.endpoints) && record.endpoints.length > 0
    ? record.endpoints
    : fact?.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true;
  return endpoints.some((endpoint) => String(endpoint).toLowerCase() === "openai");
}

/**
 * Whether a record can serve Anthropic's Messages API (`/v1/messages`).
 * @param {ModelRecord} record
 */
export function servesAnthropic(record, fact) {
  const endpoints = Array.isArray(record?.endpoints) && record.endpoints.length > 0
    ? record.endpoints
    : fact?.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) return true;
  return endpoints.some((endpoint) => String(endpoint).toLowerCase() === "anthropic");
}

/** Whether one of the protocols this plugin can speak serves this record. */
export function servesModel(record, fact) {
  return servesChat(record, fact) || servesAnthropic(record, fact);
}

/** @param {unknown} value @returns {value is ModelRecord} */
function isModelRecord(value) {
  return typeof value === "object" && value !== null && typeof value.id === "string";
}

export class ModelCatalog {
  /**
   * @param {object} deps
   * @param {any} deps.api gateway client (`gatewayModels`)
   * @param {() => string} deps.cachePath
   * @param {() => string} deps.apiBase
   * @param {() => any} deps.apiKey
   * @param {() => string[]} [deps.visibleModels] allowlist from configuration
   * @param {() => any} deps.panel panel store, for the user's own selection and overrides
   * @param {() => number | undefined} [deps.contextWindow] forced window from configuration
   * @param {() => number | undefined} [deps.defaultContextWindow]
   * @param {() => Map<string, ModelFacts> | undefined} [deps.knownFacts] site facts by model id
   * @param {() => {quotaPerUnit: number, groupRatio?: number}} [deps.money]
   * @param {any} [deps.logger]
   */
  constructor(deps) {
    this.deps = deps;
    this.generation = 0;
    this.latestRequest = 0;
    this.disk = Promise.resolve();
    this.models = [];
    this.fetchedAt = 0;
    this.loaded = false;
    this.loading = undefined;
    this.inflight = undefined;
    this.lastError = undefined;
    this.logger = deps.logger ?? { info() {}, warn() {} };
  }

  /** Whether the snapshot is old enough to re-fetch. */
  get stale() {
    return Date.now() - this.fetchedAt > CATALOG_TTL_MS;
  }

  /** Whether the price table this catalogue merged from is still warm. */
  get pricingStale() {
    const at = Number(this.pricingFetchedAt) || 0;
    return Date.now() - at > PRICING_TTL_MS;
  }

  /**
   * Load the cached snapshot once.
   *
   * Two callers must share one promise: the host calls this from more than one effect on boot,
   * and a second concurrent run would interleave writes to the same cache file.
   */
  async load() {
    if (this.loaded) return this.models;
    if (this.loading === undefined) {
      this.loading = this.#readCache();
    }
    // Callers get the model list, not the promise of one: a first call used to resolve to
    // `undefined` while every later call got an array.
    await this.loading;
    return this.models;
  }

  async #readCache() {
    const generation = this.generation;
    try {
      const text = await readFile(this.deps.cachePath(), "utf8");
      if (generation !== this.generation || this.loaded) return;
      const parsed = JSON.parse(text);
      const current = this.deps.apiBase?.() ?? "";
      const cachedFor = typeof parsed?.base === "string" ? parsed.base : "";
      // A cache from a different gateway describes a different catalogue; using it would offer
      // models the current one may not serve.
      if (cachedFor !== "" && current !== "" && cachedFor !== current) {
        this.logger.info?.(`[dshapi] 缓存来自 ${cachedFor}，与当前 ${current} 不符，忽略`);
      } else if (Array.isArray(parsed?.models)) {
        this.models = parsed.models.filter(isModelRecord);
        this.fetchedAt = Number(parsed.fetchedAt) || 0;
      }
    } catch {
      // No cache yet is the normal first run.
    } finally {
      if (generation === this.generation) {
        this.loaded = true;
        this.loading = undefined;
      }
    }
    // The price table is a second, independent read, and every context chip and price in the panel
    // comes from it. Kicking it here means the first panel render after a restart has prices
    // instead of a wall of "站点未标价".
    if (this.models.length > 0 && this.pricingStale) {
      void this.refreshPricing().catch(() => {});
    }
  }

  /**
   * Fetch from the gateway. Failures keep the previous snapshot and record why.
   * @param {string} [apiKey]
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>}
   */
  async refresh(apiKey, signal) {
    const generation = this.generation;
    const base = this.deps.apiBase?.();
    const explicit = typeof apiKey === "string" && apiKey !== "";
    if (this.inflight && (!explicit || apiKey === this.inflightKey)) return this.inflight;
    const key = explicit ? apiKey : await this.deps.apiKey();
    if (generation !== this.generation || base !== this.deps.apiBase?.()) return 0;
    if (this.inflight && (!explicit || key === this.inflightKey)) return this.inflight;
    if (!key) {
      const error = new GatewayError("还没有可用的 API Key，无法同步模型", { code: "no_api_key" });
      this.lastError = { code: error.code, message: error.message, at: Date.now() };
      throw error;
    }
    const request = ++this.latestRequest;
    const currentRequest = () => this.generation === generation && request === this.latestRequest && base === this.deps.apiBase?.();
    this.inflightKey = key;
    this.inflight = Promise.resolve().then(async () => {
      try {
        if (!currentRequest()) return 0;
        const payload = await this.deps.api.gatewayModels(key, signal);
        if (!currentRequest()) return 0;
        const records = normalizeModels(payload);
        if (records.length === 0) {
          throw new GatewayError("上游没有返回任何模型。确认站点已配置渠道；一直为空就看站点是否正常", {
            code: "empty_catalog",
          });
        }
        this.loaded = true;
        this.models = records;
        this.fetchedAt = Date.now();
        this.lastError = undefined;
        // A fresh answer from the gateway supersedes the cache file; reading that file later must
        // not overwrite this with an older snapshot.
        await this.#onDisk(() => this.#persist());
        if (!currentRequest()) return 0;
        return records.length;
      } catch (error) {
        if (!currentRequest()) return 0;
        this.lastError = {
          code: error instanceof GatewayError ? error.code : undefined,
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        };
        throw error;
      } finally {
        if (this.latestRequest === request && this.generation === generation) {
          this.inflight = undefined;
          this.inflightKey = undefined;
        }
      }
    });
    return this.inflight;
  }

  /**
   * Fetch the site's price and capability table, and keep whatever the last good one was.
   * @param {AbortSignal} [signal]
   * @returns {Promise<number>} how many models the table describes
   */
  async refreshPricing(signal) {
    if (this.pricingInflight !== undefined) return this.pricingInflight;
    const generation = this.generation;
    const base = this.deps.apiBase?.();
    this.pricingInflight = (async () => {
      try {
        const { buildFactTable } = await import("./pricing.js");
        const payload = this.deps.pricing === undefined
          ? await this.deps.api.pricing(signal)
          : await this.deps.pricing(signal);
        if (generation !== this.generation || base !== this.deps.apiBase?.()) return 0;
        const table = buildFactTable(payload);
        this.pricing = table;
        this.pricingFetchedAt = Date.now();
        this.pricingError = undefined;
        return table.facts.size;
      } catch (error) {
        if (generation !== this.generation || base !== this.deps.apiBase?.()) return 0;
        this.pricingError = {
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        };
        throw error;
      } finally {
        if (generation === this.generation) this.pricingInflight = undefined;
      }
    })();
    return this.pricingInflight;
  }

  #onDisk(fn) {
    const task = this.disk.then(fn);
    this.disk = task.catch(() => {});
    return task;
  }

  async #persist() {
    const path = this.deps.cachePath();
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, JSON.stringify({
        fetchedAt: this.fetchedAt,
        base: this.deps.apiBase?.() ?? "",
        models: this.models,
      }), { mode: 0o600 });
    } catch {
      // A cache that cannot be written is not worth failing the request over.
    }
  }

  /** The fact table in force: the site's own, or whatever the caller injected. */
  facts(id) {
    const injected = this.deps.knownFacts?.();
    if (injected instanceof Map) return injected.get(id);
    return this.pricing?.facts?.get(id);
  }

  /**
   * Resolve one model's context window.
   *
   * Over-claiming is the dangerous direction: the host compacts too late and the upstream answers
   * 400 mid-conversation. Every step here prefers a smaller, better-founded number.
   * @param {ModelRecord} model
   */
  resolveContext(model) {
    const forced = this.deps.contextWindow?.();
    if (forced !== undefined) return { contextWindow: forced, contextSource: "config" };

    const override = this.deps.panel?.contextOverride?.(model.id);
    if (override !== undefined) return { contextWindow: override, contextSource: "panel" };

    const upstream = Number(model.contextWindow);
    if (Number.isFinite(upstream) && upstream > 0) {
      return { contextWindow: upstream, contextSource: "upstream" };
    }

    const fact = this.facts(model.id);
    const site = Number(fact?.contextWindow);
    if (Number.isFinite(site) && site > 0) {
      return { contextWindow: site, contextSource: "site" };
    }

    return {
      contextWindow: this.deps.defaultContextWindow?.() ?? 128000,
      contextSource: "default",
    };
  }

  /** The allowlist in force: panel selection wins, then configuration. */
  allowlist() {
    const selected = this.deps.panel?.visible?.() ?? [];
    if (Array.isArray(selected) && selected.length > 0) return selected;
    return Array.isArray(this.deps.visibleModels?.()) ? this.deps.visibleModels() : [];
  }

  /**
   * One model as the picker and the panel both want it.
   * @param {ModelRecord} model
   */
  describe(model) {
    const resolved = this.resolveContext(model);
    const fact = this.facts(model.id);

    /** @type {any} */
    const out = {
      id: model.id,
      name: model.name ?? model.id,
      contextWindow: resolved.contextWindow,
      contextSource: resolved.contextSource,
    };

    const maxTokens = Number(model.maxTokens) > 0
      ? Number(model.maxTokens)
      : Math.min(32768, Math.floor(resolved.contextWindow / 4));
    if (maxTokens > 0) out.maxTokens = maxTokens;

    if (model.vision === true || fact?.vision === true) out.vision = true;
    if (fact?.tools === true) out.tools = true;
    if (fact?.reasoning === true) out.reasoning = true;
    if (fact?.imageOut === true) out.imageOut = true;
    if (fact?.description !== undefined) out.description = fact.description;
    if (fact?.perCall !== undefined) out.perCall = fact.perCall;
    if (fact?.ratio !== undefined) out.ratio = fact.ratio;
    if (fact?.completionRatio !== undefined) out.completionRatio = fact.completionRatio;
    if (fact?.cacheRatio !== undefined) out.cacheRatio = fact.cacheRatio;
    if (fact?.billing !== undefined) out.billing = fact.billing;
    if (Array.isArray(fact?.tags) && fact.tags.length > 0) out.tags = fact.tags;
    if (Array.isArray(fact?.groups) && fact.groups.length > 0) out.groups = fact.groups;

    return out;
  }

  /**
   * Models the picker should offer, with a resolved window and provenance.
   *
   * Pinned first: the star in the panel says "keep this handy", and a star that only reorders the
   * panel while the model picker stays alphabetical is a promise the UI does not keep.
   */
  visible() {
    const allow = new Set(this.allowlist());
    const pinned = this.pinnedOrder();
    const rank = (id) => {
      const at = pinned.indexOf(id);
      return at === -1 ? pinned.length : at;
    };
    return this.models
      .filter((model) => allow.size === 0 || allow.has(model.id))
      .filter((model) => servesModel(model, this.facts(model.id)))
      .map((model) => this.describe(model))
      .sort((a, b) => rank(a.id) - rank(b.id));
  }

  /** The panel's pinned ids, or none when the store cannot answer. @returns {string[]} */
  pinnedOrder() {
    try {
      const list = this.panel?.pinned?.();
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  /** A snapshot for the panel: everything, plus what is hidden and why. */
  snapshot() {
    const allow = new Set(this.allowlist());
    return {
      fetchedAt: this.fetchedAt,
      stale: this.stale,
      error: this.lastError,
      // A catalogue that failed because the account has no credit needs a different sentence and a
      // different button than one that failed because the site is down.
      needsRecharge: /quota|balance|insufficient/i.test(String(this.lastError?.code ?? ""))
        || /insufficient|余额不足|quota/i.test(String(this.lastError?.message ?? "")),
      pricingFetchedAt: this.pricingFetchedAt ?? 0,
      pricingError: this.pricingError,
      models: this.visible(),
      all: this.models
        .filter((model) => servesModel(model, this.facts(model.id)))
        .map((model) => {
          const described = this.describe(model);
          return { ...described, shown: allow.size === 0 || allow.has(model.id) };
        }),
      hidden: this.models
        .filter((model) => servesModel(model, this.facts(model.id)))
        .filter((model) => allow.size > 0 && !allow.has(model.id))
        .map((model) => ({ id: model.id, name: model.name ?? model.id })),
    };
  }

  /**
   * The model list in the transport's own config shape (`OpenAiLlmModelConfig`).
   *
   * The reasoning levels are declared here because the host refuses an effort it was never told
   * about, and a model with no levels shows no thinking control at all.
   * When a protocol is given, only models that can be served over it are returned. This keeps the
   * OpenAI-compatible transport from advertising Anthropic-only ids it cannot call.
   * @param {"openai" | "anthropic"} [protocol]
   * @returns {Array<Record<string, unknown>>}
   */
  llmModels(protocol) {
    return this.visible()
      .filter((model) => {
        if (protocol === undefined) return true;
        const record = this.models.find((entry) => entry.id === model.id);
        const fact = this.facts(model.id);
        return protocol === "anthropic" ? servesAnthropic(record, fact) : servesChat(record, fact);
      })
      .map((model) => {
        /** @type {Record<string, unknown>} */
        // The picker shows only `name`. A model the site tags as image output answers a chat turn
        // with a picture — measured: choosing `gemini-nano-banana-2.1` returned a data: URL, not
        // text. Say so in the name instead of letting the choice look wrong when it is doing what
        // it was told.
        const entry = {
          id: model.id,
          name: model.imageOut === true ? `${model.name}（出图）` : model.name,
        };
        if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow;
        if (model.maxTokens !== undefined) entry.maxTokens = model.maxTokens;
        if (model.vision === true) entry.vision = true;
        const reasoning = this.reasoningFor(model.id);
        if (reasoning !== undefined) {
          entry.reasoningLevels = reasoning.efforts;
          if (reasoning.defaultEffort !== undefined) entry.defaultReasoning = reasoning.defaultEffort;
        }
        return entry;
      });
  }

  /**
   * The wire protocol to speak for a model. OpenAI-compatible is the default when both are available
   * (it is the long-standing path); Anthropic-only models use `/v1/messages`.
   * @param {string} id
   * @returns {"openai" | "anthropic" | undefined}
   */
  protocolFor(id) {
    const record = this.models.find((entry) => entry.id === id);
    if (record === undefined) return "openai";
    const fact = this.facts(id);
    if (servesChat(record, fact)) return "openai";
    if (servesAnthropic(record, fact)) return "anthropic";
    return undefined;
  }

  /** The shape the host's model picker wants (`LlmModelInfo`). */
  listModels(provider) {
    return this.visible().map((model) => {
      /** @type {Record<string, unknown>} */
      const entry = {
        provider,
        id: model.id,
        name: model.name,
        inputModalities: model.vision === true ? ["text", "image"] : ["text"],
      };
      if (model.description !== undefined) entry.description = truncate(model.description, 160);
      return entry;
    });
  }

  /**
   * Every model the site lists, unfiltered.
   *
   * The host keeps asking about a model a conversation already has selected, so answering from
   * the filtered list makes capacity vanish mid-session after an allowlist change.
   */
  catalogue() {
    return [...this.models];
  }

  /**
   * The thinking levels a model accepts, or undefined when it has none.
   *
   * Driven by the site's own `思考` tag when the price table is available, because that is a fact
   * about this deployment; the id hints are the fallback for a site without `/api/pricing`.
   * @param {string} id
   */
  reasoningFor(id) {
    const fact = this.facts(id);
    const tagged = fact?.reasoning === true;
    const hinted = REASONING_HINTS.some((hint) => String(id).toLowerCase().includes(hint));
    if (!tagged && !hinted) return undefined;

    const efforts = effortsFor(id);
    const preferred = this.deps.defaultReasoningEffort?.();
    // The configured default must be one of *this* model's levels: the host rejects a
    // `defaultEffort` it did not see declared, and the whole model then fails before a request
    // is even built.
    const usable = preferred !== undefined && efforts.some((effort) => effort.id === preferred);
    return usable ? { efforts, defaultEffort: preferred } : { efforts };
  }

  /** Forget the cached catalogue; used on logout. */
  async reset() {
    this.generation++;
    this.inflight = undefined;
    this.inflightKey = undefined;
    this.loading = undefined;
    this.loaded = true;
    this.pricingInflight = undefined;
    this.models = [];
    this.fetchedAt = 0;
    this.lastError = undefined;
    this.pricing = undefined;
    this.pricingFetchedAt = 0;
    this.pricingError = undefined;
    try {
      const path = this.deps.cachePath();
      await this.#onDisk(() => rm(path, { force: true }));
    } catch {
      // Nothing to remove.
    }
  }
}
