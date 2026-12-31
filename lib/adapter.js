/**
 * The provider adapter.
 *
 * Protocol work is delegated: `@dsh-ai-providers/openai-compatible` speaks `chat/completions`
 * and `@dsh-ai-providers/anthropic` speaks the Anthropic Messages API, including streaming,
 * tool calls and reasoning deltas. What is left here is the seam between the host's request
 * shape and a service's call object: choose the protocol the model's endpoint supports, build
 * the route from the live catalogue, merge the sampling controls, and dispatch.
 *
 * The transport is imported lazily so a missing or broken dependency leaves the settings panel
 * fully usable and only disables chat, with an error that says exactly that.
 * @module dsh-api/adapter
 */
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { PROVIDER } from "./constants.js";
import { GatewayError, redactSecrets } from "./util.js";

/** @type {Map<string, Promise<any>>} */
const transportModules = new Map();

/**
 * Load the reused transport once. A rejection is remembered: retrying a broken dependency on
 * every request would turn one clear error into a stream of them.
 * @returns {Promise<any>}
 */
export function loadTransport() {
  return loadProviderTransport(
    "@dsh-ai-providers/openai-compatible",
    "安装插件时请一并安装依赖。",
  );
}

/**
 * @param {string} specifier
 * @param {string} hint
 * @returns {Promise<any>}
 */
function loadProviderTransport(specifier, hint) {
  if (!transportModules.has(specifier)) {
    const pending = import(specifier).catch((error) => {
      transportModules.delete(specifier);
      const detail = error instanceof Error ? error.message : String(error);
      throw new GatewayError(
        `缺少 ${specifier}（${detail}）。${hint}`,
        { code: "transport_missing", cause: error },
      );
    });
    transportModules.set(specifier, pending);
  }
  return transportModules.get(specifier);
}

/** @returns {Promise<any>} */
function loadAnthropicTransport() {
  return loadProviderTransport(
    "@dsh-ai-providers/anthropic",
    "运行 npm install 可补齐该依赖。",
  );
}

/**
 * A `Volatile<T>` backed by a getter.
 *
 * The transport reads its configuration through `Volatile.get()` on every call, which is what lets
 * a refreshed catalogue apply without rebuilding the service. A snapshot would freeze the first
 * catalogue forever.
 * @template T @param {() => T} get
 */
export function liveRef(get) {
  return { get };
}

/**
 * The last few stream outcomes, for the one question logs cannot answer.
 *
 * "The reply just stops" has several shapes — the model finished, the upstream returned 5xx
 * mid-stream, the idle timer fired, the client went away — and they are indistinguishable from
 * outside. Recording the shape of each stream turns the next report into a lookup. In memory only:
 * no prompt or completion text is kept.
 */
const RECENT_STREAMS_LIMIT = 8;

export class NewApiAdapter extends LlmAdapter {
  /**
   * @param {object} deps
   * @param {() => any} deps.ctx host context, for the credential and attachment services
   * @param {import("./catalog.js").ModelCatalog} deps.catalog
   * @param {() => string} deps.apiBase
   * @param {() => string} deps.apiKeyEnv credential reference holding the key
   * @param {() => string} [deps.accountKey] stable id for the active account + session epoch
   * @param {() => {apiKey: () => Promise<string | undefined>}} [deps.session] fallback key source
   * @param {() => number} deps.timeoutMs
   * @param {() => number} deps.idleTimeoutMs
   * @param {() => boolean} [deps.billableSessionTitles]
   * @param {() => number} [deps.transportRetries]
   * @param {any} [deps.logger]
   */
  constructor(deps) {
    super();
    this.deps = deps;
    /** @type {any} */
    this.service = undefined;
    this.history = [];
    this.historyEpoch = undefined;
  }

  /** Diagnostics belong to this profile and only to its current account. */
  recentStreams() {
    const current = this.deps.accountKey?.() ?? this.deps.session?.()?.epoch;
    if (this.historyEpoch !== current) return [];
    return this.history.map((entry) => ({ ...entry }));
  }

