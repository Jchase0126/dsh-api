# AI Gateway · dsh-apis

[中文](README.md) · English · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/pscly/dsh-api/issues)

Connect a **New API** account to DeepSeek Harness. Use the author's optional [SVP AI](https://ai.svpai.net) service or your own New API deployment. The plugin reuses or creates a token named `dsh`, loads your model list and shows the site's prices, quota and usage.

**The package is `dsh-apis` with a final s.** The repository is named `dsh-api`. For sub2api accounts use [dsh-sub2api](https://github.com/pscly/dsh-sub2api).

```sh
dsh plugin --profile web add dsh-apis@latest
```

Replace `web` with your active profile. Restart its DSH process after installing or upgrading, then open **Settings → anyroutivity**. Check the version under diagnostics. This guide covers 0.3.29 and later.

Run `dsh plugin --profile web list dsh-apis dsh-sub2api --depth 0` on an existing profile to check the installed versions. If the panel shows a different version, check which device, profile and running DSH process you are connected to.

**Multiple profiles on one machine?** You can inspect the [offline version checker](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-versions.mjs), save the raw file and run `node check-dsh-versions.mjs` with Node 22+. It reads local package manifests under `DSH_HOME/profiles` (default `~/.dsh/profiles`) without loading plugins or contacting a site. Profile names are hidden unless you add `--show-names`. Look for `legacy` first (before probe removal), then `titles` (earlier title defaults), `picker` (a stale chat model list after top-up) and `logout` (earlier sign-out handling). `baseline` checks the installed version only. Check `other`, `unverified` and `incomplete` manually. Repeat on each device and restart DSH.

**Still on an older version?** Some DSH installations use pnpm with a 24-hour release age check. During that window `@latest` may select the previous version. Keep the check enabled and retry after the waiting period. See the [latest release](https://github.com/pscly/dsh-api/releases/latest) for the version and package checksum.

An upgrade can require a fresh sign-in if local records cannot confirm which site owns the old session. Check the domain and use your existing account. You do not need to register or pay again.

## First conversation

1. You can [review SVP AI models and prices](https://ai.svpai.net/pricing) before signing up. Select SVP AI or enter the root URL of your own site. Check the address before entering credentials. The selected site receives your sign-in and chat requests. No site is selected by default.
2. Register on that website if necessary. Complete its verification and agreements there. Sign in separately in the plugin. The plugin does not store the password. If the site offers LinuxDo OAuth, choose **使用 LinuxDo 登录** or add an account with LinuxDo. In the **same browser tab that receives the callback**, press F12 → **Network** → **Request conditions** (called **Request blocking** in older browsers) and enable a blocking rule with `*://anyrouter.top/api/oauth/linuxdo*`. Return to the plugin, click **复制授权链接**, paste it into that same tab's address bar, and complete the sign-in. Do not let the plugin open another tab: DevTools blocking rules only apply to the tab being inspected. When blocking works, the callback page stops or shows a network error and the full callback URL remains in the address bar; if you still land on `anyrouter.top/dashboard/overview`, the rule was not active in this tab and the sign-in must be retried. The site's own callback page consumes the one-time `state` immediately, so do not paste a URL after a successful sign-in. The plugin only reads `code` and `state`, never your LinuxDo password, and never opens the pasted URL itself.
3. Check the token group, remaining quota and pricing. Some sites deny access to the catalogue until an account has credit. Redeem a code or open the site wallet only if needed, then refresh after delivery. After redeeming a code, use **去选模型** to open the catalogue.
4. Pick a model under `newapi` in the chat composer. Setting the default for future chats takes a separate confirmation. Existing chats can retain their selection. The plugin chooses the inference protocol from each model's `supported_endpoint_types`: models exposing `openai` or `anthropic` are listed, preferring OpenAI-compatible `/v1/chat/completions` when both are present and using Anthropic `/v1/messages` when only `anthropic` is available. Other protocols (such as native Gemini) are not supported.

**Paid but the composer still shows no models?** Some sites withhold the catalogue at zero balance. After redemption or a change to a positive balance, the plugin checks a missing catalogue once, without sending a test chat. Return to the panel and refresh your balance after paying on the website. If the list is unavailable, refresh models again later. Do not pay twice. On small screens, close settings and the sidebar. If the composer already shows a model, tap its name, then **模型** to see the list.

![Model selection and rates using a simulated site](https://raw.githubusercontent.com/pscly/dsh-api/main/assets/screenshots/models.png)

This example uses a simulated site. Models, pricing and balances vary.

## Multiple accounts

Starting with 0.4.0, open **Settings → anyroutivity → 账号 → 多账号管理** to keep several site accounts signed in at once without signing out each time.

- **Add account**: enter another account's username and password. The plugin signs in and prepares its token in an isolated credential slot, then switches to it without overwriting existing accounts. Passwords are not saved.
- **Add with LinuxDo**: choose **用 LinuxDo 添加账号** after opening **添加账号**. Block `*://anyrouter.top/api/oauth/linuxdo*` in browser DevTools as described above, authorize, then paste the callback URL from the address bar. The new account is provisioned in its own credential slot. If it reports a `state` mismatch, the site's page already consumed that callback; start the authorization again.
- **Switch account**: quota, usage, diagnostics and the model catalogue follow the current account. Models from the previous account are removed from the picker and the active catalogue is reloaded.
- **Sync balances**: refresh the balance and usage summary for every listed account one at a time. No inference probes are sent. A failed account shows its own error.
- **Automatic check-in**: after local startup and during each sweep, the plugin checks every stored account and sends a check-in only when the site enables check-in and today's check-in is still available. Automatic sweeps are enabled by default and run at most once every 30 minutes; the manual **立即签到** button bypasses that interval. Each account row shows today's status, the latest reward and any error. Check-in calls only the site's control API and sends no inference requests. If a site requires human verification such as Turnstile, the plugin does not bypass it and records the failure. Set `autoCheckin: false` in configuration to disable automatic check-in.
- **Check-in calendar**: the Account page shows today's status, total check-ins and rewards, plus the selected month's rewards. Blue dots mark checked-in days; browse previous months and hover or focus a date to see its reward.
- **Remove / sign out**: only the selected account and the credentials the plugin stored for it are removed. Signing out of the active account selects the next account if one remains. Changing sites still clears all account sessions, the catalogue and model overrides for this profile.

Display metadata lives in `dshapi-accounts.json` for the profile (a profile suffix is added for non-default profiles). It holds only usernames, site metadata, balance summaries and check-in results; access tokens, refresh cookies and API keys remain in the DSH credential service with a separate reference and panel file per account.

## Charges and records

Sign-in, synchronisation and diagnostics read management endpoints or the model list. They send no inference probes. By default this provider handles DSH session titles locally and does not retry disconnected chat requests. A server can still charge for an interrupted request. Check usage before resending.

The Models page's **模型状态** panel reads `/api/perf-metrics/summary`: success rate, latency, TPS and the last 24 hours of success samples aggregated from real site traffic. It sends no test conversations, incurs no inference charges and is read automatically when the panel opens.

Actual conversations, follow-up model calls after tools and host compaction can incur separate charges. Enabling `billableSessionTitles` or automatic retries can add requests. Model prices are estimates that may include a token or account group ratio. For `billing_mode="tiered_expr"`, the plugin parses only linear `tier(...)` expressions over input, output and cached-read coefficients, then applies the site's group and currency rules. It does not fall back to legacy ratio fields when an expression cannot be parsed. `/api/pricing` is read with the signed-in session. A base price alone cannot predict the final debit. The site's usage log can include other clients and can lag behind the balance.

Automatic probes were removed in 0.3.25. Upgrade **every** device and restart old processes, especially those running 0.3.24 or earlier. When reporting an unexpected debit, include the timestamp and zone, model, token counts and amount. Keep credentials, email addresses, payment links and complete statements private.

**More than one charge for one message?** A model may ask to read a file and answer after the tool returns. [Check the local steps and token counts](https://github.com/pscly/dsh-sub2api/blob/main/scripts/check-dsh-turn.md#check-one-conversation-offline) against site usage. Keep your original conversation file private.

## Troubleshooting

| Symptom | Check |
|---|---|
| Settings panel missing | Confirm the exact package name, active profile and restarted DSH process. Use the DSH plugin installer. |
| Additional verification required | Keep account protection enabled. Check the website's authentication requirements. |
| LinuxDo authorization fails, returns too fast, or reports state mismatch | The callback page consumes the one-time `state` automatically. In the **same tab that receives the callback**, press F12 → **Network** → **Request conditions** (older browsers: **Request blocking**) and enable a blocking rule with `*://anyrouter.top/api/oauth/linuxdo*`. Click **复制授权链接** in the plugin and paste it into that same tab's address bar; do not let the plugin open another tab. Ignore any error on the callback page, paste the full `.../oauth/linuxdo?code=…&state=…` URL from the address bar into the plugin, and remove the blocking rule afterwards. If you still reach the dashboard, the rule was not active in that tab. The link expires in about ten minutes and can be used once; if it already reports state mismatch, start again. |
| Empty list or 401 | Inspect quota, token and group permissions. A listed model may still be unavailable upstream. |
| DSH 403 | Open the authenticated DSH page. A reverse proxy must preserve the expected host, protocol and authentication. |
| Usage missing | Confirm account, site and time range. Retry after the site updates its logs. An unavailable log does not mean zero usage. |
| Switching sites | Finish active tasks first. Switching clears the old site login and catalogue for this profile. A URL pinned in configuration must be changed there. |

## Deployment

The package declares Node `>=22` and DSH `>=0.2.2-rc.1 <0.3.0 || >=0.4.0-rc.1 <0.5.0`. The DSH version you install can require newer Node. Web profiles were checked on 0.2.2-rc.1, 0.2.2-rc.5, 0.2.3-alpha.4, 0.3.0-rc.1 and 0.3.0-rc.3. The regression suite also passes with the 0.4.0-rc.1 and 0.4.0-rc.2 host libraries, and the plugin reloads and registers its provider on both releases. The site must support New API access tokens, refresh cookies and token management. Inference supports OpenAI-compatible `/v1/chat/completions` and Anthropic `/v1/messages`, selected per model from `supported_endpoint_types`; models exposing only other protocols (such as native Gemini) are hidden. A legacy cookie-only login or an inference-only endpoint is still insufficient.

To pin a self-hosted site, merge the following entry into your profile's `cordis.patch.yml`. Keep secrets out of this file.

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

`proxy` accepts a local HTTP(S) proxy URL (for example `http://127.0.0.1:7897`); when empty the plugin reads `HTTP(S)_PROXY` / `ALL_PROXY`, and otherwise connects directly. Management calls, including check-in, use `controlTimeoutMs` (12000). The model request and idle limits are `requestTimeoutMs` and `streamIdleTimeoutMs` (300000 each). All values are in milliseconds. `autoCheckin` defaults to true; it can also be triggered manually for each account from the account panel.

[Security](docs/security.md) · [Endpoints](docs/endpoints.md) · [Development](DEVELOPMENT.md) · [Gateway interface](docs/gateway-plugging.md) · [GPL-3.0-only](LICENSE)
