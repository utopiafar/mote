# 服务端配置

Central的系统配置保存在私有`mote.yaml`。网页与文件编辑共用[ConfigService](../apps/server/src/config-service.ts)的校验、revision、资源准备、原子保存和生效状态；各领域注册自己的schema和应用方式。

## 文件与运行环境

CLI命名环境读取`<home>/<profile>/mote.yaml`；直接启动读取`MOTE_CONFIG_FILE`指定文件，未指定时读取当前目录的`mote.yaml`。相对路径以YAML所在目录为基准。Docker挂载profile目录为`/config`，使用明确的容器数据路径。

```sh
node scripts/mote.mjs config --profile dev
node scripts/mote.mjs config get server.port --profile dev
node scripts/mote.mjs config set audio.refinement.mode auto --profile dev
node scripts/mote.mjs config validate --profile dev
MOTE_CONFIG_FILE=/absolute/private/mote.yaml npm start
```

`config get|set|validate` 与 `ConfigService.persist()` 均保留 YAML 注释、通过 Zod 校验并以 `0o600` 原子写入；敏感字段（如 `audio.auxiliaryAsr.apiKey`）拒绝直接写入明文，仅允许 `${ENV_VAR}` 引用。音频设置（`audio`）与主人身份档案（`identity`）均归入 `ConfigService` 统一管理；`background-model-authorization` 因需与任务及发布事务联动，持久化在中央 PostgreSQL 的 `runtime_state` 表（`key='background-model-authorization'`），不写入 `mote.yaml`。

CLI 默认选择 dev。`config` 离线读取并隐藏敏感字段，不启动服务或迁移。`profile.json` 只保存发行与进程生命周期选择。安装和 profile 创建见 [开发入口](development.md)、[部署](deployment.md)。

```yaml
version: 1
revision: 0
server:
  profile: dev
  host: 127.0.0.1
  port: 47842
storage:
  dataDir: ./data
```

未自定义的领域可省略。普通环境变量和根`.env`不覆盖YAML；只有声明的敏感字段解析`${NAME}`，缺失引用会报错。旧`MOTE_ENV_FILE`不是配置来源。普通字段不展开shell、`~`或命令替换。私有配置默认目录0700、文件0600，可能含明文凭据，不进入Git或支持包。

## 保存与生效

编辑时携带当前全局`revision`；陈旧草稿与并发修改返回冲突。相同内容不增加revision或生成任务。运行中无效文件保留最后有效值，错误不回显配置内容。

配置视图区分已保存值、当前有效值与`applied`、`restart-required`、`invalid`。准备失败保留旧配置；应用失败回滚有效投影，已保存候选可保留为失败状态。`config_commit_uncertain`表示写入结果未知，应读取实际状态处理，不能假定未保存。

| 领域 | 生效方式 |
| --- | --- |
| `models.deployment/profiles/defaults/defaultModels` | 准备成功后用于新请求；在途请求使用旧运行时 |
| `execution.*Concurrency` | 后续准入；降低名额不终止在途任务 |
| `diagnostics.enabled/debug/traceEnabled/level` | 立即应用；日志目录及容量参数需重启 |
| `connectors.syncIntervalMs` | 调整同步调度，不授予来源权限 |
| `processing.settings/policy`、`perception`、`workflows` | 按领域指纹和撤权策略应用；停用阻止不再有效的在途结果发布 |
| `actions.enabled/timeZone` | 运行时应用；设备授权仍在领域数据库 |
| `memory` | 新接纳窗口使用新设置；在途窗口保留快照，历史授权不扩大 |
| `server`、`updates`、`media`、`models.embedding/codex`、模块/OAuth/MCP配置 | 需要重启；保存不自动重启或部署Worker |
| `storage.dataDir` | 需要明确的数据搬迁；保存不移动数据 |
| 其他`storage`启动参数 | 容量、保留周期及导出预算需重启 |

完整字段、默认值和生效元数据以 [配置注册](../apps/server/src/config.ts) 和已认证配置视图为准；变更配置 schema 时须同步更新根目录 [mote.example.yaml](../mote.example.yaml) 并通过 `npm run check:config-example`。

### 宿主登记的插件领域输入

Server 内现有 [ConfigurationPlatform](../apps/server/src/plugins/configuration-platform.ts) 的 `registerDomain` 与 `ConfigService.registerPlugin` 要求注册方显式提供 `updatePaths`。它声明接受的原始输入路径，不从 Zod 内部结构、默认值或变换后的输出猜测；这不是新增的外部 SDK 导出。字段值、跨字段约束和完整有效候选仍由原 schema 校验，`fields` 继续表达原有字段元数据、敏感性与生效方式。

路径采用现有点分段写法，例如 `['enabled', 'nested.label', 'profiles.*.limit']`。中间的 `*` 匹配一个对象键或数组成员；末尾 `*` 明确开放该值的整个子树，例如 `headers.*` 或 `options.*`，不能用它代替本应关闭的嵌套对象字段声明。字面路径只允许该输入和通向它的容器，不开放其他后代。记录键可含点，由其父级通配符匹配；数组仍只接受正常索引。

分支输入可提供 `(input: unknown) => readonly string[]`，从完整、尚未解析的原始候选选择该分支的路径，不能把不同 union 分支的路径合并开放。选择函数只读候选数据，保持确定性，不调用 schema、resolver 或产生副作用；完整替换使用现有 `replace` 操作删除旧分支键，增量 `update` 保留合并语义。

