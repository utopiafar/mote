# Mote Browser

Mote Browser 是独立的 Chrome Manifest V3 扩展。它直接连接自己的 Mote 中央，Mac 客户端无需启动。两个客户端各有开关、凭据和原件。

## 从源码打包和安装

在仓库根目录使用 Node.js 24 或更新版本。新环境按锁文件安装依赖。已准备好的工作区可直接执行打包命令。

```sh
npm ci
npm run bundle:browser
```

命令输出 ZIP 的 SHA-256 和路径，默认写到 `dist/browser/mote-browser.zip`。可传 `npm run bundle:browser -- --out-dir ./dist/review` 改变输出目录。构建使用仓库内的脚本、图标和中英文文案。相同平台、工具链和锁文件下，两个空输出目录中的 ZIP 应逐字节相同。包内没有远程脚本、凭据、服务端、开发服务器依赖或原生辅助程序。

1. 将 ZIP 解压到固定目录。在 Chrome 120 或更新版本打开 `chrome://extensions`，启用开发者模式，点击“加载已解压的扩展程序”，选中直接包含 `manifest.json` 的目录。将 Mote Browser 固定到工具栏。没有应用商店或自动更新步骤。
2. 在已登录的中央打开“连接 → 新建 → Mote Browser”。核对从浏览器可访问的中央地址，远端使用 HTTPS，本机可用回环 HTTP。点击生成一次性仅采集邀请。不要复制所有者令牌、设备登录码或其他客户端的邀请。
3. 在扩展弹窗粘贴完整邀请。确认显示的中央地址，点击连接并检查 Chrome 提示。过期或错误邀请可在中央撤销后重建。配对凭据仅绑定这个浏览器的一份来源，无法浏览资料库、配置来源权限或删除历史。
4. 打开需要采集的页面，在扩展中核对当前站点和采集范围，逐站点击开关并确认 Chrome 提示。若浏览器未提供当前地址，可填写当前站点的完整源地址，扩展会重新核对活动标签页。所有站点初始关闭。请勿对涉及敏感信息的应用启用。
5. 在前台阅读或发起新消息。核对弹窗的最近已验证回执和中央中的来源、原件与资料。回执只确认中央已接收具体版本。索引、资料整理和经授权的模型处理有独立状态。配对不改变已有的模型授权设置。
6. 更新前检查待发送数量，保留安装目录和浏览器配置文件。解压新版本并在扩展管理页重新加载，刷新已打开的目标页面。换目录、卸载或清除浏览器存储可能丢失待发项和授权。先在中央撤销旧凭据。遇到无法读取的存储请保留原配置排查。

## 采集范围

- Chrome 的可选主机声明支持任意单独选择的 HTTP 或 HTTPS 网站。每次操作只请求一个协议和主机，无默认站点、全站授权或隐身采集。Chrome 的主机授权覆盖同一主机的所有端口，扩展另行限制精确来源，拒绝同主机和协议的中央地址以及冲突端口。
- 普通站点要求可识别的单篇文章。保存标题、去掉查询和片段的页面链接、前台可见摘录和已观测的停留时间。摘录最多 1600 个 UTF-16 单元，只取视口与各层滚动容器内显示的文字。登录、支付、编辑器等敏感路径与表单页面会被拒绝。网站也可能把敏感信息放在路径、标题或正文中，授权前请自行判断。
- 知乎问题页按回答自身的精确标识或结构化永久链接分开计时。正文引用其他回答的链接不能决定身份。缺少可靠身份、标识冲突或只有超出安全整数范围的数字时跳过。可见面积最大的回答累计前台停留约两秒后保存当时的可见摘录、回答链接和累计时长。持续阅读约十秒后更新同一原件的版本，之后每次累计时间翻倍再更新。普通文章也有两秒门槛，每次访问只保存一次。时间为截至最近观察的前台时长。
- 豆包和 Gemini 只接受能辨认会话、消息、角色和完成状态的页面。只在前台保留新消息已渲染的正文，双方分开存档。稳定 ID 的编辑更新同一项的版本，重新生成的新 ID 和重复文字保持不同身份。页面标注的角色未经核验，不能当成所有者身份、认可或决定。
- 站点适配代码随包发布。扩展不通过通用文章提取器读取聊天，不使用私有接口、请求拦截、Cookie 或浏览历史，不读取输入框内容、草稿、按键或剪贴板。

