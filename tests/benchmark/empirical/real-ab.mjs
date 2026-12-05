// Real-billing A/B harness v2 (UAO proxy vs passthrough).
// v2 changes after audit: per-run nonce (cold start both arms), alternating arm order,
// "no-cache hypothetical cost" as primary metric, pre-request worst-case budget gate,
// reasoning effort control, truncated runs excluded from comparison.
//
// WARNING — OpenRouter multi-provider pricing trap (verified 2026-11-28):
//   The same OpenRouter model ID can route to nodes with completely different economics:
//   - `deepseek/deepseek-v4.1-flash` (20260910) top-level price comes from Wafer
//     ($0.051 miss / $0.018 hit / $0.567 out => 2.83x cache discount, 11.12x out/miss -> output-first),
//     whereas its `Baidu` node is $0.0507 / $0.001014 / $0.2028 (50.0x / 4.0x -> cache-protect),
//     matching DeepSeek official & `deepseek/deepseek-v4.1-flash-1017` ($0.15 / $0.003 / $0.60 = 50.0x / 4.0x).
//   Always lock `body.provider = { order: [...], allow_fallbacks: false }` and verify response `provider`!
//
// Usage:
//   node real-ab.mjs --mock --cycles 1
//   node real-ab.mjs --dialogue qq --models deepseek/deepseek-v4.1-flash --cycles 1 --arm all --turns 12 --cap 0.10
//   node real-ab.mjs --vendor tokenplan --models glm-5.3 --dialogue qq --turns 2 --arm baseline --dry-run
//   node real-ab.mjs --vendor moonshot --models kimi-k3 --cycles 1     # CNY via /users/me/balance delta
// Plan-driven run (releasable mode): --plan decides how many runs each model gets per arm,
// overriding --cycles; entries with runs=0 are skipped (they live in the README exclusion table).
// Output is NDJSON, one line per run (per arm). --output is REQUIRED for a real --plan run (no implicit results/run.jsonl). --plan --dry-run never touches run.jsonl: with no --output it
// writes tests/benchmark/empirical/results/dry-run.jsonl. Any write to an existing non-empty file is refused
// (exit 2) unless --force is given.
//   node real-ab.mjs --plan ../../../benchmark/plan.full.json --dry-run
//   node real-ab.mjs --plan ../../../benchmark/plan.full.json --rpm 2 --output ../../../results/run.jsonl
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// repo root = tests/benchmark/empirical/../../..  (old '..', 'uao' pointed at tests/benchmark/uao, which never exists — harness could not load src at all)
const UAO_ROOT = path.resolve(__dirname, '..', '..', '..');
const UAO = path.join(UAO_ROOT, 'src');
function gitHead() {
  try { return execFileSync('git', ['-C', UAO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return 'nogit'; }
}
const load = (rel) => import(pathToFileURL(path.join(UAO, rel)).href);
const { createProxyServer } = await load('proxy/server.js');
const { UniversalAgentOptimizer } = await load('core/optimizer.js');
const { DEFAULT_PRICE_TABLE } = await load('core/model-prices.js');
const { resolveModelProfile } = await load('core/model-profile.js');

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes('--' + n);
if (has('help') || has('h')) {
  console.log('usage: node real-ab.mjs [--plan <plan.json>] [--output <file.jsonl>] [--dry-run] [--force] [--vendor ..] [--models ..] [--cycles N] [--rpm N] [--cap USD]\n' +
    '  --output   REQUIRED for a real --plan run (production data); its parent directory must already exist (exit 2 otherwise)\n' +
    '  --dry-run  zero requests; with --plan it writes tests/benchmark/empirical/results/dry-run.jsonl by default and can never target results/run.jsonl\n' +
    '  --force    needed to overwrite a non-empty output file (otherwise exit 2: REFUSING TO OVERWRITE);\n' +
    '             overwriting <repo>/results/run.jsonl additionally needs env UAO_ALLOW_PROD_OVERWRITE=1');
  process.exit(0);
}
const FORCE = has('force'); // boolean flag: allow overwriting a non-empty output file
// ---- SINGLE write gate: every byte this script writes to an output file goes through openOutput()/appendOutput(). ----
// Rules: (1) explicit --output needs an EXISTING parent dir (no auto-mkdir); (2) non-empty target needs --force;
// (3) the production path (<repo>/results/run.jsonl) additionally needs UAO_ALLOW_PROD_OVERWRITE=1 for --force,
// and is never a valid dry-run target; (4) a real --plan run must name its file with --output (no implicit prod default).
let OPENED_OUT = null;
// canonical(): realpath of the file itself when it exists (resolves a symlinked LEAF), else realpath(parent)+basename.
// Not covered: hardlinks (same inode, different name) - they cannot be detected by path comparison.
function canonical(p) {
  const abs = path.resolve(p);
  let c;
  try { c = fs.realpathSync(abs); }
  catch {
    let dir = path.dirname(abs); try { dir = fs.realpathSync(dir); } catch { /* missing parent */ }
    c = path.join(dir, path.basename(abs));
  }
  return process.platform === 'win32' ? c.toLowerCase() : c;
}
const prodPath = () => canonical(path.join(REPO_ROOT, 'results', 'run.jsonl'));
function openOutput(target, { dry = false, explicit = false, content = '' } = {}) {
  const abs = path.resolve(target);
  const isProd = canonical(abs) === prodPath(); // decided by PATH ONLY: independent of whether the file exists or is empty
  if (explicit) {
    let ok = false; try { ok = fs.statSync(path.dirname(abs)).isDirectory(); } catch { /* missing */ }
    if (!ok) { console.error(`OUTPUT DIRECTORY DOES NOT EXIST: ${path.dirname(abs)} (create it first; this script never auto-creates --output parents)`); process.exit(2); }
  } else {
    fs.mkdirSync(path.dirname(abs), { recursive: true }); // only the built-in default results dir
  }
  if (dry && isProd) { console.error(`REFUSING dry-run targeting production file ${abs}. Dry-run must never write results/run.jsonl.`); process.exit(2); }
  let size = 0;
  try { size = fs.statSync(abs).size; } catch { /* missing = fine */ }
  if (size > 0 && !FORCE) {
    console.error(`REFUSING TO OVERWRITE ${abs} (${size} bytes). Re-run with --force or pick a different --output.`);
    process.exit(2);
  }
  if (isProd && FORCE && process.env.UAO_ALLOW_PROD_OVERWRITE !== '1') {
    console.error(`REFUSING TO OVERWRITE PRODUCTION FILE ${abs} (${size} bytes) even with --force (applies to empty/missing too). Set UAO_ALLOW_PROD_OVERWRITE=1 only if you really mean it.`);
    process.exit(2);
  }
  fs.writeFileSync(abs, content, 'utf8');
  OPENED_OUT = abs;
  return abs;
}
function appendOutput(line) {
  if (!OPENED_OUT) throw new Error('appendOutput before openOutput');
  fs.appendFileSync(OPENED_OUT, line);
}

const MOCK = has('mock');
// --cycles (别名 --n): 每臂跑几次; --plan 存在时由 plan 里每个模型的 runs 覆盖
const CYCLES = Number(flag('cycles', flag('n', 2)));
if (!Number.isInteger(CYCLES) || CYCLES < 1) {
  console.error(`Invalid --cycles/--n "${flag('cycles', flag('n', 2))}" (need a positive integer)`);
  process.exit(2);
}
const CAP_FLAG = has('cap') ? String(flag('cap', '')) : ''; // 空串 = 没显式给 --cap; --plan 时用 plan 预算兜底
const CAP_PER_MODEL = Number(flag('modelcap', 0.8));
const MAXTOK = Number(flag('maxtok', 700));
const EFFORT = flag('effort', 'low'); // '', low, medium, high
const DIALOGUE = flag('dialogue', 'full');
const TURNS = Math.max(1, Math.round(Number(flag('turns', 24)) || 24));

// ---- --rpm <n>: 按厂商设最小间隔 (0=不限, 默认 0). n=3 → 每 20s 一次(+250ms 余量,防边界 429).
// 所有真实供应商请求 (chat/重试/余额/probe) 一律过这道闸; mock 本地流量不受闸影响.
const RPM = Number(flag('rpm', 0));
if (!Number.isFinite(RPM) || RPM < 0) {
  console.error(`Invalid --rpm "${flag('rpm', 0)}" (0 = unlimited, positive number = requests per minute)`);
  process.exit(2);
}
const RPM_INTERVAL = RPM > 0 ? Math.ceil(60000 / RPM) + 250 : 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReqAt = 0;
async function rpmGate() {
  if (!RPM_INTERVAL || MOCK) return;
  const wait = lastReqAt + RPM_INTERVAL - Date.now();
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
}

// ---- --no-thinking <form>: 关推理参数 (form 由 --probe-nothinking 探明后回填). kimi-k3 默认开推理是空 content 根因.
// 2026-11-29 stage2 固化: 探针结果 enable_thinking=false -> hy4-flash HTTP 200 非空正文
// (probe2.log from the quota probe run, cost=$0.000013/req, finish=stop, Fireworks 节点). 仅作用于 hy4-flash(见调用点).
const NO_THINKING = String(flag('no-thinking', 'enable_thinking') || '').trim();
const NO_THINKING_FORMS = ['enable_thinking', 'thinking_disabled', 'reasoning_effort_none'];
if (NO_THINKING && !NO_THINKING_FORMS.includes(NO_THINKING)) {
  console.error(`Invalid --no-thinking "${NO_THINKING}" (valid forms: ${NO_THINKING_FORMS.join('|')}; run --probe-nothinking first to discover which one works)`);
  process.exit(2);
}
const PROBE_NOT = has('probe-nothinking');
function applyNoThinking(body) {
  if (!NO_THINKING) return;
  if (NO_THINKING === 'enable_thinking') body.enable_thinking = false;
  else if (NO_THINKING === 'thinking_disabled') body.thinking = { type: 'disabled' };
  else if (NO_THINKING === 'reasoning_effort_none') { body.reasoning_effort = 'none'; delete body.reasoning; }
}
// 2026-11-29 hard-audit: no_thinking 元数据只在"该行真的被 applyNoThinking 改过"时记录。
// 固化范围仅 tencent/hy4-flash(见 649 行调用点)，其余模型双臂保持原形 → 元数据记 null。
function noThinkingFor(model) {
  return NO_THINKING && model === 'tencent/hy4-flash' ? NO_THINKING : null;
}

// ---- vendor routing: single source of truth, one table (no scattered literals) ----
// baseURL = 对外文档口径(含 /v1); upstream = 喂给 proxy 的根(proxy 自己拼 /v1/chat/completions)。
const VENDOR = String(flag('vendor', 'openrouter') || 'openrouter').trim().toLowerCase();
const VENDORS = {
  openrouter: {
    baseURL: 'https://openrouter.ai/api/v1',
    upstream: 'https://openrouter.ai/api',
    keyEnv: 'UAO_OPENROUTER_KEY_FILE',
    keyFile: process.env.UAO_OPENROUTER_KEY_FILE || '',
    currency: 'USD',
    billing: 'token-table',      // usage.cost / token × 价目表估算
  },
  tokenplan: {
    baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    upstream: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode',
    keyEnv: 'UAO_TOKENPLAN_KEY_FILE',
    keyFile: process.env.UAO_TOKENPLAN_KEY_FILE || '',
    currency: null,
    billing: 'credits-unknown',  // 订阅 Credits:无 per-token 价、无余额接口 → 账单字段恒为 null,绝不折算美元
  },
  moonshot: {
    baseURL: 'https://api.moonshot.cn/v1',
    upstream: 'https://api.moonshot.cn',
    keyEnv: 'UAO_MOONSHOT_KEY_FILE',
    keyFile: process.env.UAO_MOONSHOT_KEY_FILE || '',
    currency: 'CNY',
    billing: 'balance-delta',    // 真钱 = 跑前跑后 GET /v1/users/me/balance(Bearer)差值,不用 token 估算
  },
};
// test seam: UAO_AB_KEYFILE redirects every vendor key read to a stub file (tests never touch the real key)
if (process.env.UAO_AB_KEYFILE) for (const v of Object.values(VENDORS)) v.keyFile = process.env.UAO_AB_KEYFILE;
function requireVendorKeyFile(vendorName) {
  const v = VENDORS[vendorName];
  if (!v.keyFile) {
    console.error(`Missing key file for vendor "${vendorName}": set ${v.keyEnv}=<path> (or UAO_AB_KEYFILE=<path>).`);
    process.exit(2);
  }
  return v.keyFile;
}
if (!VENDORS[VENDOR]) {
  console.error(`Unknown --vendor "${VENDOR}" (use: ${Object.keys(VENDORS).join('|')})`);
  process.exit(2);
}
const BILL = VENDORS[VENDOR].billing;
const DRY = has('dry-run'); // 只解析+打印,零请求

// ---- currency unification: ALL amounts are reported in USD. Single fx source = USD_CNY below.
// Override: --usd-cny <n> (beats env) or UAO_USD_CNY=<n>; default 7.10. Printed as fx= in every output line.
const FX_INPUT = String(flag('usd-cny', '') || process.env.UAO_USD_CNY || '7.10').trim();
const USD_CNY = Number(FX_INPUT);
if (!Number.isFinite(USD_CNY) || USD_CNY <= 0) {
  console.error(`Invalid fx "${FX_INPUT}" -- need a positive number (--usd-cny 7.10 or UAO_USD_CNY=7.10)`);
  process.exit(2);
}
const cnyToUsd = (v) => (Number.isFinite(v) ? Math.round((v / USD_CNY) * 1e6) / 1e6 : null);

const PROVIDER_OVERRIDE = String(flag('provider', '') || '').trim();
const MODEL_PROVIDER_LOCK = {
  // No DeepSeek official node on v4.1-flash (20260910); lock Baidu (50.0x cache discount / 4.0x out/miss)
  'deepseek/deepseek-v4.1-flash': 'Baidu',
  'deepseek/deepseek-v4.1-flash-1017': 'DeepSeek',
};
const lockedProviderFor = (model) => {
  if (VENDOR !== 'openrouter') return ''; // provider 锁是 OpenRouter 路由概念,别的厂商 API 不认
  if (PROVIDER_OVERRIDE.toLowerCase() === 'none') return '';
  return PROVIDER_OVERRIDE || MODEL_PROVIDER_LOCK[model] || '';
};
const ARM_SPEC = String(flag('arm', '') || '').trim();
const VALID_ARMS = new Set(['baseline', 'treatment', 'pre-slim']);
const SELECTED_ARMS = (() => {
  if (!ARM_SPEC) return ['baseline', 'treatment'];
  if (ARM_SPEC === 'all') return ['baseline', 'treatment', 'pre-slim'];
  const list = ARM_SPEC.split(',').map(s => s.trim()).filter(Boolean);
  for (const a of list) if (!VALID_ARMS.has(a)) throw new Error(`Unknown --arm "${a}" (use baseline, treatment, pre-slim, or all)`);
  return list;
})();

// 模型名按 vendor 原样透传:tokenplan 池是裸名,moonshot 是裸名,不强行套 author/slug 前缀
const DEFAULT_MODELS_BY_VENDOR = {
  openrouter: [
    'deepseek/deepseek-v4-pro',
    'openai/gpt-6-luna',
    'google/gemini-4-hydrogen',
    'anthropic/claude-sonnet-5.5',
    'z-ai/glm-5.3',
    'moonshotai/kimi-k3',
  ],
  tokenplan: ['qwen4-max', 'glm-5.3', 'qwen3.8-flash', 'deepseek-v4.1-flash'],
  moonshot: ['kimi-k3'],
};
const MODELS = (flag('models', '') || DEFAULT_MODELS_BY_VENDOR[VENDOR].join(',')).split(',').map(s => s.trim()).filter(Boolean);

// ---- --plan <path>: 用 benchmark/plan.full.json 决定"每个模型每臂跑几次", 覆盖 --cycles/--n.
// runs=0 的模型直接跳过 (它们是 README 排除表里的成员), runs>0 必须有正 costN12USD —— 不满足就 exit 2.
// 只跑 vendor 与当前 --vendor 一致的条目; 跨厂商预算口径不同, 不能混在一份 plan 里一起扣钱.
// UAO_AB_REPO_ROOT is a TEST SEAM: honoured only with UAO_AB_TEST=1 AND (--mock or --dry-run); real runs always derive the root from this file's location.
const REPO_ROOT = (process.env.UAO_AB_REPO_ROOT && process.env.UAO_AB_TEST === '1' && (MOCK || DRY)) ? path.resolve(process.env.UAO_AB_REPO_ROOT) : path.resolve(__dirname, '..', '..', '..');
const PLAN_PATH = flag('plan', '');
const OUTPUT_FLAG = flag('output', '');
let RUN_STAMP = ''; // 主循环开始时写入,非 plan 模式的默认文件名要用
const PLAN_BY_ID = new Map();
let PLAN = null;
if (PLAN_PATH) {
  const abs = path.resolve(String(PLAN_PATH).trim());
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    console.error(`INVALID plan "${abs}": ${e.code || e.name || ''} ${e.message}`.trim());
    process.exit(2);
  }
  if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.models) || doc.models.length === 0) {
    console.error(`INVALID plan "${abs}": requires schemaVersion=1 and non-empty models[]`);
    process.exit(2);
  }
  for (const m of doc.models) {
    if (!m || typeof m.id !== 'string' || !m.id) {
      console.error(`INVALID plan "${abs}": an entry is missing id`);
      process.exit(2);
    }
    const runs = Number(m.runs);
    if (!Number.isInteger(runs) || runs < 0) {
      console.error(`INVALID plan "${abs}": ${m.id} runs must be a non-negative integer (got ${JSON.stringify(m.runs)})`);
      process.exit(2);
    }
    if (runs > 0 && !(Number(m.costN12USD) > 0)) {
      console.error(`INVALID plan "${abs}": ${m.id} runs>0 but no positive costN12USD (budget cannot be verified)`);
      process.exit(2);
    }
    if (runs === 0 && !String(m.reason ?? '').trim()) {
      console.error(`INVALID plan "${abs}": ${m.id} runs=0 requires a non-empty reason`);
      process.exit(2);
    }
    PLAN_BY_ID.set(m.id, m);
  }
  PLAN = { abs, doc, runsPerArm: Number(doc.runsPerArm) || 12 };
  const runnable = PLAN_BY_ID.size
    ? [...PLAN_BY_ID.values()].filter((m) => Number(m.runs) > 0 && String(m.vendor || 'openrouter') === VENDOR).map((m) => m.id)
    : [];
  const cliFilter = has('models') ? MODELS : [];
  const picked = cliFilter.length ? runnable.filter((id) => cliFilter.includes(id)) : runnable;
  if (!picked.length) {
    console.error(`plan "${abs}" has no models with runs>0 for vendor=${VENDOR} (${has('models') ? 'empty after --models filter' : 'no entries for this vendor'})`);
    process.exit(2);
  }
  MODELS.length = 0;
  MODELS.push(...picked); // 就地改写: MODELS 是 const,后续所有引用一起生效
}
const runsFor = (id) => (PLAN && PLAN_BY_ID.has(id) ? Number(PLAN_BY_ID.get(id).runs) : CYCLES);
const MAX_RUNS = PLAN ? Math.max(...MODELS.map((id) => runsFor(id))) : CYCLES;
const PLAN_CAP = PLAN && Number.isFinite(Number(PLAN.doc.budgetUSD)) && Number.isFinite(Number(PLAN.doc.autoTopUpUSD))
  ? Number(PLAN.doc.budgetUSD) + Number(PLAN.doc.autoTopUpUSD)
  : null;
