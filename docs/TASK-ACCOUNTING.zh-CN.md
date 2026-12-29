[English](TASK-ACCOUNTING.md) | [简体中文](TASK-ACCOUNTING.zh-CN.md)

# 按已完成任务核算费用

先看[真实数据回放及可复算结果](../benchmarks/task-accounting/RESULTS.zh-CN.md)。同一批 10,448 条回执重复投递后，候选版本仍只记录 10,448 次。默认和参考配置均未观察到额外的工具输出 token 节省。

## 合成接入示例

从本分支仓库根目录用 Node.js 20 或更新版本运行 [离线示例](task-example.mjs)。示例使用 ESM 和合成数据，无需密钥、模型、代理或额外依赖。

```sh
node docs/task-example.mjs
```

第一次尝试被拒绝，费用为 0.001 USD。宿主决定回退，第二次费用为 0.003 USD，成功回执重复上报一次。结果应为 **2 次调用、1 次回退、1 个完成的任务**。每完成任务成本为 0.004 USD。模拟扣款 0.005 USD，仍有 0.001 USD 未解释。以上数字仅用于检查计算。

## 接入前置条件

| 功能 | 宿主提供 | UAO 的处理 |
| --- | --- | --- |
| 会话交接 | 复用同一优化器。发送实际用到的 `prepared.handoffText` 和增量，把原 `prepared` 传回 `afterResponse` | 接受后提交交接和静态状态。旧会话和过期准备的迟到费用单独记账 |
| 工具结果 | 通过 `manageToolResult` 提交原文，需要引用时保留同一留存实例 | 将保护字段、引用和回读提示全部算入。字符数和估算 token 数都减少才采用候选 |
| 轻量建议 | 用宿主已有分类提供下文的明确信号 | 默认关闭。只在唤醒获准后计算，宿主决定是否采用 |
| 唤醒和增量记忆 | 每个事件一个 `eventId`，同一批次共享 `dedupeKey`。可变条目携带版本 | 被拦下或仍在评分的普通批次可由新直接消息升级。重复事件和已放行批次仍被拦截 |
| 任务报告 | 每个逻辑任务一个不透明的 `taskId`，每次调用标明实际 `taskPath`、模型、提供商和用量，最终上报交付结果 | 在同一 `agentId` 下串联回退，分别统计模型接受、任务完成和费用 |

## 参考配置

下表由一组去标识化的宿主参数改写。请用同类任务验证成功率、响应时间和费用后再调整。实际运行选项见[示例源码](task-example.mjs)。

| 适用位置 | 示例值 | 生效条件 |
| --- | --- | --- |
| 优化器 `taskAdvice` | `{ mode: 'shadow', maxInputChars: 240 }` | 先在审计中检查 `task_advice`。切到 `advisory` 才在 `beforeWake` 结果中返回 `suggestion` |
| 优化器 `retention.maxInlineChars` | 普通输出 2000，文件输出 4000 | 每个留存实例一个阈值。需要不同阈值时由宿主区分实例 |
| 请求 `dedupConfig.refreshEveryTurns` | 群聊 12，单聊 25 | 每次调用 `prepareRequest` 时按会话传入。轮转或强制刷新会提前重发 |
| 独立轻量会话 | 最多 8 轮 | 可在专用优化器的 `lifecycleLimits` 设置 `groupMaxTurns` 和 `defaultMaxTurns`，不要影响完整路径 |
| 宿主轻量策略 | 最多 15 条近期消息，回复最多 60 字，超时 15 秒，禁用工具 | 由宿主实现。UAO 不改写消息、不执行路由或超时重试 |

`task.type` 须为 `chat`，`inputChars` 须为限额内的正整数。`requiresTools`、`requiresHistory`、`hasMedia`、`hasFiles`、`hasLinks`、`sensitive` 都必须明确为 `false`。缺项、紧急事件、回退以及其他任务类型均建议完整路径。命令、推理和记忆检索应由宿主标成独立类型。只传分类信号即可。

## 回执与撤回

- 同一回执复用 `agentId`、会话键、会话代次、`requestId`、`attemptId` 和 `step`。省略请求号时，使用 `prepareRequest` 生成的值。真正的重试换 `attemptId`，多步工具链递增 `step`，回退保持同一任务号。缺少准备结果且未传请求号时无法判重。
- 用 `accepted: true` 表示上游已接受，拒绝用 `false`，发送结果未知用 `'unknown'`。未知时先由宿主核实，库不会自动重发。异常和拒绝保留交接。兼容旧接口时，首次仅提供非空用量且无错误按已接受处理。已标未知的尝试需明确确认。
- 用量和接受回执可分开上报。未收到用量时 `afterResponse` 返回 `null`，首次非空用量计费，包括被拒绝的付费尝试。最终送达后用 `recordTaskOutcome` 单独上报。保留原有 `agentId`。
- 给 `contextItems` 使用稳定 ID。可变条目更新 `version` 或 `contentHash`。撤回用 `{ id, retracted: true }`，宿主处理 `emittedItems` 中的撤回标记并清理源记录。历史前缀仍保持原样。仅传 ID 的条目沿用不可变语义。
- 内置留存和插件候选没有净收益时返回原文，`deltaChars` 和 `deltaTokens` 表示候选减原文。若有 `originalRefId`，可用 `retrieveToolResult(id, { maxChars })` 回读，默认上限 6000 字符，检查 `truncated`。内置预览跳过结构化 JSON。

## 指标边界与隐私

`getTaskReport({ since, until, agentId, taskId, accountDebits })` 按毫秒时间戳取左闭右开窗口，分别筛选步骤的首次回执时间和最新任务结果时间。窗口内有任一记录即计入任务。只有 `completed` 计入成功，`failed`、`silent`、`undelivered`、`unknown` 均留在分母。用 `latencyMs` 上报端到端延迟。宿主可标明 `fallback: true`，同一任务同时出现轻量和完整路径也计一次回退。

`byRoute` 按提供商、模型、币种分组。`coverage` 是可计价步骤占比，上游金额、单价估算和额外开销分列。上游金额未注明币种时沿用单价表币种。额外开销应与该步同币种。原账本汇总排除外币并显示 `foreignCurrencyCalls`。只有单一已知币种、所有任务都有步骤且费用齐全时，才用含失败成本的总费用除以完成数。按提供商和币种各传一笔同期账户扣款，差额为扣款减已知 API 费用，不含额外开销。估算与差额均不能证明真实节省。

回执和任务分别默认最多保留 10000 条和 10000 个（`receiptLimit`、`taskTracking.maxTasks`）。去重只覆盖当前进程的保留窗口。跨进程或重启请在宿主侧持久化关联关系。任务报告省略任务号与消息正文。请用非个人标识作为会话键、模型与提供商标签。默认示例只使用内存。显式启用的日志、账本和留存目录可能含标识或原文，需另行设置访问控制、静态加密与清理期限。不要提交真实配置或日志。
