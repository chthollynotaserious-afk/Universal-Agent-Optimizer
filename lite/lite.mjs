import fs from 'node:fs';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

for (const key in process.env) if (/^UAO_/i.test(key)) delete process.env[key];
const { validateProxy } = await import('./src/cli/proxy-validation.js');
const { createProxyServer } = await import('./src/proxy/server.js');
const file = fileURLToPath(new URL('./settings.json', import.meta.url));
const id = createHash('sha256').update(file).digest('hex').slice(0, 32);
// Windows uses a named pipe. The Linux test runner only allows loopback TCP.
const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\uao-' + id
  : { host:'127.0.0.1', port:20000 + parseInt(id.slice(0,6),16) % 25000 };
const stamp = file + '.instance';
const log = console.log;
const restore = '把自己备份的原 Base URL 填回客户端，保存后发一句测试。确认能直连且本窗口统计不再增长，再点「停止优化」。本工具不会替你修改或验证客户端。';

function check(c) {
  validateProxy(c);
  const u = new URL(c.upstreamBaseUrl);
  const official = { deepseek: 'https://api.deepseek.com', openai: 'https://api.openai.com' };
  if (c.host !== '127.0.0.1' || (c.provider !== 'custom' &&
      (!Object.hasOwn(official,c.provider) || official[c.provider] !== u.origin)) ||
      (u.protocol !== 'https:' && !['127.0.0.1','localhost'].includes(u.hostname))) throw Error();
  return c;
}

async function prompt(action) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  async function ask(label) {
    process.stdout.write(label + ' ');
    const line = await lines.next();
    if (line.done) throw Error();
    return line.value.trim();
  }
  try { await action(ask); } finally { rl.close(); process.stdin.pause(); }
}

async function setup(ask) {
  log('仅适合本机可改 API 地址的 Chat Completions 客户端。官方网页和手机聊天无法直接接入。远程、容器和 WSL 的本机地址可能不同。');
  if (!/^y$/i.test(await ask('符合以上条件吗？[y/N]'))) return log('已退出，未更改配置。');
  log('如已在运行，先恢复直连并停止旧实例。先复制保存原 Base URL。密钥留在客户端，勿粘贴密钥或上传目录。');
  const choice = await ask('1 DeepSeek  /  2 OpenAI  /  3 自定义兼容服务  [1]');
  const provider = ({1:'deepseek',2:'openai',3:'custom'})[choice || '1'];
  if (!provider) throw Error();
  const upstreamBaseUrl = provider === 'custom'
    ? await ask('可信 HTTPS Base URL（本机测试可用 HTTP，不带 /chat/completions）')
    : 'https://api.' + provider + '.com';
  const port = await ask('本地端口 [8787]');
  if (port && !/^\d+$/.test(port)) throw Error();
  const config = check({mode:'proxy',provider,upstreamBaseUrl,port:Number(port || 8787),host:'127.0.0.1'});
  if (!/^y$/i.test(await ask('客户端认证和消息将转发至 ' + upstreamBaseUrl + '，确认保存？[y/N]'))) return;
  fs.writeFileSync(file + '.tmp', JSON.stringify(config), {mode:0o600});
  fs.renameSync(file + '.tmp', file);
  log('已保存。双击「启动优化」，等显示地址后再改客户端。');
}

function summary(b) {
  return [
    '本次启动以来 · 收到请求 ' + b.received + ' ｜ 上游尝试 ' + b.upstreamAttempts + ' ｜ 上游成功（HTTP 2xx 完整响应）' + b.successfulResponses,
    '上游返回用量 ' + b.requests + ' 次，缺失 ' + b.usageMissingResponses + ' 次。已报告输入 ' + b.promptTokens + ' / 输出 ' + b.completionTokens + ' tokens。',
    b.cacheReadReports ? '已报告缓存命中 ' + b.cachedTokens + ' tokens，折扣以供应商为准。' : '缓存命中未知。',
    b.costReports ? '上游 usage.cost / total_cost 字段合计 ' + b.cost + '（' + b.costReports + ' 次，币种未核实）。' : '上游费用未知。',
    '未估价，实际账单请查供应商。缺少可比基线，暂无法计算节省金额。',
    '若收到增加但成功不变，请等待回复或检查客户端报错、密钥、模型和地址。'
  ].join('\n');
}

// Per-directory control channel, independent of the HTTP port and process IDs.
async function command(cmd) {
  const nonce = fs.readFileSync(stamp,'utf8');
  const socket = net.connect(pipe);
  socket.setTimeout(2500, () => socket.destroy(Error()));
  await once(socket,'connect');
  socket.write(nonce + ' ' + cmd + '\n');
  let data = '';
  for await (const chunk of socket) data += chunk;
  if (!data) throw Error();
  return data;
}

async function start() {
  const c = check(JSON.parse(fs.readFileSync(file,'utf8')));
  const server = createProxyServer({
    upstreamBaseUrl: c.upstreamBaseUrl, provider: c.provider, quiet: true,
  });
  const nonce = randomUUID();
  const control = net.createServer(socket => {
    socket.on('error', () => {});
    socket.setTimeout(2000, () => socket.destroy());
    let line = '';
    socket.on('data', chunk => {
      line += chunk;
      if (line.length > 64) return socket.destroy();
      if (!line.endsWith('\n')) return;
      if (!line.startsWith(nonce + ' ')) return socket.destroy();
      const data = line.slice(nonce.length+1);
      socket.removeAllListeners('data');
      if (data === 'stats\n') return socket.end(summary(server.billingSnapshot()));
      if (data !== 'stop\n') return socket.destroy();
      try { fs.rmSync(stamp,{force:true}); } catch { /* stale nonce is replaced on next start */ }
      control.close();
      server.close(() => socket.end('已停止本目录实例。'));
      server.closeAllConnections();
    });
  });
  control.listen(pipe);
  await once(control,'listening');
  try {
    server.listen(c.port,c.host);
    await once(server,'listening');
    fs.writeFileSync(stamp,nonce,{mode:0o600});
  } catch (err) { server.close(); control.close(); throw err; }
  log('服务已启动 · 上游 ' + c.upstreamBaseUrl + '\n请保留此窗口。备份客户端原地址，再将 Base URL 改为');
  log('http://127.0.0.1:' + server.address().port + '/v1');
  log('尚未确认接入。发一条测试消息，点「查看节省情况」核对收到请求与上游成功。');
}

const action = process.argv[2];
try {
  if (action === 'setup') await prompt(setup);
  else if (action === 'start') await start();
  else if (action === 'restore') log(restore);
  else if (action === 'stats') log(await command(action));
  else if (action === 'stop') await prompt(async ask => {
    log(restore);
    if (/^y$/i.test(await ask('已恢复并确认停止？在途请求会断开。[y/N]'))) log(await command(action));
  });
  else throw Error();
} catch (err) {
  log(err.code === 'EADDRINUSE' ? '本目录已启动或端口已占用。请检查启动窗口，或停止后重新首次使用换端口。'
    : ['stats','stop'].includes(action) ? '未能连接本目录实例，请检查启动窗口。未按端口结束任何进程。'
    : '配置缺失、地址或端口无效，或目录不可写。请解压至可写目录，重新双击「首次使用」。');
  process.exitCode = 1;
}
