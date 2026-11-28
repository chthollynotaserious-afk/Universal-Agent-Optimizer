/**
 * Real-billing A/B harness: UAO proxy (treatment) vs. passthrough (baseline), measured against
 * a real upstream (OpenRouter) so the numbers come from `usage.cost`, not from a cost model.
 *
 * Why this file exists
 * --------------------
 * `tests/benchmark/run-benchmark.mjs` is SIMULATED: it proves the accounting math, not the bill.
 * This harness proves the bill. It is deliberately standalone (zero deps, Node >= 20) so an
 * external user can verify the claims in the README on their own key.
 *
 * Design notes (each one was paid for with a failed measurement — do not "simplify" them away):
 *
 * 1. `--mock` runs the whole pipeline against a local fake upstream at $0, so plumbing bugs are
 *    caught before real credit is spent. Always run mock first.
 * 2. Per-run nonce in the system prompt: without it, the arm that runs *second* silently inherits
 *    the provider's prefix cache and looks cheaper for the wrong reason. Cold-start both arms.
 * 3. Alternating arm order per cycle (cycle 1: baseline→treatment, cycle 2: treatment→baseline):
 *    cancels the residual ordering bias that the nonce cannot remove.
 * 4. Two cost metrics are reported side by side:
 *      - realCost: what the provider actually billed (`usage.cost`).
 *      - noCacheCost: prompt_tokens * miss price + completion_tokens * out price.
 *    `noCacheCost` isolates "how much did UAO shrink the request". `realCost` is the truth the
 *    user pays. The gap between them is the cache damage caused by rewriting history.
 * 5. Tool outputs are sent as `role:'tool'`. If you put them in `role:'user'`, UAO does nothing at
 *    all (no-op) — this is the single easiest way to accidentally benchmark a no-op.
 * 6. Worst-case pre-request budget gate: estimate = promptEst * miss + max_tokens * out, and
 *    refuse to send if it would bust the cap. A truncated run is marked and excluded from the
 *    comparison, because a half-finished conversation is not a comparable sample.
 * 7. Reasoning models burn the whole `max_tokens` budget on reasoning and return empty content.
 *    `--effort low` is sent via OpenRouter's unified `reasoning` param, with a fallback retry
 *    without it for providers that reject the field.
 *
 * Usage
 * -----
 *   export OPENROUTER_API_KEY=sk-or-...
 *   node tests/benchmark/empirical/real-ab.mjs --mock --cycles 1          # $0, plumbing only
 *   node tests/benchmark/empirical/real-ab.mjs --cycles 2 --cap 2.0       # 6 models, 2 cycles
 *   node tests/benchmark/empirical/real-ab.mjs --models a,b --cycles 1    # subset
 *
 * Flags: --models --cycles --cap --modelcap --maxtok --effort --dialogue(full|short) --mock
 *        --key-file <path>   (alternative to the env var; never commit a key)
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// repo root = empirical -> benchmark -> tests -> (root)
const REPO = path.join(__dirname, '..', '..', '..');
const SRC = path.join(REPO, 'src');
const load = (rel) => import(pathToFileURL(path.join(SRC, rel)).href);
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

const DEFAULT_MODELS = [
  'deepseek/deepseek-v4-pro',
  'openai/gpt-6-luna',
  'google/gemini-4-hydrogen',
  'anthropic/claude-sonnet-5.5',
  'z-ai/glm-5.3',
  'moonshotai/kimi-k3',
];
const MODELS = (flag('models', '') || DEFAULT_MODELS.join(',')).split(',').map(s => s.trim()).filter(Boolean);

/**
 * Per-1M-token USD prices. IMPORTANT: UAO's built-in table falls back to `deepseek-chat` prices for
 * any model it does not know (with only `estimated:true` to signal it). Benchmarking a 2026 model
 * without overriding this table produces a net-benefit ledger that is wrong by an order of
 * magnitude, so this table is injected into the optimizer below.
 * Source: https://openrouter.ai/api/v1/models, snapshot 2026-11-28.
 */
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
};

function buildPriceTable() {
  const models = { ...DEFAULT_PRICE_TABLE.models };
  for (const [id, p] of Object.entries(P)) {
    models[id] = {
      label: id, provider: p.prov,
      off: { cacheMiss: p.miss, cacheHit: p.hit, cacheWrite: p.write, output: p.out, reasoning: p.out },
    };
  }
  return { ...DEFAULT_PRICE_TABLE, models };
}

