# Agent Dock 跨设备配置交接

> 本文仅用于复现历史快照。新安装或升级请使用 [Windows 安装与迁移指南](windows-setup.md)。

本指南用于在 Windows x64 上安装开发快照 [5c36ae5](https://github.com/LingYzh/agent-dock/commit/5c36ae5c6db312ecc7201041c4683825302fdca1)。它与发布标签 `v1.1.0-beta.4` 显示相同的版本号，但标签指向较早的提交 `6a05ff5`。请按下文的提交号和运行时哈希验收。

## 交给目标设备上的 Agent

请按这份交接复现 Agent Dock 的开发快照。先检查已有安装、磁盘空间、登录状态和活动会话。把项目、Agent Dock 运行目录、独立 DSH 和 npm 缓存放到目标设备有空间的非系统盘。切勿覆盖设备已有的 DSH、凭据、会话或其他插件源。缺少本机授权时列出所缺项。无需把真实密钥发给 Agent。

## 1. 安装指定提交

准备 Git、Codex 桌面端和 CLI、Node.js 22 或更新版及 npm。下列示例用于全新安装，请按设备更换盘符。已有检出时可从该提交新建独立 worktree，保留未提交工作。**本地 marketplace 的来源目录需长期保留。** 本指南在快照之后加入仓库，切换到指定提交前请保留[在线版](https://github.com/LingYzh/agent-dock/blob/main/docs/agent-dock-setup-5c36ae5.md)或另存一份。

```powershell
$repo = 'D:\Projects\agent-dock'
$dock = 'D:\Tools\AgentDock'
$revision = '5c36ae5c6db312ecc7201041c4683825302fdca1'
git clone https://github.com/LingYzh/agent-dock.git $repo
if ($LASTEXITCODE) { throw 'Clone failed' }
git -C $repo switch --detach $revision
if ((git -C $repo rev-parse HEAD) -ne $revision) { throw 'Unexpected source revision' }
codex plugin marketplace list --json
```

若存在同名源，先检查 URL 或本地路径和当前状态，避免误删或替换其他源。已有会话时先保留状态并等运行中的任务结束。下面按没有同名注册的环境编写。

```powershell
$env:TEMP = (New-Item -ItemType Directory -Path "$dock\tmp" -Force).FullName
$env:TMP = $env:TEMP
$env:npm_config_cache = Join-Path $dock 'npm-cache'
& "$repo\install.ps1" -HomeDirectory $dock -SkipPluginRegistration
if ($LASTEXITCODE) { throw 'Runtime preparation failed' }
codex plugin marketplace add $repo --json
if ($LASTEXITCODE) { throw 'Marketplace registration failed' }
codex plugin add agent-dock@agent-dock --json
if ($LASTEXITCODE) { throw 'Plugin installation failed' }
codex plugin list --marketplace agent-dock --json
```

保留 `-SkipPluginRegistration`。本提交的安装脚本默认按版本标签注册，直接执行会回到旧版。Codex 自己的插件缓存和定位文件仍由宿主管理。核对实际安装路径里的 `runtime-files.json` 与源码同名文件哈希，应一致，SHA-256 前 16 位为 `0a3a7dfb39c7710a`。本提交已包含编译好的面板。

## 2. 安装独立 DSH

在同一个 PowerShell 窗口继续操作。如果另开窗口，先按上文实际路径重新设置 `$dock` 和 `$repo`。以下步骤只针对新目录。原有安装需先核对版本，合并配置。DSH 使用私有 Node 24.21.0。若 npm 严格检查 Node 版本，可在本安装步骤临时使用满足 DSH 要求的 Node 24.9.0 或更新版本。

```powershell
$dsh = Join-Path $dock 'dsh'
New-Item -ItemType Directory -Path $dsh -ErrorAction Stop | Out-Null
Push-Location -LiteralPath $dsh
try {
    $env:TEMP = (New-Item -ItemType Directory -Path ./tmp -Force).FullName
    $env:TMP = $env:TEMP
    $env:npm_config_cache = Join-Path $dsh 'npm-cache'
    npm init -y
    if ($LASTEXITCODE) { throw 'npm init failed' }
    npm install --ignore-scripts --save-exact --no-audit --no-fund node-win-x64@24.21.0 @deepseek-ai/dsh@0.2.2-rc.5 @earendil-works/pi-ai@1.10.0
    if ($LASTEXITCODE) { throw 'DSH installation failed' }
} finally {
    Pop-Location
}
$acp = Join-Path $dsh 'data\profiles\acp'
New-Item -ItemType Directory -Path $acp -Force | Out-Null
Copy-Item -LiteralPath "$repo\integrations\dsh\live-pi-ai.mjs" -Destination "$acp\live-pi-ai.mjs"
Copy-Item -LiteralPath "$repo\plugin\dsh-usage.mjs" -Destination "$acp\dock-usage.mjs"
```

## 3. 配置原生 ACP profile

下方模板以本地 CC Switch 的 Responses 路由为例。先核对目标机的代理、端口和模型前缀。若有同样的免密回环代理，在 `$dsh\data\.env` 加入一行 `DOCK_LOCAL_PROXY=local-proxy`，这是占位值。代理自身的上游凭据和登录状态需要在目标机单独配置。只有确认代理端口和路由归属后再发请求。

将下方内容以 UTF-8 写入 `$acp\cordis.patch.yml`，已有配置请合并。若不用 CCS，可改用自己的 DSH 原生路由，同时修改 `providers`、`onlineModels` 和 `acp.config`。删除不使用的在线路由，避免后台查询。密钥放在设备本地的 DSH 凭据库或 `.env`。详见 [DSH 原生配置与插件](../integrations/dsh/README.md)。

```yaml
# Agent Dock 独立 DSH — 仅供此 ACP profile 使用。
# 编辑 providers 并将下方 acp.provider / model 指向对应的路由与模型。
# 凭据使用 apiKeyEnv 引用，放入 DSH_HOME 下的 .env 或 DSH 凭据库。
# 只有 onlineModels 中的路由会在新建或恢复时请求兼容的 /models。
- id: session-telemetry-otel
  disabled: true

# 使用带在线目录的 Pi AI 入口。它会加载原生 Pi AI，无需再注册第二份。
- id: llm-pi-ai
  disabled: true

- insert:
    - id: dock-usage
      name: ./dock-usage.mjs

    - id: llm-live
      name: ./live-pi-ai.mjs
      config:
        providers:
            # 保留旧会话的路由 ID。接入新端点时建议新建一个不同的 ID。
            openai:
                displayName: CC Switch
                api: openai-responses
                baseURL: http://127.0.0.1:15721/v1
                apiKeyEnv: DOCK_LOCAL_PROXY
                cacheRetention: short
                transport: sse
                retryPolicy:
                    mode: normal
                    maxRetries: 1

            # 新增直连示意。启用时填入实际地址、凭据引用和模型。
            # direct:
            #     displayName: 直连
            #     api: openai-responses
            #     baseURL: https://api.openai.com/v1
            #     apiKeyEnv: DIRECT_API_KEY
            #     models:
            #         - id: <模型 ID>

        onlineModels:
            openai:
                prefix: ccs-openai/
                excludePrefixes: [ccs-openai/gpt-image-]
                useFirstIfMissing: true
            # 如果 direct 使用在线发现，去掉该路由的 models，再启用下一行。
            # direct: {}

- id: acp
  inject: [acpAppStartup, livePiAiReady]
  config:
    provider: openai
    model: ccs-openai/gpt-6-luna
```

## 4. 其余 Harness 和验收

- Antigravity 在目标设备安装并登录，确认可以执行 `agy acp`。Claude Code 使用该设备的认证或代理配置。
- 可在 `$dock\settings.json` 中设置 `"claudePermissionMode": "bypassPermissions"`。这会允许 Claude Code 无需逐次审批执行命令和修改文件。仅当用户明确授权在目标机启用时才合并该项，保留原有目录设置。
- 完成安装后刷新插件入口。若仍有旧桥接进程或客户端缓存，等活动任务结束后再完整退出并重新打开 Codex。
- 核对服务实际运行的目录后缀为 `0a3a7dfb39c7710a`。用 `open_panel` 验证面板。打开新建会话时 Agent 应为空，选中 DSH 后再加载在线模型与对应推理强度。实际可用模型随目标机账号变化。
- 先只做会话准备、切换模型、关闭准备会话。实际付费请求需有目标机用户授权。验收时区分安装成功、面板可见、模型可选和真实请求成功。
- 本交接不复制会话历史、密钥、登录态、代理数据库或浏览器偏好。
