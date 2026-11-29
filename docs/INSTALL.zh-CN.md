[English](./INSTALL.md) | [简体中文](./INSTALL.zh-CN.md)

# 安装与诊断指南

## 1. 包发布状态重要说明

- `universal-agent-optimizer`（`2.0.0-alpha.2`）与 `universal-agent-optimizer-dsh`（`2.0.0-alpha.2`）**尚未发布**到公共 npm registry（`npm view universal-agent-optimizer` 返回 `E404`）。
- **请勿执行 `npx uao ...`**：npm 上名为 `uao` 的包是另一个无关的 `0.0.0` 包。
- 在正式发布到 npm 之前，请通过本地仓库或打包 `.tgz` 安装；发布后请使用显式指定包名的调用方式：

```bash
npm exec --yes --package=universal-agent-optimizer -- uao --help
```

## 2. 本地 / 开发环境安装（当前预发布可用路径）

```bash
git clone https://github.com/chthollynotaserious-afk/Agent-token-optimizer.git
cd Agent-token-optimizer
node bin/uao.js --help
```

或从本地目录全局安装：

```bash
npm install --global .
uao --help
```

## 3. 交互式安装向导（`uao setup`）

运行交互式安装向导（或使用 `--yes` 进行非交互式安装）：

```bash
# 本地 HTTP 代理模式（默认安全监听地址：127.0.0.1）
uao setup --mode proxy --upstream https://api.openai.com --yes

# 仅预览变更，不写入任何文件
uao setup --mode proxy --upstream https://api.openai.com --dry-run
```

安全默认值：
- 代理默认绑定 `127.0.0.1`（绝不默认绑定 `0.0.0.0`）。
- API Key 绝不写入配置文件，仅通过环境变量读取（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`）。
- 修改任何已有配置文件前都会先创建备份（`*.uao-backup-*`）。

## 4. DSH（DeepSeek Harness）Bundle 安装

请务必先在一次性测试 Profile 中验证（绝不直接修改正在使用的生产 Profile）：

```bash
# 1. 打包核心包与 DSH Bundle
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
uao doctor --lang zh-CN

# 机器可读 JSON 输出（Key 与错误码语言无关）
uao doctor --json

# 检查指定 DSH Profile
uao doctor --profile uao-test
```

可能的总体状态：`verified`、`partially_configured`、`unsupported`、`not_installed`。

## 6. 安全卸载（`uao uninstall`）

```bash
# 预览卸载内容
uao uninstall --dry-run

# 移除 UAO 创建的配置与/或 DSH Bundle（默认保留 Ledger 与用户自建文件）
uao uninstall --profile uao-test --yes

# 如需一并清理 UAO 生成的 Ledger/备份文件，必须显式传入二次确认参数
uao uninstall --purge-data --confirm-purge --yes
```

## 7. 接入你的 Agent 或 IDE（可直接复制）

### 7.1 本地代理（任意 OpenAI / Anthropic 兼容客户端）

```bash
# 终端 1：启动代理（API Key 仍留在你自己的客户端里）
uao proxy --upstream https://api.openai.com --provider openai --port 8787

# 终端 2：打印可直接粘贴的片段（不落盘）
uao print-config --client openai-compatible      # OPENAI_BASE_URL=http://127.0.0.1:8787/v1
uao print-config --client claude-code --json     # ANTHROPIC_BASE_URL=http://127.0.0.1:8787（不带 /v1）
uao print-config --client cursor                 # Models settings: "Override OpenAI Base URL" (menu location varies by version)
uao print-config --client generic                # curl 示例 + /health
```

Claude Code 需用 `--upstream https://api.anthropic.com` 启动代理（对应 `POST /v1/messages`）。`uao setup --mode proxy --client <name>` 会打印同样的片段；加 `--write` 才会另存为 UAO 配置同目录下的 `client-<name>.snippet.txt`。绝不修改你的全局 Agent/IDE 配置。运行 `uao doctor --check-connectivity` 可检查上游是否可达，以及 shell 里的 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` 是否绕过了代理。

### 7.2 DSH Bundle

```bash
uao setup --mode dsh --profile uao-test --yes
uao doctor --profile uao-test
```

### 7.3 代码库（Node.js）

```bash
npm install universal-agent-optimizer   # 发布到 npm 之后；此前请用：npm install --global .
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