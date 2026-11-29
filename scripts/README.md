[English](./README.md) | [简体中文](./README.zh-CN.md)

# `scripts/` — Internal & Legacy Production Tools (Not Published)

> **Warning:** Regular users of Universal Agent Optimizer (`uao`) should **not** run scripts in this directory.

This directory contains legacy, host-specific, and one-off operational scripts retained in the Git repository for historical auditability and internal maintenance:

- **Production side effects:** Many scripts in `scripts/` and `scripts/patches/` target a specific historical host layout and perform destructive or stateful operations—such as patching host source files, modifying production configuration files, or restarting system services (`systemctl`).
- **Excluded from npm releases:** The entire `scripts/` directory is excluded from the `files` field of `package.json` and is **not** shipped in published npm tarballs.
- **What regular users should use instead:** Use the public CLI (`uao --help` / `bin/uao.js`) and the library exports documented in [README.md](../README.md).
