# Agent Dock

Manage Antigravity, Claude Code and DeepSeek Harness as local ACP subagents from Codex desktop, with a shared conversation panel.

**Windows · `1.3.0` · MIT**

[安装、升级与跨设备配置（中文）](docs/windows-setup.md) · [What's new](CHANGELOG.md) · [DSH provider setup](integrations/dsh/README.md)

Agent Dock provides root tools to create, configure, prompt, inspect, cancel and close agents. Its panel displays conversations, received thought text, grouped tool calls, permission requests, usage and archives. Chats using the same installation share the same agents. Sessions survive bridge restarts when their provider supports recovery; interrupted tasks and approvals are never automatically replayed.

This is a community Git marketplace plugin, not an official OpenAI directory listing. It does not include an Agent subscription, API credits, provider credentials or conversations.

## Requirements

- Windows 10/11, Node.js **22 or newer**, including npm.
- A Codex desktop version that supports local plugins, portable Agent Plugins manifests, and MCP Apps. Install Codex CLI and Git for the commands below.
- Network access to GitHub and `registry.npmjs.org` for first installation.
- At least one configured Agent when you want to send tasks:
    - **Antigravity**: install its native `agy.exe`, verify `agy acp` is available, and sign in through that CLI. Agent Dock checks `AGY_BIN`, `PATH`, `%LOCALAPPDATA%\agy\bin\agy.exe`, then `%USERPROFILE%\.agy\bin\agy.exe`.
    - **Claude Code**: authenticate with your own Claude Code login or standard provider configuration. The pinned `@agentclientprotocol/claude-agent-acp` adapter is installed automatically. CC Switch is optional; Agent Dock neither installs it nor copies anyone's configuration.
    - **DeepSeek Harness (DSH)** supports an optional, separate Windows x64 installation with its own native providers and plugins. See the setup below.

The panel can open before sign-in. Each provider is independent. Creating a session confirms its available options. A successful request verifies access to the selected model.

## Install from the Git marketplace

In PowerShell:

```powershell
codex plugin marketplace add https://github.com/LingYzh/agent-dock.git --ref v1.3.0
codex plugin add agent-dock@agent-dock
```

Before opening the panel for the first time, run `./install.ps1 -SkipPluginRegistration` from the corresponding release to prepare the pinned runtime dependencies. A fresh dependency install can exceed the desktop's MCP startup deadline. Then refresh the desktop's plugin connection (or restart the desktop); later launches reuse the prepared runtime.

After installing or upgrading through the CLI, open the desktop's plugin list once before checking **More tools**. In the Windows desktop build verified here, visiting that list refreshed the installed-plugin inventory and made Agent Dock appear without another restart. If the entry is still missing, refresh the plugin connection or fully quit and reopen the desktop.

In the current chat, open the right content panel's **+ → More tools → Agent Dock**. Clicking the plugin's management card opens plugin details instead of the agent panel. You can also mention Agent Dock in the chat and ask it to open the panel or create an agent.

### Upgrading to 1.3.0

Finish active turns and save unsent drafts before reloading. For a Git marketplace install, run the new ZIP's installer with the same home and state directories. A local checkout can keep its local marketplace and use `-SkipPluginRegistration` after rebuilding. Avoid installing both sources.

From 1.2.0, keep the same MCP server key and state directory. Fully quit and reopen Codex so the new bridge and panel load together. Re-add any unsent draft files after restarting.

From beta.4, update saved tool references from `agy_acp_probe` to `agent_dock`, for example `mcp__agent_dock__agent_list`. Method names, the panel resource URI and stored sessions remain compatible.

## Check the environment / choose another drive

Download and extract the [GitHub release](https://github.com/LingYzh/agent-dock/releases/tag/v1.3.0), or clone this repository at that tag. Run inside the extracted/cloned directory:

```powershell
# Read-only environment report; no Agent prompts or authentication checks.
./install.ps1 -CheckOnly

# Prepare dependencies and register the tagged Git source.
./install.ps1

# Optional: choose a drive and an AGY executable installed elsewhere.
./install.ps1 -HomeDirectory 'D:\Tools\AgentDock' -AgyBin 'D:\Apps\agy\agy.exe'

# Prepare runtime only, without changing Codex plugin registration.
./install.ps1 -SkipPluginRegistration
```

If PowerShell refuses downloaded scripts, inspect the downloaded files and run `Unblock-File -LiteralPath ./install.ps1` for this file only. The installer never changes machine execution policy and does not need administrator access.

Default home: `%LOCALAPPDATA%\AgentDock`. No `C:\Users\...` account name or fixed data drive is embedded in the plugin. `-HomeDirectory` keeps runtime, npm cache and default state together on a chosen drive. A tiny `%LOCALAPPDATA%\AgentDock\installation.json` path pointer allows the desktop to find that location; it contains no credentials. `-StateDirectory` can place sessions separately.

Advanced precedence:

| Setting | Resolution, highest priority first |
| --- | --- |
| Home | Installer `-HomeDirectory` → `AGENT_DOCK_HOME` → user path pointer → default user-local directory |
| State | Installer `-StateDirectory` → `AGENT_DOCK_STATE_DIR` → home's `settings.json` → `<home>\state` |
| AGY | Installer `-AgyBin` → `AGY_BIN` → home's `settings.json` → executable discovery |

Environment variables must be visible to the desktop process; restart the desktop after changing them. No credentials belong in these settings files. Standard `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `CLAUDE_CONFIG_DIR` are passed to Claude when present; their values are never printed by the environment check.

### Windows system proxy

Antigravity, DSH and Claude Code use the current Windows user's manual HTTP/HTTPS proxy by default. It takes precedence over shell proxy variables. Turning the manual proxy off selects direct connections. The bridge passes bypass hosts through `NO_PROXY` and keeps loopback traffic, including local CC Switch and image meters, direct. It does not change Windows settings.

The bridge checks for changes when opening an ACP client and forwarding a remote metered request. Existing CLI processes keep their launch environment. If a running session still uses a previous route, save your work and restart Codex when the bridge is idle. PAC/WPAD, SOCKS-only configurations and Windows-specific exceptions such as `<local>` are not translated. If the settings cannot be read, the bridge retains its previous environment.

## Optional DSH installation

Use the Agent Dock home selected above. In a fresh `<home>\dsh` directory on the target drive, run the following commands in a separate PowerShell session. They install a private Node binary and leave global Node and existing DSH profiles alone.

```powershell
$env:TEMP = (New-Item -ItemType Directory -Path ./tmp -Force).FullName
$env:TMP = $env:TEMP
$env:npm_config_cache = Join-Path $PWD 'npm-cache'
npm init -y
npm install --ignore-scripts --save-exact --no-audit --no-fund node-win-x64@24.21.0 @deepseek-ai/dsh@0.2.2-rc.5 @earendil-works/pi-ai@1.10.0
```

Configure the private DSH ACP profile in `<home>\dsh\data\profiles\acp\cordis.patch.yml`. DSH reads credential references from its own `<home>\dsh\data\.env` or credential store. Use the [profile examples and migration notes](integrations/dsh/README.md) to choose providers, plugins and default model. Agent Dock starts the private CLI with `acp` and supplies an isolated home, cache and temporary directory. It no longer reads `responses.json` or generates provider overlays. Installations using the old file need a native profile before resuming those sessions.

Agent Dock sets `NODE_USE_SYSTEM_CA=1` for the private DSH process. Node.js checks TLS certificates against both its bundled roots and the Windows certificate store. This supports HTTPS inspection when Windows trusts the inspecting proxy's root certificate. The setting is scoped to DSH and its child processes.

After installing the runtime, restart the idle bridge and reopen the panel. Select **DeepSeek Harness** or use `agent_spawn` with `provider: "dsh"`. The picker groups models by provider. Search by provider, model name or ID. The `modelProvider` ID in the live model choices identifies the route. Supply that ID with `model`, or use the complete selector returned in `configOptions`. A bare model ID must identify exactly one route. DSH controls tool permissions.

Opening or refreshing an idle DSH conversation checks the current catalog. The bridge also checks before recovery, configuration and follow-up prompts. When a route disappears or a connected host's profile changes, select a model explicitly to resume the same conversation. The panel retains the draft and history. Selecting a new provider allows subsequent prompts to include the existing conversation context. Archived sessions are left untouched.

The optional DSH plugins provide online discovery for selected OpenAI-compatible endpoints and per-request usage reporting. Stock Pi AI can use explicit model lists or bundled catalogs. Cache hit rates use total cached reads divided by total input. Unknown counters stay unknown.

### Configuring sessions from the parent agent

Pass these arguments to `agent_spawn`. Omitted options retain the existing installation and provider defaults.

| Argument | Values | Can change after creation |
| --- | --- | --- |
| `provider` | Harness ID `agy`, `claude` or `dsh` | No |
| `cwd` or `worktreeRepo` | Existing absolute local directory or source repository for a new worktree. Supply only one. | No |
| `model`, `modelProvider` | Exact model selector or ID. Only DSH accepts a separate route ID. | Yes |
| `thoughtLevel` | Value advertised for the selected model. DSH can offer `""` to restore its default. | Yes |
| `permissionMode` for AGY | `default`, `plan`, `accept-edits` | Yes, when offered |
| `permissionMode` for Claude Code | `default`, `plan`, `acceptEdits`, `auto`, `bypassPermissions` | Yes, when offered |
| `permissionMode` for DSH | `read-only`, `workspace-write`, `danger-full-access` | No |
| `workMode` for DSH | `standard`, `minimal`, `ptc` or `cordis` for DSH development | No |
| `prompt` and `attachments` | Either starts the first turn immediately. Omit both to configure an idle session. | Use `agent_send` for later turns |

Pass the parent chat's working directory explicitly as `cwd` to work on its files. If both directory arguments are omitted, the shared fixture directory remains the default. DSH with no `workMode` uses the installed ACP tool set. Explicit work modes load the corresponding native preset from the installed DSH distribution without starting a web server. The bridge requires DSH to confirm the requested launch settings on creation and recovery. **DSH danger-full-access allows commands and writes without normal approvals.** Use elevated modes only with explicit authorization.

Use `agent_configure` with the session `id` to update mutable settings. During a turn or approval wait, updates accumulate in `pendingConfiguration`. The current request keeps its original settings. The next `agent_send` checks the pending model, effort and permission mode with ACP before sending the message. A failure prevents sending. Read `agent_get` for confirmed values, then correct the settings or use `clearPending: true` to discard pending changes. This does not undo settings already confirmed by the provider.

When DSH reports `recovery.phase = "needs_model"`, stale pending settings are cleared. Select an available model with `agent_configure`, check the new reasoning levels, then send explicitly. For sessions managed by the parent, make this selection from the parent.

## Use

### Attachments for parent agents

Use `agent_spawn` or `agent_send` with `attachments` to send authorized files. Use a relative path inside the target session directory, a completed `agent_upload` ID, or an earlier attachment reference. Check `attachmentContext` for provider capabilities. The receipt includes `promptSeq`, the actual delivery mode and any warnings. See [P4 dispatch examples, access boundaries and verification](docs/multimodal-p4.md).

For a generated file, ask the agent to write a line such as `[[dock-file:reports/result.pdf]]` outside code fences. The file must be inside that session's workspace. The bridge also collects native ACP payloads. Find `bridge/attachments` in `agent_get` or `agent_wait`, reuse the event reference or call `agent_download` for verified assembly in chunks.

### Attachments in the panel

Use the paperclip, paste files or drop them onto the panel. The panel transfers a local copy to Agent Dock before you send. Remove a file with **×** to cancel or discard the upload. Drafts are local to the open panel. An older running bridge needs an idle restart before uploads become available.

- Draft images appear above the message in a horizontally scrolling strip. Click a thumbnail for the full preview, use the selector below it to change delivery, or click × to remove it. Warnings stay visible below the strip. Expand the image budget under the message for the last measurement and delivery details.
- Click a sent or returned filename to preview images, audio, video, plain text or PDF pages. History previews are limited to 8 MiB. Text previews show the first 64 KiB. **另存为…** opens the Windows save dialog and checks the complete copy. Choose a new local filename. Existing files are preserved.
- Open **附件库** in the header to check usage and add a copy from another conversation to your current draft. Images return to automatic mode and other files return to path mode.
- **清理** appears only for archived copies. Confirming removes the selected local copy. The message, original workspace file and other copies remain. The removed copy's preview and path stop working.
- If the host blocks local media URLs, audio and video up to 8 MiB can use a local player with play, pause and seek controls. Codec support depends on the host. Previewing an attachment does not send it to a model.
- **会话操作 → 用量 → 图片传输** shows processed inline bytes per measured primary request in the latest turn. The draft shows the last observation separately from its estimate. DSH uses its optional usage integration. Antigravity and Claude Code use separate opt-in loopback relays, disabled by default. Each relay handles request bodies and authentication headers in memory. See [configuration, measurement limits and tests](docs/multimodal-p2.md).
- **按需路径** sends the path of the local copy. Reading it depends on the Harness and its permissions. A later tool call can send file contents to the provider.
- **直接注入** sends complete content in the prompt. Only images can be sent automatically. Antigravity, Claude Code and DSH accept UTF-8 text. Antigravity and Claude Code can forward PDF originals when the adapter advertises embedded resources. DSH offers PDF by path. Video injection targets Antigravity only. Check [P3 formats, limits and tests](docs/multimodal-p3.md) and the selected endpoint's capabilities.
- **自动** estimates this turn's image bytes using original file sizes. An image over 2 MiB, a projected total over 10 MiB or an unknown historical image payload defaults to a path. The panel reserves space for all explicit inline images before applying the remaining budget to automatic images in selection order. A completed request cannot guarantee which images the next request will contain.
- The current implementation accepts up to 16 files per turn, 512 MiB per file, and 32 MiB of inline attachment data per turn. Sent copies remain in `<state>\work\attachments` after archive. Unsent copies expire after 24 hours of inactivity at the next hourly cleanup or on bridge restart. After a restart, remove and re-add draft files. An interrupted approval cannot authorize a new turn. See [upload policy](docs/multimodal-p1.md) and [recovery and compatibility checks](docs/multimodal-p5.md).

### Conversations

- Press **+** to start a temporary draft. Choose a Harness, model and reasoning level in the composer. Looking up options can open a short-lived ACP session without sending a prompt. The conversation appears in the list when you send your first message. Press Enter to send or Shift+Enter for a new line.
- After the first send, the Harness and working directory stay fixed. For DSH, choose the sandbox permission and any installed work preset before sending. Model, reasoning level and supported Claude Code or Antigravity permission changes during a turn apply to the next message. Each reply shows the settings recorded at send time.
- Sessions created by the Codex parent agent are read-only in the panel. You can inspect their settings, usage, messages, tool results and approval details. Send messages and make changes through the parent agent. Older sessions without a recorded creation source retain their previous controls.
- Search in the sidebar filters names. Open **…** next to the session title to search the full conversation, inspect usage or diagnostics, or export Markdown. On narrow panels, open the session drawer from the top bar.
- For manual sessions, use the pencil to rename or **…** to pin or archive. Names and pins persist locally. Existing archives and preparation records remain available.
- Each session keeps its own unsent draft in the open panel. Closing or reloading the panel discards drafts. A successful send clears only its original draft. Copy controls offer manual selection when the host denies clipboard access.
- **导出 Markdown** writes a new file under `<state>\work\exports` and shows the path. It includes conversation text, returned thoughts, tool output and errors through the start of the export. Tool output can contain private information. Review it before sharing. Raw approval payloads, credentials from configuration, and protocol envelopes are excluded.
- Root can use `agent_spawn` with `provider`, `model` and `thoughtLevel`, then `agent_send` / `agent_get` / `agent_wait`. Unsupported model or effort values fail explicitly.
- The picker reads the current ACP model list before showing reasoning levels. Selecting a model refreshes the levels from the provider. When an account default is absent from a nonempty list, select a listed model before continuing. DSH plugins control discovery and defaults. Explicit requests must match the advertised catalog.
- The bridge surfaces ACP permission requests with the exact offered choices. The provider decides which operations need approval. Agent Dock never chooses a response for you.
- For Claude Code, use the permission control next to the working directory or pass `permissionMode` to `agent_spawn` or `agent_configure`. The available choices come from the provider. They can include `plan` for planning first, `default` for manual review, `auto` for Claude Code review, `acceptEdits` for automatic file edits and `bypassPermissions` to skip normal tool approvals.
- **Bypass can modify files and execute commands without asking.** A Git worktree separates checkouts but does not limit access to the rest of the computer. The bridge does not override provider restrictions or automatically answer any remaining requests.
- To make Bypass the default for new CC sessions on one installation, set `"claudePermissionMode": "bypassPermissions"` in the Agent Dock home directory's `settings.json` and restart the bridge when idle. Set it to `"default"` for manual review or remove the key to inherit Claude Code's own settings. Explicit session choices take precedence. Recovery restores the saved mode. The requested mode must be available and confirmed by ACP before a prompt can run.
- The usage view separates the most recent turn from the session total. Cache hit rate is the fraction of input tokens read from cache, including uncached input and cache writes in the denominator. The session ratio includes initial requests and weights by input size. One turn can contain several provider requests.
- The toolbar measures time to the first visible answer and output tokens per second over the entire turn, including tool waits. Click the context ring for capacity and cache details. Missing counters appear as dashes.
- For a manual session, the panel uses the directory supplied by `open_panel({ cwd })` or the host chat, then a single local MCP root if available. Otherwise it uses the shared `<state>\work\fixture`. Check the folder control before sending to override or restore the directory for this draft.
- Current and archived lists are separate. Closed sessions remain readable. Ordinary recovery notifications disappear after four seconds; significant interrupted/recreated notices remain in history. Diagnostics retain original events.
- Usage comes from the Agent, not a subscription-billing API. Unknown fields stay unknown. Cache hit rate excludes output. Thought text is displayed only when the Agent actually sends it.

## Upgrade, migration and uninstall

This installation is pinned to the release tag. To upgrade, extract the newer release and run its `./install.ps1`. The installer checks that the target tag exists and re-registers the existing `agent-dock` source only when it is the official project Git URL. A different source with the same marketplace name requires explicit resolution; it is not removed automatically. New runtime versions use separate folders; state stays outside them.

For a manual tag change, first remove the **marketplace registration**, then add the new tag and run `codex plugin add agent-dock@agent-dock` again. Removing a marketplace registration is separate from deleting session data. A `main` source can track repository changes with `codex plugin marketplace upgrade agent-dock`; use tagged releases for reproducibility.

After updating, visit the desktop plugin list once and reopen Agent Dock from **More tools**. If an already open panel still shows the old interface, fully quit and reopen the desktop. Finish active Agent turns before restarting a bridge; do not delete the shared state directory.

If you previously installed a development package named `agent-dock@agent-dock-local`, disable that old plugin before enabling this public source, to avoid duplicate tool registrations. To retain its existing sessions, pass its existing state directory explicitly via `-StateDirectory`. Do not run two bridge services against the same state directory. Finish or cancel active work before switching installations. The installer does not automatically stop services or modify the old package.

Remove the public plugin with:

```powershell
codex plugin remove agent-dock@agent-dock
codex plugin marketplace remove agent-dock
```

Uninstalling the plugin does not delete runtime or conversations. Stop using the plugin and close the desktop before manually removing its data directory. Keep the `state` folder to preserve conversations, and commit or move any changes in `state/work/worktrees` before removing it.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| `node` is not found | Install Node.js 22+ with npm and restart the desktop so its PATH updates. |
| npm is missing | Use a Node distribution that includes npm; run `install.ps1 -CheckOnly`. |
| First startup fails or times out | Run `install.ps1 -SkipPluginRegistration`; check network/proxy access to the public npm registry. Failed preparations do not get a ready marker and can be retried. |
| Antigravity CLI not found | Set `AGY_BIN` to an existing native `agy.exe`, or rerun installer with `-AgyBin`; Claude remains independently available. |
| Agent authentication / provider error | Authenticate that Agent separately or fix your own provider configuration. No publisher account is bundled. |
| Model / effort rejected | Check the live choices in the composer. Existing sessions can have older catalogs. |
| Panel shows an old UI | Refresh the plugin connection and open a fresh Agent Dock panel; a loaded HTML document may be cached by the host. |
| A local file link does not open | The host controls local-file links. The panel retains the destination for copying when needed. |
| Recovery fails | History remains readable with an error; the bridge will not automatically replay a task or replace a history-bearing session. |

## History, archives and workspace isolation

Opening a conversation shows its latest page. Scroll up to read history. Within about 1.5 screens of the top the panel requests the previous page, keeping your current message in place. **加载更早的记录** is also available for short pages and retries. While you read, live updates and permission controls continue to sync. Scroll back to the bottom or select **回到最新** to follow the latest output. The diagnostics view shows how many events are loaded. Usage totals still cover the full conversation. Archiving an inactive session saves the local history before attempting provider cleanup.

History reading keeps up to 800 adjacent events in the panel and prefetches in either direction as you approach a page edge. This limit does not delete events. During live following the panel rolls a window larger than 400 events back to the most recent page. The dark panel uses a gray selection with an orange edge, layered type and Lucide icons. OS reduced-motion settings disable transitions.

`agent_list` returns session summaries by default. Use `detailed: true` for full metadata, or `agent_get` for the current approvals and configuration of one agent. For `agent_get` and `agent_wait`, pass `limit` (1–500) and continue from the returned `cursor` while `hasMore` is true. Omitting the limit retains the unbounded event response.

The timeline mounts only rows around the viewport. Large tool output travels as a preview during normal sync; expand it to fetch the original one page at a time. Diagnostics can read individual original events without fetching the entire transcript. Archived sessions show the local save, ACP close result (including timeout or already closed), and process cleanup separately.

To use a worktree, open the folder control before sending, check **使用独立 Git worktree** and enter an absolute local repository path. Root can opt in with `agent_spawn({ worktreeRepo: "...", ... })`. Git creates an `agent-dock/<session-id>` branch and a checkout under `<state>\work\worktrees` from the source repository's committed HEAD. Uncommitted source edits are excluded. The new checkout has the same filesystem permissions. Archive retains the directory and branch so changes remain available.

On Windows, process cleanup targets the running ACP tree launched by the bridge. The managed bridge stays available while any MCP host is attached and stops about five seconds after the last connection ends. It saves session records for recovery; interrupted work is not replayed.

Each bridge shares an Antigravity ACP process and a Claude Code ACP adapter. DSH sessions share a process only when their profile, working directory, launch permission and work mode match. Claude's SDK still manages its own CLI subprocess for each session. Each session keeps its own model, reasoning level, events, approvals, and cancellation. Archiving the last session in a pool releases its shared process. If that process fails, its affected sessions show a disconnect error and keep their saved histories. To restore dedicated ACP processes for troubleshooting, set `AGENT_DOCK_AGY_ISOLATED=1` or `AGENT_DOCK_CLAUDE_ISOLATED=1` in the desktop environment before starting a fresh bridge.

Streaming text and tool updates are flushed together within a nominal 12 ms or at the batch size threshold. A crash can lose unflushed updates. Control events drain the batch before proceeding. Closed journals use a disposable local index for startup. First access to an uncached session reads its full journal. Extra bridge diagnostics are off by default. Set `AGENT_DOCK_DIAGNOSTICS=1` before starting the bridge to enable size-rotated metadata logs.

History paging, search, session management and export require the updated bridge. If the old bridge is still running after an upgrade, finish active turns and restart that bridge before reopening the panel. The launcher deliberately reuses a running bridge for the same state directory.

Open **显示设置** in the panel header to adjust frosted surfaces, contrast and motion. The panel respects system accessibility preferences. These three display preferences stay in browser storage where available, or in memory for the current view. At widths of 680 px or less, open **会话列表** in the header to switch sessions or browse archives.

## Development and validation

```powershell
npm ci --prefix plugin --ignore-scripts --registry=https://registry.npmjs.org
npm test --prefix plugin
npm run build --prefix plugin
node scripts/release.mjs
node plugin/verify-clean-install.mjs
```

Build from the full checkout. The panel and [design handbook](docs/division-ui/README.md) share a stylesheet and four Chakra Petch Latin weights under the [SIL Open Font License](docs/division-ui/fonts/LICENSE). The build embeds them in the panel. Run `node docs/division-ui/build.mjs` to generate the separate interactive handbook.

Commit the built `plugin/panel.html` and `plugin/runtime-files.json` together with source changes. The first-use launcher needs these generated files; it does not compile frontend source on the user's computer. Runtime installation ignores npm lifecycle scripts. Node and pinned dependencies are required; this is not an offline standalone executable.

Tests use synthetic ACP peers and an empty profile. They do not send paid model prompts. A successful clean install verifies the launcher, registry, MCP tools/resource, error messages and isolated paths; it does not prove that every user's Agent login, subscription model catalog or desktop version will work. This release supports Windows only.

## License

MIT, © 2026 LingYzh. Dependencies retain their own licenses. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
