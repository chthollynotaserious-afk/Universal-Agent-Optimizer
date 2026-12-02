[English](PRICING_CONTRACT_NOTES.md) | [简体中文](PRICING_CONTRACT_NOTES.zh-CN.md)

# 计价与时区契约说明（CX-2）

本文档记录 `src/core/model-prices.js` 与 `src/core/cache-economics.js` 中实现的通用计价、时区、`UNKNOWN` 语义及 `bill_unit` 规范。

## 1. 时区与峰谷调度语义

此前 `isPeakAt()` 使用 `Date.prototype.getHours()` / `getDay()`，隐式依赖宿主机器本地 `TZ` 环境变量；同时契约草案不同章节在“全局 UTC”与“硬编码北京时间”之间存在语义冲突。

统一后的规范为 **按供应商及价格方案配置 IANA 时区**：

- 每张价表（以及可选的单个模型条目 `entry.schedule`）可声明：
  - `timezone`：IANA 时区字符串（如 `'UTC'`、`'Asia/Shanghai'`、`'America/New_York'`），缺省为 `'UTC'`。
  - `peakWindows`：在 `timezone` 下判定的 `'HH:MM-HH:MM'` 字符串或 `[startHour, endHour]` 半开区间数组。
  - `peakWeekdays`：星期索引数组（`0=周日..6=周六`，`7` 自动归一化为 `0`）。
  - `holidays`：在 `timezone` 下的 `'YYYY-MM-DD'` 节假日日期数组，节假日全天不计为高峰。
- `isPeakAt()` 通过 `Intl.DateTimeFormat` 指定 `timeZone` 解析时间，结果与宿主机 `TZ` 环境变量完全无关。
- `LEGACY_CNY_PRICE_TABLE` 保留 `timezone: 'local'`，仅用于向后兼容既有的本地时间单元测试夹具。

## 2. 版本化价表与 `UNKNOWN` 语义

- 价表与模型条目均携带 `price_version`、`effective_from`、`source`（`official_page`、`bill_verified`、`bill_inferred`、`source_code_unverified`、`custom`）及 `currency`。
- 未知模型或缺失单价默认返回 `priceStatus: 'UNKNOWN'` 与 `cost: 'UNKNOWN'`，禁止静默回退到其他模型。
- 仅当显式设置 `UAO_PRICE_FALLBACK=<model>`（或传入 `fallbackModel`）时才允许回退估算，且结果标记为 `estimated: true`、`priceStatus: 'estimated'`。
- `UAO_PRICE_STRICT=1` 仍保持对未匹配模型直接抛错。

## 3. 独立 `bill_unit` 计费单位

`priceBillItem()` 支持相互独立的计费单位，不混用币种，也不折算为 token：

- `token`
- `search_call`
- `image`
- `cache_storage`
- `discount`（始终作为负数或零单列）

缺失单价或非法数量时一律返回 `cost: 'UNKNOWN'`，不按 `0` 处理。
