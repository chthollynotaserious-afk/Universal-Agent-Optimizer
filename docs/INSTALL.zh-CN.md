[English](./INSTALL.md) | [简体中文](./INSTALL.zh-CN.md)

# 安装与诊断指南

## Windows 普通用户

GitHub 的 Source code 是开发源码。Lite 便携版尚未正式发布。已有候选包请完整解压，先看「使用说明.html」，再双击「首次使用.cmd」。仅适合能修改 API 地址的本机客户端，网页和官方手机聊天无法直接接入。无需把密钥或文件发给模型。

## 开发者 · Windows PowerShell

在源码根目录运行，需 Node 20+。以 DeepSeek 为例，保留代理窗口。

```powershell
node .\bin\uao.js setup --mode proxy --provider deepseek --upstream https://api.deepseek.com --yes
node .\bin\uao.js proxy --port 8787
```

备份原地址，改为 `http://127.0.0.1:8787/v1`。密钥留在客户端。发一条消息后对照 /metrics 的 billing.upstreamAttempts 与 successfulResponses 增量，/health 仅说明服务存活。恢复原地址确认直连后再 Ctrl+C。不要运行同名的 npx uao。

代理优先读取参数，其次为 UAO_UPSTREAM_URL、UAO_PROVIDER、UAO_HOST、UAO_PORT，最后读取保存值。配置文件依次取 --config、UAO_CONFIG_PATH、~/.uao/config.json。代理命名配置默认用 ~/.uao/profiles/名称.json，setup 和 proxy 要传相同的 --profile。切换服务时同时指定上游和 provider。缺失或损坏请重跑 setup。诊断指定实际 --config，勿用 DSH 的卸载命令移除代理配置。


## 1. 包发布状态重要说明

使用当前项目源码，避免运行同名无关包 `npx uao`。以下命令均在仓库根目录执行。请确认所用版本含配置读取修复。

## 2. 本地 / 开发环境安装（当前预发布可用路径）

```bash
git clone https://github.com/chthollynotaserious-afk/Universal-Agent-Optimizer.git
cd Universal-Agent-Optimizer
node bin/uao.js --help
```

## 3. 交互式安装向导（`uao setup`）

运行交互式安装向导（或使用 `--yes` 进行非交互式安装）：

```bash
# 本地 HTTP 代理模式（默认安全监听地址：127.0.0.1）
node bin/uao.js setup --mode proxy --provider deepseek --upstream https://api.deepseek.com --yes

# 仅预览变更，不写入任何文件
node bin/uao.js setup --mode proxy --provider deepseek --upstream https://api.deepseek.com --dry-run
```

安全默认值：
- 代理默认绑定 `127.0.0.1`（绝不默认绑定 `0.0.0.0`）。
- 代理转发原客户端认证头，密钥不写入代理配置。
- 修改任何已有配置文件前都会先创建备份（`*.uao-backup-*`）。

## 4. DSH（DeepSeek Harness）Bundle 安装

请务必先在一次性测试 Profile 中验证（绝不直接修改正在使用的生产 Profile）：

```bash
# 1. 打包核心包与 DSH Bundle
mkdir -p /tmp/uao-pkg
npm pack --pack-destination /tmp/uao-pkg
npm pack ./packages/dsh-bundle --pack-destination /tmp/uao-pkg

# 2. 在一次性 Profile（如 uao-test）中通过 dsh plugin add 安装
dsh plugin --profile uao-test add /tmp/uao-pkg/universal-agent-optimizer-dsh-2.0.0-alpha.2.tgz

# 3. 验证 Bundle 登记与 Cordis Patch 生效情况
dsh --profile uao-test --dump-config
```

预发布本地测试说明：由于 `universal-agent-optimizer` 尚未发布到 npm，在测试 Profile 中执行 `dsh plugin add` 前，需在该测试 Profile 的 `pnpm-workspace.yaml` 中添加 `overrides` 将 `universal-agent-optimizer` 指向本地打包的核心 `.tgz`。

## 5. 环境诊断（`uao doctor`）

```bash
# 人类可读双语输出（--lang auto|en|zh-CN）
node bin/uao.js doctor --lang zh-CN

# 机器可读 JSON 输出（Key 与错误码语言无关）
node bin/uao.js doctor --json

# 检查指定 DSH Profile
node bin/uao.js doctor --profile uao-test
```

可能的总体状态：`verified`、`partially_configured`、`unsupported`、`not_installed`。

## 6. 安全卸载（`uao uninstall`）

```bash
# 预览卸载内容
node bin/uao.js uninstall --dry-run
```