// ---------- scenario ----------
// The magic string is planted in the *second* 3.9KB tool output and asked back at turn 10.
// It is the information-fidelity probe: if compression drops it, task correctness fails even
// though the cost numbers look great.
const MAGIC = 'ZQ-77341';
const pad = (s, n) => { let o = s; while (o.length < n) o += s; return o.slice(0, n); };

const systemPrompt = (nonce) =>
  `=== RUN ${nonce} ===\n` + // nonce => both arms start cold, no provider cache inheritance
  'You are a senior SRE working on repo Universal-Agent-Optimizer. Rules: read before edit, never guess, never touch main, always show a diff.\n' +
  pad('Policy: every cost accounting must split cache miss / cache hit / cache write into three buckets, and must refuse to rewrite when net benefit is negative. ', 3000);

const toolOutput = (tag, extra) =>
  `[TOOL_OUTPUT ${tag}] exit=0\n` +
  pad(`log line ${tag}: pipeline stage=governance latency_ms=42 status=ok detail=... `, 3900) + '\n' + extra;

function dialogue() {
  // 'user' events hit the API; 'tool_call' + 'tool' events simulate local tool execution and are
  // only appended to the history (which is what a real agent client does).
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

// ---------- mock upstream ($0) ----------
// Reports a realistic cost computed from the same price table, because UAO's cache-economics gate
// refuses to rewrite when the observed cost is 0 — a $0 mock silently turns the optimizer into a
// no-op and the harness would "prove" nothing while looking green.
function startMockUpstream() {
  const stats = { requests: 0, maxInputBytes: 0 };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      stats.requests++;
      stats.maxInputBytes = Math.max(stats.maxInputBytes, Buffer.byteLength(raw));
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const txt = JSON.stringify(body.messages || []);
      const content = txt.includes(MAGIC) ? MAGIC : 'ok';
      const promptTokens = Math.ceil(raw.length / 3);
      const cachedTokens = Math.floor(promptTokens * 0.3);
      const pr = P[body.model] || { miss: 1, hit: 0.1, out: 2 };
      const cost = ((promptTokens - cachedTokens) * pr.miss + cachedTokens * pr.hit + 20 * pr.out) / 1e6;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 20, total_tokens: promptTokens + 20, cost,
                 prompt_tokens_details: { cached_tokens: cachedTokens } },
      }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, stats, url: `http://127.0.0.1:${srv.address().port}` })));
}

// ---------- one run ----------
async function runOne({ model, arm, cycle, upstreamUrl, authHeader, budget }) {
  const pr = P[model] || { miss: 1, hit: 0.1, out: 2 };
  const optimizer = new UniversalAgentOptimizer({ priceTable: buildPriceTable() });
  // A fresh proxy + fresh optimizer per run: UAO keeps session state, and reusing it across runs
  // would leak treatment state into the next run.
  const server = createProxyServer({ optimizer, upstreamBaseUrl: upstreamUrl, provider: 'openai', timeoutMs: 300_000 });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const nonce = `${arm}-c${cycle}-${Date.now().toString(36)}`;
  const msgs = [{ role: 'system', content: systemPrompt(nonce) }];
  const log = [];
  let cost = 0, noCacheCost = 0, tokensIn = 0, tokensOut = 0, cached = 0, fail = 0;
  let correctness = null, truncated = false, promptEst = 4000;

  try {
    const d = dialogue();
    let pending = [];
    for (let i = 0; i < d.length; i++) {
      const e = d[i];
      if (e.type === 'tool_call') {
        pending.push({ role: 'assistant', content: '', tool_calls: [{ id: e.id, type: 'function', function: { name: e.name, arguments: '{"cmd":"cat log"}' } }] });
        continue;
      }
      if (e.type === 'tool') {
        msgs.push(...pending); pending = [];
        msgs.push({ role: 'tool', tool_call_id: e.id, content: e.content });
        continue;
      }
      msgs.push(...pending); pending = [];
      msgs.push({ role: 'user', content: e.text });

      // worst-case gate: refuse to send what could bust the cap
      const worst = promptEst * pr.miss / 1e6 + MAXTOK * pr.out / 1e6;
      if (cost + worst > budget) { log.push({ turn: i, aborted: 'precheck-cap', cost, worst }); truncated = true; break; }

      const headers = {
        'content-type': 'application/json',
        authorization: authHeader,
        'x-session-id': `${model}:${arm}:${nonce}`,
        'x-conversation-key': `${model}:${arm}:${nonce}`,
        'x-agent-scene': 'coding',
        'x-agent-id': 'bench-client',
      };
      if (arm === 'baseline') headers['x-uao-passthrough'] = 'true';

      const body = { model, messages: msgs, max_tokens: MAXTOK, usage: { include: true } };
      if (EFFORT) body.reasoning = { effort: EFFORT };

      const t0 = Date.now();
      let res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
      let j = await res.json();
      // providers that do not accept the unified `reasoning` param: retry once without it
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
      if (String(e.text || '').includes('what is the TRACE_ID')) correctness = content.includes(MAGIC);
      log.push({ turn: i, ms, cost: c, prompt: pt, completion: ct,
                 reasoning: u.completion_tokens_details?.reasoning_tokens ?? 0,
                 cached: u.prompt_tokens_details?.cached_tokens ?? 0, outChars: content.length });
      msgs.push({ role: 'assistant', content });
      if (cost > budget) { log.push({ aborted: 'model-cap', cost }); truncated = true; break; }
    }
    return { model, arm, cycle, nonce, cost, noCacheCost, tokensIn, tokensOut, cached, fail, correctness, truncated, turns: log.length, log };
  } finally {
    await new Promise(r => server.close(r));
  }
}

