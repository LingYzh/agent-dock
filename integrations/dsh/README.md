# 独立 DSH 的 Provider 与插件

Agent Dock 使用独立安装的 `dsh acp`。模型、推理选项、协议和凭据都由这个 DSH 实例管理。以下路径相对于 [独立安装目录](../../README.md#optional-dsh-installation) `<home>\dsh`，适用于 DSH 0.2.2-rc.5。

| 文件 | 用途 |
| --- | --- |
| `data\profiles\acp\cordis.patch.yml` | ACP 专用插件、Provider 和默认模型。Web 与桌面端的 profile 另存 |
| `data\.env` | 按行写入 `变量名=实际密钥`。也可使用 DSH 凭据库 |
| `node_modules\@deepseek-ai\dsh-llm-pi-ai\README.zh.md` | 已安装版本的 Pi AI 协议、内置路由、模型和认证参数 |

## 为新会话选择直连线路

如果现有配置启用了 `llm-live`，在它的 `config.providers` 下添加一个唯一的路由 ID，例如 `direct`。如果使用原生 `llm-pi-ai`，同样编辑它的 `config.providers`。两者只启用一个。填好 `api`、`baseURL`、`apiKeyEnv` 和模型后，将 `acp` 的 `config.provider` 改为 `direct`，`config.model` 改为该线路的真实模型 ID。在 `data\.env` 中为 `DIRECT_API_KEY` 写入实际值。密钥留在本机，避免放进 YAML、版本库或聊天。

下面是一份只用原生 Pi AI 的最小配置。替换示例地址和模型 ID 后即可使用。已有其他插件时，只合并相应条目。协议标识由 DSH 插件定义，例如 `openai-responses`、`openai-completions`、`anthropic-messages`。端点和认证要求随协议变化。

```yaml
- id: llm-pi-ai
  config:
    providers:
        direct:
            displayName: 直连
            api: openai-responses
            baseURL: https://gateway.example/v1
            apiKeyEnv: DIRECT_API_KEY
            models:
                - id: MODEL_ID

- id: acp
  config:
    provider: direct
    model: MODEL_ID
```

修改配置或 `.env` 后，新建时重新选择 **DeepSeek Harness**。打开或刷新未归档的空闲会话时，面板会在后台核对目录。正在生成的回复沿用原进程，结束后再检查。模型列表按 Provider 分组，可搜索 Provider、模型名称和 ID，用方向键浏览，回车选择。切换模型后再选择推理强度。使用 MCP 时，同名模型需传入完整选项值或同时指定 `modelProvider` 和 `model`。

## 可选的在线目录与用量统计

Pi AI 自带的部分目录随版本发布。需要在新建和恢复时读取在线模型的线路，可将 [live-pi-ai.mjs](./live-pi-ai.mjs) 放到 `data\profiles\acp\`。以下示例用它加载原生 Pi AI。其他插件可以照常挂载。当前扩展支持在 `openai-responses` 和 `openai-completions` 线路上读取兼容的 `GET /models`，使用 HTTPS 或本机回环地址。其他线路继续使用各自的目录。

```yaml
- id: llm-pi-ai
  disabled: true

- insert:
    - id: llm-live
      name: ./live-pi-ai.mjs
      config:
        providers:
            direct:
                displayName: 直连
                api: openai-responses
                baseURL: https://gateway.example/v1
                apiKeyEnv: DIRECT_API_KEY
        onlineModels:
            direct: {}

- id: acp
  inject: [acpAppStartup, livePiAiReady]
  config:
    provider: direct
    model: MODEL_ID
```

- 只为列在 `onlineModels` 中的路由拉取目录。可在路由下设置 `prefix` 与 `excludePrefixes`，仅保留文本模型。启用 `useFirstIfMissing: true` 后，新会话的默认 ID 如果下线，插件会选同一路由中第一个可用模型。显式指定的模型与恢复中的模型仍须匹配。
- 选中线路的目录请求失败时会报错，其他失败线路会从本次列表中移除。切换回原生 Pi AI 时，删除 `llm-live` 插入项、`llm-pi-ai` 的禁用项和 `acp` 上的自定义 `inject`，将 `providers` 移回 `llm-pi-ai.config` 并按需填写 `models`。
- 如需每轮输入、缓存与输出统计，可将 [dsh-usage.mjs](../../plugin/dsh-usage.mjs) 复制为同目录的 `dock-usage.mjs`，在 `insert` 列表中添加 `{ id: dock-usage, name: ./dock-usage.mjs }`。它读取 DSH 用量事件，在能匹配会话时优先使用 Responses 的终态计数。未报告的字段保留为未知。
- [附件 P2](../../docs/multimodal-p2.md) 的图片实测需要更新上述副本并让 DSH 在空闲时重新加载。单独更新 Agent Dock 不会覆盖用户的 ACP profile。只有与 DSH 生成流和会话 ID 均匹配的 Responses 或原生 Messages 请求会产生图片统计。主请求与辅助请求分开处理。插件不输出请求正文、文件 ID 或网址。

## 旧会话迁移

桥接层已停用 `responses.json` 和 `catalogs`。旧版日志只保存模型 ID，恢复时使用原来的 `openai` 路由。若要继续旧会话，保留该 ID 与原端点的对应关系。添加新服务时使用新的 ID，避免把历史上下文发往另一家服务。

恢复、修改设置和续发前都会检查原生目录。原路由失效或已连接的 DSH 进程配置发生变化时，历史和输入草稿仍可查看，发送与推理强度暂时停用。请手动重新选择模型，确认 Provider 后再发送。桥接会恢复原会话，下一次发送可能携带已有上下文。若读取目录失败，请检查插件与凭据后刷新。归档记录不会触发模型探测。

若要完全停止访问旧代理，将默认 Provider 和模型切到直连后，同时移除 `providers` 与 `onlineModels` 下的旧条目。只改默认值会保留旧线路的在线查询。移除后，依赖旧线路的会话仍可查阅本地历史，恢复对话需要重新配置原路由。
