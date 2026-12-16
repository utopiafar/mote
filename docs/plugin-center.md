# 插件中心

插件中心管理包、配置实例和实际运行状态；资料来源管理账号、读取范围与同步；模型设置管理Memory当前方案及自动处理。这些入口共用现有宿主，不各建一套授权或任务系统。

当前随Central分发的连接器（Gmail、Google Calendar、飞书、录音）与洞察插件（气候地图、消费账本、时间分配、浏览足迹）均通过统一的 PluginCenter 控制面独立启停与配置。洞察插件与外部服务包统一运行在共享的 Cordis 后端运行时（`backendContext`）之上：随中央分发插件经由受信任宿主服务（`moteFactStream`、`motePluginModel`、`motePluginRoutes`、`motePluginPages`、`motePluginJobs`、`moteAgent`）挂载标准 Cordis fiber，外部安装服务包则在清单能力门控（manifest capability-gated）的隔离 Cordis 子作用域内按声明的 `inject`（仅允许 `moteConnectors`、`moteOutboundExport`、`moteAgent` 等对应表面）探测与运行，越权访问未声明宿主服务直接返回 `422`。声明了 `configurationSchema` 的随中央分发插件与外部安装插件共用同一套声明式配置表单与 `PATCH /api/plugin-builds/:id/configuration` / `/api/plugin-instances/:id` 校验逻辑（含 `model-profile` 预设校验），保存后立即生效。关闭插件立即通过 Cordis `fiber.dispose()` 原子撤回其路由、导航页活跃态、后台定时任务、进行中的分析与只读 Agent 工具，保留账号、配置与已归档资料；重启先读取持久配置与启停意图再恢复。当前UI不为归档/鉴权等必需组件提供关闭按钮。原生能力仍随客户端构建，移动端复用中央同源受鉴权页面（`CentralPluginWebActivity`），动态包不能装载任意远程React代码。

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

当前外部服务包支持以下三类宿主表面（由 `GET /api/plugins/host-capabilities` 报告）：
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

生成SDK/worker/HTTP/UI合同测试验证宿主边界；真实GitHub制品、供应方/模型、renderer、原生UI与物理设备各自需要证据。验证按[测试规范](testing.zh-CN.md)选受影响路径，不把本页变成每次开发的固定流程。
