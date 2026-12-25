# 独立中央节点部署、备份与迁移

中央节点包含 API、PostgreSQL 归档与索引、Agent 运行时和 Web 界面。采集 App 通过节点 URL 与令牌连接；中央可以独立部署在 Mac mini、Linux 服务器或 NAS。只部署中央不需要屏幕权限、端上 Qwen 权重、CMake 或 Android SDK。

配置字段、默认值、数据的真实存放位置见 [服务端配置参考](server-configuration.md)。家中 Mac mini 或服务器没有公网入站端口时，可用 [Cloudflare Tunnel](cloudflare-tunnel.md) 提供 HTTPS 入口；已有公网服务器也可使用下文 Caddy。

## 环境与私有目录

原生部署和 Docker profile 管理使用 Node.js 24。在源码目录运行 `npm ci` 和 `npm run build:libs`。使用 `node scripts/mote.mjs` 或 `npm run mote --`，显式指定 profile 和独立的 home。默认使用 dev。

| 环境 | 默认 API 端口 | 默认配置 | 数据与日志 |
|---|---:|---|---|
| dev | 47842 | `.mote/profiles/dev/mote.yaml` | 同目录 `data/`、`logs/` |
| test | 47852 | `.mote/profiles/test/mote.yaml` | 同目录 `data/`、`logs/` |
| prod | 47832 | `.mote/profiles/prod/mote.yaml` | 同目录 `data/`、`logs/` |

`--home /absolute/profiles` 将整个环境目录放到仓库外。例如 `--home /srv/mote/profiles --profile prod` 使用 `/srv/mote/profiles/prod/`。后续命令必须使用同一个 `--home`。目录包含 `mote.yaml`、`profile.json`、`data/`、`logs/`、`backups/` 和 `generated/`。环境名和目录共同生成 Docker project/volume 名称，两个不同的 `--home` 也不会共享默认卷。

初始化为每个环境生成独立的 256 bit 随机令牌，私有目录权限 0700、配置权限 0600；已存在的环境会拒绝覆盖。只有 `token` 命令主动显示令牌。`profile.json` 记录运行方式、代码版本路径或镜像、卷名与升级快照，不含令牌。

CLI 清除继承的普通 `MOTE_*`、`COMPOSE_*` 参数，只用 `MOTE_CONFIG_FILE` 选择服务端文件；设备与工具的连接信息从该 YAML 派生。普通进程环境不会覆盖 YAML，声明的密钥字段可使用 `${SECRET_NAME}`。相对路径以 YAML 所在目录解析。dev/test 拒绝 47832，并要求原生数据和日志路径留在各自目录内。直接 `npm start` 读取工作目录的 `mote.yaml`，也可显式设置 `MOTE_CONFIG_FILE`；`MOTE_ENV_FILE` 和根 `.env` 不再使用。CLI 不会自动接管或停止手动启动的进程。

`node scripts/mote.mjs config --profile prod --home /srv/mote/profiles` 可在启动前查看配置。运行后，中央「服务端配置」页面显示进程实际使用的值。原生新环境可用 `init --profile prod --data-dir /absolute/local-disk/mote` 选择资料目录；Docker 新环境用 `init --profile prod --runtime docker --volume mote-personal-data` 选择卷名，容器 YAML 使用 `storage.dataDir: /data`；命名卷选择需与 profile 的部署身份一致，在线改路径不会迁移资料。

## Mac mini / 原生 Node.js

安装 PostgreSQL 18 完整工具链（最低 17），含 `postgres`、`initdb`、`pg_ctl`、`pg_isready`、`pg_dump`、`pg_restore`、`psql` 以及 `pg_trgm`，使用向量扩展的库还需要 pgvector。将同一版本的工具放在 PATH 上或设置 `MOTE_PG_BIN_DIR` 指向其 bin 目录，使用普通用户。托管实例在 profile 内初始化，使用私有 Unix 套接字，无需启动系统服务。保留已有托管集群时，二进制主版本须与集群一致。

