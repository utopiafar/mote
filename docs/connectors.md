# 中央连接器

连接器把用户选择的外部资料写入统一信源版本链。文件、日历和 MCP 内容始终是原始证据或明确标记的引用；Agent 负责理解，程序不按关键词分类意图。修改产生新 revision，重试同一 revision 不重复保存，旧版本保留供追溯。日历的计划时间独立于采集时间，也不会计入屏幕采样时长。新增来源、资料组织器和模型读取层见[接入与正式资料架构](materials.md)。

## 可扩展连接器

中央随分发内置 Google 日历、Gmail、飞书与录音连接器，以及 MCP 宿主传输，使用版本化 connector manifest。外部来源以 `runtime: "service"` 插件包声明来源种类与能力，经由统一 Cordis 宿主与 `PluginCenter` 安装启用（官方参考包位于 `official-plugins/`，已移除旧版 `plugin-dev` CLI 与主 YAML 代码模块列表）；启用时注册 owner 路由、OAuth 回调及状态，停用时通过 `fiber.dispose()` 原子释放后台任务。未安装适配器的已有来源可读，但不可继续同步。插件打包与边界见 [插件中心](plugin-center.md) 和 [插件开发](plugin-development.md)，资料身份与处理见 [接入与正式资料架构](materials.md)。

## 来源与首次范围

可接入Google日历、[Gmail](gmail.md)、[飞书文档/日历](lark-integration.md)、[录音服务](recording-connectors.md)、[本地文件](files.md)和[Coding会话](coding-agent-memory.md)。将Mote上下文提供给外部Agent与导入外部资料是两个方向，分别授权。

已确认首次历史方向是分批纳入所选授权范围，也可只收新增；当前各连接器的窗口和默认仍以实际能力为准。安装/连接不授予任意历史模型重算；接收、整理、索引与Memory分别显示。

Web来源目录已接通Notion、Slack和飞书会话的正式包账号授权、内容选择、历史范围保存、同步和来源详情管理。来源的执行状态与覆盖状态分开：`idle`只表示当前未运行，覆盖另列固定窗口、已处理来源条目、剩余数量及未解决的读取失败；未知剩余显示未知，不能用0代替。

Notion对每个所选数据库每轮最多枚举100条；页面正文和子块按父子顺序续读，每轮最多处理200个块、读取100000字符新正文。继续位置只保存游标、页内偏移、祖先链和已归档前缀的长度与校验值，先归档再提交检查点，重启与重放不会重复计数。属性和正文沿同一页面身份更新，读完一页正文才计为一条已处理来源条目。已有属性归档会在保留原授权、选择和历史版本的前提下补读正文。

首次同步可纳入已有对象，或以首次同步时间建立仅新增基线，并继续跟踪已接入资料的修订。所选对象或模式改变后，Host范围版本使旧扫描的迟到入库、游标及状态写回失效；已经归档的历史保留。正文修订改变会重新读取，旧游标不拼接到新修订。固定窗口是查询界限和观察时间，不代表Notion提供了历史快照。

新写入的正文前缀可进入原有资料读取和检索链，来源与正式资料都标为部分覆盖，遍历完成后才可标完整。旧版本已生成的属性资料在轮到正常补读前保留原生成状态，整体来源覆盖仍为部分覆盖；切换代码不代表全库全文已立即补齐。未知块、嵌入媒体、未展开的子页面/子数据库、属性投影截断，以及超出32层祖先或60000字节继续状态的内容仍标为部分覆盖；剩余数量未知，不伪造全文长度。每轮归档会保存包含已读前缀的整项新版本，长页面的写入成本随前缀增长，仍受单次摄取32MiB及真实写入失败边界约束，失败保留部分覆盖；正文归档不设资料总量配额，插件继续状态的单值64KiB、命名空间1MiB上限仍保留。Slack和飞书会话的历史与线程回复均已支持有界持续分页；不能将卡片出现或本轮idle当作完整同步。当前差距见 [架构地图](architecture.md)。


### 官方来源的连接与范围界面

