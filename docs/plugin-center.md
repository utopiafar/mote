# 插件中心

插件中心管理包、配置实例和实际运行状态；资料来源管理账号、读取范围与同步；模型设置管理Memory当前方案及自动处理。这些入口共用现有宿主，不各建一套授权或任务系统。

当前随 Central 分发的连接器（Gmail、Google Calendar、飞书、飞书妙记、钉钉听记）、本地处理器（本地图像理解、辅助 ASR、声纹）、可选视图（Agent 视图）与洞察插件（气候地图、消费账本、时间分配、浏览足迹、生活脉搏）均通过统一的 `PluginCenter` 控制面与 `MotePluginRegistration` 独立启停与配置。随中央分发插件与外部 `runtime: "service"` 服务包运行在同一套 Cordis 后端运行时（`backendContext`）之上，享有对等的异步可序列化宿主服务（`moteContext`、`moteStorage`、`moteIngest`、`moteConnectors`、`moteOutboundExport`、`moteAgent`、`motePluginModel`、`motePluginRoutes`、`motePluginPages`、`motePluginJobs`）及 `{ configuration, onReconfigure }` 热更新回调；宿主绝不向插件暴露数据库连接或事务句柄（见 [Epoch 8 域与存储边界](epoch-8-domain-cutover.md)），并统一执行 `.node` 原生扩展拒绝、`PluginCrashLoopGuard` 与 `PluginCircuitBreaker` 保护。旧版 `moteFactStream` 与 `Proxy` 沙箱已移除。声明了 `configurationSchema` 的内外置插件共用同一套配置表单与校验逻辑（含 `model-profile` 预设校验），保存后立即生效。关闭插件立即通过 Cordis `fiber.dispose()` 原子撤回其路由、导航页活跃态、后台定时任务、进行中的分析与只读 Agent 工具，保留账号、配置与已归档资料；重启先读取持久配置与启停意图再恢复。原生采集能力仍随客户端构建，Android（`CentralPluginWebActivity`）与 iOS（`CentralWebShellView`）均通过内置离线 Web 壳与 `window.moteNative` 桥接动态承载 `/api/ui/plugin-pages` 声明的插件页面，无需重编 APK/IPA。

## 安装、配置和启用

| 状态 | 含义 |
| --- | --- |
| 预览/安装 | 固定release、commit、制品散列及访问/依赖声明，登记经过校验的包；不创建默认实例、不扫描历史、不调模型。 |
| 配置实例/构建 | 按声明式 `configurationSchema` 填写参数、模型预设与已有凭据引用；外部服务实例保存后需核验，随中央分发插件保存后立即生效。 |
| 核验/启用 | 外部包须实际能力检查通过后才可启用；期望启用与实际 `ready`/`active`/`blocked`/`failed` 分开。检查本身可能启动服务或调用所选模型。 |
| 后台自动分析 | 洞察类插件默认开启后台自动分析（默认回溯最近 30 天），经由统一 `ExecutionEngine` 后台队列与全局后台模型处理授权执行，并按当日输入指纹去重。 |

随中央分发构建（`host`）和外部安装服务包（`service`）共享 build/instance 控制投影。操作带 `operationId` 和 `expectedRevision`；断线重试保留原身份与 body，冲突先读取当前事实，不能把旧请求改成新授权。只有 owner 可以管理，collector、MCP 与只读查询 Agent 无此权限。

## 服务运行时与制品合同

固定 GitHub 兼容 release 使用 `mote-plugin.json`：schemaVersion、包身份/version、`runtime: "service"`、相对 entry、同 release ZIP 与 SHA-256、capabilities、无代码 configuration、dependencies 和 access。解析器检查来源、路径与资源边界；安装不执行任意 bootstrap、npm lifecycle 或 shell。schema 见 [plugin-release.ts](../apps/server/src/plugin-release.ts)。

当前外部 `runtime: "service"` 服务包在清单层面准入 8 类贡献表面（`ingress`、`processing`、`agent`、`page`、`command`、`action`、`panel`、`settings`，见 [composition.ts](../packages/shared/src/plugin-contracts/composition.ts)），`GET /api/plugins/host-capabilities` 报告三组运行时能力描述（`connectorService`、`processingService`、`agentRuntimeService`），常见组合如下（开发与打包契约见 [插件开发](plugin-development.md)）：
- `ingress`（`source.connector`）：连接器注册到 `ConnectorHost`，账号绑定、同步范围和只读拉取仍在「数据来源」统一管理。
- `processing`（`processing.pack`、`outbound.export`）：处理插件与出站导出（如 Markdown 导出），安装或启用不自动授予后台模型权限，也不绕过敏感来源策略。
- `agent`（`agent.runtime`、`agent.tools`、`agent.plugin`）：本地 CLI 推理驱动（如 Qoder CLI）和 Cordis Agent 只读工具插件；通过 Cordis `moteAgent` 挂载，停用时立即 `dispose()` 撤回。

历史上的独立 Memory worker 子进程和第三方 Web iframe 沙箱（`webPresentation`）均已退役；可信插件与随中央分发插件同在宿主进程内受控运行，访问声明不构成 OS/VM 级恶意代码沙箱，动态包也不得注入任意远程 UI 代码。

## Memory权威与切换

宿主拥有原件、Material、权限、有效性和发布事务；当前记忆方案与自动记忆准入由「模型与处理」和 `/api/memory-spaces/default/binding` 统一管理。

当前全暂停停止新自动准入并排空已有授权工作；立即停止另行撤销未完成发布权。恢复自动记忆时，暂停期间收到的资料仍留在资料库。要补提取，从「资料库 → 记忆 → 手动提取记忆」选日期和来源，再提交独立任务。原件保存和查询照常。

来源删除立即撤回可见性和再生产，清理相关宿主暂存正文。详见 [Memory](memory.md)。

## 控制入口

`/api/plugins` 负责包/实例/构建/目录聚合视图，`/api/plugin-builds` 及 `PATCH /api/plugin-builds/:id/configuration` 负责随中央分发插件的启停与声明式配置，`/api/plugin-instances` 负责外部服务包的配置、check 与 enable/disable，`/api/ui/plugin-pages` 负责插件导航页与侧栏短名称/图标投影。准确参数由当前路由和 shared schema 定义；安装、配置、绑定分别核对 revision。

生成 SDK/HTTP/UI 合同测试验证宿主边界；真实 GitHub 制品、供应方/模型、renderer、原生 UI 与物理设备各自需要证据。验证按 [测试规范](testing.md) 选受影响路径，不把本页变成每次开发的固定流程。
