[English](PRICING_CONTRACT_NOTES.md) | [简体中文](PRICING_CONTRACT_NOTES.zh-CN.md)

# Pricing & Timezone Contract Notes (CX-2)

This note documents the generic pricing, timezone, `UNKNOWN`, and `bill_unit` semantics implemented in `src/core/model-prices.js` and `src/core/cache-economics.js`.

## 1. Timezone & Peak-Schedule Semantics

Previously, `isPeakAt()` used `Date.prototype.getHours()` / `getDay()`, which implicitly depended on the host machine's local `TZ` environment variable, while draft contract sections conflicted between global UTC and hardcoded Beijing time.

The unified rule is **provider- and schedule-scoped IANA timezones**:

- Each price table (and optionally each model entry via `entry.schedule`) declares:
  - `timezone`: IANA timezone string (e.g. `'UTC'`, `'Asia/Shanghai'`, `'America/New_York'`), defaulting to `'UTC'`.
  - `peakWindows`: array of `'HH:MM-HH:MM'` strings or `[startHour, endHour]` half-open intervals evaluated in `timezone`.
  - `peakWeekdays`: array of weekday indices (`0=Sun..6=Sat`, with `7` normalized to `0`).
  - `holidays`: array of `'YYYY-MM-DD'` dates in `timezone` excluded from peak pricing.
- `isPeakAt()` uses `Intl.DateTimeFormat` with `timeZone` so results are deterministic and independent of the host OS `TZ` setting.
- `LEGACY_CNY_PRICE_TABLE` retains `timezone: 'local'` solely for backward compatibility with existing unit tests that construct local-time `Date` fixtures.

## 2. Versioned Price Entries & `UNKNOWN` Semantics

- Tables and model entries carry `price_version`, `effective_from`, `source` (`official_page`, `bill_verified`, `bill_inferred`, `source_code_unverified`, `custom`), and `currency`.
- Unknown models or missing unit prices default to `priceStatus: 'UNKNOWN'` and `cost: 'UNKNOWN'` rather than silently falling back to another model.
- Explicit fallback is opt-in via `UAO_PRICE_FALLBACK=<model>` (or `fallbackModel` option), which marks `estimated: true` and `priceStatus: 'estimated'`.
- `UAO_PRICE_STRICT=1` continues to throw on unmatched models.

## 3. Independent `bill_unit` Dimensions

`priceBillItem()` supports independent billing units without currency mixing or token conversion:

- `token`
- `search_call`
- `image`
- `cache_storage`
- `discount` (always recorded as a negative or zero line item)

Missing unit prices or invalid quantities return `cost: 'UNKNOWN'` instead of `0`.