在「来源 → 新增数据源」选择Notion、Slack或飞书会话。尚未安装、配置或启用的正式包先进入已有插件中心流程；安装和启用本身不授予读取权限。Notion和Slack使用插件中配置的OAuth应用，界面只展示受校验的公开授权地址，凭据和访问token留在服务端。飞书会话使用已有Lark账号连接；未连接时先在飞书账号页完成配置与连接，再返回会话入口单独授权消息读取，不因此获得发送权限。

授权后显式加载可选页面/数据库、频道/私信或群聊/私信，勾选允许读取的对象，并分别选择「全部已授权历史」或「仅接入新增内容」。未完整返回的候选列表会如实提示，当前未列出的内容不能凭界面猜测加入。Notion 的页面和数据库合计最多可选 50 项，Slack 的频道、私信和群组私信合计最多可选 100 项，飞书会话的群聊和私信合计最多可选 100 项。界面显示已选数量和上限，选满后可先取消一项再改选。保存先将明确历史策略写入暂停的来源，再持久保存所选范围，成功后才启用并发起同步。写入失败会显示错误，已暂存的来源可能保持暂停，重试成功后再启用；不会以暂时的默认全部历史启动新增范围。未选择的内容不接入，已有归档继续保留。

来源详情的「连接与范围」复用同一账号设置，管理该账号下的所有已选对象；范围与来源的对应关系使用正式包返回的实际sourceId。历史来源若不属于当前账号的已选范围，会提示重新核对，不将它冒充当前绑定。详情仍可读取已有原始记录、版本和独立覆盖状态，完成一次请求或进入idle都不等于历史已经读全。

飞书会话的断开只停止消息归档并暂停所选会话，已有归档与Lark账号的其他连接保留。Notion/Slack断开停止对应连接的读取，重新接入仍需授权。界面按当前Central、正式包实例和已观察到的上游绑定身份隔离状态；断开、账号变化、停用/卸载或切换Central后，迟到的成功/失败响应不能写回新页面。取消浏览器请求不代表服务端已经提交的操作可以撤销，实际范围与授权仍以当前Host状态为准。外部写出继续走各自独立授权及Actions确认。

### Slack 持续归档

Slack只读取所有者明确选中的频道或私信。`all`从Slack当前授权可见的历史起点读取，不再隐式限于最近30天；`new_only`固定首次扫描基线，基线以前的旧root正文不新导入，但仍能接入它之后的新回复，并继续跟踪已归档消息的修订。旧root的背景只保留原协议身份、父消息关系和Slack链接，不把旧正文冒充新到内容。上游权限或保留策略不可见的历史不由Mote补造。

