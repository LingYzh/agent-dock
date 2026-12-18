# Changelog

## 1.3.1 — 2026-12-18

This is the first stable Windows download in the 1.3 series. Use v1.3.1 for the attachment features below. Windows tests now resolve the temporary directory to its canonical path before comparing workspaces, preserving the hard-link and junction checks.

## 1.3.0 — 2026-12-18 (Git tag only)

- Pick, paste or drop attachments in the composer. Preview images, audio, video, text and PDFs, reuse history in a draft, and save verified copies through the Windows save dialog.
- Choose a managed path or direct input per file when supported by the selected harness and provider. Automatic image delivery uses a 2 MiB per-image threshold and a 10 MiB estimated context budget. Manual overrides keep the warning visible.
- Show measured image traffic separately from the next-turn estimate. Antigravity and Claude Code measurement is opt-in. DSH uses its optional usage integration.
- Let parent agents upload chunks, reference workspace files and history, and download returned files. Collect native file blocks and explicit workspace declarations. Ordinary links stay in the conversation.
- Verify attachment integrity, handle retries and interruptions, and require confirmation before removing archived copies. Fix Windows volume checks and rollback for Unicode filenames.
- Follow the Windows user's manual proxy settings by default across the three harnesses. Local connections stay direct.

## 1.2.0 — 2026-12-13

- **Migration** — The MCP server is now `agent_dock`. Replace `mcp__agy_acp_probe__` with `mcp__agent_dock__` in saved tool calls. The panel resource URI and existing session storage remain compatible.
- Add optional isolated DeepSeek Harness (DSH) with native providers, work presets, Windows certificate trust and optional online model discovery and usage reporting.
- Group DSH models by provider and filter by name or ID. Check the live catalog before resuming and sending. Retired routes require explicit reselection without replaying prompts.
- Start with a draft and choose the harness before loading options. Support explicit working directories, separate Git worktrees and provider-confirmed configuration changes for the next turn. Parent-managed sessions are read-only in the panel.
- Open long conversations at the latest messages and prefetch earlier history on upward scroll. Add rename, pin, per-session drafts, full-history search and navigation, copy and Markdown export.
- Refresh the panel design, fix overlapping thought rows during virtual scrolling, and use one focus indicator for model search. Keep unavailable thought text separate from token counts.

## 1.1.0-beta.4 — 2026-11-17

- Switch long sessions without waiting for the previous session's UI request. Show a bounded recent-window cache immediately, then revalidate the latest state and approvals.
- Reset live views to the newest page when missed updates exceed one page, while keeping explicit backwards history and legacy forward pagination.
- Preserve tool labels and types when a long-running tool's initial event falls outside the latest page, without changing raw tool output or diagnostic references.
- Refresh the owned Git marketplace registration when updating between pinned release tags. Document visiting the desktop plugin list and reopening the panel after an update.

## 1.1.0-beta.3 — 2026-11-09

- Fix Windows desktop discovery of Agent Dock. Use portable Agent Plugins manifests so Codex expands the installed path before starting Node. The launcher does not need a working directory override.
- Document runtime preparation before opening the panel on a fresh installation, so npm downloads do not compete with the host's startup deadline.

## 1.1.0-beta.2 — 2026-11-09

- Archive inactive sessions locally even when the ACP provider times out or rejects its optional close request. A failed local write leaves the session unarchived.
- Open long conversations at the latest page. Earlier pages load on request and preserve the reading position; usage totals still reflect the full session.
- Keep archive-list and detail scrolling within the panel, remember list positions across filters, and wait for the MCP UI handshake before polling.
- Avoid rewriting intact history journals before the bridge can start serving requests.
- Stop the owned Windows ACP process tree on close. Release the shared bridge and its agents after the last MCP host disconnects, with a brief reconnect window.
- Share an ACP process per provider across Antigravity and Claude Code sessions, with independent permissions, cancellation, history, and archive. Claude's adapter continues to manage per-session CLI subprocesses.
- Load large tool output and original diagnostic events on demand in bounded pages. Report local archive persistence, ACP close and process cleanup separately.
- Virtualize the conversation timeline and keep the reading anchor when prepending older pages.
- Add opt-in Git worktrees for new sessions in the panel and root tool. Preserve the source checkout and retain worktree branches and files on archive.

## 1.1.0-beta.1 — 2026-11-06

First public Git marketplace beta, based on the locally verified 1.0.9 UI and ACP bridge.

- Portable `${PLUGIN_ROOT}` launcher, tagged Git marketplace source and MIT license.
- Per-user runtime/state/cache paths with custom drive support; no publisher home paths, account configuration or conversation data.
- Read-only environment report, optional AGY detection and actionable setup errors. Claude Code uses the installer's own standard configuration; CC Switch is optional.
- First-use dependency preparation with pinned public-registry lockfile, file checksums, installation lock and reusable runtime marker.
- Fresh-profile installation and synthetic permission/recovery/paged-history regressions, with Windows CI.
- Shared-session panel, model/effort selection, native permission UI, Markdown, compact tool groups, cache hit rate and archives.
- Incremental panel sync, hidden-page polling pause, routine recovery messages and prevention of thought expansion during historical paging.

Known limits: Windows only; shared working directory; no per-agent project selection; Agent login and model access are user-supplied; long-term renderer stability is still under beta observation.
