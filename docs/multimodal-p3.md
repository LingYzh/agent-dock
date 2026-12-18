# Agent Dock 1.x 附件 P3：原生注入

2026-12-16，基于 1.2.0 开发版。插件附件按原计划分为六个阶段，独立桌面版 2.0 另计。

| 阶段 | 范围 |
| --- | --- |
| [P0](multimodal-p0.md) | 三个 Harness 的传输能力和 Codex 面板文件访问 |
| [P1](multimodal-p1.md) | 附件存储、路径引用、分块上传与能力协商 |
| [P2](multimodal-p2.md) | 选择、粘贴、拖放、预览与切换发送方式 |
| P3 | 图片、音频、视频、PDF、文本的原生注入 |
| [P4](multimodal-p4.md) | MCP 附件派发、Agent 返回文件、历史预览与下载 |
| [P5](multimodal-p5.md) | 大文件、权限、会话恢复、清理与跨版本回归 |

## 发送方式

选择 Harness 后，在附件下拉框中选择「直接注入」。只有图片会自动判断是否注入。PDF、文本、音视频默认「按需路径」。路径指向 Dock 管理的本机副本，后续读取受工具和权限限制。需要保密的文件请勿发送。

| 类型 | Antigravity | Claude Code | DSH | 直接注入格式 |
| --- | --- | --- | --- | --- |
| 图片 | 支持 | 支持 | 支持 | ACP `image`，要求声明图片能力 |
| 音频 | 支持 | 路径 | 路径 | ACP `audio`，要求声明音频能力 |
| 视频 | 支持 | 路径 | 路径 | AGY 嵌入资源，要求 `embeddedContext` |
| PDF | 支持 | 支持 | 路径 | 嵌入资源，要求 `embeddedContext`，保留原始字节 |
| UTF-8 文本 | 支持 | 支持 | 支持 | 单独的 ACP `text` 内容块 |

表格描述实测适配器的传输能力。模型、转发线路和服务端仍可能限制文件格式、大小、页数或上下文长度。收到发送回执只表示请求已发起。PDF 草稿显示文件信息，直接注入时发送原件。[P4](multimodal-p4.md) 增加了历史 PDF 的逐页预览。

- 常见文本包括 TXT、Markdown、CSV、JSON、YAML、日志和源码。支持的类型见 [attachment-policy.mjs](../plugin/attachment-policy.mjs)。历史预览最多显示前 64 KiB，直接注入会发送完整正文。解码剥离 UTF-8 BOM，保留换行。每份文件用附件 ID 和文件名标明边界。内容标记无法保证模型忽略恶意指令。
- 直接注入会核对原始大小和 SHA-256。无法严格解码的 UTF-8、空白文件、含二进制控制字符的文本或缺少文件头和结束标记的 PDF 会中止本轮。PDF 检查不验证完整结构或可解密性。面板保留草稿，可改用路径重试。
- 每轮最多 16 个附件，单文件最多 512 MiB，全部直接注入附件的原始字节合计最多 32 MiB。文档不占图片的单张 2 MiB 和累计 10 MiB 预算。文本和 PDF 仍会消耗模型上下文。
- 面板与 MCP 共用同一份判断。主代理读取 `attachmentContext.documents.text` 和 `.pdf`，选择 `mode: "inline"`。旧桥接服务缺少文档能力时，面板保留路径模式。桥接发送前重新检查，拒绝不支持的显式注入。
- Dock 的任务日志保留用户问题、附件元数据和发送决定。含直接注入文本的轮次会移除 ACP 回显的用户文本，避免合并或分段回显将附件正文写入日志。模型回复、工具输出、调用方日志及 Harness 自己的记录仍可能包含正文。

## 验证范围

| 检查 | 证据 |
| --- | --- |
| `npm test --prefix plugin` | 策略、大小边界、长文本、无效内容、路径重试、MCP 调用及日志回显处理 |
| `node tests/web-attachments.mjs` | 普通、`--restrict-media`、`--block-media` 三种 Web 环境。模拟三个 Harness，覆盖窄屏选项、发送、损坏 PDF 保留草稿和路径重试 |
| `node tests/documents-agy-live.mjs --live` | 需授权使用真实账户。AGY 1.5.31 在空工作目录中读出合成 PDF 和文本各自的校验码，无工具调用，图片计量为零 |
| `node tests/multimodal-claude.mjs` | 真实 Claude ACP 和 CLI，本机模拟 Messages 端点。收到原始 PDF 的 `document` 块和正文。无历史图时计量为零，有一张历史图时只发 PDF 或只发文本均统计到 9,920 字节。未验证 CC Switch 各远端线路的 PDF 解析 |
| `node tests/dsh-images-acp.mjs` | 真实 DSH ACP 与本机 Responses 端点。文本到达，历史图片计量保持一致。当前 DSH 声明不支持嵌入资源，单独实测 PDF 请求会被 ACP 拒绝 |
| 隔离安装 | 空配置安装检查通过。Codex app-server 发现插件并读取与构建产物逐字节相同的面板资源，模拟 ACP 验证 PDF 和文本派工。通过 `panel_upload` 和 `panel_action` 调用真实 AGY，两个校验码均正确，未使用工具，图片计量为零。未替换日常安装或操作日常侧栏 |
