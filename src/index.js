/**
 * Universal Agent Optimizer - Main Public Entry Point
 */

export { UniversalAgentOptimizer } from './core/optimizer.js';
export {
  BILL_UNITS,
  PRICE_SOURCES,
  CN_PUBLIC_HOLIDAYS_2026,
  DEFAULT_PRICE_TABLE,
  CNY_DEEPSEEK_PRICE_TABLE,
  LEGACY_CNY_PRICE_TABLE,
  ZERO_BUCKETS,
  normalizeUsage,
  priceUsage,
  priceBillItem,
  ratesAt,
  isPeakAt,
  createPriceTable,
} from './core/model-prices.js';
export {
  PROVIDER_CACHE_PROFILES,
  computeCacheRatios,
  getCacheProfile,
  estimateTokens,
  analyzePrefixStability,
  evaluateOptimizationEconomics,
  shouldRewritePrefix,
} from './core/cache-economics.js';
export {
  EXECUTION_EFFICIENCY_MODES,
  ToolExecutionCache,
  ExecutionLoopDetector,
  ExecutionCheckpointStore,
} from './core/execution-efficiency.js';
export {
  SessionLifecycleController,
  DEFAULT_LIFECYCLE_LIMITS,
  evaluateRotationNeed,
  buildUniversalHandoff,
} from './core/session-lifecycle.js';
export {
  InvocationController,
  PRIORITY_LEVELS,
  DEFAULT_INVOCATION_CONFIG,
} from './core/invocation-controller.js';
export { ToolGovernance, computeSchemaHash } from './core/tool-governance.js';
export {
  evaluateUniversalDedup,
  commitUniversalDedupState,
  DEFAULT_UNIVERSAL_DEDUP_CONFIG,
} from './core/static-context-dedup.js';
export {
  ToolResultRetentionStore,
  FRESHNESS_CLASSES,
  canReuse,
} from './core/tool-output-retention.js';
export { canAccessScope, selectUniversalContext } from './core/context-selector.js';

export { BaseAgentAdapter } from './adapters/base.js';
export { OpenAICompatibleAdapter } from './adapters/openai-compatible.js';
export { AnthropicAdapter } from './adapters/anthropic.js';
export { CustomAgentAdapter, MCPToolAdapter, LangGraphAdapter } from './adapters/custom-agent.js';

export { NoopStateProvider, CompanionStateProvider } from './plugins/state-provider.js';
export { SingleCompressorCoordinator } from './plugins/compression.js';
export {
  CircuitBreaker,
  HeadroomPlugin,
  ContextCompressPlugin,
  RTKPlugin,
} from './plugins/external-optimizer.js';

export { UniversalTokenLedger } from './observability/token-ledger.js';
export { CostTracker } from './observability/cost-tracker.js';
export { CacheTracker } from './observability/cache-tracker.js';
export { AuditLog } from './observability/audit-log.js';

export { createProxyServer } from './proxy/server.js';

export {
  MEMORY_KINDS,
  DERIVED_MEMORY_KINDS,
  EPISTEMIC_STATUSES,
  RECORD_STATUSES,
  redactMemorySecrets,
  computeContentHash,
  createMemoryRecord,
  assertDerivedUpdateAllowed,
} from './memory/schema.js';
export {
  SCOPE_DIMENSIONS,
  normalizeScope,
  deriveScopeKey,
  canAccessMemoryScope,
} from './memory/scope.js';
export {
  MemoryProvider,
  InMemoryMemoryProvider,
} from './memory/provider-contract.js';
export {
  computeBundleHash,
  createExportBundle,
  verifyImportBundle,
  executeAuditableDeletion,
} from './memory/deletion-and-backup.js';
export {
  computeKeywordRelevance,
  MemoryRetriever,
} from './memory/retriever.js';
export { MemoryInjectionPlanner } from './memory/injection-budget.js';
export { MemoryAssociationIndex } from './memory/association.js';
export { MemoryConsolidator } from './memory/consolidator.js';
export { MemoryPolicyEngine } from './memory/policy-engine.js';
export { RPMemoryAdapter } from './memory-adapters/rp-adapter.js';