// ---------- main ----------
const keyFile = flag('key-file', '');
const key = MOCK ? 'mock'
  : keyFile ? fs.readFileSync(keyFile, 'utf8').trim()
    : (process.env.OPENROUTER_API_KEY || '').trim();
if (!key && !MOCK) { console.error('missing key: set OPENROUTER_API_KEY or pass --key-file <path>'); process.exit(2); }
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
    // alternate arm order each cycle to cancel ordering bias
    const arms = cycle % 2 === 1 ? ['baseline', 'treatment'] : ['treatment', 'baseline'];
    for (const arm of arms) {
      if (total >= CAP_TOTAL) { console.log('TOTAL CAP HIT', total.toFixed(4)); break outer; }
      const r = await runOne({ model, arm, cycle, upstreamUrl, authHeader, budget: CAP_PER_MODEL });
      total += r.cost;
      results.push(r);
      fs.appendFileSync(outFile, JSON.stringify(r) + '\n');
      console.log(`[c${cycle}] ${model.padEnd(30)} ${arm.padEnd(9)} cost=$${r.cost.toFixed(5)} nocache=$${r.noCacheCost.toFixed(5)} in=${r.tokensIn} out=${r.tokensOut} cached=${r.cached} ok=${r.correctness} trunc=${r.truncated ? 'Y' : 'n'} total=$${total.toFixed(4)}`);
    }
  }
}

// summary: truncated runs excluded (a half conversation is not a comparable sample)
const sum = {};
for (const r of results) {
  sum[r.model] ||= { baseline: [], treatment: [] };
  sum[r.model][r.arm].push(r);
}
const mean = (a, f) => a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : NaN;
console.log('\n=== summary (per model, non-truncated runs averaged) ===');
console.log('model'.padEnd(30) + 'arm        n  cost$    nocache$  in_tok  cached  ok');
for (const [m, s] of Object.entries(sum)) {
  for (const arm of ['baseline', 'treatment']) {
    const ok = s[arm].filter(r => !r.truncated);
    console.log(
      m.padEnd(30) + arm.padEnd(11) +
      String(ok.length).padEnd(3) +
      mean(ok, r => r.cost).toFixed(5).padEnd(9) +
      mean(ok, r => r.noCacheCost).toFixed(5).padEnd(10) +
      String(mean(ok, r => r.tokensIn).toFixed(0)).padEnd(8) +
      String(mean(ok, r => r.cached).toFixed(0)).padEnd(8) +
      `${ok.filter(r => r.correctness).length}/${ok.length}`
    );
  }
  const b = s.baseline.filter(r => !r.truncated), t = s.treatment.filter(r => !r.truncated);
  if (b.length && t.length) {
    const nc = (1 - mean(t, r => r.noCacheCost) / mean(b, r => r.noCacheCost)) * 100;
    const rc = (1 - mean(t, r => r.cost) / mean(b, r => r.cost)) * 100;
    console.log(`  -> ${m}: nocache delta ${nc.toFixed(1)}%  real-billing delta ${rc.toFixed(1)}%`);
  }
  const trunc = s.baseline.concat(s.treatment).filter(r => r.truncated);
  if (trunc.length) console.log(`  !! ${trunc.length} truncated run(s) excluded`);
}
console.log(`\nspent $${total.toFixed(4)} (cap $${CAP_TOTAL})  detail: ${outFile}`);
if (mock) console.log(`mock upstream got ${mock.stats.requests} reqs, max body=${mock.stats.maxInputBytes}B`);
process.exit(0);
