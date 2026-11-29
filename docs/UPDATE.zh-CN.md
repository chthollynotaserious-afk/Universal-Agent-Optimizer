[English](UPDATE.md) | [简体中文](UPDATE.zh-CN.md)

# UAO 更新通道

`uao update --check` 读取更新清单，并显示本地版本、远端版本、是否可更新和更新说明。`uao update`
会安装可用版本；`--channel alpha|stable` 选择通道（默认 `alpha`）。`--auto` 是脚本显式调用的无交互模式。
CLI 不会在启动时检查更新，不会安装定时任务、服务或后台更新器。

## 更新源与镜像目录

更新源按 `src/cli/update-sources.js` 中的顺序逐个尝试：先 GitHub Raw 静态镜像，再 GitHub Releases。
清单或压缩包下载失败会依次回退。可用 `UAO_UPDATE_MIRROR_URL` 和 `UAO_UPDATE_RELEASE_URL` 覆盖地址；
设置 `UAO_UPDATE_OFFLINE=1` 可在本地验证离线错误提示。

在仓库克隆中运行 `UAO_UPDATE_SIGNING_KEY=<私钥.pem 路径> node scripts/build-mirror.mjs`，会生成**已签名**的
`mirror/update.json`、`mirror/uao-<version>.tgz` 和 `mirror/SHA256SUMS`。未设置 `UAO_UPDATE_SIGNING_KEY` 时
脚本拒绝运行（退出码 2）且不写任何文件：永不产出未签名清单。脚本在本地打包；发布或托管目录是单独的发布步骤。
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
| `size` | 压缩包的精确字节数（正整数，不超过 200 MiB）。 |
| `minVersion` | 可直接升级到此版本的最低本地版本。 |
| `notes` | 面向用户的更新说明，可为字符串或字符串数组。 |
| `keyId` | 签名密钥的 id；必须存在于 CLI 内置的受信公钥表中。 |
| `sig` | Base64 的 Ed25519 签名（见下）。 |

安装前必须核验压缩包摘要。Git 克隆必须没有未提交改动，并且只执行 `git pull --ff-only`。
压缩包会先解到安装目录旁的临时目录，再校验包名与版本后替换；替换失败时恢复旧目录。摘要不匹配时不会安装或替换文件。

## 信任根：签名，而不是 TLS

信任根是 **Ed25519 签名**，不是 HTTPS，也不是镜像主机。清单与哈希出自同一个地方，该处一旦被污染或劫持，
仅有哈希没有任何意义。因此 CLI 只信任由硬编码在 `src/cli/update-sources.js` 中的公钥签名的清单
（`TRUSTED_UPDATE_KEYS`，按 `keyId` 索引，当前为 `uao-update-2026-1`）。

- **签名对象：** 去掉 `sig` 的清单的规范化 JSON（键递归排序、无空白、UTF-8）；`keyId` 在被签名字节之内。
- **校验顺序（fail-closed）：** 下载清单 -> 校验 `sig` -> 通过后才读取 `tarball`、`sha256`、`size` -> 下载压缩包
  -> 校验大小与 SHA-256 -> 解包安装。任何一步失败都以非零退出，且不会向安装目录写入任何文件。
- **未签名清单一律拒绝**：包括只有正确 sha256 但没有 `sig`、`sig` 为空、`keyId` 未知或已吊销的清单。没有任何开关可以绕过。
- **防降级：** 清单 `version` 低于已安装版本时拒绝（"Refusing downgrade"）并改试下一个更新源；
  需要时显式加 `--allow-downgrade`。这同时挡住了对更旧但真实签名的清单的重放。
- **私钥：** 只存在于构建侧。`UAO_UPDATE_SIGNING_KEY` 指向**仓库之外**的 PKCS#8 PEM 文件（构建脚本拒绝仓库内的
  密钥路径，也拒绝公钥不在受信表中的密钥）。不要提交，不要写进 CI 日志。

### 密钥生成与轮换

```
node -e "const c=require('crypto'),fs=require('fs');const k=c.generateKeyPairSync('ed25519');
fs.writeFileSync(process.argv[1],k.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});
console.log(k.publicKey.export({type:'spki',format:'der'}).toString('base64'))" <仓库外路径>.pem
```

输出的 base64 SPKI 即 `TRUSTED_UPDATE_KEYS['<新 keyId>']` 的值。

1. 生成新密钥对，以新的 `keyId`（如 `uao-update-2027-1`）加入 `TRUSTED_UPDATE_KEYS`。
2. 发布一个包含新表的版本，**用旧密钥签名**，让现有安装接受它。
3. 构建改用新私钥（`UAO_UPDATE_SIGNING_KEY`）。
4. 待安装基本迁移后，在之后的版本中删除旧 `keyId`。从表里删除即等于吊销。

### 已知局限

- Git 克隆的安装只校验已签名压缩包的哈希与大小，而 `git pull --ff-only` 从 git 远端拉取，签名并不绑定该远端；
  克隆安装实际上信任的是仓库本身。
- 签名没有过期时间，攻击者可以把用户冻结在一个旧（但不低于已安装）版本上。