### 聊天为什么可能没有记录

1. 推荐使用页面中可见的发送按钮。键盘激活发送按钮或触发表单提交也可以识别。部分页面自行处理回车，此时需要在用户操作期间观察到发送控件切换为停止生成，同时新提问明确处于发送中。只有文字出现在末尾、仅有回复占位或回复停止变化，都不足以确认发送。
2. 每次发送只关联一个新的提问。新建会话时等待网站分配链接，只在同一页面、同一列表和同一提问身份仍然匹配时接续，并重新检查授权与对话排除。打开旧会话、切换页面、刷新、重新允许采集或网站延迟加载的历史都不会触发补录。
3. 豆包需要能辨认的发送状态，Gemini 需要已确认的提问行。助手回复须有明确完成标记或已经显示的回复操作控件。生成中、取消、报错、隐藏操作栏和未完成占位均不作为最终回复。切到后台后到达的内容不会补录。已确认的提问仍在原处且回复在返回前台后才首次出现时，可以继续接收回复。
4. 缺少稳定标识、发送动作、正文或完成信号时可能漏收。弹窗会提示无法识别的布局。网站完全重建列表、页面只使用自定义按键逻辑、长时间没有分配会话地址、切换账号或网站更新都可能中断识别。请用新消息复核，历史内容不会事后导入。

## 暂停、撤权和清理

| 操作 | 影响 |
| --- | --- |
| 关闭某站点或在 Chrome 移除其授权 | 停止该站点，移除其未发送内容，其他站点可继续工作。 |
| 暂停 | 停止全部站点，清除全部未发送内容，保留已允许的站点。恢复后只采集新内容。 |
| 排除本对话 | 只阻止当前会话，并清除其待发消息。再次允许后只采集后续新消息。 |
| 在扩展断开 | 清除本地凭据、待发内容、开关和回执，尝试撤销中央凭据。离线或失去中央权限时须在中央核对并撤销。 |
| 在中央断开 | 立即撤销该采集凭据。离线扩展在下一次请求被拒后停止并清理。以上操作都保留已归档原件，已被中央接收的在途请求也可能留下原件。 |
| 所有者删除历史 | 在向导中核对来源 ID、站点或该来源全部站点、归档版本数，再单独确认。范围包括旧修订，范围变化需刷新。沿用中央遗忘流程撤回关联资料。Chrome 自身历史、Mac 原件和其他来源不受此操作影响。删除不阻止新采集，需停止后续写入时请先关闭站点或断开。 |

### 同步失败时

待发项和拒收项合计最多 128 项和 4 MiB，仅保存在当前扩展的本地存储。达到上限时保留现有条目并停止接收。完成待发项、处理拒收项后，点击“继续采集新内容”。未保存的观察不会补录。

- 离线、临时服务故障、来源暂停或回执不符时保留原版本。可点击“立即重试”，后台闹钟和重启也会重试。重复接收仍须核对来源、外部 ID、版本和原件 ID。中央已删除版本的 410 响应单独提示，不会显示为新回执。
- 如果中央拒收某次写入（HTTP 400、413、415 或 422），扩展将该条保留在本机并停止重发，继续发送其他条目。弹窗分别显示拒收数量、最早一条的站点与观察时间，以及最近一次真正收到的已验证回执。核对后可逐条点击“丢弃这条本地拒收记录”。此操作无法撤销，不会删除中央历史。包含 NUL 或孤立代理字符的文字会在入队前跳过并提示。
- 关闭站点、撤权、排除对话和暂停同样会清除对应的本地拒收内容。每个会话的下一顺序号单独保留，避免重新启用后与已归档顺序冲突。升级时沿用本机仍可识别的旧位置，不改写既有回执和原件。断开将清除这些本地状态，重新配对不会将队列或回执交给新来源。

## 在中央查阅和撤回

