// 复用运行中的后端,合成一条干净干声(关闭RVC)作为"模拟真人指令"。
// 用法: node synth-command.mjs <token> <text> <out.wav>
import WebSocket from 'ws';
import fs from 'node:fs';

const BASE = 'ws://127.0.0.1:8797';
const TOKEN = process.argv[2];
const TEXT = process.argv[3];
const OUT_WAV = process.argv[4];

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
let done = false;

ws.on('message', (raw, isBinary) => {
  if (isBinary) return;
  let m;
  try { m = JSON.parse(raw.toString()); } catch { return; }
  if (m.type === 'hello') {
    // 关闭 RVC,只要纯 VITS 干声
    ws.send(JSON.stringify({ type: 'config', data: { tts: { engine: 'auto', rvc: { enabled: false } } } }));
    ws.send(JSON.stringify({ type: 'start' }));
  }
  if (m.type === 'ready' && !ready) {
    ready = true;
    sr = m.engines?.tts_sr || sr;
    ws.send(JSON.stringify({ type: 'tts.say', id: 1, text: TEXT }));
  }
  if (m.type === 'tts.begin') sr = m.sr || sr;
  if (m.type === 'tts.audio') audio.push(Buffer.from(m.b64, 'base64'));
  if (m.type === 'tts.end') {
    done = true;
    const pcm = Buffer.concat(audio);
    fs.writeFileSync(OUT_WAV, pcmToWav(pcm, sr));
    console.log(JSON.stringify({ ok: true, bytes: pcm.length, sr, seconds: +(pcm.length / (sr * 2)).toFixed(2), out: OUT_WAV }));
    try { ws.close(); } catch {}
    process.exit(0);
  }
  if (m.type === 'error') { console.error('backend error:', m.data); process.exit(1); }
});
ws.on('error', (e) => { console.error('WS_ERROR', e.message); process.exit(1); });
setTimeout(() => { if (!done) { console.error('TIMEOUT'); process.exit(1); } }, 120000);
