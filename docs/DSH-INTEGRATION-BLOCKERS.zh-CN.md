[English](DSH-INTEGRATION-BLOCKERS.md) | [简体中文](DSH-INTEGRATION-BLOCKERS.zh-CN.md)

# DSH 自动接入：阻塞项与所需宿主契约

审阅基于本机安装的 `@deepseek-ai/dsh@0.2.1-rc.5` 公开类型与运行时代码；UAO bundle 当前只提供手动 `ctx.uao.prepareRequest()` / `recordUsage()` facade。本文区分“宿主已有 API”和“仍不能安全自动接入”的部分。不要把本机 `node_modules` 的存在当成 UAO 已集成或该版本已发布的证据。

## 核对结果

| 能力 | DSH 已有接口 | 为什么还不能直接自动接入 | 补完所需契约 |
|---|---|---|---|
| Wake / invocation gate | `agent/pre-step` 可返回 `{ kind: 'reject' }`；`Agent.send(message, target, wakeup)` 可由持有 Agent 的调用方发消息 | `agent/pre-step` 发生在消息已从 inbox 取出之后。DSH 类型明确说明被拒 step 的消息不会重新作为 `user/message` 发出，直接拒绝可能丢掉消息；也没有给 UAO 一个模型调用前可安全延期并重放的公开入口。消息 source 不能可靠表达 UAO 所需的 priority、user-direct 与 proactive 语义 | 在 DSH 入队/唤醒前提供公开 admission hook；事件需携带可信的 origin、priority、dedupe key，并定义拒绝/延期时消息仍可重放。否则继续保持 Planned，不拦截 `agent/pre-step` |
| Session flush | `ctx.sessions.flush(session)` 是公开的 awaited durability checkpoint；失败会 reject | 这只提供当前 session 的 flush。`Agent.session` 是只读当前 session；session store 的创建/恢复 API不会自行把正在运行的 Agent 原子切换到新 session。UAO core 轮转会生成新 `sessionId`、移动内部指针并构造 handoff，但这本身不切换 DSH Agent/session | DSH 提供或确认一个事务性 rotate contract：flush 与持久化确认、创建并恢复新 session/Agent、handoff 与待处理 inbox 转移、切换成功条件及失败回滚顺序。单独调用 flush 不能宣称完成 rotation |
| Tool registry | `ctx.tools.schemas(scope)`、agent scope 下的 `restrict()` / `guard()`，以及全局 `tools/change` 事件均存在 | API 足以读取 schema 并施加 DSH 原生限制，但当前 bundle 未把 UAO 的场景、允许/拒绝策略映射到这些接口。`restrict()` 只约束全局工具的可见集合，改变会影响模型看到的工具；未定义策略时自动套用可能改变现有 profile 行为 | Lead/主人确认哪些 scene/allow/deny 规则可由 UAO 自动应用、默认模式是否只观察、配置变化时如何撤销和重算；确认后可只通过 DSH 的公开 `schemas/restrict/guard` API 实现，不能改写 registry 内部状态 |
| Context ACL | DSH agent 有独立 scope，`UserMessage.source.kind` 可标识 producer；session id 可用于会话隔离 | DSH 消息接口没有 UAO ACL 所需的可信 `tenantId`、`scope`、`isOwner`、`isAdmin` 身份声明。agent/session scope 不是用户授权身份，不能推断为 owner/admin 或跨会话共享许可 | Host/调用入口提供可信身份与租户映射、跨 session 的授权规则，以及 records 的来源/敏感级别约定；映射完成前保持 ACL Planned，并 fail closed |

## 源码证据

- 审阅所依据的 DSH 包版本：`@deepseek-ai/dsh@0.2.1-rc.5`（本机安装目录的 `node_modules/@deepseek-ai/dsh/package.json`）；agent、session、tools 包均为同一版本。
- `@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts`：`agent/pre-step` 在约 294–310 行定义 reject/enter waterfall；约 268–271 行说明拒绝的 claimed message 不会重新发出。`@deepseek-ai/dsh-llm/lib/types/message.d.ts` 约 95–108、143–146 行定义可扩展 producer source，但没有 UAO 的 priority/身份字段。
- `@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts` 约 139–157 行：Agent 暴露只读 `session`、`inbox`、`send()` 与 `cancel()`。
- `@deepseek-ai/dsh-session/lib/types/index.d.ts` 约 26–70 行：`sessions` 服务、`session/event` 与 awaited `session/flush` 事件；约 371–483 行的 `SessionStore` 文档说明持久化由 lifecycle writer 挂接，`flush(session)` 是唯一 durability checkpoint 入口。
- `@deepseek-ai/dsh-tools/lib/types/index.d.ts` 约 94–102、527–656、691–712 行：`tools/change`、`ToolRuntime.restrict/guard/schemas` 公共契约。UAO 兼容矩阵目前也把 DSH 的 invocation 标为 Planned、session rotation 标为 Partial、ACL 标为 Planned：见 [docs/COMPATIBILITY.zh-CN.md](./COMPATIBILITY.zh-CN.md)（英文版 [docs/COMPATIBILITY.md](./COMPATIBILITY.md)）第 16–18 行。

## 当前可执行结论

不在 DSH bundle 中猜造 wake、session-replacement 或身份接口。session flush 与 tool registry API 的确存在，但它们不足以单独完成端到端安全接入。拿到上表所需契约后，再在 bundle 中增加窄适配；在此之前，兼容状态应继续按 Partial/Planned 描述。