代理用户先恢复客户端原地址。以上命令仅预览卸载。DSH 的 `uninstall --profile` 会操作插件，切勿把它当成停止本地代理的命令。

## 7. 接入你的 Agent 或 IDE（可直接复制）

### 7.1 本地代理（任意 OpenAI / Anthropic 兼容客户端）

```bash
# 终端 1：启动代理（API Key 仍留在你自己的客户端里）
node bin/uao.js proxy --port 8787

# 终端 2：打印可直接粘贴的片段（不落盘）
node bin/uao.js print-config --client openai-compatible      # OPENAI_BASE_URL=http://127.0.0.1:8787/v1
node bin/uao.js print-config --client claude-code --json     # ANTHROPIC_BASE_URL=http://127.0.0.1:8787（不带 /v1）
node bin/uao.js print-config --client cursor                 # Models settings: "Override OpenAI Base URL" (menu location varies by version)
node bin/uao.js print-config --client generic                # curl 示例 + /health
```

Claude Code 需用 `--upstream https://api.anthropic.com` 启动代理（对应 `POST /v1/messages`）。`uao setup --mode proxy --client <name>` 会打印同样的片段；加 `--write` 才会另存为 UAO 配置同目录下的 `client-<name>.snippet.txt`。绝不修改你的全局 Agent/IDE 配置。运行 `uao doctor --check-connectivity` 可检查上游是否可达，以及 shell 里的 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` 是否绕过了代理。

#### 三家直连上游的用量和可选价表

每个代理实例连接一个经过认证的上游。DeepSeek 官方使用 `--provider deepseek`，也接受 `deepseek-official`。BytePlus 国际站使用 `--provider byteplus` 并填写以 `/api/v3` 结尾的 SDK 基址。DashScope 使用 `--provider dashscope` 并填写所用地区以 `/compatible-mode/v1` 结尾的 SDK 基址。客户端仍连本地 `/v1`。直连账本以配置的 provider 确定计费身份，响应里的 provider 可能是模型厂商。

BytePlus 和 DashScope 的 Chat Completions 模型支持时，客户端可同时发送 `"stream": true` 与 `"stream_options": {"include_usage": true}`。先检查 BytePlus 文档的模型例外。DeepSeek 官方文档说明最后一个内容块自带用量。UAO 转发客户端自己的流式选项。访问 `GET /metrics` 查看完成的 2xx 响应数 `successfulResponses`、返回用量的响应数 `requests`、缺失用量的响应数 `usageMissingResponses` 和带上游费用的响应数 `costReports`。[DeepSeek Chat API](https://api-docs.deepseek.com/api/create-chat-completion/)、[BytePlus 流式响应](https://docs.byteplus.com/en/docs/modelark/streaming-output?redirect=1)、[DashScope 流式响应](https://docs.modelstudio.console.alibabacloud.com/en/model-studio/stream)。

英文安装文档提供三家的可执行 ESM 配置。示例使用 2026-12-07 核对的公开 USD/百万 token 单价，覆盖 DeepSeek 官方、BytePlus Economy Standard、DashScope 新加坡 International；适用范围、来源、峰谷时区和节假日配置见示例。实际估算前应核对账户的地区、模型、计费版本、适用期及优惠。账本把上游金额汇总在 `upstreamApiCost`，价表估算汇总在 `tableApiCost`，无可用金额的调用计入 `unavailableCostCalls`。显式缓存存储量和按张计费的生图需要各自的独立用量。[三家上游价表示例](INSTALL.md#direct-provider-usage-and-optional-price-tables)。

### 7.2 DSH Bundle

```bash
node bin/uao.js setup --mode dsh --profile uao-test --dsh-package /tmp/uao-pkg/universal-agent-optimizer-dsh-2.0.0-alpha.2.tgz --dry-run
node bin/uao.js doctor --profile uao-test
```

### 7.3 代码库（Node.js）

在使用该库的项目目录执行，将示例路径替换为实际源码目录。

```bash
npm install /path/to/Universal-Agent-Optimizer
```

```js
import { UniversalAgentOptimizer } from 'universal-agent-optimizer';
const optimizer = new UniversalAgentOptimizer();
```

## 8. 不支持什么

- `role: 'user'` 消息里携带的工具输出**不会**被压缩（仅处理专门的 tool-result 消息/块）。
- 多模态输入（图片、音频、文件）**未经验证**，请按透传处理。
- UAO **不是网关路由**：不做模型路由、回退、负载均衡或多上游分发——一个代理进程只对应一个 `--upstream`。
- Cursor 可能从其自有服务器调用模型，因此 `127.0.0.1` 代理在没有你自备隧道时可能不可达。