API 编辑和文件重载先检查声明的原始路径，再进入 resolver、raw validator、preprocess/transform 与事务。未知路径不会进入这些回调。可选 `rawInputSchema` 仍用于独立输入验证及输入类型；它的默认值和变换结果不写入 YAML，原 schema 的输出也不反向覆盖输入。当前合同不再通过 Zod `_def` 判断预处理器是否透明：没有路径声明的公共注册会拒绝；声明完整时，opaque 预处理器同样受输入路径和完整 schema 校验。原 revision、凭据引用、prepare/publish、应用失败状态和 restart 字段规则保持不变。

## 任务快照与权限

revision是编辑版本，不是所有任务的内容版本。文件处理依实际服务、参数、处理器及输入生成指纹；相关变化拒绝旧结果，无关预设变化不使任务失效。已完成结果不因改设置自动重做，需显式重处理。

Memory策略、不可变版本、输入授权和检查点保留在领域数据库。提取与审核固定相关配置，变化可阻塞为`configuration_changed`；显式重试采用新配置并保留成功阶段。普通问答保留实际模型回执。修改模型或并发不能扩大既有读取范围。

资源准备期间不发布候选权限；各领域同步切换运行快照与 PostgreSQL 有效投影。不可逆取消、重新排队和运行时退休在事务提交后执行。数据库内的有效配置投影由 YAML 重建，不是另一份配置来源；客户端隐私、队列与本机偏好由设备维护。

## 常用边界

| 配置 | 当前默认与含义 |
| --- | --- |
| `server.host/port` | 直接启动为`127.0.0.1:47832`；CLI dev/test为47842/47852 |
| `storage.maxExportBytes` | 64 MiB，最高256 MiB；HTTP导出不替代全库备份 |
| `execution.interactiveConcurrency/llmConcurrency/memoryConcurrency` | 2／4／16 |
| `connectors.syncIntervalMs` | 900000，范围60000–86400000 |
| `media.dockerWorkers` | `[]`；Docker显式选择的受管资源，仅接受不重复的`ocr`、`asr`，需要full镜像，`start`应用 |

Central 不设资料总量配额，也不按天自动删除原件或资料。新文件来源默认归档原件，已有明确保存选择保持不变；仅保留解析内容与仅引用在来源高级设置中选择。实际磁盘、文件系统或 PostgreSQL 无法写入时，写入失败会保留诊断原因；容量耗尽返回 `507/storage_full`，已有资料和待传内容不会因此自动淘汰。单次传输、导出、处理输入及插件状态的资源边界继续按各自用途生效，诊断日志仍使用独立的保留设置。 当前配置格式不再接受 `storage.maxStorageBytes` 或 `storage.retentionDays`；旧 YAML 若仍显式声明这两个键，需移除后启动，本次不会自动改写配置或迁移。

模型设置见[模型服务](model-providers.md)。文件策略使用`processing.policy.services/profiles/rules`；插件参数受已安装处理器schema校验。模型目录与测试连接通过设置操作发起，连接测试只用合成输入，可能产生模型费用。

受管媒体依赖按`ocr`、`dialogue`、`local-image`分别准备。本地识图页面在 Native macOS Apple Silicon 上通过同一媒体准备生命周期校验和修复 Python/MLX 依赖与模型资产，完成后仅表示已准备；现有插件启用或重试操作才启动 worker，不改变后台处理授权。Central 重启后保留模型已安装的事实，依赖需再次验证时会明确显示；未启用的 worker 停止属于正常状态。默认音频页准备完整 FunASR/CAM++ 安装，不提供无内置消费者的 WeSpeaker 安装入口。`media-runtime --profile NAME --role ROLE`仍可只准备环境，不代表 Worker 就绪；权重离线导入使用`media-import --role ocr|dialogue|speaker-wespeaker|local-image --from DIRECTORY`。安装、服务就绪和插件启用分别表达，见[媒体配置](media-setup.md)。

## 日志与调试

普通诊断默认开启，debug与详细trace默认关闭；日志分段16 MiB，总预算2 GiB。显式保存的设置保持有效。详细记录含私有内容且有到期时间，支持包不包含trace正文。级别保留、接口与设备日志见[诊断](troubleshooting.md)。

## 存储、秘密与升级

托管 PostgreSQL 和原件在私有数据目录。外部数据库由 profile 的 `databaseUrlEnv` 指明环境变量名，连接串仅由运行环境提供；模型与运行配置在 YAML，账户、插件实例、配对和撤销状态归各领域。反向代理或隧道凭据保存在独立私有配置中，不混入普通归档导出。在线配置 API 仅限所有者，包含私有路径，不作为可分享的支持包。

旧 `mote.env`、`model-settings.json`、`file-processing.json` 及旧版 SQLite 运行配置不再作为权威来源，不自动删除或转换。配置升级不重置资料库。数据目录或同代恢复按 [备份与部署](deployment.md) 处理；托管 PostgreSQL 数据目录（`pgdata`）与原件存储使用本地块存储或本地 Docker 卷，避免多实例共享网络文件系统。Docker 的宿主 profile 和容器数据卷分别识别，挂载配置父目录以支持原子替换；权限检查失败不放宽保护。
