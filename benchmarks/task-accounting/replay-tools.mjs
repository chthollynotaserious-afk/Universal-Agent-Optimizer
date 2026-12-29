// Reads local dataset-server JSON snapshots. Emits numeric aggregates only.
// No calls to a model or execution of commands from the trajectories.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { UniversalAgentOptimizer as Candidate } from '../../src/index.js';

const [baseRoot, nebius, gym, dependencyRoot] = process.argv.slice(2);
if (!dependencyRoot) throw new Error('Expected base checkout, Nebius JSON, SWE-Gym JSON, tokenizer project');
const { UniversalAgentOptimizer: Base } = await import(pathToFileURL(resolve(baseRoot, 'src/index.js')));
const require = createRequire(resolve(dependencyRoot, 'package.json'));
const encoder = require('js-tiktoken').getEncoding('o200k_base');
const version = JSON.parse(readFileSync(resolve(dependencyRoot, 'node_modules/js-tiktoken/package.json'))).version;
assert.equal(version, '1.0.21');

function observations(row, kind) {
  if (kind === 'gym') return row.messages.filter(m => m.role === 'tool').map(m => m.content);
  const result = [];
  let afterAgent = false;
  for (const msg of row.trajectory) {
    if (msg.role === 'ai') afterAgent = true;
    if (msg.role === 'user' && afterAgent) {
      result.push(msg.text);
      afterAgent = false;
    }
  }
  return result;
}

function arm(Optimizer, retention) {
  return {
    optimizer: new Optimizer({ retention }),
    totals: { applied: 0, characters: 0, tokens: 0, longer: 0, moreTokens: 0, recallChecks: 0 },
  };
}

async function measure({ optimizer, totals }, raw, rawTokens, count) {
  const output = await optimizer.manageToolResult({}, raw);
  const tokens = count(output.content);
  totals.applied += Number(output.applied);
  totals.characters += output.content.length;
  totals.tokens += tokens;
  totals.longer += Number(output.content.length > raw.length);
  totals.moreTokens += Number(tokens > rawTokens);
  if (output.originalRefId) {
    const recalled = optimizer.retrieveToolResult(output.originalRefId, { maxChars: raw.length });
    assert.ok(!recalled.truncated && recalled.content === raw, 'Original did not round-trip');
    totals.recallChecks++;
  }
  return output.content;
}

async function replay(path, kind) {
  const bytes = readFileSync(path);
  const { rows } = JSON.parse(bytes);
  assert.equal(rows.length, 100);
  const profiles = [
    { name: 'default', retention: {} },
    { name: 'reference', retention: { maxInlineChars: 2000 } },
    { name: 'lowThreshold', retention: { maxInlineChars: 700, headChars: 350, tailChars: 250 } },
  ].map(({ name, retention }) => ({
    name, retention, base: arm(Base, retention), candidate: arm(Candidate, retention), changed: 0,
  }));
  const input = { trajectories: rows.length, observations: 0, characters: 0, tokens: 0 };
  for (const [index, { row_idx, row, truncated_cells }] of rows.entries()) {
    assert.equal(row_idx, index);
    assert.ok(!truncated_cells?.length, 'Truncated dataset response');
    for (const raw of observations(row, kind)) {
      assert.ok(typeof raw === 'string' && raw.length > 0, 'Expected text observation');
      // Many outputs are unchanged or identical across profiles.
      const sizes = new Map();
      const count = text => {
        if (!sizes.has(text)) sizes.set(text, encoder.encode(text, [], []).length);
        return sizes.get(text);
      };
      const rawTokens = count(raw);
      input.observations++;
      input.characters += raw.length;
      input.tokens += rawTokens;
      for (const profile of profiles) {
        const before = await measure(profile.base, raw, rawTokens, count);
        const after = await measure(profile.candidate, raw, rawTokens, count);
        profile.changed += Number(before !== after);
      }
    }
  }
  return {
    sha256: createHash('sha256').update(bytes).digest('hex'), input,
    profiles: profiles.map(({ name, retention, base, candidate, changed }) => ({
      name, retention, changed, base: base.totals, candidate: candidate.totals,
    })),
  };
}

const report = {
  tokenizer: 'js-tiktoken@' + version + '/o200k_base',
  nebius: await replay(nebius, 'nebius'),
  sweGym: await replay(gym, 'gym'),
};
console.log(JSON.stringify(report, null, 2));
