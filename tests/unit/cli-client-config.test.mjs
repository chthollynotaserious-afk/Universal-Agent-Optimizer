import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../../bin/uao.js';

function capture() {
  const out = [];
  const err = [];
  return { io: { stdout: (s) => out.push(String(s)), stderr: (s) => err.push(String(s)) }, out, err };
}

test('uao setup --mode proxy --client: four client branches print distinct snippets without writing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uao-client-'));
  const configPath = path.join(tmp, 'config.json');
  try {
    const expect = {
      'openai-compatible': /OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:8787\/v1/,
      'claude-code': /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8787(?!\/)/,
      cursor: /Override OpenAI Base URL[\s\S]*http:\/\/127\.0\.0\.1:8787\/v1/,
      generic: /curl http:\/\/127\.0\.0\.1:8787\/v1\/chat\/completions/,
    };
    for (const [client, re] of Object.entries(expect)) {
      const c = capture();
      const res = await runCli(['setup', '--mode', 'proxy', '--client', client, '--upstream', 'https://api.openai.com', '--config', configPath, '--dry-run', '--yes', '--lang', 'en'], c.io);
      assert.equal(res.code, 0, client);
      assert.equal(res.client.client, client);
      assert.match(c.out.join('\n'), re, client);
      assert.ok(!c.out.join('\n').includes('sk-'), 'no key material');
    }
    assert.ok(!fs.existsSync(configPath), 'dry-run must not write');

    // claude-code defaults the provider to anthropic
    const c2 = capture();
    const r2 = await runCli(['setup', '--mode', 'proxy', '--client', 'claude-code', '--config', configPath, '--dry-run', '--yes'], c2.io);
    assert.equal(r2.proposedConfig.provider, 'anthropic');

    // invalid client is rejected
    const c3 = capture();
    const r3 = await runCli(['setup', '--mode', 'proxy', '--client', 'vim', '--config', configPath, '--dry-run', '--yes'], c3.io);
    assert.equal(r3.code, 1);

    // --write only writes the snippet next to the config, never global agent config
    const c4 = capture();
    const r4 = await runCli(['setup', '--mode', 'proxy', '--client', 'cursor', '--config', configPath, '--yes', '--write'], c4.io);
    assert.equal(r4.code, 0);
    assert.ok(fs.existsSync(path.join(tmp, 'client-cursor.snippet.txt')));
    // without --write no snippet file is created
    const c5 = capture();
    await runCli(['setup', '--mode', 'proxy', '--client', 'generic', '--config', configPath, '--yes'], c5.io);
    assert.ok(!fs.existsSync(path.join(tmp, 'client-generic.snippet.txt')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('uao print-config --json is machine-readable, honours host/port, and writes nothing', async () => {
  const c = capture();
  const res = await runCli(['print-config', '--client', 'claude-code', '--port', '9000', '--json'], c.io);
  assert.equal(res.code, 0);
  const parsed = JSON.parse(c.out.join('\n'));
  assert.equal(parsed.client, 'claude-code');
  assert.equal(parsed.baseUrl, 'http://127.0.0.1:9000');
  assert.deepEqual(parsed.env, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9000' });
  assert.ok(typeof parsed.snippet === 'string' && parsed.snippet.length > 0);

  const oa = capture();
  await runCli(['print-config', '--client', 'openai-compatible', '--json'], oa.io);
  assert.deepEqual(JSON.parse(oa.out.join('\n')).env, { OPENAI_BASE_URL: 'http://127.0.0.1:8787/v1' });

  const plain = capture();
  const pr = await runCli(['print-config', '--client', 'generic'], plain.io);
  assert.equal(pr.code, 0);
  assert.match(plain.out.join('\n'), /curl /);

  const bad = capture();
  assert.equal((await runCli(['print-config'], bad.io)).code, 1);
  assert.equal((await runCli(['print-config', '--client', 'nope'], capture().io)).code, 1);
});

test('uao doctor flags ANTHROPIC_BASE_URL / OPENAI_BASE_URL that bypass or loop into the proxy', async () => {
  const saved = { a: process.env.ANTHROPIC_BASE_URL, o: process.env.OPENAI_BASE_URL };
  const run = async (extra = []) => {
    const c = capture();
    const res = await runCli(['doctor', '--config', path.join(os.tmpdir(), 'uao-none-' + process.pid + '.json'), '--port', '8787', '--json', ...extra], c.io);
    return res.report.checks.find((x) => x.id === 'env.base_url_override');
  };
  try {
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.OPENAI_BASE_URL;
    assert.equal((await run()).status, 'info');

    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
    const bypass = await run();
    assert.equal(bypass.status, 'warn');
    assert.equal(bypass.code, 'BASE_URL_BYPASSES_PROXY');

    process.env.ANTHROPIC_BASE_URL = 'http://localhost:8787';
    assert.equal((await run()).status, 'pass');

    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:8787/v1';
    const loop = await run(['--upstream', 'http://127.0.0.1:8787']);
    assert.equal(loop.status, 'warn');
    assert.equal(loop.code, 'UPSTREAM_LOOPS_TO_PROXY');
  } finally {
    if (saved.a === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.a;
    if (saved.o === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved.o;
  }
});
