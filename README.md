# anyroutivity

中文 · [English](README.en.md) · [版本记录](CHANGELOG.md) · [问题反馈](https://github.com/pscly/dsh-api/issues)

在 DeepSeek Harness 里用 **New API** 站点账号登录、选模型、看价格和用量。可选作者运营的 [SVP AI](https://ai.svpai.net)，也可接自己的站。登录后会复用或创建名为 `dsh` 的令牌。

**安装包名是 `dsh-apis`，末尾有 s。** GitHub 仓库名是 `dsh-api`。如果你的站点是 sub2api，请安装 [dsh-sub2api](https://github.com/pscly/dsh-sub2api)。

```sh
dsh plugin --profile web add dsh-apis@latest
```

将 `web` 换成日常使用的 profile。安装或升级后，**重启这个 profile 的 DSH 进程**，再进 **设置 → anyroutivity**。在诊断页核对版本。这里的说明适用于 0.3.29 起的版本。

在已有的 profile 上运行 `dsh plugin --profile web list dsh-apis dsh-sub2api --depth 0`，可核对这两个包的本地版本。面板与命令显示的版本不一致时，请检查是否连到了另一台设备、另一个 profile，或仍在运行的旧进程。

**一台设备有多个 profile？** 可以先查看[离线版本检查脚本](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-versions.mjs)，保存原始文件后用 Node 22 以上版本运行 `node check-dsh-versions.mjs`。它只读 `DSH_HOME/profiles`（默认 `~/.dsh/profiles`）里的安装清单，不加载插件、不联网。加 `--show-names` 才显示 profile 名。先检查 `legacy`（移除探测前），再看 `titles`（旧标题策略）、`picker`（到账后聊天模型列表可能未更新）和 `logout`（旧退出逻辑）。`baseline` 只表示磁盘版本达到本次基线，`other`、`unverified`、`incomplete` 需手动核对。每台设备都要分别检查并重启 DSH。

**安装后仍显示旧版？** 部分 DSH 使用的 pnpm 会等待新包发布满 24 小时，期间 `@latest` 可能仍选中上一版。建议保留校验设置，等待期结束后重新升级。可到[最新发布说明](https://github.com/pscly/dsh-api/releases/latest)核对版本与安装包校验值。

首次升级时，如果本机没有足够的记录确认旧登录属于当前站点，插件会要求重新登录。请先核对域名，使用已有账号。无需重新注册或充值。

## 第一条对话

1. **选站**。公共站可以[先看模型与价格](https://ai.svpai.net/pricing)。使用自建站时填自己的根地址。请先核对域名。登录资料和对话会交给选中的站点处理。未选择时不会连接公共站。
2. **登录**。没有账号就到站点注册，完成邮箱、协议或其他验证后回来。站点网页和 DSH 各自登录，插件不会把站点密码存到本地。站点开启 LinuxDo 登录时，也可以点**使用 LinuxDo 登录**或**用 LinuxDo 添加账号**：在**接收回调的那个浏览器标签页**按 F12 →「网络 / Network」→ 新版「请求条件 / Request conditions」（旧版「请求屏蔽 / Request blocking」），添加并启用带协议的规则 `*://anyrouter.top/api/oauth/linuxdo*`。回到插件点**复制授权链接**，把它粘贴到同一个标签页的地址栏并完成登录——不要让插件另开一个标签页，DevTools 的拦截规则只作用于当前调试的标签页。规则生效时回调页会停住或显示网络错误，地址栏会保留完整回调链接；若仍进入 `anyrouter.top/dashboard/overview`，说明规则没有在这个标签页生效，请重新配置后再授权。回调页可能显示报错，但地址栏里的整条回调链接不会失效；把它粘回插件即可。官方回调页会自动消耗一次性 `state`，按 Esc 往往来不及，不要把显示“登录成功”后的链接交给插件。插件只读取链接里的 `code` 和 `state`，不读取第三方密码，也不会打开粘贴的链接。
3. **看额度和价格**。先确认分组、价格口径和剩余额度。部分站点在零余额时会拒绝列出模型，请在确认需要后使用兑换码或打开站点钱包。在站点付款后回插件刷新额度。兑换成功后可点**去选模型**。
4. **选模型**。在对话的模型选择器选 `newapi` 下的模型。想让后续会话也使用它时，才在插件里确认设为默认。已打开的会话可能保留原选择。插件按模型的 `supported_endpoint_types` 选择推理协议：声明 `openai` 或 `anthropic` 端点的模型都会出现（两者都有时优先 OpenAI 兼容 `/v1/chat/completions`，只有 `anthropic` 时走 `/v1/messages`）；其他协议（例如 Gemini 原生）暂不支持。

**已到账，聊天框还没看到模型？** 遇到余额为零时不返回模型的站点，兑换成功或重新读取到正余额后，插件会在缺少目录时补查一次模型列表，不发送测试对话。站外充值后，请回面板刷新余额。若站点暂时无法返回目录，稍后点一次刷新模型，无需重复付款。窄屏先关闭设置、收起侧栏。若聊天框已有型号，点当前型号，再点“模型”查看列表。

![模型与价格，展示模拟站点的数据](https://raw.githubusercontent.com/pscly/dsh-api/main/assets/screenshots/models.png)

上图为模拟站点的使用示例。模型、费率和账号余额由你的站点决定。

## 多账号管理

从 0.4.0 起，可以在 **设置 → anyroutivity → 账号 → 多账号管理** 同时保留多个站点账号，不必每次退出再登录。

- **添加账号**：输入另一个账号的用户名和密码。插件在独立的凭据槽里完成登录与令牌准备，成功后切换过去，已有账号的登录态不会被覆盖。密码不保存。
- **用 LinuxDo 添加账号**：点**添加账号**后选择**用 LinuxDo 添加账号**；先按上一节在浏览器屏蔽 `*://anyrouter.top/api/oauth/linuxdo*`，授权完成后粘回地址栏的回调链接，新账号会登录在独立的凭据槽里。若提示 `state` 不匹配，说明官方页面已消费该链接，请重新发起授权。
- **切换账号**：额度、用量、诊断和模型目录随即改用当前账号。上一账号的模型不会留在选择器里，插件会重新读取当前账号的目录。
- **同步余额**：逐个更新账号列表里的余额与用量摘要，不发送模型推理请求。某个账号失败时会在该账号上显示原因。
- **自动签到**：插件在本机启动后及每次巡检时逐个账号检查，站点已启用签到且当天尚未签到时才签到。自动巡检默认开启，每 30 分钟最多一次；手动点**立即签到**不受该间隔限制。账号行会显示今日状态、最近奖励与错误，签到只访问站点控制接口，不发送模型推理请求。站点若要求 Turnstile 等人工校验，插件不会绕过或伪装，只记录失败原因。配置中设 `autoCheckin: false` 可关闭自动签到。
- **移除账号 / 退出**：只清理选中账号及插件为它保存的凭据；退出当前账号后有其他账号则会自动切换到下一个。切换站点仍会清空本 profile 的全部账号登录态、目录和模型覆盖。

账号显示信息保存在 profile 的 `dshapi-accounts.json`（非默认 profile 带后缀），只含用户名、站点、余额摘要和签到结果等元数据；access token、刷新 cookie 和 API key 仍由 DSH 凭据服务保存，每个账号使用独立引用与面板文件。

## 什么会产生费用

| 操作 | 插件的行为 |
|---|---|
| 选站、登录、同步目录、运行诊断 | 只访问管理接口和目录，不向模型发送测试消息 |
| 生成 DSH 自动会话标题 | 默认在本机生成。仅当显式开启 `billableSessionTitles` 时，才向本网关请求模型标题 |
| 发送对话、工具调用后的下一轮推理、宿主压缩上下文 | 站点可能分别计费。一条用户消息可能包含多次模型请求 |
| 首个分片前断开 | 插件默认不自动重发。上游可能已处理请求，重发前先看用量 |
| 兑换、充值 | 兑换码会在提交时使用。实际收款和余额变动以站点记录为准 |

**价格是估算，核账请看用量。** 模型页区分按次、按 token 计费；对 `billing_mode="tiered_expr"` 的动态计费，只解析输入、输出、缓存读取三项线性系数的 `tier(...)` 表达式，并按站点分组和货币规则显示。读价 `/api/pricing` 使用当前登录会话。无法解析的表达式不显示价格，不会套用旧的倍率字段。缺少分组倍率时，基础价无法代表实际扣费。缓存、输出长度、动态分组和站点优惠也会影响最终金额。用量包括该站点账号在其他客户端的记录，统计可能延迟。

如果曾使用 **0.3.24 或更早版本**，请检查所有仍运行的进程和其他设备。0.3.25 已移除当时的自动模型探测。更新一台设备不会替其他设备升级。出现疑问时记下时间、时区、模型、输入输出 token 和扣减量，再对照站点明细。不要在公开反馈里粘贴令牌、密码、邮箱、签名链接或完整账单。

**只发了一条消息，为什么有多笔用量？** 模型可能先请求读取文件，工具返回后再生成回答。可用[本机核对方法](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-turn.md)查看同一轮里的步骤和 token 数。只在本机处理你指定的会话，别把原文件发给客服。

## 常见问题

| 情况 | 下一步 |
|---|---|
| 找不到 anyroutivity | 核对包名、profile 和进程版本。使用上面的 `dsh plugin` 命令，完全重启 DSH |
| 登录页要求额外验证 | 保留账号安全设置。插件当前只能完成支持的账号密码流程，请在站点核对验证要求 |
| LinuxDo 授权打不开、回跳太快或显示 state 不匹配 | 官方回调页会自动消耗一次性 `state`。在**接收回调的同一标签页**按 F12 →「网络 / Network」→ 新版「请求条件 / Request conditions」（旧版「请求屏蔽 / Request blocking」），添加并启用带协议的规则 `*://anyrouter.top/api/oauth/linuxdo*`。回到插件点**复制授权链接**，粘贴到该标签页地址栏完成登录（不要让插件另开一个标签页）；回调页报错也没关系，复制地址栏的完整 `.../oauth/linuxdo?code=…&state=…` 链接粘回插件，完成后删除这条规则。若授权后仍直接进入 dashboard，说明规则没有在这个标签页生效。链接约 10 分钟内有效且只能使用一次；已提示 state 不匹配时请重新发起授权。 |
| 登录成功，模型为空或 401 | 检查余额、令牌状态、分组和站点上游权限。目录同步成功只说明能列出模型 |
| 看到 403 或插件要求先登录 DSH | 从已登录的 DSH 页面重新打开。远程部署时检查反向代理的 Host、协议和登录凭据传递 |
| 未看到同一笔消费 | 先确认站点、账号与时间范围，稍后刷新用量。站点拒绝查询时无法据此判断消费为零 |
| 切换站点 | 先结束进行中的任务。面板切换会清除原站点在本 profile 的登录状态和目录。配置文件指定的地址需在配置文件中修改 |

## 兼容与配置

- 插件要求 Node `>=22`、DSH `>=0.2.2-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.5.0`。同时满足所装 DSH 自身的 Node 要求。已在 0.2.2-rc.1、0.2.2-rc.5、0.2.3-alpha.4、0.3.0-rc.1、0.3.0-rc.3 的 Web profile 验证安装与首问；在 0.4.0-rc.1、0.4.0-rc.2 的宿主库下跑通回归测试，并确认插件可重新加载和注册 provider。
- 需要支持访问令牌和刷新 Cookie 的 New API，且允许管理令牌。模型调用支持 OpenAI 兼容的 `/v1/chat/completions` 与 Anthropic 的 `/v1/messages`，按模型支持情况自动选择；只提供其他推理协议（如 Gemini 原生）的模型会从选择器隐藏。只有旧版 Cookie 登录或仅有推理接口的站点无法直接接入。
- 自建站可在面板设置，或将下列条目合并进目标 profile 的 `cordis.patch.yml`。指定 `apiBase` 后面板不会覆盖它。不要把密钥写入补丁。

```yaml
- id: llm-dshapi
  config:
    apiBase: "https://relay.example.com"
    proxy: ""
    keyName: "dsh"
    retries: 0
    billableSessionTitles: false
    autoDefaultModel: false
    autoCheckin: true
```

`proxy` 可填本机 HTTP(S) 代理地址（例如 `http://127.0.0.1:7897`）；留空时自动读取 `HTTP(S)_PROXY` / `ALL_PROXY` 环境变量，两者都没有则直连。`controlTimeoutMs` 默认 12000，控制账号、目录、签到等单次请求。`requestTimeoutMs` 与 `streamIdleTimeoutMs` 默认 300000，分别控制模型请求与流式空闲时间。`autoDefaultModel` 为主动启用的自动设置项。`autoCheckin` 默认开启自动签到，也可在账号面板逐个手动签到。更改重试或标题选项前请考虑额外费用。

[账户、令牌与隐私](docs/security.md) · [实际使用的接口与计费字段](docs/endpoints.md) · [开发与离线测试](DEVELOPMENT.md) · [接入新的站点实现](docs/gateway-plugging.md) · [GPL-3.0-only](LICENSE)
