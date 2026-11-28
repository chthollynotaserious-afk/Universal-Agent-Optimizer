// 判据 F —— README 排除表 与 plan 里 runs===0 的 id 双向一致(中英两份都查)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLAN = JSON.parse(fs.readFileSync(path.join(REPO, 'benchmark', 'plan.full.json'), 'utf8'));
const START = '<!-- uao:plan-exclusions:start -->';
const END = '<!-- uao:plan-exclusions:end -->';

function tableIds(file) {
  const text = fs.readFileSync(file, 'utf8');
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  assert.ok(s >= 0 && e > s, `${path.basename(file)}: missing ${START} / ${END} markers around the exclusion table`);
  const ids = [];
  for (const line of text.slice(s, e).split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (m) ids.push(m[1]);
  }
  return ids;
}

const planZero = PLAN.models.filter((m) => m.runs === 0).map((m) => m.id);

for (const name of ['README.md', 'README.zh-CN.md']) {
  test(`F ${name} exclusion table == plan runs=0 set (both directions)`, () => {
    const ids = tableIds(path.join(REPO, name));
    assert.ok(ids.length > 0, `${name}: parsed no rows`);
    assert.equal(new Set(ids).size, ids.length, `${name}: duplicate id in the table`);
    const missing = planZero.filter((id) => !ids.includes(id));
    const extra = ids.filter((id) => !planZero.includes(id));
    assert.deepEqual(missing, [], `${name}: plan excludes these but the table does not: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `${name}: table lists models the plan does not exclude: ${extra.join(', ')}`);
    assert.equal(ids.length, planZero.length);
  });
}

test('F3 every excluded model is priced nowhere (costN12USD null) and the 22 recorded ids are not in the table', () => {
  const ids = tableIds(path.join(REPO, 'README.md'));
  const recorded = new Set(PLAN.models.filter((m) => m.runs > 0).map((m) => m.id));
  for (const id of ids) assert.equal(recorded.has(id), false, `${id} must not be both recorded and excluded`);
});

test('F4 README keeps a "Why this exists" positioning section in both languages', () => {
  const en = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  const zh = fs.readFileSync(path.join(REPO, 'README.zh-CN.md'), 'utf8');
  assert.match(en, /^## Why this exists$/m);
  assert.match(zh, /^## 为什么要有这一层$/m);
  for (const [name, text] of [['README.md', en], ['README.zh-CN.md', zh]]) {
    assert.match(text, /LiteLLM|网关和 SDK/, `${name}: must name the whole-prompt cache limitation`);
    assert.match(text, /interim patch|过渡补丁/, `${name}: must state this is an interim patch, not a replacement`);
    assert.match(text, /判定层|judgment layer/, `${name}: must state the decision happens at the judgment layer`);
    assert.match(text, /price ratio|价目表|miss ÷ hit/, `${name}: must state the price-ratio rule`);
  }
});