1. 在资料库按来源浏览。普通文章和回答的默认列表在当前范围内按来源和规范化标题显示最近一项，空标题使用页面链接。输入关键词可分别查找每次阅读。同一浏览器的会话按会话标识、页面和消息顺序组织，顺序每 128 个编号分一段。只有一条记录或无法完整组织时保留单条资料。编辑仅替换当前版本，原件仍各有回执。页面角色未经核实。
2. 在搜索中打开命中，或从资料发起 Ask 再打开引用。资料正文有自己的稳定证据 ID，原件另有采集 ID。正文区间与原件通过成员关系关联，引用保留读取依赖。材料中的用户自称和助手建议都不能证明所有者已作决定。
3. 配对和授权站点不会打开模型处理。自动记忆仍取决于现有模型许可、来源选择和配方。提取固定到获准的单条正文，聚合会话不会再触发一次。查看证据时可核对正文区间、原件和页面。
4. 在「浏览足迹」选择日期。已启用的插件按当前读取权限和排除设置展示文章和回答，不将聊天计入阅读。相同来源、设备和规范化标题归为一项，按当前版本累计前台时间。足迹取所选范围内最新 500 项，每组最多列出最近 100 条原件链接，超过时标明截断。标题归组不代表语义相同。这些数据从原件即时汇总，打开页面不会为此发起模型分析。
5. Mac 仍独立保留原件。宽范围检索中，仅当可用的 Browser 文章或回答与 Mac 辅助功能记录的页面链接去掉查询和片段后相同、正文完全一致，且记录时间相差不超过十秒，才优先显示 Browser。限定 Mac、不同页面或时间、混合屏幕片段仍独立处理。自动提取只有在相同配方已获授权且桌面片段只含这一条文字记录时才让位。不会转移授权或合并原件。
6. 在中央停用来源会暂停其当前证据读取，恢复后重新检查授权。断开采集凭据只停止新的同步。所有者仍可核对历史范围并执行遗忘。按站点遗忘后，该站点的关联引用、资料、记忆证据和足迹应一并撤回，其他站点及独立的 Mac 记录继续按各自权限显示。

## 隔离验证

使用完整 PostgreSQL 18 工具链和独立的 Chrome for Testing 可执行文件。将 `MOTE_BROWSER_CHROMIUM` 设为其绝对路径。不要指定日常用户目录。测试自建临时浏览器配置和回环中央，站点文档均由测试进程在本地合成，外部 DNS 禁用。运行时用例从 ZIP 加载真实扩展。请分别记录构建、独立对照、权限、各站点及回执结果。

```sh
unset MOTE_DATABASE_URL
npm run build:libs
npm run bundle:browser
npm run typecheck -w @mote/server
npm run typecheck -w @mote/web
npm run check:architecture
npm run check:i18n
node --test packages/shared/test/browser-evidence.test.mjs packages/agent/test/browser-evidence.test.mjs packages/agent/test/attribution-context.test.mjs
npm run test:file -w @mote/server -- test/browser-source-http.test.ts test/browser-source-metadata.test.ts test/browser-pairing-http.test.ts test/browser-management.test.ts
npm run test:file -w @mote/server -- test/browser-discovery.test.ts test/browser-memory.test.ts test/browser-origin-delivery.test.ts test/browser-footprint.test.ts
npm run test:file -w @mote/server -- test/context-query.test.ts test/ingest-convergence-and-dedup.test.ts test/model-authorization-memory-wait.test.ts test/memory-attribution-admission.test.ts test/downstream-insight-plugins.test.ts test/insight-authorization-and-exclusions.test.ts
npm run test:file -w @mote/server -- test/material-memory-work.test.ts test/automatic-memory-recipes.test.ts test/query-material-reference.test.ts test/conversation-history-retention.test.ts
npm run test:file -w @mote/web -- test/browser-source-journey.test.ts test/browser-footprint-journey.test.ts test/library-browser.test.ts test/downstream-insight-plugins.test.ts test/insight-plugins-ux.test.ts
node --test scripts/browser/lifecycle.test.mjs scripts/browser/rejected-items.test.mjs scripts/browser/package.test.mjs
export MOTE_BROWSER_HEADFUL=0
node --import ./apps/server/scripts/test-environment.mjs --import tsx --test --test-concurrency=1 scripts/browser/runtime-controls.test.mjs scripts/browser/permission-contract.test.mjs
node --import ./apps/server/scripts/test-environment.mjs --import tsx --test --test-concurrency=1 scripts/browser/runtime.test.mjs scripts/browser/discovery.test.mjs scripts/browser/spa-focus.test.mjs
node --import ./apps/server/scripts/test-environment.mjs --import tsx --test --test-concurrency=1 scripts/browser/session-order.test.mjs scripts/browser/chat-boundaries.test.mjs scripts/browser/reading-boundaries.test.mjs scripts/browser/delivery-isolation.test.mjs scripts/browser/client-signals.test.mjs
```

