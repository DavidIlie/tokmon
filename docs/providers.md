# Providers and accounts

Tokmon separates local usage history from live quota/billing. Some providers
offer both; others expose only one side.

## Usage providers

| Provider | Source | Notes |
| --- | --- | --- |
| Claude | `~/.claude/projects/**/*.jsonl`, `~/.config/claude/projects`, `$CLAUDE_CONFIG_DIR/projects`, and Claude Desktop's local Claude Code sessions on macOS | Token/cost history. Fast mode, US-only inference, 1-hour cache writes, advisor calls and embedded subagent turns are priced separately; copies of one response count once |
| Codex | `$CODEX_HOME` or `~/.codex`: `sessions/**/rollout-*.jsonl` and `archived_sessions/` | Bills each `token_usage_record` once by response ID and falls back to `token_count` snapshots for older CLIs. Skips history copied into forks. Prices cache writes, Fast and Ultrafast tiers and the >272K long-context tier |
| Cursor | Cursor `DashboardService` usage events (personal and team scopes) plus local composer data | Token/cost history at list price (`tokenUsage.totalCents`); local composer spend fills days outside the 90-day API window |
| Copilot | `~/.copilot/session-state/*/events.jsonl` (Copilot CLI) | Per-call receipts plus resumed-session shutdown totals; cost is the AI credits Copilot recorded ($0.01 each). Supports `COPILOT_HOME` |
| opencode | `~/.local/share/opencode/opencode*.db`, or pre-SQLite `storage/message/**/*.json` | Reads legacy `message` and current `session_message` tables, including completed compactions; deduplicates migrated message IDs and fork copies; adds reasoning tokens to output; uses recorded costs |
| pi | `~/.pi/agent/sessions/**/*.jsonl` | Uses recorded costs for assistant turns, cache-warming usage entries, compactions, and branch summaries; deduplicates forked sessions |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli,antigravity-ide,antigravity-acp,antigravity-backup}/conversations/*.db`, `~/.config/antigravity`, and T3 Code managed `~/.t3/{userdata,dev}/providers/antigravity/*/antigravity-acp/conversations/*.db` | Token history decoded from agy CLI, IDE, and ACP conversation stores in a single read-only SQLite snapshot, deduplicated via union-find across response IDs. `ANTIGRAVITY_DATA_DIR` (comma-separated) replaces the default roots; `T3CODE_HOME` overrides `~/.t3` |
| Gemini | `~/.gemini/tmp/**/chats/session-*.json{,l}` plus subagent recordings (and `~/.cache/.gemini/tmp` for macOS sandbox runs) | Token history with dated promotional prices and published long-context tiers |
| Grok | `~/.grok/sessions/<cwd>/<id>/updates.jsonl` (`GROK_HOME` honored), plus the legacy `~/.grok/logs/unified.jsonl` | Per-model rows from `modelUsage`; uses Grok's billed `costUsdTicks` when stamped, otherwise xAI list prices; fork/resume copies of a turn count once |
| Kimi Code | `$KIMI_CODE_HOME` / `~/.kimi-code/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl` and legacy `$KIMI_SHARE_DIR` / `~/.kimi/sessions/<group>/<session>/wire.jsonl` | One row per `usage.record` (main agent and subagents) or legacy `StatusUpdate`; loop `step.end` and `subagent.completed` echoes are not counted again. Config aliases resolve through `config.toml`; costs are Moonshot list-price estimates, since Kimi Code bills by quota |

## Quota and billing providers

Tokmon prefers each provider's own CLI. Otherwise it makes the same read-only
request the official client makes for its own usage screen, with the credential
that client stored on this machine. It never refreshes or rotates a login the
official client owns, never reads browser cookies, and never redeems or changes
anything. When a stored sign-in has expired, open the official tool once.

| Provider | Source | Notes |
| --- | --- | --- |
| Claude | `/api/oauth/usage` with Claude Code's stored OAuth token (`.credentials.json` or the macOS keychain) | Session, weekly, per-model and per-surface limits, monthly spend, and available free limit resets (shown, never redeemed). `claude setup-token` tokens lack the scope to read usage |
| Codex | `codex app-server` (`account/rateLimits/read`), then `wham/usage` with the CLI's stored token, then the newest rollout snapshot | Session, weekly or monthly windows; model-specific limits; workspace credit limit; credits; plan. The probe runs read-only with plugins and update checks off |
| Cursor | Cursor IDE `state.vscdb` sign-in, or the `cursor-agent login` credential | Plan, included-usage percent, spend, on-demand cap, credits, and the weekly pool for unified accounts. On macOS, newer Cursor builds encrypt the token and Tokmon asks once for the "Cursor Safe Storage" keychain item |
| Copilot | GitHub token from `gh` (`hosts.yml` or `gh auth token`), Copilot CLI, editor plugins, or VS Code | AI-credit (premium), chat and completions quotas, overage, plan. `COPILOT_GITHUB_TOKEN` wins for the default account; `GH_HOST` selects GitHub Enterprise Cloud |
| opencode | API key stored by opencode (`opencode.db`, `auth.json`, or `OPENCODE_API_KEY`) | OpenCode Go 5-hour, weekly, and monthly allowance. OAuth logins are never read; no key means no request |
| Antigravity | `agy usage --json` (agy 1.5.22+, including T3-managed ACP OAuth tokens staged into a private temp home); IDE-only installs fall back to the IDE's local sign-in | Gemini and Claude/GPT 5-hour and weekly pools. Older agy builds ask you to run `agy update`. `ANTIGRAVITY_CLI_PATH` picks a specific binary |
| Gemini | `~/.gemini/oauth_creds.json` | Cloud Code plan and Pro / Flash / Flash Lite quota, read with the same calls Gemini CLI makes |
| Grok | `grok agent stdio` (`_x.ai/billing`), then the CLI's own billing endpoint with the stored `grok login` token | Weekly/monthly credit percent, per-product shares, on-demand spend, prepaid credits, plan |
| Kimi Code | `api.kimi.com/coding/v1/usages` (or `api.kimi.ai/coding/v1/usages`) with the CLI's stored `credentials/kimi-code.json` token or `KIMI_CODE_API_KEY` | 5-hour, weekly and monthly percent, booster wallet. The CLI's OAuth token is read-only and never refreshed by Tokmon. Untrusted custom `KIMI_CODE_BASE_URL` hosts are refused |

An expired Gemini access token is renewed in memory from the stored refresh
token; Tokmon never rewrites `oauth_creds.json`. If that fails, run `gemini`
again. Since June 18, 2026 Google no longer serves personal, Google AI Pro, or
Ultra accounts through Gemini CLI sign-in; Tokmon reports this and points to
Antigravity. `GOOGLE_CLOUD_PROJECT` (or `GOOGLE_CLOUD_PROJECT_ID`) selects the
quota project, as in Gemini CLI. When `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true`
keeps the sign-in in the system keychain, quota is unavailable but local history
still works.

`GEMINI_CLI_HOME` replaces the home directory for Gemini credentials, settings,
and sessions: Tokmon appends `.gemini` to its value, just as Gemini CLI does.
It does not expand a literal `~` in this variable.

`PI_CODING_AGENT_DIR` replaces `~/.pi/agent`; sessions are read from its
`sessions` directory. `PI_CODING_AGENT_SESSION_DIR` selects the session directory
directly and takes precedence over the agent directory, then a `sessionDir` in
`<agent dir>/settings.json` (absolute or `~` paths only). The default `sessions`
directory is always read too, so moving it does not hide older history. Pi path
overrides support `~` expansion and file URLs.

`OPENCODE_DATA_DIR` (comma-separated) replaces opencode's data directory;
otherwise Tokmon uses `$XDG_DATA_HOME/opencode` when that variable is absolute,
then `~/.local/share/opencode`. `OPENCODE_DB` names a specific database file.

An explicitly configured account home takes precedence over these environment
variables. Gemini then uses `<home>/.gemini`, and pi uses
`<home>/.pi/agent/sessions`.

## Cost calculation

Where a tool records its own cost, Tokmon uses that value. Otherwise it applies
the published model price to input, output, cache-create, and cache-read tokens.
Cache reads use the discounted cache rate. Gemini promotional prices use each
entry's timestamp. Gemini applies published long-context rates per request,
including cached prompt tokens when checking the 200,000-token threshold. Grok
bills a whole request at the long-context rate once its prompt reaches 200,000
tokens; its logs record whole turns, so Tokmon applies that tier when the turn's
average prompt per model call reaches the threshold.

These totals are API-equivalent estimates. Subscription plans do not turn a
local estimate into an invoice.

## Automatic discovery

Tokmon checks standard provider homes and any additional homes it can safely
identify. Discovery can be disabled:

- globally;
- for one provider;
- for one detected account home.

Ignoring a detected account does not remove credentials or files. The account
stays restorable in settings. Manually configured accounts are independent from
automatic discovery.

Harness installation and account evidence are separate. Finding a Claude,
Codex, or other provider executable can suggest that harness during onboarding,
but it cannot create a runtime account. A full refresh rescans account homes
before fetching usage and quota data.

## Multiple accounts

Each manual account has a provider, name, home directory, and accent color.
Accounts can be enabled, disabled, renamed, and reordered without changing the
provider's own files.

The daemon resolves one canonical identity for each account and sends it to all
clients. Privacy mode replaces identifying text at presentation time; it does
not create a second account model.

## Proxy quota endpoints

A manual Claude or Codex account may replace its live provider quota request
with a compatible proxy endpoint. Claude endpoints must end at
`/api/oauth/usage`. Codex endpoints must end at
`/backend-api/wham/usage`. Tokmon parses the normal provider response shape, so
the dashboard and menu bar use the same quota metrics as a direct account.

Configure the API key by environment variable name. For example, use
`CLIPROXY_API_KEY` in the account editor and start Tokmon with that variable in
its environment. Tokmon never writes the variable's value to `config.json` or
sends it through its daemon protocol.

## CLIProxy subscription accounts

Choose **CLIProxy account** in the web account editor for Claude or Codex. Enter
one trusted server URL, the exact credential ID from CLIProxy, and a local API
key file. Each subscription gets a separate quota card with its session, weekly,
and model-specific windows and reset dates. The file must contain one key and
have private permissions, such as `chmod 600 ~/.config/tokmon/cliproxy.key`.

Tokmon reads `GET /v1/usage/limits`. Use a key bound to the accounts you want to
monitor. For monitoring without model access, restrict every binding to an
unregistered model name such as `tokmon-quota-only` and verify the key's model
catalog is empty. Tokmon displays account quota, rather than the key's allocated
share. The ordinary custom URL mode remains available for pooled key quotas.

The daemon shares one quota request across accounts on the same server and key
file for 60 seconds, and a failed request for 30. It uses CLIProxy's observation timestamps, omits expired
windows, and does not refresh upstream credentials or consume saved resets.
Remote accounts contain quota only. Traffic routed through CLIProxy still
writes this machine's session logs, so Tokmon also reads the logs in the home
directory the CLIProxy accounts name and shows their spend, tokens, burn rate
and history in the provider's totals. That source has no quota row of its own,
and removing the local account does not turn it off. CLIProxy picks which
subscription serves each request, so this spend is provider-wide rather than
split per subscription. When a local account already reads the same home, it
owns those logs and nothing is counted twice.

Private HTTPS servers and split DNS are supported for this explicitly configured
source. DNS results are pinned per request; redirects, link-local metadata
addresses, and URL credentials are rejected. The API key file's contents stay
in the daemon and never enter the browser, desktop renderer, or config RPC.