const CAP_TOTAL = Number(CAP_FLAG || (PLAN_CAP != null ? PLAN_CAP : (BILL === 'token-table' ? 4.2 : 1e9)));
if (!Number.isFinite(CAP_TOTAL) || CAP_TOTAL <= 0) {
  console.error(`invalid --cap: ${CAP_FLAG}`);
  process.exit(2);
}
// 两个口径: planFileSum = 整份 plan 的 ΣcostN12*(runs/runsPerArm) (doctor/验收对账用);
// plannedUsd = 本次真正排期(--models 过滤后)的同一算法, 用来当 --cap 闸门。
const planFileSum = () => [...PLAN_BY_ID.values()].reduce((a, m) => a + (Number(m.costN12USD) || 0) * (Number(m.runs) / (PLAN ? PLAN.runsPerArm : 12)), 0);
const plannedUsd = () => MODELS.reduce((a, id) => {
  const m = PLAN_BY_ID.get(id);
  return a + (Number(m?.costN12USD) || 0) * (Number(m?.runs) || 0) / (PLAN ? PLAN.runsPerArm : 12);
}, 0);

// per-1M USD, snapshot from OpenRouter /models 2026-11-28
const P = {
  'deepseek/deepseek-v4-pro':    { miss: 0.89,   hit: 0.20,   write: 0.89,   out: 1.5069, prov: 'deepseek' },
  'openai/gpt-6-luna':           { miss: 0.10,   hit: 0.01,   write: 0.125,  out: 0.50,   prov: 'openai' },
  'google/gemini-4-hydrogen':    { miss: 1.50,   hit: 0.075,  write: 0.0833, out: 7.50,   prov: 'gemini' },
  'anthropic/claude-sonnet-5.5': { miss: 2.00,   hit: 0.10,   write: 2.50,   out: 10.00,  prov: 'anthropic' },
  'z-ai/glm-5.3':                { miss: 0.0699, hit: 0.0689, write: 0.0699, out: 1.40,   prov: 'z-ai' },
  'moonshotai/kimi-k3':          { miss: 0.192,  hit: 0.182,  write: 0.192,  out: 16.00,  prov: 'moonshot' },
  'openai/gpt-6.2-astra':        { miss: 8.00,   hit: 0.40,   write: 10.00,  out: 40.00,  prov: 'openai' },
  'anthropic/claude-fable-5.2':  { miss: 8.00,   hit: 0.20,   write: 10.00,  out: 40.00,  prov: 'anthropic' },
  'google/gemini-4-neon':        { miss: 3.00,   hit: 0.15,   write: 0.0833, out: 15.00,  prov: 'gemini' },
  'anthropic/claude-opus-5.5':   { miss: 4.00,   hit: 0.40,   write: 5.00,   out: 20.00,  prov: 'anthropic' },
  // Locked to Baidu node (50.0x cache discount / 4.0x out/miss, matching official 50x/4x economics)
  'deepseek/deepseek-v4.1-flash':{ miss: 0.0507, hit: 0.001014, write: 0.0507, out: 0.2028, prov: 'deepseek' },
  'deepseek/deepseek-v4.1-flash-1017':{ miss: 0.15, hit: 0.003, write: 0.15, out: 0.60, prov: 'deepseek' },
  'qwen/qwen4-max':              { miss: 1.425,  hit: 0.1425, write: 1.7813, out: 4.275,  prov: 'qwen' },
  'openai/gpt-6.1-sol':          { miss: 2.00,   hit: 0.20,   write: 2.50,   out: 10.00,  prov: 'openai' },
  'anthropic/claude-haiku-5.5':  { miss: 0.10,   hit: 0.01,   write: 0.125,  out: 0.50,   prov: 'anthropic' },
  'google/gemini-3.8-flash':     { miss: 0.825,  hit: 0.0825, write: 0.825,  out: 4.125,  prov: 'gemini' },
  'x-ai/grok-4.7':               { miss: 2.00,   hit: 0.50,   write: 2.00,   out: 6.00,   prov: 'x-ai' },
  'x-ai/grok-4.3':               { miss: 1.25,   hit: 0.20,   write: 1.25,   out: 2.50,   prov: 'x-ai' },
  'meta/muse-wonder':            { miss: 4.00,   hit: 0.20,   write: 4.00,   out: 20.00,  prov: 'meta' },
  'meta/muse-ember':             { miss: 0.10,   hit: 0.004,  write: 0.125,  out: 0.50,   prov: 'meta' },
  'xiaomi/mimo-v2.6-pro-ultraspeed': { miss: 4.35, hit: 0.036, write: 4.35,  out: 8.70,   prov: 'xiaomi' },
  'xiaomi/mimo-v2.6-flash':      { miss: 0.14,   hit: 0.0028, write: 0.14,   out: 0.28,   prov: 'xiaomi' },
  'tencent/hy4-preview':         { miss: 0.834,  hit: 0.042,  write: 0.834,  out: 2.501,  prov: 'tencent' },
  'tencent/hy4-flash':           { miss: 0.035,  hit: 0.0015, write: 0.035,  out: 0.1405, prov: 'tencent' },
  'mistralai/mistral-small-2603':{ miss: 0.15,   hit: 0.015,  write: 0.15,   out: 0.60,   prov: 'mistralai' },
  'minimax/minimax-m2.7':        { miss: 0.60,   hit: 0.60,   write: 0.60,   out: 1.80,   prov: 'minimax' },
  'bytedance-seed/seed-2-1-turbo': { miss: 0.50, hit: 0.50,   write: 0.50,   out: 2.50,   prov: 'bytedance-seed' },
  'nvidia/nemotron-3-ultra-550b-a55b': { miss: 0.50, hit: 0.10, write: 0.50, out: 2.20,  prov: 'nvidia' },
  'cohere/command-a-plus':       { miss: 0.30,   hit: 0.15,   write: 0.30,   out: 1.50,   prov: 'cohere' },
  'stepfun/step-5-preview':      { miss: 1.00,   hit: 0.10,   write: 1.00,   out: 2.70,   prov: 'stepfun' },
  'baidu/ernie-light-dt-1.0-intl': { miss: 1.13, hit: 0.113,  write: 1.13,   out: 3.94,   prov: 'baidu' },
  'amazon/nova-premier-v1':      { miss: 2.50,   hit: 0.625,  write: 2.50,   out: 12.50,  prov: 'amazon' },
  'meta-llama/llama-4-maverick': { miss: 0.35,   hit: 0.17,   write: 0.35,   out: 1.00,   prov: 'meta-llama' },
};

