/**
 * local-protocol-probe.mjs —— 本地语音管线 v2 协议自测(P1 验收工具)
 *
 * 不依赖 Electron、不依赖麦克风:
 *   1) 连上 ws://127.0.0.1:8797,发 start,等 ready;
 *   2) 用 TTS 合成一句中文 -> 落盘 out-tts.wav(顺便证明嘴通);
 *   3) 把该音频重采样为 16k mono 后按 64ms 帧灌回耳朵 -> 断言 asr.final 文本(耳通);
 *   4) 打印首包延迟(tts 首块 / asr 定稿)。
 *
 * 用法:
 *   node scripts/dev/local-protocol-probe.mjs                     # TTS 合成 -> 回灌 ASR 自回环
 *   node scripts/dev/local-protocol-probe.mjs --wav path.wav      # 用外部 wav 喂 ASR
 *   node scripts/dev/local-protocol-probe.mjs --text "..." --out C:\\tmp\\tts.wav
 *   node scripts/dev/local-protocol-probe.mjs --tts-only          # 只测嘴
 *   node scripts/dev/local-protocol-probe.mjs --expect 天气        # 断言识别结果包含子串(失败退出码 3)
 *   node scripts/dev/local-protocol-probe.mjs --silence 400       # 覆盖判停防抖(ms)
 *   node scripts/dev/local-protocol-probe.mjs --pre-ready         # 只验"模型未就绪时的 tts.say 兜底"(退出码 4=FAIL)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const URL_ = process.env.LOCAL_PIPELINE_WS || 'ws://127.0.0.1:8797';
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (k) => argv.includes(`--${k}`);
const TEXT = arg('text', '今天天气不错,我们出去走走看夕阳。');
const EXPECT = arg('expect', null);
const OUT = arg('out', path.join(process.env.TEMP || '.', 'local-tts-out.wav'));

const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(2)}s]`, ...a);

function resamplePcm(int16, from, to) {
  if (from === to) return int16;
  const n = Math.floor((int16.length * to) / from);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const src = (i * (from / to));
    const i0 = Math.floor(src);
    const i1 = Math.min(i0 + 1, int16.length - 1);
    const f = src - i0;
    out[i] = Math.round(int16[i0] * (1 - f) + int16[i1] * f);
  }
  return out;
}

function writeWav(file, int16, sr) {
  const data = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(1, 22); hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 2, 28);
  hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([hdr, data]));
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  let sr = 16000, bits = 16, ch = 1, off = 12, dataOff = -1, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      ch = buf.readUInt16LE(off + 10); sr = buf.readUInt32LE(off + 12); bits = buf.readUInt16LE(off + 16);
    } else if (id === 'data') { dataOff = off + 8; dataLen = size; break; }
    off += 8 + size + (size % 2);
  }
  if (dataOff < 0) throw new Error('wav 无 data 块');
  const n = Math.floor(dataLen / (bits / 8));
  let mono;
  if (bits === 16) {
    const raw = new Int16Array(buf.buffer.slice(buf.byteOffset + dataOff, buf.byteOffset + dataOff + n * 2));
    mono = ch === 1 ? raw : (() => { const o = new Int16Array(Math.floor(raw.length / ch)); for (let i = 0; i < o.length; i++) o[i] = raw[i * ch]; return o; })();
  } else if (bits === 32) {
    const f = new Float32Array(buf.buffer.slice(buf.byteOffset + dataOff, buf.byteOffset + dataOff + n * 4));
    mono = Int16Array.from(f, (v) => Math.max(-32768, Math.min(32767, v * 32767)));
  } else {
    throw new Error(`不支持的位深 ${bits}(需 16/32)`);
  }
  return { pcm: resamplePcm(mono, sr, 16000), sr: 16000 };
}

async function main() {
  const ws = new WebSocket(URL_);
  const stats = { ttsFirstMs: 0, asrFinalMs: 0, partials: 0 };
  let ttsSr = 24000;
  const ttsChunks = new Map();   // id -> [Int16Array]
  let resolveFinal = null;
  const finalPromise = new Promise((r) => { resolveFinal = r; });

  ws.on('open', async () => {
    log('已连接', URL_);
    ws.send(JSON.stringify({ type: 'config', data: { silence_ms: Number(arg('silence', 500)), partial_ms: 600 } }));
    ws.send(JSON.stringify({ type: 'start' }));
    if (flag('pre-ready')) {
      // 引擎还在加载就要求朗读(打字路径的真实时序):必须收到 tts.end 兜底,否则前端卡在 SPEAKING
      ws.send(JSON.stringify({ type: 'tts.say', id: 99, text: '这一句在模型就绪前送达。' }));
      log('已发 pre-ready tts.say(id=99),等待兜底 tts.end …');
    }
  });

  ws.on('message', async (raw, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    switch (m.type) {
      case 'hello':
        if (m.protocol !== 2) { console.error(`协议不匹配:服务端 protocol=${m.protocol},此脚本要求 2`); process.exit(2); }
        helloReady = !!m.engines?.ready;
        log('hello', JSON.stringify(m.engines));
        break;
      case 'ready':
        if (startedSeen) break;
        startedSeen = true;
        log('引擎就绪', JSON.stringify(m.engines));
        await runPipeline();
        break;
      case 'info': log('info:', m.data); break;
      case 'error': console.error('error:', m.data); break;
      case 'speech':
        if (m.speaking) log('  … VAD: 检测到人声');
        break;
      case 'asr.partial':
        stats.partials++;
        log('  asr.partial:', m.text);
        break;
      case 'asr.final':
        stats.asrFinalMs = Date.now() - feedStart;
        globalThis.__finalText = m.text || '';
        log('  asr.final:', JSON.stringify({ text: m.text, emotion: m.emotion, ms: m.ms }));
        resolveFinal(m);
        break;
      case 'tts.begin':
        ttsSr = m.sr;
        ttsChunks.set(m.id, []);
        break;
      case 'tts.audio': {
        if (!stats.ttsFirstMs) stats.ttsFirstMs = Date.now() - ttsStart;
        const b = Buffer.from(m.b64, 'base64');
        ttsChunks.get(m.id)?.push(new Int16Array(b.buffer, b.byteOffset, Math.floor(b.length / 2)));
        break;
      }
      case 'tts.end': {
        if (m.id === 99) {
          if (m.cancelled === true) {
            console.log('\npre-ready 兜底: PASS (未就绪即回 tts.end cancelled=true,前端不会卡在 SPEAKING)');
            process.exitCode = 0;
          } else if (helloReady) {
            console.log('\npre-ready 兜底: SKIP (服务端引擎本就就绪,未命中未就绪分支)');
            process.exitCode = 0;
          } else {
            console.log(`\npre-ready 兜底: FAIL (cancelled=${m.cancelled},期望 true)`);
            process.exitCode = 4;
          }
          ws.close();
          break;
        }
        const parts = ttsChunks.get(m.id) || [];
        const total = parts.reduce((s, p) => s + p.length, 0);
        const all = new Int16Array(total);
        let o = 0;
        for (const p of parts) { all.set(p, o); o += p.length; }
        writeWav(OUT, all, ttsSr);
        log(`tts.end id=${m.id} seq=${m.seq} 首包=${stats.ttsFirstMs}ms 时长=${(total / ttsSr).toFixed(2)}s -> ${OUT}`);
        if (flag('tts-only')) { log('仅测 TTS,退出'); ws.close(); }
        else await feedBack(all, ttsSr);
        break;
      }
      default: break;
    }
  });

  ws.on('error', (e) => { console.error('连接失败:', e.message, '\n请先运行 backend\\run.bat'); process.exit(1); });
  ws.on('close', () => { report(); process.exit(process.exitCode ?? 0); });

  let ttsStart = 0;
  let feedStart = 0;
  let startedSeen = false;
  let helloReady = false;

  async function runPipeline() {
    if (arg('wav', null)) {          // 外部 wav 直接喂耳朵
      feedStart = Date.now();
      await feedBack(readWav(arg('wav')).pcm, 16000);
      return;
    }
    ttsStart = Date.now();
    ws.send(JSON.stringify({ type: 'tts.say', id: 1, text: TEXT }));
    log('已发 tts.say:', TEXT);
  }

  async function feedBack(int16, sr) {
    const pcm = resamplePcm(int16, sr, 16000);
    log(`回灌耳朵:${(pcm.length / 16000).toFixed(2)}s(二进制帧 64ms)`);
    // 尾部补 1s 静音,保证 VAD 能判停
    const padded = new Int16Array(pcm.length + 16000);
    padded.set(pcm, 0);
    feedStart = Date.now();
    const frame = Math.floor(16000 * 0.064);
    for (let i = 0; i < padded.length; i += frame) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const slice = padded.subarray(i, i + frame);
      ws.send(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
      await new Promise((r) => setTimeout(r, 8));  // 快于实时灌,尾部静音仍需判停
    }
    await Promise.race([finalPromise, new Promise((r) => setTimeout(r, 8000))]);
    ws.close();
  }

  function report() {
    console.log('\n===== 探测结果 =====');
    console.log(`tts 首包延迟 : ${stats.ttsFirstMs || '—'} ms`);
    console.log(`asr partial  : ${stats.partials} 次`);
    console.log(`asr 定稿延迟 : ${stats.asrFinalMs || '—'} ms(含尾部静音)`);
    if (EXPECT) {
      const ok = (globalThis.__finalText || '').includes(EXPECT);
      console.log(`断言包含「${EXPECT}」: ${ok ? 'PASS' : 'FAIL'}`);
      process.exitCode = ok ? 0 : 3;
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
