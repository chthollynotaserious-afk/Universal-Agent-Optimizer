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
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UAO_ROOT = path.join(__dirname, '..', 'uao');
const UAO = path.join(UAO_ROOT, 'src');
function gitHead() {
  try { return execFileSync('git', ['-C', UAO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return 'nogit'; }
}
const load = (rel) => import(pathToFileURL(path.join(UAO, rel)).href);
const { createProxyServer } = await load('proxy/server.js');
const { UniversalAgentOptimizer } = await load('core/optimizer.js');
const { DEFAULT_PRICE_TABLE } = await load('core/model-prices.js');

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes('--' + n);

const MOCK = has('mock');
const CYCLES = Number(flag('cycles', 2));
const CAP_TOTAL = Number(flag('cap', 4.2));
const CAP_PER_MODEL = Number(flag('modelcap', 0.8));
const MAXTOK = Number(flag('maxtok', 700));
const EFFORT = flag('effort', 'low'); // '', low, medium, high
const DIALOGUE = flag('dialogue', 'full');
const TURNS = Math.max(1, Math.round(Number(flag('turns', 24)) || 24));
const PROVIDER_OVERRIDE = String(flag('provider', '') || '').trim();
const MODEL_PROVIDER_LOCK = {
  // No DeepSeek official node on v4.1-flash (20260910); lock Baidu (50.0x cache discount / 4.0x out/miss)
  'deepseek/deepseek-v4.1-flash': 'Baidu',
  'deepseek/deepseek-v4.1-flash-1017': 'DeepSeek',
};
const lockedProviderFor = (model) => {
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

const DEFAULT_MODELS = [
  'deepseek/deepseek-v4-pro',
  'openai/gpt-6-luna',
  'google/gemini-4-hydrogen',
  'anthropic/claude-sonnet-5.5',
  'z-ai/glm-5.3',
  'moonshotai/kimi-k3',
];
const MODELS = (flag('models', '') || DEFAULT_MODELS.join(',')).split(',').map(s => s.trim()).filter(Boolean);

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
  const pr = P[model] || { miss: 1, hit: 0.1, out: 2 };
  const isQQ = DIALOGUE === 'qq';
  const lockedProv = lockedProviderFor(model);
  const optimizer = new UniversalAgentOptimizer({
    priceTable: buildPriceTable(),
    ...(isQQ ? { lifecycleLimits: { defaultMaxTurns: 1e9, groupMaxTurns: 1e9, maxContextTokens: 1e9, maxIdleMs: 1e12 } } : {}),
  });
  const server = createProxyServer({ optimizer, upstreamBaseUrl: upstreamUrl, provider: 'openai', timeoutMs: 300_000 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const nonce = `${arm}-c${cycle}-${Date.now().toString(36)}`;
  const msgs = [{ role: 'system', content: isQQ ? qqSystemPrompt(nonce) : systemPrompt(nonce) }];
  const log = [];
  const providersSeen = new Set();
  let cost = 0, noCacheCost = 0, tokensIn = 0, tokensOut = 0, cached = 0, fail = 0;
  let correctness = null, quotaCorrectness = null, traceReply = '', quotaReply = '', truncated = false, promptEst = isQQ ? 10000 : 4000;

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
      const worst = promptEst * pr.miss / 1e6 + MAXTOK * pr.out / 1e6;
      if (cost + worst > budget) { log.push({ turn: i, aborted: 'precheck-cap', cost, worst }); truncated = true; break; }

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

      const t0 = Date.now();
      let res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
      let j = await res.json();
      if (!res.ok && EFFORT && /reasoning/i.test(JSON.stringify(j))) {
        delete body.reasoning;
        res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
        j = await res.json();
      }
      const ms = Date.now() - t0;

      if (!res.ok) {
        fail++;
        log.push({ turn: i, http: res.status, err: String(j?.error?.message || '').slice(0, 200), ms });
        if (fail >= 2) { truncated = true; break; }
        continue;
      }
      const respProvider = String(j.provider || '');
      if (respProvider) providersSeen.add(respProvider);
      const u = j.usage || {};
      const c = Number(u.cost ?? 0);
      const pt = Number(u.prompt_tokens ?? 0);
      const ct = Number(u.completion_tokens ?? 0);
      cost += c;
      noCacheCost += pt * pr.miss / 1e6 + ct * pr.out / 1e6;
      tokensIn += pt; tokensOut += ct;
      cached += Number(u.prompt_tokens_details?.cached_tokens ?? 0);
      promptEst = pt + 500;
      const content = j.choices?.[0]?.message?.content ?? '';
      if (String(e.text || '').includes('what is the TRACE_ID')) { correctness = content.includes(MAGIC); traceReply = content.slice(0, 120); }
      if (String(e.text || '').includes('what is the numeric quota_limit')) { quotaCorrectness = content.includes(QUOTA_MAGIC); quotaReply = content.slice(0, 120); }
      log.push({ turn: i, ms, provider: respProvider || 'unknown', cost: c, prompt: pt, completion: ct,
                 reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0,
                 cached: u.prompt_tokens_details?.cached_tokens ?? 0,
                 cachedWrite: u.prompt_tokens_details?.cache_write_tokens ?? 0, outChars: content.length });
      msgs.push({ role: 'assistant', content });
      if (cost > budget) { log.push({ aborted: 'model-cap', cost }); truncated = true; break; }
    }
    const providers = [...providersSeen];
    const providerDrifted = providers.length > 1 || (Boolean(lockedProv) && providers.some(p => p.toLowerCase() !== lockedProv.toLowerCase()));
    const gitRevEnd = gitHead();
    const invalid = gitRevStart !== gitRevEnd;
    return {
      model, arm, cycle, nonce, lockedProvider: lockedProv || null,
      provider: providers.join(',') || 'unknown', providers, providerDrifted,
      gitRevStart, gitRevEnd, invalid,
      cost, noCacheCost, tokensIn, tokensOut, cached, fail, correctness, quotaCorrectness, traceReply, quotaReply, truncated, turns: log.length, log,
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

function preflightCostCheck() {
  let worstTotal = 0;
  let expectedTotal = 0;
  const rows = [];
  for (const model of MODELS) {
    const pr = P[model] || { miss: 1, hit: 0.1, out: 2 };
    for (const arm of SELECTED_ARMS) {
      const est = estimateArmTokens(arm);
      const worstOne = (est.sumInTok * pr.miss + est.reqs * MAXTOK * pr.out) / 1e6;
      const expOne = (est.sumMissEst * pr.miss + est.sumHitEst * pr.hit + est.reqs * Math.min(MAXTOK, 250) * pr.out) / 1e6;
      worstTotal += worstOne * CYCLES;
      expectedTotal += expOne * CYCLES;
      rows.push({ model, arm, lock: lockedProviderFor(model) || 'auto', reqs: est.reqs, inTok: est.sumInTok, worstOne, expOne });
    }
  }
  console.log(`=== preflight estimate (dialogue=${DIALOGUE} turns=${DIALOGUE === 'qq' ? TURNS : 'fixed'} cycles=${CYCLES} arms=${SELECTED_ARMS.join(',')} maxtok=${MAXTOK}) ===`);
  for (const r of rows) {
    console.log(`  ${r.model.padEnd(30)} ${r.arm.padEnd(10)} prov=${r.lock.padEnd(8)} reqs=${String(r.reqs).padEnd(3)} in~${String(r.inTok).padEnd(8)} worst=$${r.worstOne.toFixed(4)}/run  cached_est=$${r.expOne.toFixed(4)}/run`);
  }
  console.log(`  TOTAL (${CYCLES} cycle): worst=$${worstTotal.toFixed(4)}  cached_est=$${expectedTotal.toFixed(4)}  cap=$${CAP_TOTAL}`);
  if (worstTotal > CAP_TOTAL) {
    console.error(`REFUSED: preflight worst-case cost $${worstTotal.toFixed(4)} exceeds --cap $${CAP_TOTAL}. Reduce --turns/--models/--cycles or raise --cap.`);
    process.exit(2);
  }
}

preflightCostCheck();

const key = MOCK ? 'mock' : fs.readFileSync('E:/Denia/keys/openrouter.key', 'utf8').trim();
const authHeader = `Bearer ${key}`;
const results = [];
let total = 0;

let upstreamUrl, mock;
if (MOCK) { mock = await startMockUpstream(); upstreamUrl = mock.url; } else upstreamUrl = 'https://openrouter.ai/api';

const outDir = path.join(__dirname, 'results');
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outFile = path.join(outDir, `${MOCK ? 'mock' : 'real'}-${stamp}.jsonl`);

outer:
for (let cycle = 1; cycle <= CYCLES; cycle++) {
  for (const model of MODELS) {
    // alternate baseline/treatment order each cycle to kill ordering bias
    const arms = (cycle % 2 === 0 && SELECTED_ARMS.length >= 2 && SELECTED_ARMS[0] === 'baseline' && SELECTED_ARMS[1] === 'treatment')
      ? ['treatment', 'baseline', ...SELECTED_ARMS.slice(2)]
      : [...SELECTED_ARMS];
    for (const arm of arms) {
      if (total >= CAP_TOTAL) { console.log('TOTAL CAP HIT', total.toFixed(4)); break outer; }
      const r = await runOne({ model, arm, cycle, upstreamUrl, authHeader, budget: CAP_PER_MODEL });
      total += r.cost;
      const driftTag = r.providerDrifted ? ' [DRIFT!]' : '';
      if (r.invalid) {
        console.error(`[c${cycle}] ${model.padEnd(30)} ${arm.padEnd(9)} INVALID: git HEAD changed ${r.gitRevStart.slice(0, 7)} -> ${r.gitRevEnd.slice(0, 7)} (result NOT written to ${outFile})`);
        continue;
      }
      results.push(r);
      fs.appendFileSync(outFile, JSON.stringify(r) + '\n');
      console.log(`[c${cycle}] ${model.padEnd(30)} ${arm.padEnd(9)} rev=${r.gitRevStart.slice(0, 7)} prov=${r.provider.padEnd(10)}${driftTag} cost=$${r.cost.toFixed(5)} nocache=$${r.noCacheCost.toFixed(5)} in=${r.tokensIn} out=${r.tokensOut} cached=${r.cached} trace=${r.correctness} quota=${r.quotaCorrectness} trunc=${r.truncated ? 'Y' : 'n'} total=$${total.toFixed(4)}`);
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
console.log('\n=== summary (per model, non-truncated runs averaged) ===');
console.log('model'.padEnd(30) + 'arm        n  provider    cost$    sd$      nocache$  in_tok  cached  trace quota');
for (const [m, s] of Object.entries(sum)) {
  const allProvs = new Set();
  let anyDrift = false;
  for (const arm of SELECTED_ARMS) {
    const ok = (s[arm] || []).filter(r => !r.truncated);
    const armProvs = [...new Set(ok.flatMap(r => r.providers || [r.provider]))];
    for (const p of armProvs) allProvs.add(p);
    if (ok.some(r => r.providerDrifted)) anyDrift = true;
    const sd = Math.sqrt(variance(ok, r => r.cost));
    console.log(
      m.padEnd(30) + arm.padEnd(11) +
      String(ok.length).padEnd(3) +
      (armProvs.join(',') || 'n/a').padEnd(12) +
      mean(ok, r => r.cost).toFixed(5).padEnd(9) +
      sd.toFixed(5).padEnd(9) +
      mean(ok, r => r.noCacheCost).toFixed(5).padEnd(10) +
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
    const nc = (1 - mean(t, r => r.noCacheCost) / mean(b, r => r.noCacheCost)) * 100;
    const rc = (1 - mean(t, r => r.cost) / mean(b, r => r.cost)) * 100;
    console.log(`  -> ${m} [UAO vs base]: nocache delta ${nc.toFixed(1)}%  real-billing delta ${rc.toFixed(1)}%`);
  }
  if (b.length && ps.length) {
    const nc = (1 - mean(ps, r => r.noCacheCost) / mean(b, r => r.noCacheCost)) * 100;
    const rc = (1 - mean(ps, r => r.cost) / mean(b, r => r.cost)) * 100;
    console.log(`  -> ${m} [pre-slim ceiling vs base]: nocache delta ${nc.toFixed(1)}%  real-billing delta ${rc.toFixed(1)}%`);
  }
  console.log(`  -> ${m} providers: [${[...allProvs].join(', ')}] consistent=${allProvs.size === 1 && !anyDrift ? 'YES' : 'NO (DRIFT!)'}`);
  const trunc = [...(s.baseline || []), ...(s.treatment || []), ...(s['pre-slim'] || [])].filter(r => r.truncated);
  if (trunc.length) console.log(`  !! ${trunc.length} truncated run(s) excluded`);
}
console.log(`\nspent $${total.toFixed(4)} (cap $${CAP_TOTAL})  detail: ${outFile}`);
if (mock) console.log(`mock upstream got ${mock.stats.requests} reqs, max body=${mock.stats.maxInputBytes}B`);
process.exit(0);