  // Bind one immutable endpoint and credential to this stream. Resolving
  // the host reference again during an account change can mix two sites.
  async #service(base, key, isCurrent, protocol) {
    if (protocol === "anthropic") return this.#anthropicService(base, key, isCurrent);
    if (this.service !== undefined) return this.service;

    const module = await loadTransport();
    const { OpenAiLlmService } = module;
    if (typeof OpenAiLlmService !== "function") {
      throw new GatewayError("@dsh-ai-providers/openai-compatible 未导出 OpenAiLlmService", {
        code: "transport_broken",
      });
    }

    const deps = this.deps;
    const config = {
      connections: liveRef(() => [
        {
          id: PROVIDER,
          name: "dsh-api",
          baseUrl: `${base}/v1`,
          apiKeyRef: deps.apiKeyEnv(),
        },
      ]),
      llmRoutes: liveRef(() => [
        {
          id: PROVIDER,
          name: "dsh-api",
          connection: PROVIDER,
          models: deps.catalog.llmModels("openai"),
          maxCompletionTokens: false,
        },
      ]),
      llmIdleTimeoutMs: liveRef(() => deps.idleTimeoutMs()),
      timeoutMs: liveRef(() => deps.timeoutMs()),
      batchSize: liveRef(() => 16),
    };

