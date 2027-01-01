# 这个插件用到的 New API 接口

对照 **New API v1.0.0-rc.52**（实测站点 `ai.svpai.net`）整理。这一页的存在是因为"看起来像
OpenAI 的网关"在控制面上差别很大，而差别正好是这类插件最容易写错的地方。

## 两套凭据，不能混用

| 用途 | 凭据 | 方式 |
|---|---|---|
| 控制面 `/api/*` | 登录拿到的 **access token**（15 分钟 JWT） | `Authorization: Bearer <jwt>` |
| 续期 | **刷新 cookie**（30 天，`HttpOnly; Secure; SameSite=Strict`） | `Cookie: new_api_refresh=<sid>.<secret>` |
| 推理面 `/v1/*` | **API Key**（`sk-…`） | `Authorization: Bearer sk-…` |

用 `sk-…` 调 `/api/user/self` 会 401，用 JWT 调 `/v1/models` 也会 401。`v1.0.0` 之前的版本用
`session=…` cookie + `New-Api-User: <id>`，**这一版插件不支持那种控制面**。

## 端点

| 方法 | 路径 | 用途 | 备注 |
|---|---|---|---|
| POST | `/api/user/login` | 登录 | 返回 `{access_token, access_expires_at, session, user}` 并下发刷新 cookie；失败是 **HTTP 200 + `success:false`** |
| GET | `/api/user/login/encryption-key` | 取密码加密公钥 | `{enabled, kid, public_key}`；站点可关 |
| POST | `/api/user/auth/refresh` | 续期 | 需要 `Origin` 命中站点自己的地址（`SESSION_COOKIE_TRUSTED_URL`），否则 403；每次续期都轮换 cookie |
| POST | `/api/user/auth/logout` | 撤销当前会话 | 可选，失败不影响本地退出 |
| GET | `/api/user/self` | 账号资料 | `quota` / `used_quota` / `request_count` / `group` |
| GET | `/api/user/checkin` | 签到状态与记录 | `enabled`、`min_quota`、`max_quota`、`stats.checked_in_today`、`records` |
| POST | `/api/user/checkin` | 每日签到 | 站点已启用且当天未签到时调用；返回 `{quota_awarded, checkin_date}`，业务失败是 `200 + success:false` |
| GET | `/api/user/self/groups` | 可用分组与倍率 | `{default:{desc,ratio}}` |
| GET | `/api/user/models` | 账号可用的模型 id | 不需要 API Key，比 `/v1/models` 便宜 |
| GET | `/api/token/?p=1&page_size=100&size=100` | 令牌列表 | **`key` 是掩码**，`Order("id desc")` |
| POST | `/api/token/:id/key` | 取令牌明文 | 限流；返回 `{key}` |
| POST | `/api/token/` | 新建令牌 | 只回 `{success:true}`，**不回 key，也不回 id** |
| DELETE | `/api/token/:id` | 删令牌 | |
| GET | `/api/status` | 站点自述 | `quota_per_unit`、`quota_display_type`、`usd_exchange_rate`、`system_name`、`version` |
| GET | `/api/perf-metrics/summary` | 模型真实调用状态（需要登录会话的 Bearer 令牌） | `models[].model_name`、`success_rate`、`avg_latency_ms`、`avg_tps`、`recent_success_series`；只读聚合，不触发推理 |
| GET | `/api/pricing` | 价格与能力表（需要登录会话的 Bearer 令牌） | `model_ratio`、`completion_ratio`、`cache_ratio`、`quota_type`、`billing_mode`、`billing_expr`、`tags`、`enable_groups`、`group_ratio` |
| GET | `/api/user/topup/info` | 充值选项 | `amount_options`、`enable_redemption`、`pay_methods` |
| POST | `/api/user/topup` | 兑换码 | 失败是 `200 + success:false` |
| GET | `/api/log/self` | 自己的调用日志 | 分页 `p` / `page_size`；`type` 1 充值 2 消费 5 错误 6 退款 |
| GET | `/api/data/self` | 按桶汇总的消耗 | 桶大小由 `data_export_default_time` 决定（本站在小时级） |
| GET | `/api/user/aff` | 邀请码 | |
| GET | `/v1/models` | 令牌能调的模型 | 纯 OpenAI 形状，`id` 之外没有别的信息 |
| POST | `/v1/chat/completions` | OpenAI 兼容模型推理 | 选择的模型声明 `openai` 端点 |
| POST | `/v1/messages` | Anthropic Messages 模型推理 | 选择的模型仅声明 `anthropic` 端点；使用 API Key（`x-api-key`） |