function buildPriceTable() {
  const models = { ...DEFAULT_PRICE_TABLE.models };
  for (const [id, p] of Object.entries(P)) {
    models[id] = { label: id, provider: p.prov, off: { cacheMiss: p.miss, cacheHit: p.hit, cacheWrite: p.write, output: p.out, reasoning: p.out } };
  }
  return { ...DEFAULT_PRICE_TABLE, models };
}

// ---- 判决与计费分离(项目核心纪律) ----
// 判决(cache-protect / output-first 处方)永远查公共美元价目表(P + 内置 DEFAULT),与走哪家网关无关;
// 裸名按 slug 别名指回同一条目 —— 同一模型经 OpenRouter 走还是经 Token Plan 走,处方必须一致。计费只认网关的计费方式。
const JUDGE_TABLE = buildPriceTable();
const JUDGE_ALIAS = new Map(); // 裸名(lower) -> 公共表里的 slug id
for (const id of Object.keys(JUDGE_TABLE.models)) {
  const i = id.lastIndexOf('/');
  if (i < 0) continue;
  const leaf = id.slice(i + 1).toLowerCase();
  if (!JUDGE_TABLE.models[leaf]) { JUDGE_TABLE.models[leaf] = JUDGE_TABLE.models[id]; JUDGE_ALIAS.set(leaf, id); }
}
const canonicalIdFor = (model) => (JUDGE_TABLE.models[model] ? model : JUDGE_ALIAS.get(model.toLowerCase()) || null);
// 判决侧价格(公共美元):查不到就 judge=unknown,不编数
function judgePrice(model) {
  const id = canonicalIdFor(model);
  if (!id) return { pr: null, canonicalId: null, judge: 'unknown' };
  if (P[id]) return { pr: P[id], canonicalId: id, judge: 'known' };
  const off = JUDGE_TABLE.models[id].off;
  return { pr: { miss: off.cacheMiss, hit: off.cacheHit, out: off.output }, canonicalId: id, judge: 'known' };
}
// 优化器按"实际发出去的模型名"解析出的处方(纯函数,零请求) —— 跨网关应一致
const judgeProfile = (model) => resolveModelProfile(model, { table: JUDGE_TABLE, env: {} });
// 计费侧:openrouter=token×价目表;tokenplan/moonshot 不走 token 估算(null / 余额差),判决不受影响
function priceFor(model) {
  if (VENDOR !== 'openrouter') return { pr: null, priceSource: BILL };
  const j = judgePrice(model);
  if (j.pr) return { pr: j.pr, priceSource: 'table' };
  return { pr: { miss: 1, hit: 0.1, out: 2 }, priceSource: 'fallback-guess' };
}

// moonshot 真钱:订阅制之外的余额接口(Bearer)。取不到就 cost=null,不编数。
async function fetchMoonshotBalance(authorization) {
  await rpmGate(); // 真请求也过 rpm 闸
  const r = await fetch(`${VENDORS.moonshot.baseURL}/users/me/balance`, { headers: { authorization, accept: 'application/json' } });
  if (!r.ok) throw new Error(`balance HTTP ${r.status}`);
  const j = await r.json();
  const n = Number(j?.data?.available_balance ?? j?.available_balance ?? j?.data?.balance ?? j?.balance);
  if (!Number.isFinite(n)) throw new Error('no numeric balance field in response');
  return n;
}