    return new OpenAiLlmService({
      config,
      provider: PROVIDER,
      credentials: () => resolveCredentials(deps, key, isCurrent),
      images: () => optionalService(deps.ctx, "attachments"),
      fetch: deps.fetchImpl,
    });
  }

  /**
   * Anthropic's Messages transport takes a different credentials source (`attachments`) and needs
   * its API-version setting on every request. It shares the same provider route and catalogue.
   */
  async #anthropicService(base, key, isCurrent) {
    const module = await loadAnthropicTransport();
    const { AnthropicLlmService } = module;
    if (typeof AnthropicLlmService !== "function") {
      throw new GatewayError("@dsh-ai-providers/anthropic 未导出 AnthropicLlmService", {
        code: "transport_broken",
      });
    }

    const deps = this.deps;
    const config = {
      connections: liveRef(() => [
        {
          id: PROVIDER,
          name: "dsh-api",
          baseUrl: `${base}/v1`,
          apiKeyRef: deps.apiKeyEnv(),
        },
      ]),
      llmRoutes: liveRef(() => [
        {
          id: PROVIDER,
          name: "dsh-api",
          connection: PROVIDER,
          models: deps.catalog.llmModels("anthropic"),
        },
      ]),
      llmIdleTimeoutMs: liveRef(() => deps.idleTimeoutMs()),
      timeoutMs: liveRef(() => deps.timeoutMs()),
      anthropicVersion: liveRef(() => "2023-06-01"),
    };

    return new AnthropicLlmService({
      config,
      credentials: () => resolveCredentials(deps, key, isCurrent),
      attachments: () => optionalService(deps.ctx, "attachments"),
      fetch: deps.fetchImpl,
    });
  }

  /** @param {string} provider */
  providerInfo(provider) {
    return { id: provider, name: "dsh-api" };
  }

  /** @param {string} provider */
  async listModels(provider) {
    await this.deps.catalog.load();
    return this.deps.catalog.listModels(provider);
  }

  /**
   * Per-model facts the host uses for context metering and auto-compaction.
   *
   * The base class would answer with the id as the name and no capacity at all, which turns off
   * compaction for every model on this gateway.
   * @param {string} provider @param {string} model
   */
  async resolveModel(provider, model) {
    await this.deps.catalog.load();
    // Look in the full catalogue, not the visible slice: `visible()` also drops allowlist-hidden
    // and unavailable models, and the host keeps asking about a model a conversation already has
    // selected. Answering from the filtered list made capacity vanish mid-session.
    const all = this.deps.catalog.catalogue();
    const record = all.find((entry) => entry.id === model);
    const described = record === undefined ? undefined : this.deps.catalog.describe(record);

    /** @type {Record<string, unknown>} */
    const resolved = { provider, id: model, name: described?.name ?? model };
    if (described?.contextWindow !== undefined) resolved.context = { contextWindow: described.contextWindow };
    if (described?.maxTokens !== undefined) resolved.defaultMaxTokens = described.maxTokens;
    if (described?.vision === true) resolved.inputModalities = ["text", "image"];

    const reasoning = this.deps.catalog.reasoningFor(model);
    if (reasoning !== undefined) {
      resolved.reasoning = {
        efforts: reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name })),
        ...(reasoning.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      };
    }
    return resolved;
  }

  /** @param {any} options */
  async *stream(options) {
    // DSH marks automatic titles separately from chat. Keep the normal
    // streaming contract without a second inference or a credential read.
    if (options.purpose === "session-title" && this.deps.billableSessionTitles?.() !== true) {
      options.signal?.throwIfAborted?.();
      const text = localTitle(options.messages);
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }

    // Refuse before touching the transport. A request with no key leaves here, comes back as a
    // 401 that reads like a broken key, and sends the user looking in the wrong place.
    const account = this.deps.session?.();
    const epoch = account?.epoch;
    const accountKey = this.deps.accountKey?.() ?? epoch;
    const base = this.deps.apiBase?.();
    const currentAccountKey = () => this.deps.accountKey?.() ?? account?.epoch;
    const isCurrent = () => account?.epoch === epoch && this.deps.apiBase?.() === base &&
      currentAccountKey() === accountKey;
    const ensureCurrent = () => {
      if (!isCurrent()) throw new GatewayError("账号或站点已切换，请确认后重新发送", { code: "account_changed" });
    };
    const noteStream = (entry) => {
      if (!isCurrent()) return;
      if (this.historyEpoch !== accountKey) this.history = [];
      this.historyEpoch = accountKey;
      this.history.push({ at: Date.now(), ...entry });
      if (this.history.length > RECENT_STREAMS_LIMIT) this.history.shift();
    };
    options.signal?.throwIfAborted?.();
    const key = await account?.requireApiKey?.();
    ensureCurrent();
    if (typeof key !== "string" || key === "") {
      throw new GatewayError(
        "还没有登录 anyroutivity。打开 设置 → anyroutivity，使用 New API 站点账号密码登录。",
        { code: "not_logged_in" },
      );
    }

    const protocol = typeof this.deps.catalog?.protocolFor === "function"
      ? this.deps.catalog.protocolFor(options.model)
      : "openai";
    if (protocol === undefined) {
      throw new GatewayError(`模型 ${options.model} 的端点协议不受支持`, { code: "unsupported_protocol" });
    }
    const service = await this.#service(base, key, isCurrent, protocol);
    ensureCurrent();
    const route = service.routes()[0];
    // An empty `models` array still yields a route object; without this check the transport would
    // build a request with no model and fail at the wire.
    if (route === undefined || route.models.length === 0) {
      throw new GatewayError("尚未同步到可用模型，请先在 设置 → anyroutivity 刷新模型", { code: "no_models" });
    }

    const model = route.models.find((entry) => entry.id === options.model);
    const sampling = mergeSampling(route.sampling, model?.sampling, options);
    const effort = selectedEffort(model, options.reasoningEffort);
    if (effort !== undefined) sampling.body = { ...(sampling.body ?? {}), ...effort.body };

    /** @type {any} */
    const call = { options, route, model, sampling, headers: {} };

    // The gateway may already be charging before the first response byte.
    // Only retry when the operator has explicitly opted in.
    const attempts = Math.max(0, Math.min(5, this.deps.transportRetries?.() ?? 0));
    let attempt = 0;

    for (;;) {
      ensureCurrent();
      options.signal?.throwIfAborted?.();
      let emitted = false;
      let chunks = 0;
      const startedAt = Date.now();
      try {
        for await (const chunk of service.stream(call)) {
          emitted = true;
          chunks += 1;
          yield chunk;
        }
        noteStream({ model: options.model, ms: Date.now() - startedAt, chunks, outcome: "ok", retries: attempt });
        return;
      } catch (error) {
        ensureCurrent();
        const aborted = options.signal?.aborted === true;
        const canRetry = !emitted && attempt < attempts && !aborted && isRetryableFailure(error);
        if (!canRetry) {
          const outcome = aborted ? "aborted" : emitted ? "interrupted" : "failed";
          noteStream({
            model: options.model,
            ms: Date.now() - startedAt,
            chunks,
            outcome,
            code: failureClass(error),
            status: failureStatus(error),
            retries: attempt,
          });
          // The stream ring is a table, not a timeline: a terminal failure used to be invisible in
          // 最近事件 while a mere retry was not. That is backwards — the failure is the one thing a
          // user opens 诊断 to find.
          this.deps.logger?.warn?.(
            `[dshapi] ${options.model} ${outcome}（${failureClass(error)}`
            + `${failureStatus(error) === undefined ? "" : ` ${failureStatus(error)}`}）：`
            + `${plainText(error?.message ?? error).slice(0, 160)}`,
          );
          throw describeStreamFailure(error, emitted, attempt);
        }
        noteStream({
          model: options.model,
          ms: Date.now() - startedAt,
          chunks,
          outcome: "retried",
          code: failureClass(error),
          status: failureStatus(error),
          retries: attempt,
        });
        attempt += 1;
        this.deps.logger?.warn?.(
          `[dshapi] 第 ${attempt} 次重试：${plainText(error?.message ?? error).slice(0, 100)}`,
        );
        await delay(450 * attempt * attempt);
      }
    }
  }
}

