/**
 * Settings schema.
 *
 * Exporting this is not cosmetic: the Models page only lists provider cards whose settings
 * namespace is schema-declared, and the settings page only projects fields a schema marks.
 * Without it the plugin registers routes no surface can configure.
 * @module dsh-api/schema
 */
import z from "@deepseek-ai/schemastery";
import { API_KEY_REF, DEFAULT_FEEDBACK_EMAIL, KEY_NAME } from "./constants.js";

const text = (fallback, description) =>
  z.string().default(fallback).description(description).volatile();

const count = (description) => z.natural().description(description).volatile();

export const Config = z.object({
  apiBase: text("https://api.example.com", "New API 站点地址；末尾的 /v1 会被自动去掉"),
  proxy: text("", "可选的 HTTP(S) 代理地址（如 http://127.0.0.1:7897）；留空自动读取 HTTP(S)_PROXY / ALL_PROXY 环境变量"),
  apiKeyEnv: text(API_KEY_REF, "存放 API Key 的凭据引用名"),
  keyName: text(KEY_NAME, "自动创建/复用的令牌名称（站点上限 50 字符）"),
  keyGroup: text("", "令牌放进哪个用户组；留空用站点默认组"),
  resetPasswordUrl: text("", "忘记密码的跳转地址；留空用站点的 /console（各家部署的重置页路径不一样，所以可配）"),
  quotaPerUnit: count("多少额度等于 1 个计价单位；留空跟随站点 /api/status（New API 默认 500000）"),
  currencySymbol: text("", "强制使用某个货币符号；留空跟随站点 /api/status"),
  requestTimeoutMs: count("模型请求超时上限（毫秒）").default(300000),
  controlTimeoutMs: count("账号、用量与模型目录单次查询超时（毫秒），默认 12000").default(12000),
  streamIdleTimeoutMs: count("流式请求空闲超时（毫秒）").default(300000),
  billableSessionTitles: z.boolean().default(false)
    .description("允许 DSH 调用本站模型生成会话标题，可能另行扣费。默认使用本机标题").volatile(),
  retries: count("收到首字前的额外重试次数（0-5），默认不重试。重试可能导致重复计费").default(0),
  modelsCachePath: text("", "模型目录缓存路径；留空使用 $DSH_HOME/dshapi-models-<profile>.json"),
  selectionPath: text("", "模型选择的存放路径；留空跟随 profile"),
  panelPath: text("", "面板状态路径；留空跟随 profile"),
  visibleModels: z.array(z.string()).description("只在这些模型 id 中显示；留空显示全部").volatile(),
  contextWindow: count("强制覆盖所有模型的上下文窗口；留空则逐模型解析"),
  defaultContextWindow: count("站点没有声明上下文窗口时使用的兜底值（默认 128000）").default(128000),
  showSidebarQuota: z.boolean().default(true).description("在侧栏显示余额徽章").volatile(),
  autoCheckin: z.boolean().default(true)
    .description("每日自动为所有已保存账号签到；关闭后仍可在 anyroutivity 面板手动签到")
    .volatile(),
  autoDefaultModel: z.boolean().default(false)
    .description("明确开启后，允许在 DSH 默认模型为空时选择本网关的第一个可用模型")
    .volatile(),
  feedbackEmail: text(DEFAULT_FEEDBACK_EMAIL, "面板「反馈」按钮的收件地址"),
}).description("anyroutivity 接入：账号、令牌、模型、额度、充值，一个控制台管完");