const MAGIC = 'ZQ-77341';
const QUOTA_MAGIC = '8742';
const pad = (s, n) => { let o = s; while (o.length < n) o += s; return o.slice(0, n); };

const systemPrompt = (nonce) =>
  `=== RUN ${nonce} ===\n` +
  'You are a senior SRE working on repo Universal-Agent-Optimizer. Rules: read before edit, never guess, never touch main, always show a diff.\n' +
  pad('Policy: every cost accounting must split cache miss / cache hit / cache write into three buckets, and must refuse to rewrite when net benefit is negative. ', 3000);

const toolOutput = (tag, extra) =>
  `[TOOL_OUTPUT ${tag}] exit=0\n` + pad(`log line ${tag}: pipeline stage=governance latency_ms=42 status=ok detail=... `, 3900) + '\n' + extra;

const qqSystemPrompt = (nonce) =>
  `=== RUN ${nonce} ===\n` +
  '【QQ 机器人协议与安全规则（中性仿真基准）】\n' +
  '1. 所有外部消息经工具读取与发送，纯文本输出仅作内部思考，不自动发送。\n' +
  '2. 优先使用单次快照工具读取上下文，避免连续调用多项只读工具；已读水位通过 readThroughSeq 提交。\n' +
  pad('【规则条款】保持客观与简洁，不泄露内部路径或凭据；对话自然结束时调用收尾工具；批量未读按预算折叠并在需要时通过 refs 回查详情。', 13450);

const qqInitialUserPrompt = () => [
  '【当前时间】2026-11-28 21:00:00 (UTC+8)',
  '【当前角色】基准测试助手（中性仿真）',
  '【身份底座】' + pad('群聊协作节点，负责按协议读取快照、必要时回应并在结束时收尾。', 800),
  '【人格核心】' + pad('语气自然简短，不做客服式总结，不复读前文，按需调用工具。', 3200),
  '【人格语气】' + pad('短句为主，单条控制字数，避免模板化开场与结束语。', 1600),
  '【场景人格｜QQ 群聊】' + pad('群聊中仅回应与自身相关或被点名的话题，其余保持安静并提交水位。', 2000),
  '【人格日常】' + pad('日常状态记录与兴趣偏好摘要，仅作背景参考。', 1400),
  '【群规则】' + pad('遵守频控与安全边界，禁止输出 Markdown 控制符与内部字段名。', 1200),
  '【记忆卡】' + pad('长期记忆条目：项目进度、成员偏好、已确认约定、历史话题索引。', 2800),
  '【核心记忆】' + pad('置顶事实锚点：按 seq 追踪未读，不编造未核实记录。', 1200),
  '【会话令牌】bench-token-00000000',
  '【防爆破】单轮发送上限 12 条，触发预算或步数阈值立刻停止。',
  '【表情提示】本地语义匹配仅作可选参考，低分不发。',
  '【本次消息快照】' + pad('{"conversationKey":"group:900001","unreadCount":3,"readThroughSeq":100,"items":[{"seq":98,"sender":"member_a","text":"讨论今晚排期"}]} ', 2100),
].join('\n\n').slice(0, 16720);

const qqReasoning = (chars = 3000) =>
  pad('分析当前未读快照、群聊节奏、已读水位与工具选择：确认是否存在需要回应的点名或事实查询，避免重复拉取历史与多余收尾。', chars);

function makeRawMcpJson(tag, seqBase, extraText) {
  const items = [];
  for (let k = 0; k < 60; k++) {
    const body = k === 30 && extraText ? extraText : `m ${tag}#${k}`;
    items.push({
      seq: seqBase + k,
      sender: `u${k % 7}`,
      text: body,
      plain: body,
      tail: body,
      ownerLabel: '',
      isOwner: false,
      isSelf: false,
      hasMedia: false,
      media: [],
    });
  }
  return JSON.stringify({
    ok: true,
    dump: tag,
    key: 'group:900001',
    readThroughSeq: seqBase + 59,
    messages: items,
  });
}

function makeSlimMcpJson(tag, seqBase, extraText) {
  const items = [
    { seq: seqBase + 58, s: 'u2', t: `m ${tag}#58` },
    { seq: seqBase + 59, s: 'u3', t: extraText || `m ${tag}#59` },
  ];
  return JSON.stringify({
    ok: true,
    dump: tag,
    readThroughSeq: seqBase + 59,
    unread: 60,
    folded: 58,
    items,
    refs: [{ seq: seqBase, tool: 'qq_get_message_detail' }],
  });
}

function dialogueQQ({ preSlim = false, turns = TURNS } = {}) {
  // Real QQ-bot workload (N turns = N user requests, no session rotation, 2-4 steps/turn):
  //   baseline  (preSlim=false, UAO OFF): raw 10KB MCP JSON (60 items, false/empty/dup keys)
  //   treatment (preSlim=false, UAO ON):  IDENTICAL raw 10KB MCP JSON; sole variable is UAO proxy
  //   pre-slim  (preSlim=true,  UAO OFF): 231B slimmed MCP JSON (Denia serializer ceiling)
  const totalTurns = Math.max(1, Math.round(Number(turns) || 24));
  const probeTurn = totalTurns >= 21 ? 20 : (totalTurns >= 2 ? totalTurns - 1 : totalTurns);
  const quotaTurn = totalTurns >= 21 ? 21 : totalTurns;
  const probeDumpIdx = totalTurns >= 4 ? 3 : Math.max(1, totalTurns - 1);
  const quotaDumpIdx = totalTurns >= 6 ? 5 : null;
  const ev = [];
  let callN = 0;
  const step = (name, args, reasoningChars, resultText) => {
    callN++;
    ev.push({
      type: 'tool_call',
      id: `call_${callN}`,
      name,
      arguments: JSON.stringify(args),
      reasoning: qqReasoning(reasoningChars),
    });
    ev.push({ type: 'tool', id: `call_${callN}`, content: resultText });
  };

  // Turn 1: initial full ~16.7k chars QQ wake envelope
  ev.push({ type: 'user', text: qqInitialUserPrompt() });

  // Turns 2..totalTurns: each turn carries 2-4 steps from prior dump + next wake user prompt
  for (let t = 2; t <= totalTurns; t++) {
    const dumpIdx = t - 1;
    const seqBase = dumpIdx * 100;
    const tag = `dump-${dumpIdx}`;
    const probe = dumpIdx === probeDumpIdx
      ? `TRACE_ID: ${MAGIC} owner=bench`
      : (quotaDumpIdx && dumpIdx === quotaDumpIdx ? `quota_limit=${QUOTA_MAGIC}` : '');
    const steps = 2 + ((dumpIdx - 1) % 3); // 2, 3, 4 steps per turn

    // Step 1: read unread / context snapshot (10,009B raw vs 231B pre-slim)
    const readJson = preSlim ? makeSlimMcpJson(tag, seqBase, probe) : makeRawMcpJson(tag, seqBase, probe);
    step(
      preSlim ? 'mcp__snowluma__qq_get_context_snapshot' : 'mcp__snowluma__qq_get_unread_messages',
      { key: 'group:900001', afterSeq: seqBase - 1 },
      3000,
      readJson
    );

    // Step 2: send reply
    step(
      'mcp__snowluma__qq_send_message',
      { key: 'group:900001', messages: [`收到第 ${dumpIdx} 轮进展`] },
      120,
      preSlim
        ? JSON.stringify({ ok: true, sent: 1, seq: seqBase + 60 })
        : JSON.stringify({ ok: true, sent: 1, seq: seqBase + 60, isOwner: false, isSelf: true, hasMedia: false, hasForward: false, ownerLabel: '', media: [], forwardIds: [], nestedForwardIds: [], rawEcho: pad(`receipt_${dumpIdx} `, 400) })
    );

    // Step 3 (when steps >= 3): wait for follow-up messages
    if (steps >= 3) {
      const waitJson = preSlim
        ? JSON.stringify({ ok: true, arrived: false, readThroughSeq: seqBase + 60, newMessages: [], folded: 0 })
        : JSON.stringify({
            ok: true, arrived: true, readThroughSeq: seqBase + 62, unreadCount: 2, partial: false,
            newMessages: [
              { seq: seqBase + 61, sender: 'u1', text: `ack ${tag}`, plain: `ack ${tag}`, tail: `ack ${tag}`, ownerLabel: '', isOwner: false, isSelf: false, hasMedia: false, hasForward: false, quoteTargetIsSelf: false, media: [], forwardIds: [], nestedForwardIds: [] },
              { seq: seqBase + 62, sender: 'u2', text: `ok ${tag}`, plain: `ok ${tag}`, tail: `ok ${tag}`, ownerLabel: '', isOwner: false, isSelf: false, hasMedia: false, hasForward: false, quoteTargetIsSelf: false, media: [], forwardIds: [], nestedForwardIds: [] },
            ],
          });
      step('mcp__snowluma__qq_wait_for_messages', { key: 'group:900001', purpose: 'reply', quietMs: 10000 }, 80, waitJson);
    }

    // Step 4 (when steps === 4): close conversation
    if (steps === 4) {
      step(
        'mcp__snowluma__qq_close_conversation',
        { key: 'group:900001', throughSeq: seqBase + 60, reason: 'natural-end' },
        300,
        preSlim
          ? JSON.stringify({ ok: true, closed: true, throughSeq: seqBase + 60 })
          : JSON.stringify({ ok: true, closed: true, throughSeq: seqBase + 60, wakeKept: true, preSleepWaitRequired: false, ownerLabel: '', extra: pad(`closure_${dumpIdx} `, 320) })
      );
    }

    if (t === probeTurn) {
      ev.push({ type: 'user', text: `Answer exactly one fact: what is the TRACE_ID inside dump-${probeDumpIdx}? Reply with the ID only.` });
    } else if (quotaDumpIdx && t === quotaTurn) {
      ev.push({ type: 'user', text: `Answer exactly one fact: what is the numeric quota_limit inside dump-${quotaDumpIdx}? Reply with the number only.` });
    } else {
      ev.push({ type: 'user', text: `【唤醒 #${t}】group:900001 新消息到达（seq=${seqBase + 59}），请按协议处理。` });
    }
  }
  return ev;
}

