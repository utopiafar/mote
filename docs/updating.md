# 更新与回退

Central、macOS、Android独立更新。Android 可在应用内「应用更新」直接检测 GitHub Releases、自动下载并触发系统安装确认（Dev 检测 `android-dev-*`，正式版检测 `android-vX.Y.Z`，预览版检测 `android-vX.Y.Z-beta.N` 及更高正式版），校验 SHA-256、APK 签名、同证书、包名与递增 versionCode；Desktop Dev 从对应 Dev Pre-release 下载 ZIP，Central Dev 使用 Actions Artifact。具体产物见[发布](releasing.md)。

## 格式与资料

MVP 维护一个当前格式：Central epoch 8（PostgreSQL 18，最低 17），Mac/Android 本机格式 4；当前 wire 1、Ingress 2、便携归档 v2 各自独立。不兼容时保留旧数据并拒绝打开，不自动转换、清空或卸载。未来长期使用需要保留资料的升级路径，见 [开发入口](development.md#format-and-upgrade-stages)。

更新前保留完整一致性备份和单独的私有配置/密钥。普通HTTP资料导出不替代全库备份。旧格式使用匹配的程序和原目录；不要让新版本直接接管不兼容的旧库。

历史发布中的旧权限别名、旧epoch、旧媒体引擎和旧更新通道不自动延续到当前版本。新默认/重建不补授历史模型权限；重新组织和收费语义重做分别判断。先升级提供新协议的Central，再使用依赖该协议的新客户端，不能靠丢弃待传资料绕过不兼容。

## Mac与Android

Mac按构建身份和架构下载ZIP，退出目标App后替换应用包，保留包外资料目录。Dev与Prod分开，精确dev运行profile使用文件凭据，Prod保留系统保护。覆盖更新可保留同一当前格式的配置和队列。

Android覆盖同一包名需相同签名证书及递增的versionCode；Dev、Prod、Test身份独立。更新可能中断投屏，恢复遵守系统权限和后台规则。不能用卸载绕过签名或版本冲突。

## Central

下载central组件源码包或检出对应标签，在独立目录构建：

```sh
npm ci
npm run build:libs
npm run build -w @mote/server -w @mote/web
```

需要连接器运行时时再运行 `npm run connectors:prepare`。同代更新与回退由管理员通过 CLI 显式停止、备份、切换构建/镜像并重启（`scripts/mote.mjs` 不提供自动 `upgrade`/`rollback` 子命令）：

```sh
# 1. 停止当前运行实例并完成离线一致性备份
node scripts/mote.mjs stop --profile prod --home /srv/mote/profiles
node scripts/mote.mjs backup --profile prod --home /srv/mote/profiles --out /srv/mote-backups/before-update

# 2. 切换代码目录并构建（或构建/拉取新 Docker 镜像），确认 profile.json 中的 `release` 或 `image` 字段指向新版本后再启动
node scripts/mote.mjs start --profile prod --home /srv/mote/profiles
node scripts/mote.mjs status --profile prod --home /srv/mote/profiles
```

非 CLI 托管进程（如 launchd 或自建进程管理器）先由管理器停止并备份。配置升级不重置数据库，旧 env/JSON 配置需明确准备 YAML。直接启动由 `MOTE_CONFIG_FILE` 或当前目录 YAML 选择配置，普通环境变量不覆盖。

同代回退时，先停止新版本，另建新的空 profile 目录并通过 `node scripts/mote.mjs restore --profile prod --home /srv/mote-rollback/profiles --from /srv/mote-backups/before-update` 恢复升级前备份（或切回旧版构建与原备份目录），避免在部分写入的目录中直接覆盖。跨代回退须恢复完整旧目录和匹配旧程序，不能让旧程序读新格式。离线备份不包含主机私钥与外部连接器授权（恢复后需重新配对设备和连接器）；若回退的是历史旧代加密资料，需另行保留当时对应的密钥。媒体运行时和模型单独管理，见 [媒体配置](media-setup.md)。完整操作见 [部署与回退](deployment.md#升级与回退)。

下载完成不等于已安装；启动后核对程序版本、有效配置和待同步资料。验证按实际范围选择，历史构建或设备结果不冒充本次升级证据。