模型目录保留声明 `openai` 或 `anthropic` 端点的模型；同一模型两者都有时优先 OpenAI 兼容端点，否则使用 Anthropic Messages。只声明其他协议（例如 Gemini 原生）的模型不会出现在选择器中。

## 从 `/api/pricing` 推出的事实

`/v1/models` 什么也不说，但 `/api/pricing` 全说了：

| 字段 | 推出什么 |
|---|---|
| `tags` 里的 `1M` / `500K` / `128K` | 上下文窗口（按十进制解析，故意偏小：宁可早压缩，也不要发出去被上游 400） |
| `tags` 里的 `识图` / `多模态` | 能看图 |
| `tags` 里的 `思考` | 支持思考等级 |
| `tags` 里的 `工具` | 支持工具调用 |
| `model_ratio` | 每 1M 输入 token 的价格 = `1M / quota_per_unit × ratio × group_ratio` |
| `completion_ratio` | 输出价格 = 输入价 × 该值 |
| `cache_ratio` | 缓存命中价格 = 输入价 × 该值 |
| `quota_type` | `0` 按 token，`1` 按次（此时 `model_price` 是每次的价格） |
| `billing_mode` / `billing_expr` | `tiered_expr` 动态计费：只解析 `tier("…", p × 输入 + c × 输出 + cr × 缓存读取)` 的线性系数，按分组倍率和站点货币规则显示；存在动态表达式时不回退旧的倍率字段 |

## 如何核对价格

先用实际令牌分组匹配 `group_ratio`，缺少令牌分组才参考账号分组。无法匹配时按基础价展示。缺少可信单价的模型不应报为免费。

按量模型每百万输入的基础价为 `1,000,000 × model_ratio ÷ quota_per_unit`，输出另乘 `completion_ratio`。按次模型用 `model_price`。展示时应用可用的分组倍率和站点货币规则。`TOKENS` 模式保留原始额度单位。历史账单和剩余额度已经过站点结算，不能再乘费率。

动态计费时，`p`、`c`、`cr` 的系数已经是每百万 token 的站点计价币金额；有负系数、非线性项、未知变量、条件或多档表达式时视为无法解析，不显示估算价。实际显示时乘分组倍率；`TOKENS` 模式下再乘 `quota_per_unit`，不使用汇率。

管理接口使用单次超时和会话续期。需要重新授权时请回登录页。令牌创建、删除、兑换等写操作不会在未确认结果时自动重放。

自动签到只使用 `/api/user/checkin` 的 GET/POST：先读取各账号的 `stats.checked_in_today`，已签到或站点未启用时不 POST。该写操作不会在上层重试；自动巡检至多每 30 分钟一次，手动「立即签到」不受该间隔限制。

签到日历按 `month=YYYY-MM` 查询 `/api/user/checkin`，插件只保留当月日期、奖励与汇总，不暴露原始凭据。模型页「检测模型状态」调用插件的 `POST /api/dshapi/models/status`，按目录协议逐款发送一条 `/v1/chat/completions` 或 `/v1/messages` 短请求；该操作只由用户点击触发，会明确提示可能产生费用，状态轮询与自动签到不会调用它。
