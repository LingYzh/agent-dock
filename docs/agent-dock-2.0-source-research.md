# Agent Dock 2.0 外部源码研究

2026-12-13 · 对照 Agent Dock [1.2.0](https://github.com/LingYzh/agent-dock/tree/71727c3) 与[构筑计划](agent-dock-2.0-plan.md)

**建议维持独立 Rust Core、桌面及 MCP / CLI 共用后台的方向。** 四个项目各自解决了其中一部分问题。最值得先验证的是一次派工如何跨进程继续，最容易误判的是把“原会话还在”当成“这次调用有权操作它”。

本文记录固定提交中的实现、测试意图与取舍依据。仅做静态阅读，没有安装或运行这些项目，没有移植源码、测试、界面或资源。研究结论已纳入主计划的设计、阶段任务和[六组必测场景](agent-dock-2.0-plan.md#六组必测场景)。实现范围、通过条件和接手进度以主计划为准，源码阅读不计作验收通过。

## 1. 阅读地图与复用边界

| 项目与提交 | 最值得读的部分 | 与 Agent Dock 的分歧 | 许可依据 |
| --- | --- | --- | --- |
| [ACP Gateway · 9669951](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/README.md) | 每次 MCP 调用的身份、派工前落盘、崩溃恢复测试 | 允许特定条件下由新身份认领旧会话 | [Apache-2.0](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/LICENSE) |
| [acpx · 1c48b4b](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/README.md) | 多个 CLI 进程共用队列、断线后查结果、Windows 进程回收 | 运行队列的进程只负责调度，不能用来认定创建方 | [MIT](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/LICENSE) |
| [Vibex · cec5931](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/README.md) | 安装与查新、运行环境探测、共享 ACP 进程的事件路由 | 适配器组合与原生 DSH 路径不同，回退目标也不同 | [AGPL-3.0-or-later](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/README.md#L485-L487) · [条文](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/LICENSE) |
| [Roy · 3b96953](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/README.md) | Rust 后台、读取历史与订阅实时事件的衔接 | 临时输入互斥不能保证跨进程的创建方独占 | [License 仍为 TBD](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/README.md#L216-L218) |

**Roy 可以研究到什么程度。** 该提交的公开仓库未见授予通用复用权的许可证。按 [GitHub 的许可说明](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)，可以查看公开仓库，缺少许可证时仍有默认版权保护。[美国版权局对思想与表达的说明](https://www.copyright.gov/help/faq/faq-protect.html)也区分方法与其具体表达。本次只读公开内容，用自己的文字描述可观察行为和工程风险。后续从 Agent Dock 的需求独立设计、独立编写测试。若要复制、翻译移植、打包或分发 Roy 的实现，先取得明确授权或核实届时的许可证。这里没有对所有法域或其他协议作法律保证。

Agent Dock 当前采用 [MIT](../LICENSE)。Vibex 只用作设计对照。即使是 acpx 与 Gateway，今后如需引入代码也要先核对具体文件、依赖、许可声明、修改标注和适用的 NOTICE 要求。本轮没有引入第三方依赖。

## 2. ACP Gateway 给出了怎样的派工证据

### 2.1 同一个 MCP 进程可以服务多个聊天

Gateway 在[每次工具调用](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/index.js#L328-L332)读取宿主元数据，基于进程信息为这次调用创建[独立的调用方记录](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/caller.js#L106-L126)。它会取 Codex 的 `threadId` 或 `x-codex-turn-metadata.thread_id`，把轮次信息单独保留。[交错调用测试](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/test/caller.test.js#L480-L538)先从同一进程的多个线程并发开会话，再把会话轮换分配给其他线程，要求错配全部被拒，最后检查原线程各自能继续。这样能测出只按进程识别调用方的错误。

对照 Codex 上游提交 `21765ec`，模型工具调用会[传入线程和宿主会话标识](https://github.com/openai/codex/blob/21765ec280336e7934916682af871d2d7893c859/codex-rs/core/src/mcp_tool_call.rs#L705-L710)并[写入元数据](https://github.com/openai/codex/blob/21765ec280336e7934916682af871d2d7893c859/codex-rs/core/src/mcp_tool_call.rs#L1703-L1722)。app-server 的[直接工具调用](https://github.com/openai/codex/blob/21765ec280336e7934916682af871d2d7893c859/codex-rs/app-server/src/request_processors/mcp_processor.rs#L836-L858)也有[写入线程的路径](https://github.com/openai/codex/blob/21765ec280336e7934916682af871d2d7893c859/codex-rs/app-server/src/request_processors/mcp_processor.rs#L893-L914)。这些路径说明 P1.4 有具体字段可测，尚不能证明本机版本、面板回调和其他宿主都提供可信且稳定的标识。

Agent Dock 1.2.0 的 [MCP 转发](../plugin/mcp.mjs#L145-L161)只把工具名与参数放入请求体，[服务端](../plugin/service.mjs#L300)将非手工会话归为 Codex。建议 P1.4 在入口单独解析可信上下文，逐请求传给 Core，不把完整元数据写进会话日志。用两个聊天交错调用、重开原聊天、重启宿主、手工面板分别验证。只记录字段有无、来源、相等关系和授权结果。若两个来源的线程字段冲突或身份缺失，保持只读。

还要防止子进程继承拉起后台的第一个宿主身份。Gateway 在[准备子进程环境](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/caller.js#L25-L58)时移除继承的会话标记和控制凭据。Agent Dock 已有 [Provider 环境白名单](../plugin/identity.mjs#L8-L20)，Rust 迁移时建议在模拟 Harness、它启动的终端和安装器三个位置验证。只注入测试标记，核对没有继承创建方凭据，同时保留必要的代理与 Provider 配置。

### 2.2 严格区分“能看”和“能改”

Gateway 的[访问检查](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/access.js#L17-L58)按方法和子操作判断权限，[观察者不会刷新创建方活动时间](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L675-L688)。但它在[缺少会话标识时可退到实例标识](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/attention.js#L17-L38)，且在原持有者已无控制连接或订阅时，允许新身份通过指定 Provider、ACP 会话 ID 和目录[显式接管](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L1351-L1405)。上游还为此写了[接管测试](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/test/main-isolation.test.js#L515-L625)。

Agent Dock 应把这组测试的预期反过来。A 离线后，B 即便知道上述全部信息，也只能看。未绑定历史同样只读。先在 Core 判断调用方能否执行具体动作，再读取操作回执或产生任何写入。桌面轮询、面板转发、CLI 和 MCP 都走同一规则，观察者不能延长审批有效期或冒充创建方。要覆盖[上游隔离测试](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/test/main-isolation.test.js#L82-L138)中逐个方法验证的思路，同时保留我们的共享查看能力。

### 2.3 客户端没有收到回复时，怎样判断任务是否执行过

Gateway [先持久化任务句柄](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L2353-L2386)，随后在[发送前](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L2241-L2258)持久化[派发标记](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L2493-L2514)。[恢复分类](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/task-store.js#L21-L38)只在记录明确支持跟踪且缺少派发标记时推断尚未派发。旧记录缺字段、已写标记却没结果都保留不确定性。它还给 `run` 做了[相同操作键、不同请求内容的冲突检查](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/gateway-service.js#L2089-L2101)。

1.2.0 已在[请求 ACP 前记录 prompt](../plugin/service.mjs#L410-L429)。2.0 可以把构筑计划第 2.2 节的操作 ID 落到同一份会话日志，避免新建第二套任务数据库。建议按创建方绑定、目标会话或创建请求、操作 ID 查找回执，持久化有效请求摘要。相同操作和内容只返回原回执，内容不同返回冲突。新操作键须在首次发送前由调用方保存，这样 CLI 在收到后台回执前退出，后一个进程仍能查询。组合命令 `run` 还要能找回已经创建的会话。

| Core 异常中止的位置 | 重启后可以说什么 | 应验证什么 |
| --- | --- | --- |
| 受理尚未写完 | 查不到完整受理记录 | 不得提前发给 ACP，不宣称已受理 |
| 受理已持久化，尚未写派发标记 | 新格式且日志完整时可确认该 prompt 尚未派发 | 旧格式或损坏记录归为未知，均不自动补发 |
| 标记已持久化，可能刚好还没写入管道 | 执行结果未知 | 即使模拟端实际收到了零次，也不能向用户保证可以安全重发 |
| Provider 已执行，结果还没完整保存 | 执行结果未知 | 原审批失效，不按部分文本宣告成功 |
| 结果已保存，CLI 回包丢失 | 原结果可查询 | 同一操作再次查询，模拟端仍只收到一次 |

按上游[崩溃矩阵](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/test/crash-matrix.test.js#L125-L390)选取故障点，用模拟 Provider 独立记录收到的 prompt 和审批次数。这里保证的是本地拒绝重复派发和如实报告未知，不能承诺跨进程崩溃后外部副作用恰好发生一次。

## 3. acpx 如何让命令退出后任务继续

**提交、等待、取消分别处理。** acpx 的[队列协议](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/queue/ipc.ts#L451-L485)允许在受理后立即返回会话和请求标识。确认前断线也可能已受理，客户端把结果标为未知并禁止自动重试。[服务端](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/queue/ipc-server.ts#L647-L670)允许队列继续工作，[被动观察](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/watch.ts#L78-L110)发现持有进程消失且请求没有终态时，提示从原游标继续查。建议 Agent Dock 的 `--detach` 返回持久化回执，`wait` 超时只结束本次等待。显式 `cancel` 另外鉴权并标明目标轮次，避免上一轮的延迟取消落到下一轮。

[断线测试](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/test/queue-observer-detach.test.ts#L98-L107)把停止读取、连接断开、输出暂存失败分开，并[核对事件与模拟端收到的请求](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/test/queue-observer-detach.test.ts#L197-L242)。其中慢读分支在 Windows 上跳过。Agent Dock 可让测试客户端连着命名管道却不读，用受限发送队列稳定触发积压。区分两种失败，某个观察者输出受阻时只断开它，权威会话日志写失败时停止该会话后续执行。

**分开四种生命周期。**

| 谁在持有 | 失效后怎么处理 | 证据与取舍 |
| --- | --- | --- |
| CLI、MCP 或桌面的连接 | 只停止给该连接发事件。最后一位观察者离开，运行中或待审批的会话仍保活 | 1.x [最后一份连接租约断开后定时退出](../plugin/service.mjs#L490-L499)，P1.3 要在零观察者时复测 |
| Core 对状态目录的单写权 | 等系统释放原来的锁。无响应时不能抢写 | 保留 [1.x 命名管道](../plugin/bridge-lifetime.mjs#L7-L16)。参考 acpx [比对进程代次](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/queue/lease-store.ts#L268-L281)和[进程身份不明时保留租约](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/queue/lease-store.ts#L639-L654)，防止迟到的退出清理误伤新实例 |
| 创建方对会话的控制权 | 重连后用原绑定恢复，离线期间不给其他调用方 | 由 Agent Dock 持久化。acpx 的队列进程、Roy 的临时输入锁都不能充当这项证明 |
| 某一轮已受理的控制动作 | 轮次结束时停止接收旧控制，处理已受理动作，拒绝陈旧审批 | 参考 [acpx 控制队列](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/queue/control-admission.ts#L157-L191)。我们在实际执行前还要复核轮次和请求是否有效 |

acpx [关闭队列时先尝试取消，超时后关闭底层客户端并等待收尾](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/session/execution/queue-owner-runtime.ts#L220-L237)。该做法只适合能安全结束整个传输的情形。上游的 [Windows 进程树测试](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/test/queue-owner-windows-retirement.test.ts#L55-L108)更值得优先借鉴。模拟旧进程延迟清理，新进程已占用同一位置，断言新实例与无关进程均存活。

**复用还要验证 Provider 上下文。** acpx [显式区分必须恢复原会话与允许新建](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/runtime/engine/reconnect.ts#L142-L181)，按能力选择 [resume、load 或报错](https://github.com/openclaw/acpx/blob/1c48b4b4c766a14e8c021183b4e9b79fad280c36/src/runtime/engine/reconnect.ts#L817-L836)。Agent Dock 对有历史的会话应先证明恢复到原上下文。若仅能读取历史，显示恢复受限，另开会话由用户决定。单测分别覆盖 Claude 空会话、已有对话、Provider 不支持恢复、恢复超时。

## 4. Vibex 的两个可用设计

### 4.1 管理页应回答“下一次任务究竟会启动哪一份”

Vibex [区分启动复用、修复与主动回退](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L397-L428)，[查新](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L430-L488)也比较运行时和配套依赖。相同主版本仍可能需要修复。其[阶段化探测](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/runtime_probe.rs#L535-L758)把 ACP 初始化、认证、建立会话、模型与配置、可选请求分开。适合让桌面、CLI 和 MCP 查询同一份检查结果，界面只显示当前有证据的阶段。

| 实例 | 源码中揭示的误判 | 给 Agent Dock 的建议 |
| --- | --- | --- |
| AGY | [独立 ACP 服务与交互式 CLI 有不同入口](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L242-L268) | 同时发现多个程序时，展示实际选中路径与其他候选。确认所选 `agy.exe` 支持 `acp`，只发现独立服务时给出原生 CLI 获取指引 |
| Claude Code | [SDK 内可能另有可执行文件](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L4961-L4986)，上游有[专门的解析测试](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L7789-L7840) | [现有入口](../plugin/providers.mjs#L9-L26)启动适配器。系统 CLI、托管适配器、SDK、实际使用的 CLI 分列。只能定位候选时标“待确认”，升级系统 CLI 后重新探测 |
| DSH | [Vibex 适配器另有运行时压缩包](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install/deepseek_runtime.rs#L1-L21)，Windows 下还要处理符号链接与[嵌套包校验](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install/deepseek_runtime.rs#L1023-L1110) | 保留[私有 Node 与原生 DSH](../plugin/dsh.mjs#L9-L15)，按实际包结构验证安装。在无开发者模式的普通 Windows 账户测试，单独校验 Profile、插件和模型线路。无需引入 Vibex 的第三方适配器 |

建议将**本机状态、上游信息、实际动作**分列。下面是 UI 与机器输出应保持一致的示例，不代表本机检测结果。

| 本机状态 | 上游信息 | 下一步 |
| --- | --- | --- |
| 未安装 | 有可信官方渠道 | 引导安装，完成后重新扫描 |
| 可启动，认证未验证 | 查新失败，有昨日缓存 | 显示最后成功检查时间，提供登录引导与重新检查 |
| 主版本相同，私有运行时损坏 | 已验证组合可用 | 指明损坏的依赖，提供修复 |
| 新版本已下载，旧版仍有待审批任务 | 新版探测成功 | 显示占用者和等待切换状态，原任务继续使用旧版 |
| 只确认系统 CLI 已更新 | 托管适配器仍在用旧组合 | 分别展示版本与更新渠道，保留对实际执行链的检查 |

**更新失败时要明确退回哪里。** Vibex 在[候选配置生效失败时尝试恢复旧命令与记录](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L782-L811)，主动 rollback 则[以已验证版本为目标](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L397-L401)。两者可能指向不同版本。Agent Dock 应分别展示上一个本机可用组合、推荐组合与最新版本。测试令三者各异，在候选准备后、激活时、激活后首次启动前强制中断，检查重启后只能解析出完整组合。验证版本、来源及摘要时可参考 [Vibex 的 npm 锁文件检查](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/desktop-runtime/src/agent_install.rs#L4784-L4822)，可信摘要应独立来自已验证的清单。

Gateway 的[更新逻辑](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/src/agent-updates.js#L184-L224)在本机版本缺失时也可能把某些渠道列为可自动升级。结合其[缓存过期和禁止降级测试](https://github.com/creverse-ai-lab/agent_gateway/blob/9669951151ae9650731e2c1d23e94104056f6e2d/test/agent-updates.test.js#L50-L101)，我们的选择更保守。版本无法比较或只有过期缓存时，只展示来源、时间和人工检查入口。读取列表不安装、不自动发 prompt。

### 4.2 超时必须分开验证“收不到事件”和“原任务已停止”

Vibex 用[进程实例与原生会话定位事件](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/session_attachment_registry.rs#L750-L775)，[写入前校验绑定代次与状态](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/session_attachment_registry.rs#L1110-L1145)。[用例](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/session_attachment_registry.rs#L1998-L2056)覆盖尚未提交的绑定及过期事件。遇到卡死会话时，[先解除对应路由并请求取消，检查还有多少会话在使用进程](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/runtime.rs#L13587-L13629)。这个动作本身不能证明上游停止了工作。

1.x [超时关闭未确认时会使整条传输失败](../plugin/acp-pool.mjs#L117-L140)。建议在 P1.5 的双会话测试里增加独立证据。让模拟 Provider 在测试目录按轮次写心跳，A 无视取消，B 正常完成。同时检查 A 是否仍在工作、B 是否收到完整结果、旧 A 的输出和审批能否污染恢复后的 A。模拟端须独立于 Core 事件流，保证丢弃消息不会让测试误过。

若同一进程和原生 ID 被复用，迟到的原始通知没有代次信息，收到后再贴上新代次仍有串写风险。应在能够确认旧轮结束后才复用该路由。无法证明安全复用的组合优先验证独立进程，保留“停止未确认”状态并阻止冲突派工。真实 Provider 还需验证子进程清理。Vibex [记录过 AGY 在已有最终文本后仍等待后台任务的情形](https://github.com/vibex-ai/vibex/blob/cec5931caa47d4bc6192e8203610a50c461ffe09/crates/agent-acp/src/antigravity.rs#L1-L17)，值得加入模拟用例。仅凭文本完成或长时间静默不能宣布成功，无需为此读取用户的私有轨迹库。

## 5. Roy 的历史读取与实时观察

以下以外部可观察的行为为主，仅借鉴问题定义。Roy [管理器的恢复路径](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/manager.rs#L111-L146)区分逻辑会话与 Provider 恢复信息。其 [MCP 接口](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy-mcp/src/lib.rs#L155-L211)允许读取日志、等待结果和派工。应分别验证“我能看到哪条会话”“原来的模型上下文还在吗”“谁能续发”“这次读到了哪一条事件”。其中任何一项成功，都不能推断其余三项成功。

- **接入时正好有新事件。** [订阅入口](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/engine.rs#L398-L410)先建立实时接收，再读已有历史。[历史与增量衔接](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/engine.rs#L655-L709)按序号跳过重叠，接收方落后后再从日志补齐。若补读失败会停止该流。可以参考[双观察者和中途加入测试](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/tests/engine.rs#L82-L206)设计自己的验收条件。
- **只允许一个输入者。** [引擎提供临时互斥](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/engine.rs#L412-L422)，[单次派工路径](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/daemon.rs#L625-L655)在发出输入后就释放，再等待结果。它解决的是瞬间的并发输入。Agent Dock 仍需在下一次 CLI 进程启动时验证创建方，且等待结果要对准操作和轮次，不能拿到下一条终态就认作自己的结果。
- **慢读与大历史。** Roy 的[内存窗口未命中时会扫描文件](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/journal.rs#L142-L182)，[分页上限在读回后应用](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/daemon.rs#L985-L1005)，[连接输出采用无界队列](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/daemon.rs#L236-L249)。返回条数有限，内部读盘和排队成本仍可能很高。其[追加路径](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/journal.rs#L113-L132)调用流刷新，不能据此推断已具备断电持久性。其[守护进程监听 Unix socket](https://github.com/strelov1/roy/blob/3b9695303a81572c6c789ac283a6f8f1bc3b66bf/crates/roy/src/daemon.rs#L159-L204)，Windows 命名管道仍需自行验证。

**对现有面板最实用的改动建议。** 沿用 [1.x 日志的连续序号](../plugin/session-store.mjs#L98-L116)与[面板的有界最新窗口](../plugin/panel-sync.mjs#L121-L152)，把“已连续消费到第几条”和“服务器最新到第几条”分开。CLI 的完整观察流遇到缺口必须补读或明确报错。面板可以显式切回最新窗口，保留历史入口和工具上下文，不能把跳过的一段标成已经连续消费。审批是否仍有效始终向 Core 查询。

用一个重连例子检验上述语义。客户端已处理到 120，接入时 121–125 已写入，实时缓冲内有 124–127，随后因积压直接收到 130。完整观察流应只展示一次 121–127，补齐 128、129 后再展示 130。若日志缺损，明确报告缺口。面板另测工具开始在 119、更新在 125、审批在断线时已经失效，确保工具详情能定位且旧审批按钮无法生效。

## 6. 研究与构筑计划的对应关系

下表用于回查设计依据。执行时按主计划的[分阶段构筑清单](agent-dock-2.0-plan.md#7-分阶段构筑清单)与[验收矩阵](agent-dock-2.0-plan.md#8-验收矩阵)核对，不在本文维护第二份进度。

| 研究来源 | 主计划中的设计 | 对应验收 |
| --- | --- | --- |
| acpx、Gateway | [进程回收](agent-dock-2.0-plan.md#22-启动运行与升级)与 [CLI 跨进程续用](agent-dock-2.0-plan.md#33-cli-验收示例) | T01、T01a 回执丢失 |
| Gateway | [逐请求身份与环境隔离](agent-dock-2.0-plan.md#31-一次创建多次调用) | T02a 多聊天身份 |
| Vibex、acpx | [路由代次与独立停止证据](agent-dock-2.0-plan.md#44-共享进程内的路由与停止判定) | T05a 超时与迟到事件 |
| Gateway、acpx | [派工中断点](agent-dock-2.0-plan.md#23-操作回执与崩溃恢复)与[恢复原上下文](agent-dock-2.0-plan.md#41-acp-与数据一致性) | T04a 崩溃与陈旧控制 |
| Vibex、Gateway | [实例检测](agent-dock-2.0-plan.md#52-按实际运行实例管理)与[更新事务](agent-dock-2.0-plan.md#53-托管更新事务) | T09a 依赖修复与回退 |
| Roy、acpx | [实时观察与历史补读](agent-dock-2.0-plan.md#45-实时观察与历史补读) | T07a 慢读与事件缺口 |

这次研究没有发现需要改换技术栈或放宽独占规则的依据。保持 [P0.1 起点与验收顺序](agent-dock-2.0-plan.md#71-首轮直接执行顺序)，再用 P1 结果决定哪些组合可以共享进程、哪些宿主可以提供跨聊天隔离。外部项目的测试数量与源码规模不作为减少工时的依据。