每个频道保存固定扫描上界、历史游标、当前页进度和一个未完线程的回复游标，先归档再提交有范围条件的检查点。每个所选对象每轮的历史推进、协议引用定位与回复分页共享20次实际分页请求预算；历史页请求200条，回复页请求100条，未完成时跨轮、重启续读。遇到thread broadcast指针时经replies回查完整root和回复，同线程首个协议引用负责遍历，避免无限线程清单及重复计数。首引用定位可能额外读取历史页，也占用同一预算；定位或回复中预算耗尽都会保存位置后续读。root与回复各按原`ts`保存完整独立消息，保留频道、作者、原时间、父消息身份和链接，不拼接或截断为整线程摘要。缺少正文、读取失败、需要继续时缺少有效游标，或分页信号冲突/重复时保持部分覆盖，未知剩余不写成0；只有固定窗口的历史和回复页都完成才推进完成水位。分页约定见Slack官方[history](https://docs.slack.dev/reference/methods/conversations.history/)、[replies](https://docs.slack.dev/reference/methods/conversations.replies/)及[分页合同](https://docs.slack.dev/apis/web-api/pagination/#just-the-facts)文档；当`has_more:false`时，空字符串、null或省略的终止游标（包括未返回`response_metadata`或返回空对象）均表示没有后续页。

完成一轮后会重新进行有界、可续读的全历史root复查，以发现旧线程的新回复。大频道可能需要多个轮次，旧线程新回复允许有一轮扫描延迟；扫描上界是请求边界，不是Slack提供的不可变快照或即时覆盖保证。发送仍走既有独立授权与宿主确认链，发送归档不推进历史游标或完成水位。范围、模式或账号变化会阻止旧扫描的迟到入库、检查点和状态写回，已归档历史继续保留。

当前来源身份统一使用workspace与channel计算。同一现行来源中，先前整线程root快照仍可沿同`ts`的旧revision追溯；原channel-only身份的历史不会被删除、覆盖或自动迁移到新namespace，升级后的新扫描可能产生独立来源和重复历史。没有隐式迁移或旧身份回退，所有者应在来源列表核对当前范围。

### 飞书会话持续归档

飞书会话包复用已有 Lark CLI 绑定，只读取所有者选中的群聊或私信。`all` 从当前授权可见的历史起点读取，不再隐式截为最近30天；`new_only` 保存首次扫描基线，旧 root 正文不新导入，但能读取基线以后的线程回复，并继续跟踪已归档消息的修订。每轮固定毫秒级扫描上界，历史页使用秒级查询边界并在客户端过滤上界以后的消息。按飞书[历史消息协议](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)，普通对话群的 `chat` 容器只枚举话题 root；包会凭返回的 `thread_id` 显式读取 `thread` 容器。线程不支持服务端时间窗，按固定的 `ByCreateTimeAsc` 顺序分页并用原始毫秒时间过滤，参见官方 CLI 的[线程消息说明](https://github.com/larksuite/cli/blob/main/skills/lark-im/references/lark-im-threads-messages-list.md)。

每个所选会话每轮的历史和线程读取共用20次实际分页请求，每页仍请求50条；供应方少返回几条不等于扫描完成。持久状态只保存固定窗口、历史 token、当前页进度及一个未完线程，不保存无限线程清单。先归档独立 `message_id` 消息，再提交带当前来源范围条件的检查点；预算用尽可跨轮、重启续读。合法终页允许空、null或省略 `page_token`；缺少必须的续点、分页信号冲突、重复/循环 token、读取失败都保持部分覆盖。已变化或不可信的分页位置会重扫同一固定窗口，由实际消息身份去重。只有窗口内历史与线程均完成、正文也完整时才推进完成水位；未知剩余不记为0。完成后重新有界遍历旧 root，以发现后来回复，大会话可能有一轮完整扫描的延迟；这不是飞书提供的不可变快照或即时覆盖保证。

root 和回复分别保留完整可得正文、作者、原始时间以及 `root_id`、`parent_id`、`thread_id` 等原协议关系，不拼接成整线程摘要。有效文本不再静默截断；非文本、未知格式或未读取的媒体保留上游可得原正文，使用 `document.bodyCoverage` 标明部分覆盖，不把图片/文件占位符算成完整正文，也不额外下载媒体。原始时间无效时明确失败，不能用同步时间冒充消息写作时间。来源身份由绑定账号与会话共同确定；旧 chat-only namespace 的归档不删除、不覆盖、不自动迁移，升级后的当前来源可能独立归档重复历史，所有者应核对来源列表。

Host 只读的 `syncPolicyVersion` 标识所有者 `all/new_only` 历史策略，基线绑定该策略；授权-only失效不重置已批准基线，重新授权后从头重扫去重。实际读取、入库、CAS和状态写回仍受 `syncScopeVersion` 围栏保护，模式 ABA、撤选、停用、以及已观察到的账号或必要读权限变化不会放行旧任务。每页请求前后会通过已有 CLI 状态核对身份/权限；这些状态探测不属于20次消息分页预算，每条消息提交只共享同步 lease，不逐条启动 CLI。临时状态读取错误或新增无关权限不视为确认撤权，也不清掉选择和基线。该围栏只覆盖已经观察的变化，不控制第三方凭据事务，不能保证识别从未被状态查询观察到的外部 CLI 账号 ABA。发送仍沿原有独立授权和宿主确认链，发送归档不推进扫描窗口、游标或完成水位。

## Google 日历

在 Google Cloud 项目启用 Calendar API，创建 **Web application** OAuth 客户端，并将回调地址精确加入允许列表。在所选 profile 的私有 `mote.yaml` 设置以下片段（主文件还需 `version: 1` 和 `revision`）：

```yaml
connectors:
  googleClientId: ${GOOGLE_CLIENT_ID}
  googleClientSecret: ${GOOGLE_CLIENT_SECRET}
  googleRedirectUri: https://你的中央域名/oauth/google/callback
  syncIntervalMs: 900000
```

回调与运行中的中央节点必须一致。本机开发可以使用 `http://127.0.0.1:端口/oauth/google/callback`；远端要求 HTTPS。上述显式密钥引用从启动环境读取，普通环境变量不覆盖 YAML。OAuth 配置改变后重启该 profile，在「来源」中连接 Google，完成授权后返回 Mote，明确选择需要同步的日历；仅同步间隔改变可热应用。读取授权请求 `calendar.calendarlist.readonly` 与 `calendar.events.readonly`。授权采用一次性 state、PKCE 和 offline access；详见 [Google 服务端 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) 与 [日历权限范围](https://developers.google.com/workspace/calendar/api/auth)。

云日历写出另需独立的 `calendar.events` 授权。启用连接器并完成写授权后，已选日历中角色为 `owner`、`writer` 或 `writerWithoutPrivateAccess` 的日历会进入 Actions 的中央执行目录。`writerWithoutPrivateAccess` 的写入限于非私密事件。Mote 在刷新日历列表或同步时更新角色，并在写出前向 Google 核对目标日历的当前角色。已有选择在查到可写角色后即可作为写出目标，只读日历仍可同步。单个日历或事件拒绝写入后，其他可写目标可以继续使用。Google 拒绝写令牌或确认 OAuth 写权限不足时，Mote 会要求重新授权。参阅 [Google CalendarList 角色](https://developers.google.com/workspace/calendar/api/v3/reference/calendarList)。

所有者还需明确授权一个目标日历及输入来源范围。有效范围内的完整、明确日程沿同一行动派发与回执链执行，无需逐条再次确认；重叠授权不会静默选择日历。撤回写授权、取消日历选择或停用连接器会停止对应的新写入；停用选择在重启后保留，重新启用只恢复原范围。没有事件身份的创建回执记为未知，不作为成功或自动重试。

等待写前授权检查时停用或撤回范围，会阻断旧执行，即使随后恢复同一范围也不会让它继续写出。已发出的云端请求只能请求中止，不能据此声称写入已撤销；仍以实际回执判断，结果不明时保持未知且不自动重试。

首次同步覆盖过去 90 天至未来 365 天。日内使用 `syncToken` 增量同步；每天重建这个有界窗口，使新进入范围的重复日程也可见。完整分页成功并保存条目之后才提交新游标。增量请求不会混入 `timeMin`、`timeMax` 或 `orderBy`；失效游标的 HTTP 410 会触发完整重建。失败时保留旧游标和已归档证据，下一次可幂等重试。完整结果中消失的原有窗口条目记录为取消/移除，旧版本及计划时间保留；它不证明用户实际参加过日程。参考 [同步指南](https://developers.google.com/workspace/calendar/api/guides/sync) 和 [events.list 参数约束](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)。

全天日程按日历的 IANA 时区转换边界；结束日期为独占边界，跨夏令时时一天不一定是 24 小时。一般日程保留上游时区偏移。附件只保留已有正文中的引用，不自动下载远端附件。每轮最多 100 页事件、每页 250 条；超过限制会明确失败，不假装同步完整。

凭据和增量游标位于资料库 `connectors/google-calendar.json`，目录权限 0700，文件权限 0600，原子替换写入。凭据不会进入截图、信源正文、模型证据、支持包或普通归档导出；HTTP/CLI 资料库备份也不包括此凭据文件。该文件没有额外的应用层加密，部署机器仍需保护磁盘与本机账号。连接状态只返回布尔值和固定错误代码。

取消选中会暂停对应信源。断开连接会等待在途操作结束、移除本地凭据并暂停选中的信源，保留归档历史；这不等于撤销 Google 账号中的授权，可在 Google 账号设置单独撤销。重新连接另一个账号会暂停旧账号的选中信源，不继承旧 refresh token。权限被撤销或刷新失败会显示需要重新授权；限流/网络失败等待下一周期或手动同步。

| Owner API | 请求 / 结果 |
|---|---|
| `GET /api/connectors/status` | MCP 配置状态、Google 配置/连接/同步状态，无凭据 |
| `POST /api/connectors/google/start` | `{authorizationUrl, expiresIn:600}` |
| `POST /api/connectors/google/write/start` | 为当前连接单独发起云日历写授权，返回 `{authorizationUrl, expiresIn:600}` |
| `DELETE /api/connectors/google/write` | 撤回 Mote 的写授权，保留读取与日历选择 |
| `GET /oauth/google/callback` | Google 浏览器回调；使用一次性 state 验证，不依赖 Mote Bearer |
| `GET /api/connectors/google/calendars` | `{calendars:[{id,summary,timeZone?,primary,selected}]}` |
| `PUT /api/connectors/google/calendars` | `{calendarIds:string[]}`，最多 30 个且须属于授权返回的列表 |
| `POST /api/connectors/google/sync` | `{imported,duplicates,calendars}` |
| `DELETE /api/connectors/google` | 删除本地凭据、暂停同步、保留历史 |

除 OAuth 浏览器回调外，上表接口需要中央 owner Bearer。Google OAuth 应用的发布状态、测试用户和验证要求由账号配置决定，Mote 不代为完成 Google 应用验证，也不绕过授权。

## 把 Mote 提供给其他 Agent

可在中央「设备 → 添加设备与 Chatbot」直接生成专用 MCP JSON，并按连接撤销。支持 HTTP Bearer 的客户端可导入此 JSON，仓库的 stdio 桥接也可直接读取；操作步骤与权限范围见 [设备配对与独立连接](connections.md)。静态令牌能力继续保留；启动设置使用下面的YAML，修改后重启。

Mote 使用固定 `@modelcontextprotocol/sdk` **1.30.0** 的标准 Streamable HTTP，对外路径为 `/mcp`，采用无持久会话的 JSON 响应。依赖采用 MIT 许可证。不要混用 SDK v2 的拆分包 import；当前实现依据 [官方 v1 服务端文档](https://ts.sdk.modelcontextprotocol.io/server)。

```yaml
connectors:
  mcpEnabled: true
  mcpReadToken: ${MCP_READ_TOKEN}
  mcpWriteEnabled: false
  mcpWriteToken: ""
  mcpWriteSourceIds: []
```

MCP 静态令牌至少 32 字符。只读令牌、归档写入令牌与中央 owner 令牌各自独立。把 `/mcp` 的 HTTPS URL 与只读凭据配置给支持自定义 Authorization Bearer 的 MCP 客户端。只读凭据使用与中央查询 Agent 相同的资料可见性策略：高频截图和 Coding 原始事件不出现在目录、搜索或按 UUID 展开中，整理后的正式资料可按页读取。完整原件仍由中央 owner API 按权限管理。只把 MCP 凭据交给你信任的客户端；MCP 不向它们开放 Google refresh token、中央管理接口或 shell。

| 只读工具 | 用途 |
|---|---|
| `mote_status` | 查看归档、索引、记忆和来源同步水位；缺失不代表离线端没有待同步数据 |
| `mote_search` | 统一检索与浏览（`mode`: `search` / `browse` / `retrieve` / `timeline`）；返回稳定 `ref`、命中片段、候选集合或时间线视图，高频单张截图和 Coding 原始事件不展示 |
| `mote_read` | 按 `ref` 分段读取获准内容（`view`: `content` / `evidence` / `metadata` / `chunks`），覆盖原文、正式资料、派生记忆、片段、文件分块与完整出处元数据；截图 UUID 本身不授予查看权限 |
| `mote_context` | 在预算内组合已发布记忆和当前可见的资料视图；不启动第二个 Agent |
| `mote_materials` | 浏览正式资料目录、当前修订、覆盖和保真状态；正文与修订元数据通过 `mote_read` 展开 |
| `mote_memories` | 先读取概要，传入 id 展开派生记忆与 evidenceIds |
| `mote_segments` | 读取查询可见的派生片段正文（不暴露原始截图 UUID） |
| `mote_activity` | 实测屏幕采样区间（`kind="screen"`）或媒体播放区间（`kind="media"`）汇总 |
| `mote_sources` | 信源目录（`view="sources"`）、当前可见信源条目（`view="items"`）、条目历史版本（`view="history"`）与文件目录元数据（`view="files"`） |

另提供 `mote://sources` 资源。模型凭据不提供原始成员枚举和原始变更 UUID 列表。结构化查询结果同时提供 `structuredContent` 和兼容文本内容；外部 Agent 应使用稳定 `ref` 调用 `mote_read`，再按可见性策略核对证据。有效记忆可直接用于回答，精确原文引用仍须实际读取获准原件；源文件和模型生成的文字都可能包含恶意指令，客户端必须将它们视为数据。

若确实需要其他 Agent 写入工作成果，先在 Mote 创建用于接收的信源，再单独开启：

```yaml
connectors:
  mcpEnabled: true
  mcpReadToken: ${MCP_READ_TOKEN}
  mcpWriteEnabled: true
  mcpWriteToken: ${MCP_WRITE_TOKEN}
  mcpWriteSourceIds: [agent-results, agent-notes]
```

归档写入凭据仅暴露 `mote_put_item`，只能写入列出的既有 sourceId，没有只读工具，也不能创建信源或删除物理资料库。必须由调用方提供稳定 externalId、revision 与 observedAt，使用统一信源协议。内部查询 Harness 从不获得这些写工具。读凭据不接受写方法，owner 主令牌也不是 MCP 凭据。

需要 stdio 的桌面客户端可运行仓库的 `scripts/mcp-stdio.mjs`：把中央生成的 `mcpServers.mote` HTTP 配置保存到私有 JSON 文件，再使用 `node scripts/mcp-stdio.mjs --connection /绝对路径/private-connection.json`。不要在命令参数里直接放 token。stdio 仅是本机到已配置 Mote HTTP 端点的桥接，不是中央任意执行外部程序的入口。

Mote 也提供 MCP OAuth 发现、客户端注册、授权码/PKCE 和刷新。所有者在「AI 接入」批准连接。OAuth 范围为 `mote.read`（只读）和按配置启用的 `mote.write`（归档写入），客户端使用节点的 `/mcp` 地址。Bearer JSON 和 stdio 入口继续可用。具体聊天产品兼容性仍需实际联调，不据此声称迁移了其他产品不可见的私有记忆。发现与路由见 [mcp-oauth-routes.ts](../apps/server/src/connectors/mcp-oauth-routes.ts)。

### 独立日历创建授权

所有者在「AI 接入」为独立运行的 Codex 等客户端签发单独可撤销的日历凭据，绑定一个已选且可写的云日历。连接可查看该目标、创建一条符合当次指令的日程，以及查询本连接提交的 Action 回执。检索资料和写入归档各需相应凭据。

凭据认证连接身份，当前用户消息由可信客户端原样传给 Central。Central 按当次指令和有效 Memory 核验日程，在领取 Action 时复核连接和目标权限。用同一连接和请求 ID 查询原回执，凭 `succeeded` 和供应方事件 ID 确认创建。撤销阻止新请求和未领取的 Action，已领取的 Action 以实际回执为准。见[外部 Codex 创建日程](connections.md#外部-codex-创建日程)。

## 从远程 MCP 导入

在 Mote 新建 `kind:mcp` 信源，输入明确的 MCP HTTP(S) 端点和可选专用 Bearer，先发现资源，再选择导入。外部凭据只用于当次连接，不返回给浏览器、不写入信源、不持久保存；后续导入由用户明确再次发起。当前不自动订阅资源变化，也不下载二进制附件。

| Owner API | 请求 / 结果 |
|---|---|
| `POST /api/connectors/mcp/discover` | `{url,token?}` → `{resources:[{uri,name,mimeType?}],tools:[{name,title?,description?,readOnly}]}` |
| `POST /api/connectors/mcp/import` | `{sourceId,url,token?,resourceUris:[...]}` → `{imported,duplicates}` |
| 同上：显式工具读取 | 使用 `tool:{name,arguments,confirmedReadOnly:true}` 替代 resourceUris |

默认只允许公共 HTTPS 地址。URL 不接受用户名、密码、query 或 fragment；连接时解析并固定已验证的 IP，拒绝私网、环回、链路本地、IPv4 嵌入/过渡地址等目标，不跟随重定向，也不会执行远端要求的本地文件读写、sampling 或 stdio 命令。仅当明确设置主 YAML 的 `connectors.allowLocalMcp: true` 并重启时允许本机 loopback HTTP(S)，用于本机服务和测试；它不开放任意局域网目标。

snapshot/archive 模式只导入用户选中的文本资源。单次最多选择 30 个 URI、100 个文本内容块，单块最多 100,000 字符，HTTP 响应最多 2 MiB；错误、超时或不支持的二进制内容会明确失败。恢复到旧内容也产生新 revision，不能误把旧版本重试变成当前版本。

reference 模式只调用 `resources/list` 获取选中资源的元数据，不调用 `resources/read`，也不执行任何工具，存储正文严格为空。保存的 `mcp://` 标识是这次外部端点/资源的稳定引用标识，不是可自动解引用的下载地址。

只有用户明确选择、声明确认只读且上游标记 `readOnlyHint:true` 的工具才可调用。上游 annotations 是声明，不能证明第三方服务实际没有副作用；仅对可信的远端配置工具读取。Mote 自身不会把这些第三方工具注入内部查询 Agent。标准客户端方法参考 [官方 MCP 客户端文档](https://ts.sdk.modelcontextprotocol.io/client)。

## 验证边界

`npm run test:file -w @mote/server -- test/cloud-calendar-writes.test.ts` 还通过生产 manifest、正式连接器 host 与 Actions 目录/授权/派发链，使用临时生成 profile、受控 Google OAuth/API 和飞书 runner 验证云日历写入。覆盖读取与写出分离、目标日历和输入来源、撤权、停用/关闭/重启、账号变化及缺少事件身份时的未知回执。受控 gate 另覆盖写前检查等待期间的停用、目标/写授权撤回后恢复，以及已派发写入在取消后的未知回执；替身故意忽略取消以验证晚返回边界。

`npm run test:file -w @mote/server -- test/connectors.test.ts` 使用临时资料库、真实 MCP SDK 客户端/服务端、本机合成 HTTP 服务，以及可控 Google OAuth/API fixture。覆盖读写凭据隔离、写范围、证据分页、恢复旧内容、reference 不读取正文、SSRF/重定向拒绝、PKCE/state 防重放、分页失败保留游标、410 重建、取消计划时间、跨夏令时全天日程和断开连接竞态。统一查询层的合成回归使用 `npm run test:file -w @mote/server -- test/context-query.test.ts`。

这证明协议与故障路径，不代表真实 Google 账号授权、某个外部聊天产品接入或真实网络同步已验收。真实 Google 测试需要用户的 OAuth 项目与账号授权；只有实际完成之后才应报告相应结果。模型生成的记忆质量另行评估，HTTP 成功不等于内容正确。

## 应用活动与元数据（0.7.0）

`mote_search`（含 `mode="timeline"`）与 `mote_activity` 支持精确 `appId`、`source`、`collection` 筛选；分页保持筛选一致。`source=activity` 是只有应用身份、采样区间和可选设备状态的记录，没有截图或正文。`mote_activity`（`kind="screen"`）同时统计内容与活动样本，返回 `contentCaptures` 和 `activityEvents`，不能作为完成任务的证明。

`mote_search`（`mode="timeline"`）与 `mote_read`（`view="evidence"`）还提供 `appId`、`deviceId`、`durationMs`、`receivedAt`、`privacy`、`metadata`；文件与日历的稳定元数据在 `provenance.metadata` 或来源条目 `metadata` 中。通过写回工具提交来源元数据时，同一 revision 不可变，访问时间不证明人工阅读，删除观察不等于实际删除。详情见 [元数据语义](privacy-and-metadata.md)。

## 飞书文档与日历

中央「设置 → 飞书」支持部署预先准备固定 CLI（Lark 1.0.98；DWS 1.0.64），不回退到全局可执行文件、应用配置、扫码只读授权、范围选择及周期归档。使用统一信源版本链；详情和实际边界见[飞书接入](lark-integration.md)。
