// 协议级模拟对话:连接鉴权 -> start加载模型 -> ready -> tts.say -> 收音频落盘
import WebSocket from 'ws';
import fs from 'node:fs';

const BASE = 'ws://127.0.0.1:8797';
const TOKEN = 'test-secret-token-123456';
const OUT_WAV = process.argv[2] || '/tmp/sim-reply.wav';

function pcmToWav(pcm, sr, channels = 1) {
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(channels, 22); hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr * channels * 2, 28); hdr.writeUInt16LE(channels * 2, 32);
  hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([hdr, pcm]);
}

const ws = new WebSocket(`${BASE}/?token=${TOKEN}`);
let ready = false;
const audio = [];
let sr = 16000;
let endInfo = null;

function send(o) { ws.send(JSON.stringify(o)); }

ws.on('message', (raw, isBinary) => {
  if (isBinary) return;
  let m;
  try { m = JSON.parse(raw.toString()); } catch { return; }

  if (m.type === 'hello') {
    console.log('PASS | hello, engines =', JSON.stringify(m.engines));
    send({ type: 'start' }); // 触发模型加载
  }
  if (m.type === 'info') console.log('info |', m.data);
  if (m.type === 'progress') console.log('progress |', m.pct, m.desc || '');
  if (m.type === 'ready' && !ready) {
    ready = true;
    sr = m.engines?.tts_sr || sr;
    console.log('PASS | ready, tts =', m.engines?.tts, 'sr =', sr);
    send({ type: 'tts.say', id: 1, text: '老大，我在听呢，模拟对话成功啦。' });
  }
  if (m.type === 'tts.begin') { sr = m.sr || sr; console.log('PASS | tts.begin sr =', sr); }
  if (m.type === 'tts.audio') {
    audio.push(Buffer.from(m.b64, 'base64'));
  }
  if (m.type === 'tts.end') {
    endInfo = m;
    console.log('PASS | tts.end chunks =', m.seq, 'ms =', JSON.stringify(m.ms));
    finish();
  }
  if (m.type === 'error') { console.log('ERROR |', m.data); process.exit(1); }
});

function finish() {
  const pcm = Buffer.concat(audio);
  console.log('audio bytes =', pcm.length, '(~', (pcm.length / (sr * 2)).toFixed(2), 's)');
  if (pcm.length < 2000) { console.log('FAIL | audio too short'); process.exit(1); }
  fs.writeFileSync(OUT_WAV, pcmToWav(pcm, sr));
  console.log('PASS | wav written ->', OUT_WAV);
  try { ws.close(); } catch {}
  process.exit(0);
}

ws.on('open', () => console.log('open | connected with token'));
ws.on('error', (e) => { console.log('WS_ERROR |', e.message); process.exit(1); });
// 模型首次加载给足时间
setTimeout(() => { if (!endInfo) { console.log('TIMEOUT waiting tts.end'); process.exit(1); } }, 180000);