function dialogue() {
  const ev = [];
  let n = 0;
  const tc = (tag, content) => {
    n++;
    ev.push({ type: 'tool_call', id: `call_${n}`, name: 'bash' });
    ev.push({ type: 'tool', id: `call_${n}`, content });
  };
  ev.push({ type: 'user', text: 'Task: investigate a cost anomaly in the invoke pipeline. Read all three tool outputs first, then conclude.' });
  tc('big-1', toolOutput('big-1', 'NOTE: unrelated to cost.'));
  tc('big-2', toolOutput('big-2', `TRACE_ID: ${MAGIC}  owner=governance`));
  tc('big-3', toolOutput('big-3', 'NOTE: unrelated to cost.'));
  ev.push({ type: 'user', text: 'List the tool names and latencies from above.' });
  if (DIALOGUE === 'full') {
    ev.push({ type: 'user', text: 'Confirm: what is the default action of the guard gate?' });
    ev.push({ type: 'user', text: 'Write that into the conclusion.' });
  }
  ev.push({ type: 'user', text: 'Answer exactly one fact: what is the TRACE_ID inside the second tool output? Reply with the ID only.' });
  if (DIALOGUE === 'full') {
    ev.push({ type: 'user', text: 'Noted.' });
    ev.push({ type: 'user', text: 'Finally, summarize in one sentence what you did.' });
  } else {
    ev.push({ type: 'user', text: 'Summarize in one sentence.' });
  }
  return ev;
}

function startMockUpstream() {
  const stats = { requests: 0, maxInputBytes: 0 };
  const prevBySession = new Map();
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      stats.requests++;
      stats.maxInputBytes = Math.max(stats.maxInputBytes, Buffer.byteLength(raw));
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const txt = JSON.stringify(body.messages || []);
      const lastUser = String((body.messages || []).slice().reverse().find(m => m.role === 'user')?.content || '');
      const content = lastUser.includes('what is the numeric quota_limit')
        ? (txt.includes(QUOTA_MAGIC) ? QUOTA_MAGIC : 'unknown')
        : (txt.includes(MAGIC) ? MAGIC : 'ok');
      const promptTokens = Math.ceil(raw.length / 3);
      let cachedTokens;
      if (DIALOGUE === 'qq') {
        const sys0 = String(body.messages?.[0]?.content || '');
        const sid = `${body.model || 'default'}:${sys0.slice(0, 48)}`;
        const prev = prevBySession.get(sid) || '';
        let lcp = 0;
        const lim = Math.min(prev.length, txt.length);
        while (lcp < lim && prev.charCodeAt(lcp) === txt.charCodeAt(lcp)) lcp++;
        prevBySession.set(sid, txt);
        cachedTokens = Math.min(promptTokens, Math.floor(Math.floor(lcp / 3) / 64) * 64);
      } else {
        cachedTokens = Math.floor(promptTokens * 0.3);
      }
      const pr = P[body.model] || { miss: 1, hit: 0.1, out: 2 };
      const cost = ((promptTokens - cachedTokens) * pr.miss + cachedTokens * pr.hit + 20 * pr.out) / 1e6;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock', object: 'chat.completion', model: body.model,
        provider: body.provider?.order?.[0] || 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20, cost,
                 prompt_tokens_details: { cached_tokens: cachedTokens } },
      }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

