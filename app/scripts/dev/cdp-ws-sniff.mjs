// CDP 钩子:在真实页面钩住 WebSocket.prototype.send,统计真机 session 实际发送的
// 二进制音频帧数量/电平,以及字符串帧类型。采样 DUR 毫秒。
// 用法: node cdp-ws-sniff.mjs <cdpPort> <durationMs> <outJson>
import fs from 'node:fs';
import http from 'node:http';

const CDP = Number(process.argv[2] || 9333);
const DUR = Number(process.argv[3] || 8000);
const OUT = process.argv[4] || '.workbuddy/tmp/ws-sniff.json';

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: CDP, path }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

// 在页面里安装钩子并采集。返回挂在 window.__sniff 上的结果。
const INSTALL = `(() => {
  if (window.__sniffInstalled) return { already: true };
  window.__sniffInstalled = true;
  window.__sniff = { binFrames: 0, binBytes: 0, max: 0, sum: 0, n: 0, hot: 0, strTypes: {}, started: false };
  const origSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    const s = window.__sniff;
    try {
      if (data instanceof ArrayBuffer) {
        s.binFrames++; s.binBytes += data.byteLength;
        const i16 = new Int16Array(data);
        let sum = 0;
        for (let i = 0; i < i16.length; i++) { const v = i16[i] / 32768; sum += v * v; }
        const rms = Math.sqrt(sum / i16.length);
        if (rms > s.max) s.max = rms;
        s.sum += rms; s.n++;
        if (rms > 0.02) s.hot++;
      } else if (typeof data === 'string') {
        try { const t = JSON.parse(data).type || '?'; s.strTypes[t] = (s.strTypes[t] || 0) + 1; } catch {}
      }
    } catch (e) { s.err = String(e); }
    return origSend.apply(this, arguments);
  };
  return { installed: true };
})()`;

const READ = `(() => { const s = window.__sniff; return s ? { ...s, mean: s.n ? s.sum / s.n : 0 } : null; })()`;

async function main() {
  const targets = JSON.parse(await httpGet('/json'));
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith('app://') && !t.url.includes('view=subtitle'))
    || targets.find((t) => t.type === 'page' && !t.url.includes('view=subtitle'));
  const WebSocket = (await import('ws')).default;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pending = new Map();
  await new Promise((r) => (ws.onopen = r));
  ws.on('message', (d) => { const m = JSON.parse(d); if (m.id && pending.has(m.id)) pending.get(m.id)(m); });
  const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id; pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await send('Runtime.enable');
  const ins = await send('Runtime.evaluate', { expression: INSTALL, returnByValue: true });
  console.log('install:', JSON.stringify(ins.result?.result?.value));
  console.log(`sniffing for ${DUR}ms ... PLAY SOUND NOW`);
  await new Promise((r) => setTimeout(r, DUR));
  const res = await send('Runtime.evaluate', { expression: READ, returnByValue: true });
  const val = res.result?.result?.value;
  fs.writeFileSync(OUT, JSON.stringify(val, null, 2));
  console.log(JSON.stringify(val));
  ws.close();
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