需要外部 PostgreSQL 时，在停止的 profile 的 `profile.json` 中设置 `"databaseUrlEnv": "MOTE_CENTRAL_DATABASE_URL"`。通过私有运行环境提供该变量，指向已绑定的当前库或为新环境预建的独立空库。连接串须明确指定数据库名及唯一主机（本地可用 Unix 套接字目录），默认端口为 5432，不读取环境中的主机或端口。首次启动时将库与原件目录的 `files/.vault-id` 配对。已有内容但没有绑定、标识缺失或不匹配时拒绝打开。请核对原始目录和连接配置，勿手工复制或重建标识。启动、备份和恢复时都要提供。不要把连接串写进 YAML、命令参数或仓库。未配置此字段的 profile 默认使用托管实例。外部部署的离线校验仍需本地完整工具链和暂存空间，工具版本须能读取源库。远程连接须使用经验证的 TLS。

### 本机环境检查

先实际执行以下命令；只找到可执行文件不代表其动态库完整：

```sh
command -v node
node --version
npm --version
```

本文使用 Node.js 24。macOS 使用 Homebrew 时，`node` 可能指向另一个主版本；即使已经安装 Node 24，终端或 Agent 也可能选错。尚未安装时可执行 `brew install node@24`，已安装则直接在当前终端选择它：

```sh
export PATH="$(brew --prefix node@24)/bin:$PATH"
node --version
npm --version
```

