# Agent Dock 1.3.1 安装与升级

适用于 Windows 10/11、Node.js 22 及以上版本、npm、Git、Codex 桌面端和 CLI。独立 DSH 需要 Windows x64。首次安装需要访问 GitHub 和 npm 公共仓库。

## 使用发布包

在 [GitHub 发布页](https://github.com/LingYzh/agent-dock/releases/tag/v1.3.1) 下载 Windows ZIP 和 `SHA256SUMS.txt`。在下载目录用 PowerShell 核对校验和，解压后进入包含 `install.ps1` 的目录。

```powershell
$zip = 'agent-dock-1.3.1-windows.zip'
$expected = ((Get-Content -LiteralPath .\SHA256SUMS.txt -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw '校验和不匹配' }
Expand-Archive -LiteralPath $zip -DestinationPath .\dock-1.3.1
Set-Location .\dock-1.3.1\agent-dock-1.3.1
```

新装时可选用空间充足的盘符。以下命令把运行时、npm 缓存和默认会话目录放在指定位置。Codex 的插件缓存仍由客户端管理。

```powershell
$dockHome = 'D:\Tools\AgentDock'
.\install.ps1 -CheckOnly -HomeDirectory $dockHome
.\install.ps1 -HomeDirectory $dockHome
codex plugin list --marketplace agent-dock --json
```

安装脚本准备运行时，并将 Git 插件源固定到 `v1.3.1`。环境检查只检查路径和依赖。登录、可用模型与实际调用需要分别验证。

## 升级已有安装

1. 保存输入框中的草稿，等运行和审批结束。完整退出 Codex 后再升级，避免旧服务继续占用会话目录。
2. 通过 `codex plugin marketplace list --json` 确认原来源。检查 `%LOCALAPPDATA%\AgentDock\installation.json` 中的路径和原安装目录下的 `settings.json`。保留旧的 `-HomeDirectory` 和自定义 `-StateDirectory`。备份原状态目录，切勿删除会话日志。
3. Git 安装可执行上面的安装命令。**本地开发源**请保留原注册和工作区，在检出目标版本后按 [构建步骤](../AGENTS.md) 生成面板和运行清单，再执行 `.\install.ps1 -SkipPluginRegistration -HomeDirectory $dockHome`。直接修改缓存会在刷新时被覆盖。
4. 重新打开 Codex，进入插件列表，刷新 Agent Dock，再从聊天侧栏打开面板。面板内的刷新按钮用于读取会话数据。若工具名仍旧，完整退出并重新打开 Codex。

从 1.2.0 升级时，工具名前缀保持不变。重启后未发送的附件需要重新添加。已发送和已返回的附件副本保存在原状态目录的 `work\attachments` 下，备份和迁移时请一并保留。

### 从 beta.4 升级时迁移工具名

将脚本及提示词里的 `mcp__agy_acp_probe__` 替换为 `mcp__agent_dock__`。例如，使用 `mcp__agent_dock__agent_list` 查看会话，使用 `mcp__agent_dock__open_panel` 打开面板。方法名、面板资源地址及历史记录格式保持兼容。Antigravity 的 Harness ID 仍为 `agy`。

## 在另一台设备配置 DSH

按 [独立运行时安装步骤](../README.md#optional-dsh-installation) 在新设备的 `<home>\dsh` 下安装专用 Node 和 DSH，再参考 [原生 Provider 配置](../integrations/dsh/README.md) 设置 ACP。已有独立安装时先检查版本和配置，保留原 profile。

- Provider 配置位于 `<home>\dsh\data\profiles\acp\cordis.patch.yml`。按需启用在线目录和用量插件。每条线路使用独立 ID。
- 密钥在目标机的 `<home>\dsh\data\.env` 或 DSH 凭据库中填写。发布包不含账号、密钥、会话或已安装的 DSH。无需依赖 CC Switch。
- 新建时先选 Harness，再按 Provider 或模型名称搜索。确认模型后才调整推理强度。DSH 的工作目录、工作模式和启动权限在首次发送后固定。
- 旧线路失效时手动重选。选定新 Provider 后，下一条消息可能携带原有上下文。由 Codex 创建的只读会话通过主代理的 `agent_configure` 调整。归档记录无需重选。

## 验收

确认插件列表中 `agent-dock@agent-dock` 已启用，版本为 `1.3.1`。调用 `agent_list` 核对会话和归档数量，再打开面板检查历史、思考行和模型搜索。查看面板和模型目录不发送模型提示词。真实任务会使用目标端点的额度。
