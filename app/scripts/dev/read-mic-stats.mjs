// 通过 CDP 在主页读取 globalThis.__micStats(可多次调用,观察帧计数增长)。
// 用法: node read-mic-stats.mjs <cdpPort>
import http from 'node:http';
const CDP = Number(process.argv[2] || 9333);
const httpGet = (path) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: CDP, path }, (r) => {
    let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(d));
  }).on('error', rej);
});
const targets = JSON.parse(await httpGet('/json'));
const page = targets.find((t) => t.type === 'page' && !t.url.includes('view=subtitle'));
const WebSocket = (await import('ws')).default;
const ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
await new Promise((r) => (ws.onopen = r));
ws.on('message', (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) pending.get(m.id)(m); });
const ev = (expression) => new Promise((resolve) => {
  const mid = ++id; pending.set(mid, resolve);
  ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
});
await ws.send(JSON.stringify({ id: ++id, method: 'Runtime.enable' }));
const r1 = await ev('globalThis.__micStats || null');
console.log('SNAPSHOT1', JSON.stringify(r1.result?.result?.value));
setTimeout(async () => {
  const r2 = await ev('globalThis.__micStats || null');
  console.log('SNAPSHOT2', JSON.stringify(r2.result?.result?.value));
  ws.close(); process.exit(0);
}, 6000);