确认 Node 输出 `v24.`，再在同一终端执行下方 npm/CLI 命令；npm 的子命令也必须使用同一个 Node。该 PATH 设置只影响当前终端。长期服务按下文 `launchd --node` 固定可执行路径。[Homebrew 的 Node 24 配方](https://formulae.brew.sh/formula/node@24)为 keg-only，不会自动替换默认 `node`。

如果启动即出现 `dyld: Library not loaded: ...libsimdjson...dylib` 等错误，说明所选 Homebrew Node 的动态库链接失效，尚未执行 Mote。先用上面的命令选择可运行的 Node 24；如果 Node 24 本身也无法加载，再通过原安装方式修复或重装它（Homebrew 为 `brew reinstall node@24`），不要手工伪造缺失 dylib 的符号链接。

从源码安装 npm 原生依赖或 Python 源码包时，macOS 还需要 Xcode Command Line Tools。用 `xcode-select -p` 检查；缺失时执行 `xcode-select --install` 并完成系统安装提示。仅运行 Central 不需要完整 Xcode、Android SDK、屏幕或麦克风权限。

Native OCR/语音在设置中显式准备后，会把固定版本的 uv、Python 3.11、角色依赖和语音 FFmpeg 安装到私有 profile 运行根 `<profile>/media-runtime/<role>/`，无需全局安装 Python、uv 或 FFmpeg；模型权重仍位于配置的 `media.modelDirectory`，可在外盘。首次准备需要访问 GitHub Release、PyPI 和语音依赖使用的官方 PyTorch CPU wheel 源；模型下载另需当前 catalog 的固定来源。运行依赖准备完成与模型/Worker 就绪分别报告，旧 Whisper 模型不能替代当前 FunASR 四组件。普通重启不会隐式安装缺失依赖。

如果语音准备在 `dependencies` 阶段失败并报告 `command_failed`，仅凭这个错误码不能断定是缺系统软件。已知旧安装器会因 uv 的首索引策略把 PyTorch CPU 索引中的旧版通用依赖当作唯一候选，导致明明在 PyPI 存在的固定版本无法解析；修复后的语音安装器使用固定官方源之间的版本回退。应使用含修复的版本重试准备，保留已有 profile 和模型；不要靠全局 pip 安装、改版本锁或删除模型目录绕过。代理、下载失败或编译错误仍需按实际失败命令排查，不应只据此错误码归因。

### 安装与启动

```sh
npm ci
npm run build:libs
npm run build -w @mote/server -w @mote/web
npm run connectors:prepare
node scripts/mote.mjs init --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
```

如果本节点要用 Codex App Server，确保运行 Central 的系统用户可调用已安装的 `codex` CLI 并已完成登录（必要时通过 `models.codex.executable` 或 `MOTE_CODEX_BIN` 指定可执行文件路径），再在模型设置页测试连接。

编辑该环境的 `mote.yaml` 设置部署参数，然后启动。模型服务也可以启动后在 Web“系统管理 → 模型”中保存并立即应用，见[模型服务配置](model-providers.md)：

```sh
node scripts/mote.mjs start --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
node scripts/mote.mjs status --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
node scripts/mote.mjs token --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
node scripts/mote.mjs stop --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
```

`start` 启动独立后台进程，并等待经过认证的健康检查；`run` 在前台等待，适合进程管理器。`stop` 只向带有本次唯一进程标记的托管进程发送 SIGTERM，拒绝误杀复用 PID 的其它进程。端口占用会报错，不会停止占用者。普通 `start` 不提供系统级崩溃重启；长期部署使用下面的 launchd 或 Docker。

原生启动脚本（包括 `scripts/dev-server.mjs`）为子进程设置 `NODE_USE_ENV_PROXY=1`，并原样转发启动环境里的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（或小写同名变量）与 `NO_PROXY`。Node 下载请求在 `NODE_USE_ENV_PROXY=1` 下使用 `HTTP_PROXY` / `HTTPS_PROXY` 与 `NO_PROXY`；无需在每个 `mote.yaml` 中单独开启，代理地址仍由启动环境配置。

启动环境保留原有绕过规则并补齐 IPv4/IPv6 loopback，统一大小写代理变量。`launchd` 生成的 plist 会把生成时进程环境中已存在的代理变量原样写入 `EnvironmentVariables`，缺失的变量不会补造；运行仍由 `mote run` 补齐 `NODE_USE_ENV_PROXY=1`。本机语音、图像处理和 worker 健康探测另使用强制直连传输，即使直接启动中央并遗漏 `NO_PROXY`，也不会通过环境代理发送本机处理原件或授权头。

原生 stdout/stderr 先经监督进程白名单化：保留固定启动/停止事件，未知 SDK 输出只记类型与字节数。监督进程和中央诊断都按级别分段，使用同一目录与 2 GiB 总预算；各级别保留目标和容量见[日志保留决策](troubleshooting.md)。所有profile默认关闭debug 与详细过程记录。详细记录开启后最多持续 24 小时；开关、级别和截止时间经校验热应用，目录与容量修改需要重启。

### 日志分段与保留

中央（`central.<level>.YYYY-MM-DD.<seq>.ndjson`）与监督进程（`supervisor.<level>.YYYY-MM-DD.<seq>.ndjson`）分别追加各自的按日分段 NDJSON 文件，不再创建 `retention-mutex.sqlite` 或 `retention.lock` 锁文件，也不对已有日志文件逐行重命名。启动时会自动清理旧版本遗留的 `retention.lock` 与 `retention-mutex.sqlite` 文件，并继续兼容读取与按保留期清理旧格式日志。

<a id="dev-log-retention"></a>

### DEV 日志默认容量

YAML 省略 `diagnostics.maxBytes` 时按 `server.profile` 选择默认值：所有 profile 为 16777216 字节（16 MiB）。显式范围为 0.1–100 MiB。所有显式数字保持用户选择，包括转换旧 env 后写入的 2097152；配置读取不会静默迁移。

已有 YAML DEV 可主动采用默认值：

```sh
node scripts/mote.mjs log-retention --defaults --profile dev
```

命令只删除主 YAML 中的 `diagnostics.maxBytes`，通过同一原子配置写入递增 revision，保留各级别预算、总预算、内存事件数、其它字段、密钥引用及资料。它返回变更前后容量；重复执行不改写文件。运行中的中央会显示该容量需要重启，由所有者在下一次正常重启后生效。旧 `mote.env` profile 按统一配置规则先离线准备 YAML，不由此命令自动转换。

启动、采用默认值、升级和回退都先核对目标 build/image 是否支持当前 YAML 和分级日志存储。旧写入器会在停服务或恢复资料前被拒绝，不通过调小分段大小来绕过检查。调小当前版本的日志容量只会按策略删除完整旧分段，不会清空保留文件。原生预检检查目标构建模块；Docker 预检在无网络、无资料卷的临时容器中检查相同模块。

### 生成与安装 launchd 配置

```sh
node scripts/mote.mjs launchd --profile prod --home "$HOME/Library/Application Support/MoteCentral/profiles"
```

命令只生成 plist，返回 `generated` 路径和 `label`，不会安装、加载、停止任何系统服务。检查内容中的 Node 路径、仓库路径与环境路径。Node 必须是稳定的 Node 24 可执行文件；必要时加 `--node /absolute/path/to/node`，不要依赖交互 shell 的版本切换。保留该仓库路径作为控制入口，升级使用独立 release 目录。

plist 的 `PATH` 以所选 Node 所在目录开头，随后依次包含 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/bin`、`/usr/sbin`、`/sbin`，重复目录只保留第一次出现的位置。这样通过 `#!/usr/bin/env node` 启动的 CLI 也能找到该 Node。生成器不复制 shell 的 `PATH` 或登录、模型凭据；自定义 CLI 安装在其他目录时，在私有 `mote.yaml` 中用 `models.codex.executable` 指定可信的绝对路径。Node 路径必须是绝对路径，且不能含冒号或控制字符。

下面是管理员确认 plist 后自行执行的用户级 LaunchAgent 命令。将 `PLIST` 与 `LABEL` 设置为生成结果：

```sh
PLIST='/absolute/generated/dev.mote.central.prod.HASH.plist'
LABEL='dev.mote.central.prod.HASH'
plutil -lint "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl print "gui/$(id -u)/$LABEL"
# 停止并卸载该 job；不是删除配置或数据
launchctl bootout "gui/$(id -u)/$LABEL"
```

这是登录用户的 LaunchAgent，需要该用户登录；不是无人登录也运行的系统 LaunchDaemon。启用 FileVault 后的重启解锁也需要现场处理。plist 没有凭据，中央读取所选私有环境。launchd 自身 stdout/stderr 指向 `/dev/null`，中央输出保留在上述有上限日志；启动失败可用 `run` 和 `status` 检查。不要同时用 launchd 和手工 `start` 管理一个环境。

## Linux / NAS Docker

Docker profile 使用本机 Docker Engine 或 Docker Desktop 及 Compose 2.30.0 以上版本。先构建所选镜像。运行 Central 的容器进程必须有可写的私有数据卷和非 root 身份，托管数据库不支持以 UID 0 初始化。请在启动前核对所选 Docker context。

```sh
docker build --target core --tag mote-central:local-core .
node scripts/mote.mjs init --runtime docker --profile prod --home /srv/mote/profiles --image mote-central:local-core
# 编辑 /srv/mote/profiles/prod/mote.yaml
node scripts/mote.mjs start --profile prod --home /srv/mote/profiles
node scripts/mote.mjs status --profile prod --home /srv/mote/profiles
node scripts/mote.mjs stop --profile prod --home /srv/mote/profiles
```

默认 Docker profile 选择 `core`，本地镜像标签为 `mote-central:<Central版本>-core`。`core` 包含 Central/Web、PostgreSQL 18 和 pgvector、Agent/DSH SDK、插件宿主和导入运行时；构建所用的 Python/C++ 工具链不会进入该运行镜像。OCR/ASR Python 环境、FFmpeg 和固定版本 Lark/DingTalk CLI 是可选资源，只安装在 `full`。两个目标共享同一 Central 层，均不包含模型权重。直接使用 `docker build` 时也默认 core；明确构建目标可用：

```sh
docker build --target core --tag mote-central:local-core .
docker build --target full --tag mote-central:local-full .
```

两个镜像都随附 Notion 只读、Slack 归档、飞书会话和 Markdown / Obsidian 导出的官方发布包文件。登录中央 Web 后，从「插件中心 → 官方目录」选择「预览并安装」，再确认「安装此版本」。中央直接从镜像内的文件解析并安装所选版本，无需从 GitHub 下载这些包。实例配置、启用与第三方授权在安装后单独完成。

需要官方录音 CLI 或受管 OCR/ASR 环境时，初始化时显式选择 full；只选择 full 仍不启动媒体 worker：

```sh
docker build --target full --tag mote-central:local-full .
node scripts/mote.mjs init --runtime docker --profile prod --home /srv/mote/profiles --image mote-central:local-full --image-variant full --media-workers ocr,asr
node scripts/mote.mjs start --profile prod --home /srv/mote/profiles
```

`--media-workers` 接受 `none`（默认）、`ocr`、`asr` 或 `ocr,asr`，写入主 YAML 的 `media.dockerWorkers`。已有 profile 可直接编辑该数组，再执行 `start` 应用所选资源；取消的角色会先停止，`stop` 也会停止此前已选择的角色。Compose 使用独立的 `media-ocr` / `media-asr` [profiles](https://docs.docker.com/compose/how-tos/profiles/)，只有显式选择的角色参与普通启动。`profile.json` 的 `imageVariant` 记录构建目标，镜像标签不用于推断变体；`core` 选择受管媒体会在启动前拒绝，选择 full 但镜像缺少所需解释器/FFmpeg 也会明确拒绝。配置中的端口、endpoint 或 token 不启用角色。

部署媒体资源、准备模型、启用插件和授予处理权限是独立步骤。full 的 worker 即使 listener 和容器 health 正常，空模型卷仍报告模型未就绪；权重继续由现有媒体准备或离线导入流程管理。Linux 镜像不提供只适用于 Native macOS Apple Silicon 的 MLX 本地识图环境。core 保留第三方连接器代码和部署安装器，但调用缺少的 Lark/DingTalk CLI 会报告现有的依赖未就绪状态；普通启动不会自动下载 CLI 或进行账号登录。

如果系统用户不能写 `/srv/mote`，先由管理员创建并交给部署用户，不要用宽泛的全盘权限修改。中央与媒体容器使用配置文件所属用户的 UID/GID 运行，保留 YAML 的 0600 权限；一个无网络的初始化服务只初始化空卷根目录的所有权。已有非空卷的 UID/GID 不匹配时明确拒绝，不自动递归修改旧资料。支持本地 Unix Docker Engine；远程 Engine、userns-remap、rootless Engine 或 UID 为 0 的配置文件所有者均不受支持。托管 PostgreSQL 需要普通用户，rootless 映射为容器内的 0:0 时请改用原生部署。数据与结构化日志分别在 `/data`、`/data/logs`，来自该环境独立命名卷。服务端口只发布到宿主机 loopback。`start` 使用现成镜像；升级前必须显式构建或拉取指定镜像。

CLI 将 profile 的父目录挂到中央容器 `/config`，主文件是 `/config/mote.yaml`。目录挂载使设置页的原子保存和外部替换持续可见；不会生成另一份运行配置。媒体 sidecar 只读同一个目录。YAML 的 `server.port` 同时决定容器监听与 loopback 发布端口；数据与日志路径是 `/data`、`/data/logs`；模型卷的挂载目标由 YAML 的 `media.modelDirectory` 决定，初始化默认 `/models`，CLI 导入与媒体 worker 使用同一路径。该绝对容器路径不能遮蔽根目录、`/config`、`/data` 或 `/app`；更改模型路径需重启。健康检查读取同目录的私有运行 locator（只记录当前 PID、监听地址、端口和实例身份），因此保存待重启的 `server.port` 不会误判当前容器为不健康；进程退出仅清理自己的 locator。该文件是瞬时进程状态，不是第二份配置来源。每次生成的私有 `generated/secrets.env` 仅传递 YAML 中声明的环境密钥引用，普通参数不通过环境注入。根 `.env` 不参与 Compose 插值。不要公开 `compose config`、`docker inspect` 的完整输出，其中可含声明的环境密钥。Docker stdout 日志另设每份 10 MiB、最多 3 份。

镜像默认 Central 进程将 `HOME` 设为持久数据卷 `/data`，因此以 profile UID/GID 运行时，官方录音 CLI 的私有状态可写且跨容器重建保留。原生部署仍使用原来的 HOME，媒体 sidecar 的命令与环境不受影响。第三方 CLI 继续自行管理凭据；可携带资料备份不会收录 `.config`、`.dws` 等厂商 HOME 文件，完整数据卷副本则可能包含它们，必须按私有授权资料保护。

复用旧 Docker 卷时，先在旧版本停止写入并完成离线备份、保留内容密钥与私有配置。旧镜像的 UID 1000 可能与新 profile 用户不一致。确认本 profile 数据/模型卷的所有使用者均已停止后，显式执行：

```sh
node scripts/mote.mjs migrate-storage-owner --profile prod --home /srv/mote/profiles
node scripts/mote.mjs start --profile prod --home /srv/mote/profiles
```

该命令仅递归调整 metadata 声明的数据卷与模型卷所有权，不启动中央、媒体或隧道，不修改 YAML 或资料内容；发现任何使用这些卷的运行容器会拒绝。请先备份，因为这是停机后的明确所有权迁移；普通 `start` 不替用户执行它。不支持远程 Docker / userns-remap 的边界仍适用。

托管 PostgreSQL 和原件 应使用 NAS/服务器的本地块存储或本地 Docker 卷，避免多实例共享网络文件系统上的 WAL 数据库。当前是单实例、单 owner 节点。容器中的 loopback 指容器本身；外部模型服务应使用容器可达的 HTTPS 地址。

### 可选 Caddy HTTPS

在该环境 `mote.yaml` 设置 `server.tls.domain: mote.example.com`，换成自己的域名。DNS 指向服务器，服务器允许公网 80/443 到达，之后执行：

```sh
node scripts/mote.mjs tls --enable --profile prod --home /srv/mote/profiles
node scripts/mote.mjs start --profile prod --home /srv/mote/profiles
```

TLS overlay 使用固定 Caddy 2.11.4 Alpine 镜像；与中央在独立 Compose 网络中通信，证书保存在该 project 的 Caddy 卷中。Caddy 根据域名配置自动 HTTPS，见 [官方文档](https://caddyserver.com/docs/automatic-https)。该节点地址填为 `https://mote.example.com`，令牌单独填写。

已有反向代理可以保持 TLS overlay 关闭，将请求代理到 `127.0.0.1:47832`。`tls --disable` 只调整配置；已有 Caddy 容器需用该 profile 的 `compose -- down --remove-orphans` 后再 `start`，保留卷即可。自定义宿主端口可设置 `server.tls.httpPort`、`server.tls.httpsPort`，但公共 ACME 验证仍需正确转发到标准 80/443。项目不会修改 DNS、防火墙或购买域名。

### 可选 FRP 边缘静态托管（加速 Web 首屏）

通过公网 VPS + FRP 访问家中中央节点时，可将构建产物 `apps/web/dist/` 同步到 VPS，并使用仓库自带的 [deploy/Caddyfile.frp-edge](../deploy/Caddyfile.frp-edge) 由 VPS 直接提供 Web 静态资源（复用 Vite 预压缩的 `.br`/`.gz` 和 `/assets/*` 长期不可变缓存），仅把 `/api/*`、`/mcp`、`/.well-known/oauth-*`、`/plugin-pages/*`、`/oauth/*` 动态请求经 FRP 转发到内网中央节点：

- 每次升级中央节点时，同步更新 VPS 上的 `MOTE_WEB_DIST`（保持与 `build-info.json` / 中央版本一致）；缺失的旧 `/assets/*` 返回 `404` 而非 SPA HTML 回退。
- `frpc` 侧建议开启多路复用（`transport.tcpMux = true`）；中央节点已原生对 `/api/*` 响应协商 `zstd` / `br` / `gzip` 压缩，且静态资源与图片已压缩，FRP 代理规则无需额外开启 `useCompression = true`，避免重复压缩带来的延迟开销。
- 中央 API 继续由中央返回 `Cache-Control: no-store` 与实时鉴权结果，不在 VPS 侧缓存任何私密 API 响应或图片。

旧 profile 不会被自动转换。配置改造本身不删除资料；当前 epoch 8 拒绝其他代数据库，需要新的空数据目录。不要把旧 JSON/SQLite 设置作为新版本的覆盖来源。手改文件与设置页共用主 YAML；端口、目录、插件模块、媒体 worker 资源、TLS/Tunnel 启停仍需重启或对应明确 CLI 操作。

## 升级与回退

当前配置为YAML version 1，Central为backend epoch 8，Mac/Android本机格式4，便携JSON为version 2。MVP只支持当前格式；旧目录保留，程序不自动转换、清空或用旧配置覆盖当前设置。未来长期使用需要保留数据的升级方案。跨历史基线前先由对应旧版本停写并备份完整旧目录、凭据和密钥，再明确选择新目录；只有明确放弃旧资料才执行reset。

跨代时保留原目录和旧程序，选择全新 profile。遇到 SQLite 文件、旧加密格式或其他代数据库时停止操作。没有就地迁移或清库步骤。回退旧代需要匹配的程序与原资料。跨版本切换前暂停进程监督，防止旧实例重新连接。

## 备份、恢复和迁移

停止此 profile 的所有写入者，包括使用同一外部数据库的进程。备份必须放在数据目录外的新目录。为暂存库、原件和归档预留空间。操作耗时与资料量、磁盘和数据库工具有关。

```sh
node scripts/mote.mjs stop --profile prod --home /srv/mote/profiles
node scripts/mote.mjs backup --profile prod --home /srv/mote/profiles --out /srv/mote-backups/epoch8
```

工具从原生快照恢复私有暂存库，在该副本中移除连接、上传租约、安装预览、凭据状态和导入预览。备份含 `database.dump`、快照引用的 `files/objects/` 分片、来源归档批次、固定版本的插件包与 `backup-manifest.json`。保持备份私密，使用加密磁盘。资料正文和插件业务数据可能含敏感信息。主机配置、设备本地副本和第三方凭据另行保管。校验和可以检测损坏，不能证明备份来源。

### 在新的空环境恢复

选用同代程序、新 profile 和空数据目录。Docker 使用空卷与预先构建的本地镜像，初始化时加 `--runtime docker --image mote-central:local-core`。外部数据库需要新的空库和独立配置，不能指回备份源。

```sh
node scripts/mote.mjs init --profile prod --home /srv/mote-new/profiles --runtime native
node scripts/mote.mjs restore --profile prod --home /srv/mote-new/profiles --from /srv/mote-backups/epoch8
node scripts/mote.mjs start --profile prod --home /srv/mote-new/profiles
```

恢复工具检查格式代次、目录和文件类型、路径、SHA-256、分片长度与原件散列、插件包摘要和数据库内容。通过私有暂存库完成验证后发布，外部库使用单个原生恢复事务。校验失败时保留原备份，检查错误并使用干净目标。发生进程或主机中断时先检查数据库和文件目标，避免在部分发布的目录中继续写入。启动后检查归档原件、对话、来源与插件，重启再核验。重新配对设备和授权连接器，重新审核待确认导入。

### 进阶：JSON 便携归档

中央界面的 JSON 便携归档只适用于满足当前导出条件的小资料库，不包含对话历史。库中存在文件归档、图片处理成果或来源处理档案时，当前实现会拒绝导出；完整恢复请使用离线备份。当前导入只接受完整 version 2 包；MVP 阶段不自动转换旧格式。 JSON 导出不能替代完整离线备份，导出文件须按私密数据保管。

## 验证

部署测试使用临时profile、生成数据和独立loopback进程验证健康、身份隔离、备份/恢复与切换。`test:profiles`、`test:profiles:container`和更新测试是按需入口。对已构建的 core/full 镜像运行对应命令：

```sh
node scripts/test-docker-images.mjs --variant core --image LOCAL_CORE_TAG
node scripts/test-docker-images.mjs --variant full --image LOCAL_FULL_TAG
```

脚本检查 Agent/导入依赖、PostgreSQL 重启、原生快照和 HTTP、默认资源选择和 full 的 worker 切换，离线读取镜像中的官方清单并加载入口，再用空数据卷验证 Plugin Center 的解析、安装与重启后的状态。该入口不构建镜像、不安装权重或执行模型推理，仅清理本次生成的 profile、容器和卷。Docker-only 入口可用 `node scripts/test-docker-deploy-cli.mjs --image LOCAL_CORE --cli LOCAL_DEPLOY_CLI` 按需验证；测试驱动使用 Node，但传给真实宿主入口的 PATH 只有 Docker 和必需系统工具，覆盖拒绝、锁、失败恢复、备份、升级和回滚，并核对测试前后的容器/卷清单。Docker/NAS权限、公网证书、系统服务和实际目标机器必须各自验证。已有历史通过数量不代表当前部署已验收，见[测试规范](testing.zh-CN.md)。
