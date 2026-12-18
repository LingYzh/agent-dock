# Agent Dock contributor instructions

## Agent Dock 2.0 handoff

- For 2.0 work, start with the [current handoff](docs/agent-dock-2.0-plan.md#接手进度), then read the [design decisions](docs/agent-dock-2.0-plan.md#设计动机与决策记录) and [migration boundaries](.Codex/memory/architecture.md#migration-boundaries). The plan defines the target. The 1.x implementation and test results describe the baseline.
- Include [attachment permissions](docs/agent-dock-2.0-plan.md#35-附件权限), [delivery](docs/agent-dock-2.0-plan.md#46-多模态收发), [image metering](docs/agent-dock-2.0-plan.md#47-图片计量), [migration](docs/agent-dock-2.0-plan.md#61-附件随会话迁移) and [T12–T14](docs/agent-dock-2.0-plan.md#多模态验收) in 2.0 handoffs. The 1.x attachment P0–P5 records are baseline evidence only. Track 2.0 progress in the plan.
- Check `git status --short --branch` and the latest commit against the handoff before continuing the requested phase. If the plan is missing, check the checkout and revision before inferring 2.0 requirements from the plugin.
- After each implementation batch, update the handoff in the plan with completed work, verification, unresolved issues and the next step. Keep one progress record. Record lasting architecture decisions in project memory.

## Existing plugin and shared project rules

- Windows only. The 1.x plugin requires Node >=22 and keeps its runtime source in plugin/. The Git marketplace at .agents/plugins/marketplace.json points to ./plugin.
- Build: npm ci --prefix plugin --ignore-scripts; npm run build --prefix plugin; node scripts/release.mjs. Commit panel.html and runtime-files.json together. CI verifies generated output matches source.
- Tests: npm test --prefix plugin. Clean setup: node plugin/verify-clean-install.mjs. No paid Agent prompts in default tests.
- After changing plugin manifests, also install from an isolated marketplace and verify `open_panel` and its UI resource with the desktop app-server. An MCP SDK test alone does not exercise Codex's manifest handling.
- Keep source/runtime paths portable. Never commit credentials, user settings, installed dependencies, state, transcripts, logs or local test evidence. .qa/ and plugin/work/ are ignored.
- bootstrap.mjs owns per-user dependency setup; environment.mjs resolves paths and reports capabilities without reading credentials. paths.mjs keeps shared state outside versioned/cache directories. Existing services are reused without replaying tasks.
- service.mjs owns ACP children and permission queues. Never silently auto-approve; preserve full offered tool details. Root tool callers cannot supply executable paths. User-local AGY configuration is allowed.
- Register the MCP server as agent_dock. Preserve resource URI ui://agy-acp-probe/panel-v2.html for compatibility. Product and public marketplace names are Agent Dock / agent-dock.
- Model and thought level must be confirmed by the provider. No invented model catalogs or thought text. Unknown token fields remain unknown.
- Only newly observed normal recovery events produce one dismissible message. Preserve critical recovery notices and raw diagnostic events. Incomplete historical pages cannot produce open streaming thoughts.
- Use four-space indentation and named business functions. Update .Codex/memory/ for nontrivial architecture or release changes with public-safe implementation notes only.
- Do not publish or upload without user authorization. Validate staged files before a release. Git commits use a summary, a blank line, file bullets and a Co-Authored-By line.
