import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { runCli } from '../../bin/uao.js';

test('setup → proxy --port, restart, config isolation and precedence', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'UAO 测试 '));
  const prev = { ...process.env };
  for (const k in process.env) if (/^UAO_/i.test(k)) delete process.env[k];
  process.env.HOME = process.env.USERPROFILE = tmp;
  t.after(() => {
    for (const k in process.env) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const paths = [];
  const mock = http.createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    res.end('{"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}');
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => mock.close());
  const base = 'http://127.0.0.1:' + mock.address().port;
  const cli = (...args) => runCli(args, { stdout() {}, stderr: console.error });
  const setup = (...args) => cli('setup','--mode','proxy','--plan',path.join(tmp,'p.json'),'--yes',...args);
  assert.equal((await cli('proxy')).code, 1);
  const saved = await setup('--upstream',base,'--provider','deepseek');
  assert.equal(saved.code, 0);
  async function check(expected, provider, ...args) {
    const result = await cli('proxy','--port','0',...args);
    assert.equal(result.code, 0, result.error);
    try {
      const url = 'http://127.0.0.1:' + result.port;
      assert.equal((await (await fetch(url+'/health')).json()).provider,provider);
      const r = await fetch(url+'/v1/chat/completions',{method:'POST',body:'{"messages":[]}'});
      assert.equal(r.status,200);
      await r.text();
      assert.equal(paths.at(-1),expected+'/v1/chat/completions');
      assert.equal((await cli('proxy','--port',String(result.port))).code,1);
    } finally { await new Promise(done => result.server.close(done)); }
  }
  await check('','deepseek');
  await check('','deepseek');
  const alt = path.join(tmp,'alt.json');
  await setup('--config',alt,'--profile','two','--upstream',base+'/alt/v1');
  await check('/alt','openai','--config',alt,'--profile','two');
  assert.equal((await cli('proxy','--profile','wrong','--config',alt)).code,1);
  process.env.UAO_UPSTREAM_URL = base+'/env';
  process.env.UAO_PROVIDER = 'custom';
  await check('/env','custom');
  await check('/arg','openai','--upstream',base+'/arg','--provider','openai');
  fs.writeFileSync(saved.configPath,'{');
  assert.equal((await cli('proxy')).code,1);
});

test('profile defaults, port and provider validation', async t => {
  const {loadProxy,proxyPath} = await import('../../src/cli/proxy-config.js');
  const env = { UAO_UPSTREAM_URL:'https://api.deepseek.com', UAO_PORT:'8123' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'profiles-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const config = path.join(tmp,'config.json');
  const saved = {mode:'proxy',upstreamBaseUrl:'https://api.openai.com',provider:'openai',host:'127.0.0.1',port:8765};
  fs.writeFileSync(config,JSON.stringify(saved));
  assert.notEqual(proxyPath({profile:'one'},{}),proxyPath({profile:'two'},{}));
  assert.equal(loadProxy({config},{}).port,8765);
  assert.equal(loadProxy({config},env).port,8123);
  assert.equal(loadProxy({config},env).provider,'deepseek');
  assert.equal(loadProxy({config,port:'8899'},env).port,8899);
  for (const flags of [{provider:'openai'},{port:'65536'},{port:true},{upstream:'bad'},
    {upstream:'https://a:b@example.org'},{profile:'../x'},{upstream:'https://example.org?key=test'}]) {
    assert.throws(()=>loadProxy({config,...flags},env));
  }
});