/**
 * Merge the sampling controls the request sets over the route's and the model's defaults.
 * Explicit `undefined` must not erase a configured default.
 * @param {any} routeSampling @param {any} modelSampling @param {any} options
 */
export function mergeSampling(routeSampling, modelSampling, options) {
  /** @type {Record<string, unknown>} */
  const merged = { ...(modelSampling ?? {}), ...(routeSampling ?? {}) };
  const overlay = {
    temperature: options?.temperature,
    topP: options?.topP,
    maxTokens: options?.maxTokens,
    stop: options?.stop,
  };
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * The level a request selected, matched by id against the model's declared levels.
 *
 * Two shapes reach this: `llmModels()` publishes `reasoningLevels`, while `service.routes()` hands
 * back the transport's own mapping under `reasoning.levels`.
 * @param {any} model @param {unknown} id
 */
export function selectedEffort(model, id) {
  if (id === undefined || id === null) return undefined;
  const levels = Array.isArray(model?.reasoning?.levels) ? model.reasoning.levels : model?.reasoningLevels;
  if (!Array.isArray(levels)) return undefined;
  return levels.find((level) => String(level.id) === String(id));
}

/** The provider-level failure class, which the transport records separately from `code`. */
export function failureClass(error) {
  const failure = String(error?.failure ?? "");
  if (failure !== "") return failure;
  return String(error?.code ?? "");
}

/** HTTP status the transport recorded for this failure, when it has one. */
export function failureStatus(error) {
  const status = Number(error?.facts?.status ?? error?.status);
  return Number.isFinite(status) ? status : undefined;
}

/** Whether a failure came from the transport rather than the endpoint's answer. */
export function isTransportFailure(error) {
  if (failureClass(error) === "TRANSPORT" || failureClass(error) === "TIMEOUT") return true;
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return true;
  const message = String(error?.message ?? "");
  const code = String(error?.code ?? error?.cause?.code ?? "");
  if (/UND_ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH/i.test(code)) return true;
  return /fetch failed|could not be reached|connection dropped|socket hang up|other side closed|terminated|aborted|ECONNRESET|ETIMEDOUT|EPIPE/i.test(
    message,
  );
}

/** Error codes a second attempt can plausibly turn into an answer. */
const RETRYABLE_CODES = new Set(["TRANSPORT", "TIMEOUT", "SERVER", "RATE_LIMIT", "THROTTLED", "EMPTY_RESPONSE"]);

/** Whether asking again could work. */
export function isRetryableFailure(error) {
  if (error === undefined || error === null) return false;
  // A cancelled request was cancelled by the user or by the idle timer; asking again would fight
  // the thing that just decided to stop.
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return false;
  if (String(error?.message ?? "") === "aborted") return false;
  if (isTransportFailure(error)) return true;
  if (RETRYABLE_CODES.has(failureClass(error))) return true;
  const status = failureStatus(error);
  if (status !== undefined && (status >= 500 || status === 429)) return true;
  return /answered 5\d\d|Bad Gateway|Service Unavailable|Gateway Timeout/i.test(String(error?.message ?? ""));
}

/** Strip the tags a gateway puts around an HTML error page, keeping text a person can read. */
export function plainText(value) {
  return redactSecrets(value)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** One short line of the original error, or nothing when it is only runtime noise. */
function detailTail(said) {
  const detail = plainText(said);
  if (detail === "") return "";
  if (/^(terminated|aborted|this operation was aborted|fetch failed|other side closed|socket hang up)$/i.test(detail)) {
    return "";
  }
  return `；原始信息：${detail.length > 160 ? `${detail.slice(0, 160)}…` : detail}`;
}

/**
 * Turn a transport failure into something worth reading.
 *
 * The raw bodies are OpenAI-shaped JSON; getting the site's own sentence out of them, in Chinese,
 * with a next step, is the whole point of this function.
 * @param {unknown} error @param {boolean} emitted whether text was already shown @param {number} attempts
 */
export function describeStreamFailure(error, emitted, attempts) {
  const retryNote = attempts > 0 ? `，已重试 ${attempts} 次` : "";
  const midStream = emitted ? "，回复中途断开" : "";
  const status = failureStatus(error);
  const said = plainText(error?.message ?? error);

  // Measured on ai.svpai.net: a zero-balance account answers
  // `403 Insufficient user quota, remaining quota: ¥0.000000`, which reads like a permission
  // problem. It is not: there is simply no credit left.
  if (/insufficient[^.]*\b(balance|quota)\b|insufficient_balance|余额不足|额度不足|quota.*exceed|remaining quota/i.test(said)) {
    return new GatewayError(
      `账户余额不足，无法调用模型${retryNote}。打开 设置 → anyroutivity 点「去充值」，到账后再重试。`,
      { code: "quota_exhausted", status, cause: error },
    );
  }
  if (/invalid token|invalid api key|api key is required|unauthorized/i.test(said)) {
    return new GatewayError(
      `当前 API 密钥在站点上无效或已被删除。打开 设置 → anyroutivity，点「重建令牌」生成新令牌。${midStream}`,
      { code: "invalid_api_key", status, cause: error },
    );
  }
  if (/token (has )?expired|令牌已过期/i.test(said)) {
    return new GatewayError(
      `令牌已过期${retryNote}。打开 设置 → anyroutivity，点「重建令牌」生成新令牌。`,
      { code: "token_expired", status, cause: error },
    );
  }
  if (
    /longer than the model.s context length|exceeds? the context window|context window.*exceed|prompt is too long|maximum context length is|input is longer than/i.test(
      said,
    )
  ) {
    return new GatewayError(
      "这条会话已经超过模型能接受的上下文长度了。开一个新会话，或在模型选择器里换一个上下文更大的模型。",
      { code: "context_window_exceeded", status, cause: error },
    );
  }
  // Order matters: relay builds word this both ways — `model X not found` and
  // `channel not found for this model`. The first pattern pair only matched one of them, so the
  // other fell through to the generic branch and a Chinese user was shown the raw English.
  if (
    /model_not_found|model .* not configured|is not available for this group|无可用渠道|model.*not.*found/i.test(said)
    || /(channel|模型|模型渠道|model)[^.。]{0,40}not (found|configured|available|exist)/i.test(said)
    || /no (available )?channel/i.test(said)
  ) {
    const named = said.match(/Model\s*\\?["']([^"'\\]+)\\?["']/i)?.[1]
      ?? said.match(/(?:model|模型)[：:\s]+([\w./-]+)/i)?.[1];
    return new GatewayError(
      `${named === undefined ? "当前模型在站点上" : `模型 ${named} 在站点上`}未配置可用渠道，或未对当前用户组开放。请在模型选择器中切换其他模型，或到 设置 → anyroutivity 刷新模型目录。`,
      { code: "model_not_found", status, cause: error },
    );
  }
  if (status !== undefined && status >= 500) {
    const what = status === 502
      ? "站点网关返回 502，后端当时不可用（重启或上游渠道异常）"
      : status === 504
        ? "站点网关返回 504，上游超时"
        : `站点网关返回 ${status}`;
    return new GatewayError(`${what}${retryNote}${midStream}。稍后重试或换一个模型${detailTail(said)}`, {
      code: failureClass(error) || "SERVER",
      status,
      cause: error,
    });
  }
  if (isTransportFailure(error)) {
    return new GatewayError(
      `与站点的连接中断（/chat/completions${retryNote}${midStream}）；如果这条会话很长，可能是等待首字超时，可在插件配置里调大 streamIdleTimeoutMs${detailTail(said)}`,
      // The transport reports `TRANSPORT`/`TIMEOUT`; a raw syscall code (`ECONNRESET`) is the
      // cause, not the class, and callers switch on the class.
      { code: isRetryableFailure(error) || /TRANSPORT|TIMEOUT/i.test(failureClass(error)) ? "TRANSPORT" : failureClass(error), cause: error },
    );
  }

  const explained = jsonMessageOf(said);
  if (explained !== undefined) {
    return new GatewayError(`站点拒绝了这个请求：${plainText(explained)}`, {
      code: failureClass(error) || "REJECTED",
      status,
      cause: error,
    });
  }
  return error;
}

/** The `message` inside a JSON error body, when there is one. */
function jsonMessageOf(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    const message = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof message !== "string" || message.trim() === "") return undefined;
    return message.trim();
  } catch {
    return undefined;
  }
}