分别报告以下三种证据。保留失败和跳过项、浏览器版本及原始日志，禁止预置授权。

- `request only` 从原样解压的发布包观察真实按钮手势和调用原生 `chrome.permissions.request` 时请求的精确主机。观察到请求不能证明 Chrome 已允许访问。
- `synthetic` 只在一次性副本中固定离线夹具主机，用从空集合开始的合成对话框替换弹窗和工作线程的权限依赖。它验证每次手势、拒绝、允许和撤销后的行为。其余弹窗逻辑、MV3 工作线程、页面脚本、本地队列及隔离中央均真实运行。SPA 用例覆盖排除、切换会话、后台到达和恢复焦点后的首条消息。该模式没有验证 Chrome 原生授予或撤销主机权限。
- `manual native` 需要有界面的 Chrome 和未修改的包，使用全新的一次性配置，人工核对并响应浏览器提示。无头模式跳过这些用例。原生许可或拒绝、从 Chrome 设置撤销及实际权限变化仍须分别验收。

新会话边界测试使用两套独立构造的匿名页面、浏览器鼠标点击和分批渲染。表单用例模拟用户激活后触发标准提交事件，不能证明真实站点的回车快捷键有效。阅读负例在前台持续 3.6 秒并检查上传请求和本地队列。127 条分组边界用合成观察进入队列，经过真实回执和资料库分页回读。测试没有在浏览器中执行 127 次发送。400 和 503 来自本地故障夹具，其余健康条目仍须取得隔离中央的真实回执。

```sh
MOTE_BROWSER_HEADFUL=1 node --import ./apps/server/scripts/test-environment.mjs --import tsx --test --test-concurrency=1 scripts/browser/runtime-controls.test.mjs scripts/browser/permission-contract.test.mjs scripts/browser/runtime.test.mjs scripts/browser/discovery.test.mjs scripts/browser/spa-focus.test.mjs
```

## 站点漂移与发布前手工复核

合成 DOM 仅覆盖声明的结构。真实登录态验证需要独立授权、专用测试账号和全新隔离环境。不要使用个人资料或真实对话。记录浏览器版本、站点版本或日期、界面语言、可见结构与结果，不记录登录材料、页面原文或令牌。

1. 在全新安装中先拒绝原生提示，核对无新增权限和写入。再分别同意中央与一个目标主机。检查其他站点、隐身窗口和后台标签页。
2. 在知乎两条回答之间滚动、切换焦点、返回。核对独立链接及前台时间。普通文章检查标题、摘录、链接清理、非文章和表单拒绝。
3. 在两个聊天站点分别验证已有会话分批加载、新建会话分配地址、按钮与回车提交、长回复、暂停生成、取消、相同文字、编辑、重新生成、切换会话、失焦、页面刷新和对话排除。核对原件角色、顺序和全文，检查旧修订中也没有失败、取消或未完成内容。布局缺失时应停止并告知，先补充匿名合成结构和回归用例，再按站点更新随包适配器。
4. 验证离线重试、关闭站点、工作线程重启、撤销凭据、切换测试中央及所有者按站点删除。核对其他独立来源仍可读。另行验收搜索、Ask 引用、授权记忆、足迹聚合及撤回，不以入库回执代替这些检查。
