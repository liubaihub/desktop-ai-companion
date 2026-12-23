// 通过 CDP 在真实渲染页安装一个 getUserMedia 电平探针,采样 N 毫秒并输出结果。
// 用法: node cdp-mic-level.mjs <cdpPort> <durationMs> <outJson>
import fs from 'node:fs';
import http from 'node:http';

const CDP = Number(process.argv[2] || 9333);
const DUR = Number(process.argv[3] || 6000);
const OUT = process.argv[4] || '.workbuddy/tmp/mic-level.json';

function httpGet(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: CDP, path }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

const EXPR = `(async () => {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
  const ac = new AudioContext({ sampleRate: 16000 });
  const src = ac.createMediaStreamSource(stream);
  const an = ac.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  const samples = [];
  const t0 = performance.now();
  let max = 0, sum = 0, n = 0;
  await new Promise((res) => {
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const rms = Math.sqrt(s / buf.length);
      max = Math.max(max, rms); sum += rms; n++;
      samples.push(+rms.toFixed(5));
      if (performance.now() - t0 < ${DUR}) requestAnimationFrame(tick);
      else res();
    };
    tick();
  });
  stream.getTracks().forEach((t) => t.stop());
  await ac.close();
  return { max, mean: sum / n, n, samples };
})()`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 找到主窗口 page target
  const targets = JSON.parse(await httpGet('/json'));
  const page = targets.find((t) => t.type === 'page' && t.url.startsWith('app://') && !t.url.includes('view=subtitle'))
    || targets.find((t) => t.type === 'page' && !t.url.includes('view=subtitle'));
  if (!page) throw new Error('no main page target: ' + JSON.stringify(targets.map((t) => t.url)));

  const WebSocket = (await import('ws')).default;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  await new Promise((r) => (ws.onopen = r));
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.id && pending.has(m.id)) pending.get(m.id)(m);
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const mid = ++id;
      pending.set(mid, resolve);
      ws.send(JSON.stringify({ id: mid, method, params }));
    });

  await send('Runtime.enable');
  const ev = await send('Runtime.evaluate', {
    expression: EXPR,
    awaitPromise: true,
    returnByValue: true,
  });
  const val = ev.result?.result?.value;
  if (!val) {
    fs.writeFileSync(OUT, JSON.stringify({ error: ev.result?.exceptionDetails || ev.result }, null, 2));
  } else {
    fs.writeFileSync(OUT, JSON.stringify(val, null, 2));
  }
  console.log(JSON.stringify({ ok: !!val, max: val?.max, mean: val?.mean, n: val?.n, out: OUT }));
  ws.close();
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