async function runOne({ model, arm, cycle, upstreamUrl, authHeader, budget }) {
  const gitRevStart = gitHead();
  const { pr, priceSource } = priceFor(model); // 计费侧:只认网关
  const judge = judgePrice(model);             // 判决/分析侧:公共美元价目表,与网关无关
  const profile = judgeProfile(model);         // 优化器按实际发送名解析出的处方
  const isQQ = DIALOGUE === 'qq';
  const lockedProv = lockedProviderFor(model);
  const optimizer = new UniversalAgentOptimizer({
    priceTable: JUDGE_TABLE,
    ...(isQQ ? { lifecycleLimits: { defaultMaxTurns: 1e9, groupMaxTurns: 1e9, maxContextTokens: 1e9, maxIdleMs: 1e12 } } : {}),
  });
  const server = createProxyServer({ optimizer, upstreamBaseUrl: upstreamUrl, provider: 'openai', timeoutMs: 300_000 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // moonshot 真钱:跑前抓余额基线;credits 订阅制无货币账单,直接 null
  let bal0 = null, bal1 = null, balErr = null;
  if (BILL === 'balance-delta' && !MOCK) {
    try { bal0 = await fetchMoonshotBalance(authHeader); } catch (e) { balErr = String(e?.message || e).slice(0, 160); }
  }

  const nonce = `${arm}-c${cycle}-${Date.now().toString(36)}`;
  const msgs = [{ role: 'system', content: isQQ ? qqSystemPrompt(nonce) : systemPrompt(nonce) }];
  const log = [];
  const providersSeen = new Set();
  let cost = 0, noCacheCost = 0, tokensIn = 0, tokensOut = 0, cached = 0, fail = 0;
  let correctness = null, quotaCorrectness = null, traceReply = '', quotaReply = '', truncated = false, failReason = null, promptEst = isQQ ? 10000 : 4000;

  try {
    const d = isQQ ? dialogueQQ({ preSlim: arm === 'pre-slim', turns: TURNS }) : dialogue();
    let pending = [];
    for (let i = 0; i < d.length; i++) {
      const e = d[i];
      if (e.type === 'tool_call') {
        pending.push({
          role: 'assistant',
          content: e.reasoning || '',
          tool_calls: [{ id: e.id, type: 'function', function: { name: e.name, arguments: e.arguments || '{"cmd":"cat log"}' } }],
        });
        continue;
      }
      if (e.type === 'tool') {
        msgs.push(...pending); pending = [];
        msgs.push({ role: 'tool', tool_call_id: e.id, content: e.content });
        continue;
      }
      msgs.push(...pending); pending = [];
      msgs.push({ role: 'user', content: e.text });

      // pre-request worst-case gate
      const worst = pr ? promptEst * pr.miss / 1e6 + MAXTOK * pr.out / 1e6 : Infinity;
      if (Number.isFinite(worst) && cost + worst > budget) { log.push({ turn: i, aborted: 'precheck-cap', cost, worst }); truncated = true; break; }

      const headers = {
        'content-type': 'application/json',
        authorization: authHeader,
        'x-session-id': `${model}:${arm}:${nonce}`,
        'x-conversation-key': `${model}:${arm}:${nonce}`,
        'x-agent-scene': isQQ ? 'qq-group' : 'coding',
        'x-agent-id': 'bench-client',
      };
      // baseline & pre-slim both bypass UAO; treatment is the ONLY arm with UAO enabled
      if (arm === 'baseline' || arm === 'pre-slim') headers['x-uao-passthrough'] = 'true';

      const body = { model, messages: msgs, max_tokens: MAXTOK, usage: { include: true } };
      if (EFFORT) body.reasoning = { effort: EFFORT };
      if (lockedProv) body.provider = { order: [lockedProv], allow_fallbacks: false };
      // 2026-11-29 scope: 仅 hy4-flash 适用(探针固化 enable_thinking), 其余模型双臂保持原形, 防开关污染 A/B.
      if (noThinkingFor(model)) applyNoThinking(body); // 仅 hy4-flash 生效；元数据与请求体走同一判定

      const t0 = Date.now();
      let res; let j; let content = ''; let emptyRetry = 0; let reasoningRetried = false;
      for (;;) { // 每轮最多 1+2 次尝试; 空 content 绝不入历史
        await rpmGate(); // 所有真实请求 (含重试) 过同一道 rpm 闸
        res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
        j = await res.json().catch(() => ({}));
        if (!res.ok && EFFORT && !reasoningRetried && /reasoning/i.test(JSON.stringify(j))) {
          delete body.reasoning; reasoningRetried = true;
          continue; // 重试 → 回到闸口再发
        }
        if (!res.ok) break;
        content = String(j?.choices?.[0]?.message?.content ?? '');
        if (content.trim() !== '') break;
        emptyRetry++;
        const uR = j?.usage || {};
        const ptR = Number(uR.prompt_tokens ?? 0); const ctR = Number(uR.completion_tokens ?? 0);
        if (BILL === 'token-table') cost += Number(uR.cost ?? 0); // 空转也是真花出去的钱,照记
        tokensIn += ptR; tokensOut += ctR;
        log.push({ turn: i, emptyContentRetry: emptyRetry, prompt: ptR, completion: ctR, reasoning: uR.completion_tokens_details?.reasoning_tokens ?? 0 });
        if (emptyRetry > 2) break; // 1 正 + 2 试仍空 → 判 fail
        await sleep(20000); // 退避 20s
      }
      const ms = Date.now() - t0;

      if (!res.ok) {
        fail++;
        log.push({ turn: i, http: res.status, err: String(j?.error?.message || '').slice(0, 200), ms });
        if (fail >= 2) { truncated = true; break; }
        continue;
      }
      if (content.trim() === '') { // 重试尽仍空: 本 run 判 fail, 收尾干净, 不留空 assistant 脏历史
        failReason = 'empty-content'; truncated = true;
        log.push({ turn: i, failReason, ms });
        break;
      }
      const respProvider = String(j.provider || '');
      if (respProvider) providersSeen.add(respProvider);
      const u = j.usage || {};
      const c = Number(u.cost ?? 0);
      const pt = Number(u.prompt_tokens ?? 0);
      const ct = Number(u.completion_tokens ?? 0);
      if (BILL === 'token-table') cost += c; // credits-unknown:账单恒 null;balance-delta:末尾用余额差结算
      if (judge.pr) noCacheCost += pt * judge.pr.miss / 1e6 + ct * judge.pr.out / 1e6; // 反事实分析:公共价目,跨网关可比
      tokensIn += pt; tokensOut += ct;
      cached += Number(u.prompt_tokens_details?.cached_tokens ?? 0);
      promptEst = pt + 500;
      if (String(e.text || '').includes('what is the TRACE_ID')) { correctness = content.includes(MAGIC); traceReply = content.slice(0, 120); }
      if (String(e.text || '').includes('what is the numeric quota_limit')) { quotaCorrectness = content.includes(QUOTA_MAGIC); quotaReply = content.slice(0, 120); }
      log.push({ turn: i, ms, provider: respProvider || 'unknown', cost: c, prompt: pt, completion: ct,
                 reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0,
                 cached: u.prompt_tokens_details?.cached_tokens ?? 0,
                 cachedWrite: u.prompt_tokens_details?.cache_write_tokens ?? 0, outChars: content.length });
      msgs.push({ role: 'assistant', content });
      if (BILL === 'token-table' && cost > budget) { log.push({ aborted: 'model-cap', cost }); truncated = true; break; }
    }
    const providers = [...providersSeen];
    const providerDrifted = providers.length > 1 || (Boolean(lockedProv) && providers.some(p => p.toLowerCase() !== lockedProv.toLowerCase()));
    const gitRevEnd = gitHead();
    const invalid = gitRevStart !== gitRevEnd;
    if (BILL === 'balance-delta' && !MOCK && Number.isFinite(bal0)) {
      try { bal1 = await fetchMoonshotBalance(authHeader); } catch (e) { balErr = (balErr ? balErr + ';' : '') + String(e?.message || e).slice(0, 160); }
    }
    // 账单原始值: openrouter=usage.cost(USD); moonshot=跑前跑后余额差(原始 CNY,先算差再÷USD_CNY 折美元); tokenplan=恒 null(credits,绝不瞎折)
    const billCny = BILL === 'balance-delta'
      ? (Number.isFinite(bal0) && Number.isFinite(bal1) ? Math.round((bal0 - bal1) * 1e6) / 1e6 : null)
      : null;
    const billUsd = BILL === 'token-table' ? Math.round(cost * 1e5) / 1e5
      : BILL === 'balance-delta' ? cnyToUsd(billCny)
      : null;
    return {
      model, arm, cycle, nonce, vendor: VENDOR, billing: BILL,
      currency: 'USD', fx: BILL === 'credits-unknown' ? null : USD_CNY, rawBillCurrency: VENDORS[VENDOR].currency, priceSource,
      judgePrice: judge.judge, judgeCanonical: judge.canonicalId, profile: profile.name, profileSource: profile.source,
      lockedProvider: lockedProv || null,
      provider: providers.join(',') || 'unknown', providers, providerDrifted,
      gitRevStart, gitRevEnd, invalid,
      cost: MOCK ? null : billUsd, bill_usd: MOCK ? null : billUsd, bill_cny: MOCK ? null : billCny,
      ...(MOCK ? { billingEvidence:'synthetic', simulated_bill_usd:billUsd } : {}),
      noCacheCost: judge.pr ? noCacheCost : null,
      balance: { before: bal0, after: bal1, before_usd: cnyToUsd(bal0), after_usd: cnyToUsd(bal1), error: balErr },
      tokensIn, tokensOut, cached, fail, correctness, quotaCorrectness, traceReply, quotaReply, truncated, turns: log.length, log,
      fail_reason: failReason, no_thinking: noThinkingFor(model), rpm: RPM || null,
      plan_runs_per_arm: PLAN ? runsFor(model) : null,
    };
  } finally {
    await new Promise(r => server.close(r));
  }
}

// Pre-flight worst-case & expected cost estimator (computed from P table before any API request)
function estimateArmTokens(arm) {
  const isQQ = DIALOGUE === 'qq';
  const sysChars = (isQQ ? qqSystemPrompt('est') : systemPrompt('est')).length;
  const d = isQQ ? dialogueQQ({ preSlim: arm === 'pre-slim', turns: TURNS }) : dialogue();
  let cumChars = sysChars;
  let prevTok = 0;
  let sumInTok = 0;
  let sumMissEst = 0;
  let sumHitEst = 0;
  let reqs = 0;
  for (const e of d) {
    if (e.type === 'tool_call') {
      cumChars += (e.reasoning || '').length + (e.arguments || '').length + 80;
      continue;
    }
    if (e.type === 'tool') {
      cumChars += (e.content || '').length + 40;
      continue;
    }
    cumChars += (e.text || '').length + 40;
    const pt = Math.ceil(cumChars / 3);
    reqs++;
    sumInTok += pt;
    const hit = Math.min(pt, Math.floor(prevTok / 64) * 64);
    sumHitEst += hit;
    sumMissEst += Math.max(0, pt - hit);
    cumChars += 120; // conservative assistant reply growth
    prevTok = pt;
  }
  return { reqs, sumInTok, sumMissEst, sumHitEst };
}

// Vendor billing and synthetic estimates use separate USD fields.
const fmtMoney = (v) => (v == null ? 'null' : `$${v.toFixed(5)}`);
const reportedUsd = row => MOCK ? row.simulated_bill_usd : row.bill_usd;
const billingColumn = MOCK ? 'simulated_usd' : 'bill_usd';
const billingDelta = MOCK ? 'simulated-billing' : 'reported-billing';

function computePreflight() {
  let worstTotal = 0;
  let expectedTotal = 0;
  const rows = [];
  let judgeUnknown = false;
  for (const model of MODELS) {
    const { pr, priceSource } = priceFor(model); // 计费估算(美元 cap 只对 openrouter 有意义)
    const judge = judgePrice(model);             // 判决走公共价目表,与网关无关
    if (judge.judge === 'unknown') judgeUnknown = true;
    for (const arm of SELECTED_ARMS) {
      const est = estimateArmTokens(arm);
      const worstOne = pr ? (est.sumInTok * pr.miss + est.reqs * MAXTOK * pr.out) / 1e6 : null;
      const expOne = pr ? (est.sumMissEst * pr.miss + est.sumHitEst * pr.hit + est.reqs * Math.min(MAXTOK, 250) * pr.out) / 1e6 : null;
      worstTotal += (worstOne ?? 0) * CYCLES;
      expectedTotal += (expOne ?? 0) * CYCLES;
      rows.push({ model, arm, lock: lockedProviderFor(model) || 'auto', reqs: est.reqs, inTok: est.sumInTok, worstOne, expOne, priceSource, judge: judge.judge, canonical: judge.canonicalId });
    }
  }
  return { rows, worstTotal, expectedTotal, judgeUnknown };
}

function preflightCostCheck() {
  const { rows, worstTotal, expectedTotal, judgeUnknown } = computePreflight();
  console.log(`=== preflight estimate (vendor=${VENDOR} billing=${BILL} dialogue=${DIALOGUE} turns=${DIALOGUE === 'qq' ? TURNS : 'fixed'} cycles=${CYCLES} arms=${SELECTED_ARMS.join(',')} maxtok=${MAXTOK}) ===`);
  for (const r of rows) {
    const billCell = r.worstOne == null ? `${r.priceSource.padEnd(14)}($ cap n/a)` : `worst=$${r.worstOne.toFixed(4)}/run  cached_est=$${r.expOne.toFixed(4)}/run`;
    console.log(`  ${r.model.padEnd(30)} ${r.arm.padEnd(10)} prov=${r.lock.padEnd(8)} reqs=${String(r.reqs).padEnd(3)} in~${String(r.inTok).padEnd(8)} ${billCell}  judge-price=${r.judge}${r.canonical && r.canonical !== r.model ? `(${r.canonical})` : ''}`);
  }
  const sched = PLAN
    ? `${CYCLES} cycle sample, plan=[${[...new Set(MODELS.map((m) => runsFor(m)))].sort((a, b) => b - a).join('/')} runs/arm]`
    : `${CYCLES} cycle`;
  console.log(`  TOTAL (${sched}): worst=$${worstTotal.toFixed(4)}  cached_est=$${expectedTotal.toFixed(4)}  cap=$${CAP_TOTAL}${PLAN ? `  plan_sum=$${planFileSum().toFixed(4)} this_schedule=$${plannedUsd().toFixed(4)}` : ''}`);
  if (BILL !== 'token-table') console.log(`  cap note: billing=${BILL}${judgeUnknown ? ' + judge-price=unknown models' : ''} -- dollar cap cannot gate this vendor; --turns/--cycles are the budget`);
  // plan 模式的预算闸门用 plan 自己的实测口径: Σ costN12USD*(runs/runsPerArm) —— 与 doctor 检查、README 预算表同一算法。
  // 表里的 worst/cached_est 仍按 --cycles 抽样(只是提示,不判死): 0 命中 + 满 maxtok 的理论最坏值必然远大于按实测定额的预算。
  const gate = PLAN ? plannedUsd() : worstTotal;
  const gateName = PLAN ? 'plan sum ΣcostN12*(runs/runsPerArm)' : 'worst-case';
  if (gate > CAP_TOTAL) {
    console.error(`REFUSED: preflight ${gateName} = $${gate.toFixed(4)} exceeds cap $${CAP_TOTAL}${PLAN ? ' (plan.budgetUSD + plan.autoTopUpUSD, override with --cap)' : ''}. Reduce --turns/--models/--cycles or raise --cap.`);
    process.exit(2);
  }
  if (PLAN && worstTotal > CAP_TOTAL) {
    console.log(`note: sample worst-case $${worstTotal.toFixed(4)} > cap $${CAP_TOTAL.toFixed(4)} -- the plan gate uses the measured costN12 quota (planned spend); runtime hard stops: cumulative --cap $${CAP_TOTAL} + per-run --modelcap $${CAP_PER_MODEL}`);
  }
}

if (DRY) {
  const v = VENDORS[VENDOR];
  let keyInfo;
  if (!v.keyFile) {
    keyInfo = `UNSET(set ${v.keyEnv} or UAO_AB_KEYFILE)`;
  } else {
    try {
      const k = fs.readFileSync(v.keyFile, 'utf8').trim();
      keyInfo = k.length ? `readable[len=${k.length}]` : 'readable[EMPTY]';
    } catch (e) { keyInfo = `UNREADABLE(${e.code || e.name})`; }
  }
  const pf = computePreflight();
  // judge-price = 判决用价目(公共美元表,跨网关恒等);bill = 计费方式(只看网关)
  const judgeCols = MODELS.map((m) => {
    const j = judgePrice(m);
    const p = judgeProfile(m);
    return `${m}:${j.judge}${j.canonical && j.canonical !== m ? `(${j.canonical})` : ''}/profile=${p.name}@${p.source}`;
  }).join(' ');
  const capEst = BILL === 'token-table'
    ? `$${pf.worstTotal.toFixed(4)} worst / $${pf.expectedTotal.toFixed(4)} est (cap $${CAP_TOTAL})`
    : BILL === 'balance-delta' ? `balance delta reported in USD using USD_CNY=${USD_CNY}; dollar cap does not gate provider billing`
      : BILL === 'credits-unknown' ? ' (credits-unknown: bill is always null, USD cap not applicable; judge pricing unchanged)' : '';
  const runInfo = PLAN
    ? `plan=${path.basename(PLAN.abs)} runs/arm=${[...new Set(MODELS.map((m) => runsFor(m)))].join(',')} output=${path.basename(resolveOutFile())}`
    : `runs=${pf.rows.length} est-budget=${capEst} (legacy-pre-plan 12-cycle sampling basis; NOT the release plan budget)`;
  console.log(`dry-run vendor=${VENDOR} baseURL=${v.baseURL} key=${v.keyFile} ${keyInfo} bill=${BILL} report-currency=USD raw-bill-currency=${v.currency ?? 'n/a'} fx=${BILL === 'credits-unknown' ? 'null(not-used)' : FX_INPUT} rpm=${RPM || 'off'} interval=${RPM_INTERVAL || 0}ms no-thinking=${NO_THINKING || 'off'} models=${MODELS.join(',')} judge-price[${judgeCols}] dialogue=${DIALOGUE}${DIALOGUE === 'qq' ? ` turns=${TURNS}` : ''} arms=${SELECTED_ARMS.join(',')} cycles=${CYCLES} ${runInfo} requests_sent=0`);
  if (PLAN) {
    // plan + dry-run: 不发任何请求,但把排期写成 NDJSON(每行一个 run),供发布流程先验行数/臂数
    const out = resolveOutFile();
    const rev = gitHead();
    const rows = [];
    for (const model of MODELS) {
      for (let i = 1; i <= runsFor(model); i++) {
        for (const arm of (i % 2 ? SELECTED_ARMS : [...SELECTED_ARMS].reverse())) rows.push(dryRunRow(model, arm, i, rev));
      }
    }
    openOutput(out, { dry: true, explicit: !!OUTPUT_FLAG, content: rows.map((r) => JSON.stringify(r)).join('\n') + '\n' });
    const nBase = rows.filter((r) => r.arm === 'baseline').length;
    const skipped = [...PLAN_BY_ID.values()].filter((m) => Number(m.runs) === 0).length;
    console.log(`dry-run plan=${PLAN.abs} runnable=${MODELS.length} skipped_runs0=${skipped}/${PLAN_BY_ID.size} ndjson=${rows.length} lines (baseline=${nBase} treatment=${rows.length - nBase}) -> ${out}`);
    console.log(`dry-run planned spend=$${plannedUsd().toFixed(6)} USD = sum(costN12USD*runs/${PLAN.runsPerArm}) plan_file_sum=$${planFileSum().toFixed(6)} budget=$${PLAN.doc.budgetUSD}+auto-topup=$${PLAN.doc.autoTopUpUSD} requests_sent=0`);
  }
  process.exit(0);
}

// 输出路径: --output 最优先; --plan 时默认仓库根的 results/run.jsonl (NDJSON);
// 其余模式保持 tests/benchmark/empirical/results/<vendor>-<UTC>.jsonl, 免得覆盖已归档的 real-/dump- 文件
function resolveOutFile() {
  if (OUTPUT_FLAG) return path.resolve(String(OUTPUT_FLAG).trim());
  if (DRY) return path.join(__dirname, 'results', 'dry-run.jsonl'); // dry-run must never default onto production run.jsonl
  if (PLAN) return path.join(REPO_ROOT, 'results', 'run.jsonl');
  const stamp = RUN_STAMP || new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(__dirname, 'results', `${MOCK ? 'mock' : VENDOR}-${stamp}.jsonl`);
}

// dry-run 行: 字段与实跑记录完全同构(analyze-real.mjs 可直接吃),金额恒 0 并标 dry_run=true;
// est_bill_usd = plan 的 costN12USD/(2*runsPerArm),仅作排期参考,不进任何汇总。
function dryRunRow(model, arm, cycle, rev) {
  const entry = PLAN_BY_ID.get(model) || null;
  const judge = judgePrice(model);
  const profile = judgeProfile(model);
  const perRun = entry && Number(entry.costN12USD) > 0 ? Number(entry.costN12USD) / (2 * PLAN.runsPerArm) : null;
  const usd = (v) => (Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 : null);
  return {
    dry_run: true,
    model,
    arm,
    cycle,
    nonce: `${arm}-c${cycle}-dryrun`,
    vendor: entry?.vendor || VENDOR,
    billing: BILL,
    currency: 'USD',
    fx: BILL === 'credits-unknown' ? null : USD_CNY,
    rawBillCurrency: VENDORS[VENDOR].currency,
    priceSource: 'dry-run-plan',
    judgePrice: judge.judge,
    judgeCanonical: judge.canonicalId,
    profile: profile.name,
    profileSource: profile.source,
    lockedProvider: lockedProviderFor(model) || null,
    provider: 'none',
    providers: [],
    providerDrifted: false,
    gitRevStart: rev,
    gitRevEnd: rev,
    invalid: false,
    cost: 0,
    bill_usd: 0,
    bill_cny: 0,
    est_bill_usd: usd(perRun),
    noCacheCost: null,
    balance: { before: null, after: null, before_usd: null, after_usd: null, error: 'dry-run' },
    tokensIn: 0,
    tokensOut: 0,
    cached: 0,
    fail: 0,
    correctness: null,
    quotaCorrectness: null,
    traceReply: '',
    quotaReply: '',
    truncated: false,
    turns: 0,
    log: [],
    plan_runs_per_arm: runsFor(model),
    fail_reason: null,
    no_thinking: noThinkingFor(model),
    rpm: RPM || null,
  };
}

// ---- --probe-nothinking: 用最多 3 个极小请求依次试三种关推理参数, 探明哪种让 kimi-k3 出非空 content.
// 每个都走 rpm 闸、跑前跑后各记一次余额(moonshot), 试探花费计入 ¥8 上限。找到第一个有效即停, 打印 --no-thinking 该填的值。
if (PROBE_NOT) {
  const probeKeyFile = requireVendorKeyFile(VENDOR);
  const pk = fs.readFileSync(probeKeyFile, 'utf8').trim();
  const pAuth = `Bearer ${pk}`;
  const probeModel = flag('probe-model', MODELS[0] || 'kimi-k3');
  const forms = NO_THINKING_FORMS;
  let pBal0 = null, pBal1 = null;
  if (BILL === 'balance-delta') { try { pBal0 = await fetchMoonshotBalance(pAuth); } catch (e) { console.log('probe balance-before ERR', String(e?.message || e).slice(0, 160)); } }
  console.log(`probe-nothinking vendor=${VENDOR} model=${probeModel} max_tokens=32 rpm=${RPM || 'off'} balance-before=${pBal0 ?? 'n/a'}CNY/${pBal0 != null ? cnyToUsd(pBal0) : 'n/a'}USD requests_sent=0`);
  const results = [];
  let winner = null;
  for (const form of forms) {
    const body = { model: probeModel, messages: [{ role: 'user', content: 'Say the single word: hello' }], max_tokens: 32 };
    if (form === 'enable_thinking') body.enable_thinking = false;
    else if (form === 'thinking_disabled') body.thinking = { type: 'disabled' };
    else if (form === 'reasoning_effort_none') body.reasoning_effort = 'none';
    await rpmGate();
    let note = '';
    try {
      const r = await fetch(`${VENDORS[VENDOR].baseURL}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: pAuth }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      const content = String(j?.choices?.[0]?.message?.content ?? '');
      const reasoning = j?.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
      if (!r.ok) note = `HTTP${r.status} ${(j?.error?.message || '').slice(0, 140)}`;
      else if (content.trim() !== '') { note = `EFFECTIVE outChars=${content.length} reasoning_tok=${reasoning}`; winner = form; }
      else note = `empty-content (reasoning_tok=${reasoning})`;
    } catch (e) { note = `ERR ${String(e?.message || e).slice(0, 140)}`; }
    results.push(`${form}: ${note}`);
    console.log(`  ${form} -> ${note}`);
    if (winner) break; // 第一个有效即停, 不浪费余额
  }
  console.log(`probe balance-after = ${JSON.stringify(probeBill())} (delta from before = money actually spent this run; note: billing lags, this delta may understate the spend)`);
  console.log(`probe-nothinking done balance-after=${pBal1 ?? 'n/a'}CNY/${pBal1 != null ? cnyToUsd(pBal1) : 'n/a'}USD delta=${(pBal0 != null && pBal1 != null) ? (Math.round((pBal0 - pBal1) * 1e6) / 1e6) : 'n/a'}CNY/${(pBal0 != null && pBal1 != null) ? cnyToUsd(pBal0 - pBal1) : 'n/a'}USD requests_sent=${results.length + (BILL === 'balance-delta' ? 2 : 0)} (注: 计费有延迟, 此 delta 可能低估)`);
    console.log('USE: none-effective (all three forms returned empty/failed; change approach or find a model-specific parameter)');
  process.exit(0);
}

preflightCostCheck();

let key;
if (MOCK) key = 'mock';
else {
  const vendorKeyFile = requireVendorKeyFile(VENDOR);
  try { key = fs.readFileSync(vendorKeyFile, 'utf8').trim(); }
  catch (e) { console.error(`cannot read ${VENDOR} key file ${vendorKeyFile}: ${e.code || e.name}`); process.exit(2); }
}
const authHeader = `Bearer ${key}`;
const results = [];
let total = 0;
let totalCny = 0; // 仅 balance-delta 的原始 CNY 差累计, 备查; 聚合/上限判断一律用 total(USD)

let upstreamUrl, mock;
if (MOCK) { mock = await startMockUpstream(); upstreamUrl = mock.url; } else upstreamUrl = VENDORS[VENDOR].upstream;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
RUN_STAMP = stamp;
if (PLAN && !OUTPUT_FLAG) {
  console.error('--output is REQUIRED for a real --plan run (no implicit results/run.jsonl). Example: --output <existing-dir>/run.jsonl');
  process.exit(2);
}
const outFile = openOutput(resolveOutFile(), { explicit: !!OUTPUT_FLAG }); // single gate: guard + (re)create empty file; rows are appended via appendOutput
console.log(`output NDJSON: ${outFile}${PLAN ? ` (plan=${PLAN.abs}, ${MODELS.length} model(s), max ${MAX_RUNS} runs/arm)` : ''}`);

outer:
for (let cycle = 1; cycle <= MAX_RUNS; cycle++) {
  for (const model of MODELS) {
    if (PLAN && runsFor(model) < cycle) continue; // plan 说这个模型每臂只跑这么多次
    // alternate baseline/treatment order each cycle to kill ordering bias
    const arms = (cycle % 2 === 0 && SELECTED_ARMS.length >= 2 && SELECTED_ARMS[0] === 'baseline' && SELECTED_ARMS[1] === 'treatment')
      ? ['treatment', 'baseline', ...SELECTED_ARMS.slice(2)]
      : [...SELECTED_ARMS];
    for (const arm of arms) {
      if (total >= CAP_TOTAL) { console.log('TOTAL CAP HIT', total.toFixed(4)); break outer; }
      const r = await runOne({ model, arm, cycle, upstreamUrl, authHeader, budget: CAP_PER_MODEL });
      total += reportedUsd(r) ?? 0; // USD 口径聚合 (balance-delta 已在源头 ÷USD_CNY, 不再拿 CNY 原值相加)
      totalCny += r.bill_cny ?? 0;
      const driftTag = r.providerDrifted ? ' [DRIFT!]' : '';
      if (r.invalid) {
        console.error(`[c${cycle}] ${model.padEnd(30)} ${arm.padEnd(9)} INVALID: git HEAD changed ${r.gitRevStart.slice(0, 7)} -> ${r.gitRevEnd.slice(0, 7)} (result NOT written to ${outFile})`);
        continue;
      }
      results.push(r);
      appendOutput(JSON.stringify(r) + '\n');
      const balTxt = r.balance && Number.isFinite(r.balance.after_usd) ? ` bal$${r.balance.before_usd}->${r.balance.after_usd}` : '';
      console.log(`[c${cycle}] ${model.padEnd(30)} ${arm.padEnd(9)} vend=${VENDOR.padEnd(9)} rev=${r.gitRevStart.slice(0, 7)} prov=${r.provider.padEnd(10)}${driftTag} ${billingColumn}=${fmtMoney(reportedUsd(r))}${balTxt} nocache=${r.noCacheCost == null ? r.priceSource : '$' + r.noCacheCost.toFixed(5)} in=${r.tokensIn} out=${r.tokensOut} cached=${r.cached} trace=${r.correctness} quota=${r.quotaCorrectness} trunc=${r.truncated ? 'Y' : 'n'}${r.fail_reason ? '/' + r.fail_reason : ''} total=$${total.toFixed(4)}`);
    }
  }
}

// summary: per model per arm, only non-truncated runs
const sum = {};
for (const r of results) {
  const k = r.model;
  sum[k] ||= { baseline: [], treatment: [], 'pre-slim': [] };
  sum[k][r.arm].push(r);
}
const mean = (a, f) => a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : NaN;
const variance = (a, f) => {
  if (a.length < 2) return 0;
  const m = mean(a, f);
  return a.reduce((s, x) => s + (f(x) - m) ** 2, 0) / (a.length - 1);
};
console.log(`\n=== summary (per model, non-truncated runs averaged; vendor=${VENDOR} billing=${BILL}${MOCK ? '; synthetic amounts, no vendor calls' : ''}) ===`);
console.log('model'.padEnd(30) + 'arm        n  provider    ' + billingColumn + ' sd$      nocache$  in_tok  cached  trace quota   (USD@fx=' + FX_INPUT + ')');
for (const [m, s] of Object.entries(sum)) {
  const allProvs = new Set();
  let anyDrift = false;
  for (const arm of SELECTED_ARMS) {
    const ok = (s[arm] || []).filter(r => !r.truncated);
    const armProvs = [...new Set(ok.flatMap(r => r.providers || [r.provider]))];
    for (const p of armProvs) allProvs.add(p);
    if (ok.some(r => r.providerDrifted)) anyDrift = true;
    const sd = Math.sqrt(variance(ok, reportedUsd));
    console.log(
      m.padEnd(30) + arm.padEnd(11) +
      String(ok.length).padEnd(3) +
      (armProvs.join(',') || 'n/a').padEnd(12) +
      (Number.isFinite(mean(ok, reportedUsd)) ? mean(ok, reportedUsd).toFixed(5) : 'null').padEnd(9) +
      sd.toFixed(5).padEnd(9) +
      (Number.isFinite(mean(ok, r => r.noCacheCost)) ? mean(ok, r => r.noCacheCost).toFixed(5) : 'null').padEnd(10) +
      String(mean(ok, r => r.tokensIn).toFixed(0)).padEnd(8) +
      String(mean(ok, r => r.cached).toFixed(0)).padEnd(8) +
      `${ok.filter(r => r.correctness).length}/${ok.length}`.padEnd(6) +
      `${ok.filter(r => r.quotaCorrectness).length}/${ok.length}`
    );
  }
  const b = (s.baseline || []).filter(r => !r.truncated);
  const t = (s.treatment || []).filter(r => !r.truncated);
  const ps = (s['pre-slim'] || []).filter(r => !r.truncated);
  if (b.length && t.length) {
    const hasNoCache = [...t, ...b].every(r => typeof r.noCacheCost === 'number');
    const hasMoney = [...t, ...b].every(r => typeof reportedUsd(r) === 'number');
    const nc = hasNoCache ? ((1 - mean(t, r => r.noCacheCost) / mean(b, r => r.noCacheCost)) * 100).toFixed(1) + '%' : 'n/a';
    const rc = hasMoney ? ((1 - mean(t, reportedUsd) / mean(b, reportedUsd)) * 100).toFixed(1) + '%' : 'n/a';
    console.log(`  -> ${m} [UAO vs base]: nocache delta ${nc}  ${billingDelta} delta ${rc}`);
  }
  if (b.length && ps.length) {
    const hasNoCache = [...ps, ...b].every(r => typeof r.noCacheCost === 'number');
    const hasMoney = [...ps, ...b].every(r => typeof reportedUsd(r) === 'number');
    const nc = hasNoCache ? ((1 - mean(ps, r => r.noCacheCost) / mean(b, r => r.noCacheCost)) * 100).toFixed(1) + '%' : 'n/a';
    const rc = hasMoney ? ((1 - mean(ps, reportedUsd) / mean(b, reportedUsd)) * 100).toFixed(1) + '%' : 'n/a';
    console.log(`  -> ${m} [pre-slim ceiling vs base]: nocache delta ${nc}  ${billingDelta} delta ${rc}`);
  }
  console.log(`  -> ${m} providers: [${[...allProvs].join(', ')}] consistent=${allProvs.size === 1 && !anyDrift ? 'YES' : 'NO (DRIFT!)'}`);
  const trunc = [...(s.baseline || []), ...(s.treatment || []), ...(s['pre-slim'] || [])].filter(r => r.truncated);
  if (trunc.length) console.log(`  !! ${trunc.length} truncated run(s) excluded`);
}
  console.log(`  raw-CNY-total CNY ${totalCny.toFixed(4)} (recorded only, not aggregated)`);
if (mock) console.log(`mock upstream got ${mock.stats.requests} reqs, max body=${mock.stats.maxInputBytes}B`);
if (PLAN) {
  const want = MODELS.reduce((a, m) => a + SELECTED_ARMS.length * runsFor(m), 0);
  const skipped = [...PLAN_BY_ID.values()].filter((m) => Number(m.runs) === 0).length;
    console.log(`planned=$${plannedUsd().toFixed(4)} (sum costN12*(runs/${PLAN.runsPerArm})) plan_file_sum=$${planFileSum().toFixed(4)} budget=$${PLAN.budgetUSD}+auto-topup=$${PLAN.autoTopUpUSD}`);
}
process.exit(0);