/** Sleep between retries. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read an optional host service without letting an absent one abort the call. */
function optionalService(ctx, name) {
  try {
    return ctx?.get?.(name) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The credential resolver handed to the transport.
 *
 * The host's `credentials` service is the right source, but it is not a hard requirement: the same
 * key also lives in this plugin's own session record. The transport treats a missing resolver as
 * "no key" and sends the request without an `Authorization` header, which the site answers with a
 * 401 that reads exactly like a bad key.
 * @param {object} deps adapter dependencies
 */
export function resolveCredentials(deps, checkedKey, isCurrent = () => true) {
  if (checkedKey !== undefined) {
    return { resolve: async () => {
      if (!isCurrent()) throw new Error("账号或站点已切换");
      return { value: checkedKey };
    } };
  }
  const service = optionalService(deps.ctx, "credentials");
  if (service !== undefined) return service;

  const stored = deps.session?.();
  if (stored !== undefined) {
    return {
      resolve: async () => {
        const value = await stored.apiKey().catch(() => undefined);
        return typeof value === "string" && value !== "" ? { value } : undefined;
      },
      set: async () => {},
    };
  }

  deps.logger?.warn?.("[dshapi] 取不到凭据：ctx.get('credentials') 为空且会话里没有密钥");
  return undefined;
}


/**
 * DSH's first-prompt and all-prompts title providers wrap human messages
 * in a JSON array or {currentTitle, messages}. Ignore everything else.
 * In particular a malformed title request must never fall back to paid chat.
 */
function localTitle(messages) {
  const fallback = "新对话";
  const frame = messages?.[0]?.content?.[0]?.text;
  if (typeof frame !== "string" || frame.length > 262144) return fallback;
  try {
    const payload = JSON.parse(frame.slice(frame.indexOf("\n") + 1));
    const first = (Array.isArray(payload) ? payload : payload?.messages)?.[0]?.text;
    const value = payload?.currentTitle || first;
    if (typeof value !== "string") return fallback;
    const line = value.trim().split(/[\n\r]/, 1)[0].replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/\s+/gu, " ").trim();
    // A sidebar title is more exposed than the message it came from.
    if (/\b(?:sk-|bearer\s|token|password|private[ _-]?key|api[ _-]?key)|密码|令牌|密钥|验证码|@|https?:\/\/|[a-z0-9_-]{24}/i.test(line)) return fallback;
    return Array.from(line.split(" ").slice(0, 10).join(" ")).slice(0, 28).join("").trim() || fallback;
  } catch { return fallback; }
}
