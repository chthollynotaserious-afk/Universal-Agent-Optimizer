// Run against a fresh extraction. Windows uses the shipped node.exe via the CMD files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(process.argv[2]);
const windows = process.platform === 'win32';
const actions = { setup:'首次使用',start:'启动优化',stats:'查看节省情况',restore:'恢复原配置',stop:'停止优化' };
const config = path.join(root,'runtime','settings.json');
assert(!fs.existsSync(config),'Use a fresh extraction');
const secret = 'synthetic-key-' + Date.now(), body = '合成文本-' + Date.now();
let logs = '';
function run(action, input = '') {
  const child = spawn(windows ? 'cmd.exe' : process.execPath,
    windows ? ['/d','/c',actions[action]+'.cmd'] : ['runtime/lite.mjs',action],
    {cwd:root,env:{...process.env,UAO_LITE_TEST:'1'},timeout:30000});
  let output = '';
  for (const s of [child.stdout,child.stderr]) s.setEncoding('utf8').on('data',d => { logs += d; output += d; });
  child.stdin.end(input);
  return { done: once(child,'close').then(([code]) => ({code,output})), read: () => output };
}
async function exec(action,input,code=0) {
  const r = await run(action,input).done;
  assert.equal(r.code,code,r.output);
  return r.output;
}
async function listen(server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
async function waitFor(check) {
  for (let i=0;i<150;i++) { if (check()) return; await delay(40); }
  throw Error('wait timed out');
}
const paths = [];
let mode, release, cancelled = false;
const upstream = http.createServer(async (req,res) => {
  let data = '';
  req.setEncoding('utf8');
  for await (const d of req) data += d;
  assert.equal(req.headers.authorization,'Bearer '+secret);
  assert(data.includes(body));
  paths.push(req.url);
  if (mode === 'fail') { res.writeHead(429); return res.end('{}'); }
  if (mode === 'stream' || mode === 'cancel') {
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write('data: {"delta":"first"}\n\n');
    if (mode === 'cancel') return res.once('close',()=>{ cancelled = true; });
    release = () => res.end('data: {"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n');
    return;
  }
  res.end('{"choices":[],"usage":{"prompt_tokens":4,"completion_tokens":1,"cost":0.002}}');
});
const origin = 'http://127.0.0.1:' + await listen(upstream);
const other = http.createServer((req,res)=>res.end('unrelated'));
const port = await listen(other);
const local = 'http://127.0.0.1:'+port;
const send = (base,kind) => {
  mode = kind;
  return fetch(base+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer '+secret},
    body:JSON.stringify({model:'mock',messages:[{role:'user',content:body}],stream:['stream','cancel'].includes(kind)}),
    signal:AbortSignal.timeout(6000)});
};
let instance;
try {
  await exec('start','',1);
  await exec('setup','n\n');
  assert(!fs.existsSync(config));
  for (const suffix of ['/v1','']) {
    await exec('setup','y\n3\n'+origin+suffix+'\n'+port+'\ny\n');
    if (other.listening) {
      assert.match(await exec('start','',1),/占用/);
      await exec('stop','y\n',1);
      assert.equal(await (await fetch(local)).text(),'unrelated');
      await new Promise(done=>other.close(done));
    }
    instance = run('start');
    await waitFor(()=>instance.read().includes(local+'/v1'));
    assert.match(await exec('start','',1),/占用/);
    await fetch(local+'/health');
    assert.match(await exec('stats'),/收到请求 0/);
    assert.equal((await send(local,'json')).status,200);
    const s = await send(local,'stream');
    const reader = s.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value),/first/);
    release();
    while (!(await reader.read()).done) {}
    assert.equal((await send(local,'fail')).status,429);
    const abort = await send(local,'cancel');
    await abort.body.cancel();
    await waitFor(()=>cancelled);
    cancelled = false;
    const stats = await exec('stats');
    assert.match(stats,/收到请求 4 .*上游成功.*2\n/);
    assert.match(stats,/输入 7 .*输出 3/);
    assert.match(stats,/暂无法计算节省金额/);
    await exec('restore');
    assert.equal((await send(origin,'direct')).status,200);
    assert.equal(await exec('stats'),stats);
    console.log('base suffix', suffix || 'root',stats);
    await exec('stop','y\n');
    assert.equal((await instance.done).code,0);
    instance = null;
    await assert.rejects(fetch(local+'/health'));
  }
  assert.equal(paths.length,10);
  assert(paths.every(p=>p==='/v1/chat/completions'));
  for (const value of [secret,body]) {
    assert(!logs.includes(value));
    for (const file of fs.readdirSync(root,{recursive:true})) {
      const p = path.join(root,file);
      if (fs.statSync(p).isFile()) assert(!fs.readFileSync(p).includes(value));
    }
  }
  console.log('PASS',process.platform,'requests incl. direct:',paths.length,paths.join(' '));
} finally {
  if (instance) await run('stop','y\n').done;
  for (const server of [upstream,other]) { server.close(); server.closeAllConnections(); }
}
