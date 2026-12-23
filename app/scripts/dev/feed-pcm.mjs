// 后端隔离测试:读取 16k mono wav,通过 WS 喂给 ears,打印所有下行事件(含 asr.final)。
// 用法: node feed-pcm.mjs <token> <wav>
import WebSocket from 'ws';
import fs from 'node:fs';

const TOKEN = process.argv[2];
const WAV = process.argv[3];

function readWavPcm(file) {
  const b = fs.readFileSync(file);
  // 找 data chunk
  let off = 12;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'data') return b.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

const pcm = readWavPcm(WAV);
console.log('pcm bytes =', pcm.length, '(', (pcm.length / 32000).toFixed(2), 's @16k )');

const ws = new WebSocket(`ws://127.0.0.1:8797/?token=${TOKEN}`);
let ready = false;
const events = [];
let finished = false;

function send(o) { ws.send(JSON.stringify(o)); }

ws.on('message', (raw, isBinary) => {
  if (isBinary) return;
  let m;
  try { m = JSON.parse(raw.toString()); } catch { return; }
  if (m.type === 'hello') {
    console.log('hello engines =', JSON.stringify(m.engines));
    send({ type: 'start' });
  }
  if (m.type === 'ready' && !ready) {
    ready = true;
    console.log('READY engines =', JSON.stringify(m.engines));
    // 以 1024 样本(64ms)=2048 字节分片,模拟浏览器 AudioWorklet 节奏
    const CHUNK = 2048;
    let i = 0;
    const timer = setInterval(() => {
      if (i >= pcm.length) {
        clearInterval(timer);
        console.log('--- all pcm fed, waiting for finals ---');
        setTimeout(() => {
          console.log('=== events captured ===');
          for (const e of events) console.log(e);
          const finals = events.filter((e) => e.includes('"asr.final"')).length;
          console.log('ASR_FINAL_COUNT =', finals);
          try { ws.close(); } catch {}
          process.exit(finals > 0 ? 0 : 2);
        }, 6000);
        return;
      }
      ws.send(pcm.subarray(i, i + CHUNK));
      i += CHUNK;
    }, 60);
  }
  if (m.type.startsWith?.('asr.') || m.type === 'speech' || m.type === 'bargein') {
    events.push(`${m.type}: ${m.text ?? JSON.stringify(m.speaking ?? '')}`);
    if (m.type === 'asr.final') console.log('>>> ASR.FINAL:', m.text, '| emotion', m.emotion);
    if (m.type === 'speech') console.log('    speech edge =', m.speaking);
  }
  if (m.type === 'error') console.log('ERROR:', m.data);
});
ws.on('error', (e) => { console.error('WS_ERROR', e.message); process.exit(1); });
setTimeout(() => { if (!finished) { console.log('TIMEOUT'); process.exit(3); } }, 90000);
