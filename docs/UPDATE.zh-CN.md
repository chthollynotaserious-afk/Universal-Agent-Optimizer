[English](UPDATE.md) | [简体中文](UPDATE.zh-CN.md)

# UAO 更新通道

`uao update --check` 读取更新清单，并显示本地版本、远端版本、是否可更新和更新说明。`uao update`
会安装可用版本；`--channel alpha|stable` 选择通道（默认 `alpha`）。`--auto` 是脚本显式调用的无交互模式。
CLI 不会在启动时检查更新，不会安装定时任务、服务或后台更新器。

## 更新源与镜像目录

更新源按 `src/cli/update-sources.js` 中的顺序逐个尝试：先 GitHub Raw 静态镜像，再 GitHub Releases。
清单或压缩包下载失败会依次回退。可用 `UAO_UPDATE_MIRROR_URL` 和 `UAO_UPDATE_RELEASE_URL` 覆盖地址；
设置 `UAO_UPDATE_OFFLINE=1` 可在本地验证离线错误提示。

在仓库克隆中运行 `node scripts/build-mirror.mjs`，会生成 `mirror/update.json`、
`mirror/uao-<version>.tgz` 和 `mirror/SHA256SUMS`。脚本在本地打包；发布或托管目录是单独的发布步骤。
如需固定生成时间，可设置 `UAO_RELEASED_AT` 或 `SOURCE_DATE_EPOCH`。

## 清单字段

`update.json` 是 UTF-8 JSON，必须包含：

| 字段 | 含义 |
|---|---|
| `name` | 必须为 `universal-agent-optimizer`。 |
| `channel` | `alpha` 或 `stable`，并须匹配所请求的通道。 |
| `version` | 压缩包中软件包的语义版本。 |
| `releasedAt` | ISO 日期格式的发布时间。 |
| `tarball` | HTTPS 地址或相对清单的路径。 |
| `sha256` | 压缩包原始字节的 SHA-256 十六进制摘要。 |
| `minVersion` | 可直接升级到此版本的最低本地版本。 |
| `notes` | 面向用户的更新说明，可为字符串或字符串数组。 |

安装前必须核验压缩包摘要。Git 克隆必须没有未提交改动，并且只执行 `git pull --ff-only`。
压缩包会先解到安装目录旁的临时目录，再校验包名与版本后替换；替换失败时恢复旧目录。摘要不匹配时不会安装或替换文件。
