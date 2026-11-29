// 断网哨兵(preload): 用 `node --import <this file> real-ab.mjs ...` 起动被测进程。
// 任何出网动作(fetch / socket / TLS / DNS)都会抛错,进程非 0 退出 —— 用来证明
// `--dry-run` 真的一个请求都没发(验收判据 G)。
const boom = (tag, info) => {
  throw new Error(`NETWORK-CALLED ${tag}: ${String(info).slice(0, 200)}`);
};
globalThis.fetch = (...a) => boom('fetch', a[0]);
const net = (await import('node:net')).default;
net.connect = (...a) => boom('net.connect', JSON.stringify(a[0] ?? {}));
net.createConnection = (...a) => boom('net.createConnection', JSON.stringify(a[0] ?? {}));
const tls = (await import('node:tls')).default;
tls.connect = (...a) => boom('tls.connect', JSON.stringify(a[0] ?? {}));
const dns = (await import('node:dns')).default;
dns.lookup = (...a) => boom('dns.lookup', a[0]);
if (globalThis.undici) globalThis.undici.request = () => boom('undici.request', '');
