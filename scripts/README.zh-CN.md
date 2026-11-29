[English](./README.md) | [简体中文](./README.zh-CN.md)

# `scripts/` — 内部与历史生产专用工具（不随 npm 包发布）

> **警告：** Universal Agent Optimizer（`uao`）的普通用户**不应**运行本目录下的任何脚本。

本目录包含面向特定历史生产环境的旧版一次性运维与补丁脚本，仅保留在 Git 仓库中用于历史审计与内部维护：

- **含生产环境副作用：** `scripts/` 及 `scripts/patches/` 中的多数脚本硬编码了历史宿主机路径，执行时会产生写入生产配置、原地修改宿主代码、重启系统服务（`systemctl`）等副作用。
- **不随 npm 包发布：** 整个 `scripts/` 目录已从 `package.json` 的 `files` 字段中排除，**不会**打包进公开发布的 npm tarball。
- **普通用户请使用：** 公开 CLI（`uao --help` / `bin/uao.js`）以及 [README.zh-CN.md](../README.zh-CN.md) 中记录的标准库导出接口。
