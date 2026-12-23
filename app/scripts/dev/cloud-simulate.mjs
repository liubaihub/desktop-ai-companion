/**
 * cloud-simulate.mjs —— 用本地 TTS 模拟"人说话",全自动验证云端 Realtime 链路。
 *
 * 无需真人开口:本地语音后端(8797)的 TTS 合成测试语句 -> 以指定采样率灌入云端
 * Realtime -> 断言转写/唤醒判定 -> 收集云端应答音频落盘试听 -> 确认 function_call 形态。
 *
 * 用法(项目根目录):
 *   node scripts/dev/cloud-simulate.mjs                       # 全流程(自动从 config.json 读 Key/模型)
 *   STEP_API_KEY=sk-xxx node scripts/dev/cloud-simulate.mjs --model stepaudio-3-realtime-preview
 *   node scripts/dev/cloud-simulate.mjs --sr 16000|24000|both # 转写对比的采样率(默认 both)
 *   node scripts/dev/cloud-simulate.mjs --voices              # 只做音色枚举(各模型有效音色表)
 *   node scripts/dev/cloud-simulate.mjs --models a,b,c        # 音色枚举覆盖的模型列表
 *
 * Key 来源优先级:--key > STEP_API_KEY > config.json 的 realtime.apiKey(明文时)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const flag = (k) => argv.includes(`--${k}`);
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(2)}s]`, ...a);
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

// ---------- 配置解析 ----------
function loadUserConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), 'AppData', 'Roaming', 'ai-desktop-companion', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}
const userCfg = loadUserConfig();
const API_KEY = arg('key', null) || process.env.STEP_API_KEY || (userCfg.realtime?.apiKey && !String(userCfg.realtime.apiKey).startsWith('enc:') ? userCfg.realtime.apiKey : null);
const KEY_ENCRYPTED = !API_KEY && !!userCfg.realtime?.apiKey && String(userCfg.realtime.apiKey).startsWith('enc:');
const API_BASE = arg('api-base', userCfg.realtime?.apiBase || 'wss://api.stepfun.com/v1/realtime');
const VOICE_MODES = flag('voices');
const SR_TEST = arg('sr', 'both'); // 16000 | 24000 | both

if (!API_KEY) {
  console.error(
    KEY_ENCRYPTED
      ? 'config.json 里的 realtime.apiKey 已被应用加密(safeStorage),探针读不到明文:请用 --key <明文Key> 或 STEP_API_KEY 环境变量传入(应用本体不受影响,它会自动解密)'
      : '缺少 API Key:--key 参数 / STEP_API_KEY 环境变量 / config.json realtime.apiKey(明文)',
  );
  process.exit(2);
}

// ---------- 音频工具 ----------
function resamplePcm(int16, from, to) {
  if (from === to) return int16;
  const n = Math.floor((int16.length * to) / from);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const src = i * (from / to);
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
  return file;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- 本地后端:TTS 合成(自动拉起) ----------
const LOCAL_WS = process.env.LOCAL_PIPELINE_WS || 'ws://127.0.0.1:8797';
let localProc = null;

function connectLocal(timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(LOCAL_WS);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('超时')); }, timeoutMs);
    ws.on('open', () => { clearTimeout(timer); resolve(ws); });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function ensureLocalBackend() {
  try {
    const ws = await connectLocal(2000);
    ws.close();
    log('本地后端已在运行(8797)');
    return;
  } catch {}
  const py = path.join(ROOT, 'backend', '.venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(py)) throw new Error(`本地后端解释器不存在:${py}(TTS 模拟需要本地后端;也可用 --text 缓存 WAV 跳过)`);
  log('拉起本地语音后端(首次加载模型需等待)…');
  localProc = spawn(py, ['-m', 'app.server_v2'], { cwd: path.join(ROOT, 'backend'), stdio: 'ignore', windowsHide: true });
  const deadline = Date.now() + 180_000;
  for (;;) {
    if (Date.now() > deadline) throw new Error('本地后端 180s 未就绪');
    await sleep(1500);
    try {
      const ws = await connectLocal(1500);
      ws.close();
      log('本地后端已就绪(8797)');
      return;
    } catch {
      if (localProc?.exitCode != null) throw new Error('本地后端进程启动后立刻退出');
    }
  }
}

/** 合成一句中文,返回 { pcm: Int16Array, sr } */
function ttsSay(ws, text) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let sr = 24000;
    const timer = setTimeout(() => reject(new Error(`TTS 超时:${text}`)), 60_000);
    const onMsg = (raw, isBinary) => {
      if (isBinary) return;
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'tts.begin') sr = m.sr || sr;
      else if (m.type === 'tts.audio') chunks.push(Buffer.from(m.b64, 'base64'));
      else if (m.type === 'tts.end') {
        clearTimeout(timer);
        ws.off('message', onMsg);
        const total = chunks.reduce((n, b) => n + b.length, 0);
        const all = Buffer.concat(chunks, total);
        const pcm = new Int16Array(all.buffer, all.byteOffset, Math.floor(all.length / 2));
        resolve({ pcm, sr });
      } else if (m.type === 'error') {
        clearTimeout(timer);
        ws.off('message', onMsg);
        reject(new Error(`TTS 失败:${m.data || ''}`));
      }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ type: 'tts.say', id: Math.floor(Math.random() * 1e6), text }));
  });
}

// ---------- 云端 Realtime 客户端(测试用精简版) ----------
function cloudConnectOnce({ model }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${API_BASE}?model=${encodeURIComponent(model)}`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
      handshakeTimeout: 20000,
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let evt;
      try { evt = JSON.parse(data.toString('utf8')); } catch { return; }
      for (const l of listeners) l(evt);
    });
    ws.on('error', (err) => reject(err));
    ws.on('open', () => resolve(ws));
  });
}
const listeners = []; // 云端事件监听(随每次 connect 重挂)

async function cloudConnect({ model }) {
  // CDN 节点存在间歇性丢包(实测 TCP 偶发 ETIMEDOUT),初连重试 3 次
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try {
      const ws = await cloudConnectOnce({ model });
      const seen = [];
      const c = {
        ws,
        seen,
        send: (obj) => ws.send(JSON.stringify(obj)),
        waitFor: (pred, timeoutMs = 15000) => new Promise((res) => {
          const timer = setTimeout(() => { const idx = listeners.indexOf(fn); if (idx >= 0) listeners.splice(idx, 1); res(null); }, timeoutMs);
          const fn = (evt) => {
            seen.push(evt.type);
            if (pred(evt)) {
              clearTimeout(timer);
              const idx = listeners.indexOf(fn);
              if (idx >= 0) listeners.splice(idx, 1);
              res(evt);
            }
          };
          listeners.push(fn);
        }),
        close: () => {
          listeners.length = 0;
          try { ws.close(); } catch {}
        },
      };
      return c;
    } catch (err) {
      lastErr = err;
      log(`连接失败(第 ${i + 1} 次):${err.message},重试…`);
      await sleep(2000);
    }
  }
  throw lastErr;
}

async function applySession(c, { voice, serverVad = false, tools = null }) {
  const session = {
    // 与真实应用一致:必须明确"操作电脑要调工具",否则模型倾向于口头回答而不调用
    instructions: '你是桌面语音助手。当用户要求操作电脑(如打开应用、调音量)时,必须调用对应的工具完成,再用一句话播报结果;闲聊提问则直接用一句简短的中文回答。',
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    turn_detection: serverVad ? { type: 'server_vad', silence_duration_ms: 500, prefix_padding_ms: 250 } : null,
  };
  if (voice) session.voice = voice;
  if (tools) session.tools = tools;
  c.send({ type: 'session.update', session });
  const updated = await c.waitFor((e) => e.type === 'session.updated' || e.type === 'error', 15000);
  return updated;
}

/** 把 PCM 以 chunkMs 分片 append(+commit),返回总时长 */
async function feedAudio(c, pcm, sr, { chunkMs = 32, speed = 8, commit = true } = {}) {
  const chunk = Math.floor((sr * chunkMs) / 1000);
  for (let i = 0; i < pcm.length; i += chunk) {
    if (c.ws.readyState !== WebSocket.OPEN) break;
    const slice = pcm.subarray(i, Math.min(i + chunk, pcm.length));
    c.send({ type: 'input_audio_buffer.append', audio: Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64') });
    await sleep(chunkMs / speed);
  }
  // 尾部补 400ms 静音,给服务端 VAD/转写判停留余量
  const tail = new Int16Array(Math.floor((sr * 0.4)));
  if (commit) {
    c.send({ type: 'input_audio_buffer.append', audio: Buffer.from(tail.buffer).toString('base64') });
    c.send({ type: 'input_audio_buffer.commit' });
  }
  return pcm.length / sr;
}

/** 读取 16bit PCM mono WAV(缓存复用:跳过重新合成) */
function readWav(file) {
  const buf = fs.readFileSync(file);
  let sr = 16000, off = 12, dataOff = -1, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') sr = buf.readUInt32LE(off + 12);
    else if (id === 'data') { dataOff = off + 8; dataLen = size; break; }
    off += 8 + size + (size % 2);
  }
  if (dataOff < 0) throw new Error('wav 无 data 块');
  return { pcm: new Int16Array(buf.buffer.slice(buf.byteOffset + dataOff, buf.byteOffset + dataOff + Math.floor(dataLen / 2) * 2)), sr };
}

// ---------- 主流程 ----------
async function main() {
  const MODEL = arg('model', userCfg.realtime?.model || 'step-audio-2');
  const OUT_DIR = path.join(os.tmpdir(), 'stepfun-sim');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const ONLY = (arg('only', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const want = (name) => !ONLY.length || ONLY.includes(name);

  // ===== 音色枚举模式 =====
  if (VOICE_MODES) {    const models = (arg('models', MODEL) || '').split(',').map((s) => s.trim()).filter(Boolean);
    const CANDIDATES = [
      'qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female',
      'linjiajiejie', 'tongtong', 'xiaochen', 'xiaoyuan', 'xuanyuan', 'yuanyuan', 'keli',
    ];
    const table = {};
    for (const model of models) {
      table[model] = { valid: [], invalid: [] };
      let c;
      try {
        c = await cloudConnect({ model });
      } catch (err) {
        table[model].connectError = err.message;
        console.log(`\n[${model}] 连接失败: ${err.message}(模型可能不存在或无权限)`);
        continue;
      }
      console.log(`\n[${model}] 已连接,开始音色试探(${CANDIDATES.length} 个候选)…`);
      for (const voice of CANDIDATES) {
        const r = await applySession(c, { voice });
        if (r?.type === 'session.updated') table[model].valid.push(voice);
        else table[model].invalid.push(voice);
        process.stdout.write(r?.type === 'session.updated' ? '.' : 'x');
      }
      console.log('');
      c.close();
    }
    console.log('\n===== 各模型有效音色表 =====');
    console.log(JSON.stringify(table, null, 2));
    const anyValid = Object.values(table).some((m) => m.valid?.length);
    check('音色枚举完成(至少一个模型有有效音色)', anyValid, JSON.stringify(table));
    finish();
    return;
  }

  // ===== 全流程模式 =====
  const PHRASES = {
    wake: { text: '小硕', expect: { wake: true, rest: '' } },
    wakeCmd: { text: '小硕,打开微信', expect: { wake: true, restIncludes: '打开微信' } },
    chat: { text: '今天上海天气怎么样', expect: { wake: false } },
    cmd: { text: '打开微信', expect: null },
  };

  // 1) 本地 TTS 合成(带 WAV 缓存:已合成过则直接读缓存,--fresh-tts 强制重合成)
  const cacheOk = Object.keys(PHRASES).every((k) => fs.existsSync(path.join(OUT_DIR, `src-${k}.wav`)));
  if (cacheOk && !flag('fresh-tts')) {
    log('复用已缓存的 TTS 音频(--fresh-tts 可强制重合成)');
    for (const [k, p] of Object.entries(PHRASES)) {
      const { pcm, sr } = readWav(path.join(OUT_DIR, `src-${k}.wav`));
      p.pcm = pcm;
      p.sr = sr;
    }
  } else {
    await ensureLocalBackend();
    const local = await connectLocal(3000);
    local.send(JSON.stringify({ type: 'config', data: { silence_ms: 400 } }));
    local.send(JSON.stringify({ type: 'start' }));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('本地引擎 start 超时')), 120_000);
      local.on('message', (raw, isBinary) => {
        if (isBinary) return;
        let m; try { m = JSON.parse(raw.toString()); } catch { return; }
        if (m.type === 'ready') { clearTimeout(timer); resolve(); }
        else if (m.type === 'error') { clearTimeout(timer); reject(new Error(m.data || '引擎错误')); }
      });
    });
    for (const [k, p] of Object.entries(PHRASES)) {
      const { pcm, sr } = await ttsSay(local, p.text);
      p.pcm = pcm;
      p.sr = sr;
      const wav = writeWav(path.join(OUT_DIR, `src-${k}.wav`), pcm, sr);
      log(`TTS「${p.text}」 ${(pcm.length / sr).toFixed(2)}s @${sr}Hz -> ${wav}`);
    }
    local.close();
  }

  // 2) 转写对比(16k vs 24k),断言唤醒判定
  let pickSr = Number(userCfg.realtime?.inputSampleRate) || 24000;
  const transcripts = {};
  if (want('transcribe')) {
    const rates = SR_TEST === 'both' ? [16000, 24000] : [Number(SR_TEST)];
    const best = {};
    const norm = (s) => String(s || '').replace(/[，,。!？?、\s]/g, '');
    for (const targetSr of rates) {
      log(`\n---- 转写测试 @${targetSr}Hz ----`);
      const c = await cloudConnect({ model: MODEL });
      const r = await applySession(c, {});
      if (r?.type === 'error') {
        check(`@${targetSr}: session.update 接受`, false, JSON.stringify(r.error || r).slice(0, 160));
        c.close();
        break;
      }
      let hit = 0;
      for (const [k, p] of Object.entries(PHRASES)) {
        const pcm = resamplePcm(p.pcm, p.sr, targetSr);
        await feedAudio(c, pcm, targetSr);
        const evt = await c.waitFor((e) => e.type === 'conversation.item.input_audio_transcription.completed' || e.type === 'error', 20000);
        const transcript = evt?.transcript ?? '';
        p[`transcript@${targetSr}`] = transcript;
        transcripts[`${k}@${targetSr}`] = transcript;
        const a = norm(p.text);
        const b = norm(transcript);
        const good = b.includes(a.slice(0, Math.max(2, Math.ceil(a.length * 0.5)))) || (b.length > 0 && a.includes(b.slice(0, Math.max(2, Math.min(4, b.length)))));
        if (good) hit++;
        log(`  「${p.text}」 -> 转写「${transcript || '(空)'}」 ${good ? '✓' : '✗'}`);
        await sleep(300);
      }
      best[targetSr] = hit;
      c.close();
    }
    const srRated = Object.entries(best).sort((a, b) => b[1] - a[1]);
    if (srRated.length) pickSr = Number(srRated[0][0]);
    check(
      `转写链路(16k=${best[16000] ?? '未测'}/3, 24k=${best[24000] ?? '未测'}/3 命中)`,
      (Math.max(...Object.values(best), 0) >= 2),
      `推荐 inputSampleRate=${pickSr}`,
    );
  } else {
    // 跳过转写阶段时,尝试复用上次记录的转写文本(保存在 TEMP 的 json)
    try {
      Object.assign(transcripts, JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'transcripts.json'), 'utf8')));
    } catch {}
  }

  // 3) 唤醒判定断言(用推荐采样率下的转写;与渲染层同一套近音逻辑的等价内联)
  if (want('wake')) {
    const WAKE_NEAR = ['小硕', '小说', '小索', '小所', '小锁', '小朔', '小烁', '小树', '小舒', '小书', '小叔', '小述', '小术', '小疏', '小淑', '小曙', '小属', '小署', '小数', '小爽', '小槊'];
    const wakeJudge = (txt) => {
      let t = String(txt || '').trim().replace(/^[\s，。!?,、~～嗯呃那个]+/, '');
      if (!t) return { wake: false, rest: '' };
      for (const near of WAKE_NEAR) {
        if (t.startsWith(near)) return { wake: true, rest: t.slice(near.length).replace(/^[\s，。!?,、]/, '').trim() };
      }
      if (t.includes('小硕')) return { wake: true, rest: t.slice(t.indexOf('小硕') + 2).replace(/^[\s，。!?,、]/, '').trim() };
      return { wake: false, rest: '' };
    };
    const tr = (k) => transcripts[`${k}@${pickSr}`] || transcripts[`${k}@${pickSr === 16000 ? 24000 : 16000}`] || '';
    const w = wakeJudge(tr('wake'));
    check('唤醒判定:只叫唤醒词 -> 醒且无指令', w.wake && !w.rest, `转写「${tr('wake')}」`);
    const wc = wakeJudge(tr('wakeCmd'));
    check('唤醒判定:唤醒+指令 -> 剥词取指令', wc.wake && wc.rest.includes('打开微信'), `转写「${tr('wakeCmd')}」 rest=「${wc.rest}」`);
    const ch = wakeJudge(tr('chat'));
    check('唤醒判定:普通问题 -> 不唤醒', !ch.wake, `转写「${tr('chat')}」`);
  }

  // 4) 响应链路:喂问题 -> 收云端语音应答落盘 + 打断(cancel)
  if (want('reply')) {
    const c = await cloudConnect({ model: MODEL });
    await applySession(c, { voice: userCfg.realtime?.voice || 'qingchunshaonv', serverVad: false });
    const pcm = resamplePcm(PHRASES.chat.pcm, PHRASES.chat.sr, pickSr);
    const feedStart = Date.now();
    await feedAudio(c, pcm, pickSr);
    c.send({ type: 'response.create' });
    let firstAudioAt = 0;
    const chunks = [];
    let transcriptAll = '';
    const done = await c.waitFor((e) => {
      if (e.type === 'response.audio.delta' && !firstAudioAt) firstAudioAt = Date.now();
      if (e.type === 'response.audio.delta' && e.delta) chunks.push(Buffer.from(e.delta, 'base64'));
      if (e.type === 'response.audio_transcript.delta' && e.delta) transcriptAll += e.delta;
      return e.type === 'response.done' || e.type === 'error';
    }, 45000);
    const bytes = chunks.reduce((n, b) => n + b.length, 0);
    if (done?.type === 'response.done' && bytes > 0) {
      const sr24 = 24000; // 官方播放示例 24k;落盘供试听
      const file = writeWav(path.join(OUT_DIR, 'cloud-reply.wav'), new Int16Array(Buffer.concat(chunks).buffer, 0, Math.floor(bytes / 2)), sr24);
      check('响应链路:云端语音应答', true, `${(bytes / 1024).toFixed(1)}KB 首包=${firstAudioAt - feedStart}ms 转写「${transcriptAll.slice(0, 24)}」 -> ${file}`);
    } else {
      check('响应链路:云端语音应答', false, JSON.stringify(done?.error || done || {}).slice(0, 160));
    }
    // cancel:发起长回复后立刻取消,不应收到 cancel 相关 error
    c.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请从一数到二十' }] } });
    c.send({ type: 'response.create' });
    await sleep(800);
    c.send({ type: 'response.cancel' });
    const cancelErr = await c.waitFor((e) => e.type === 'error' && /cancel/i.test(JSON.stringify(e.error || e).slice(0, 300)), 3000);
    check('response.cancel 支持', !cancelErr, cancelErr ? '服务端报 cancel 错误' : '无 cancel 错误回执');
    c.close();
  }

  // 5) function_call 形态:喂"打开微信"音频,记录工具调用从哪到达
  if (want('fc')) {
    const c = await cloudConnect({ model: MODEL });
    const r = await applySession(c, {
      tools: [{ type: 'function', function: { name: 'open_app', description: '打开本机软件', parameters: { type: 'object', properties: { target: { type: 'string', description: '软件名称' } }, required: ['target'] } } }],
    });
    if (r?.type === 'error') {
      check('function_call 形态', false, `tools 被拒绝:${JSON.stringify(r.error || r).slice(0, 160)}`);
    } else {
      const pcm = resamplePcm(PHRASES.cmd.pcm, PHRASES.cmd.sr, pickSr);
      const arrivals = [];
      const allEvents = [];
      await feedAudio(c, pcm, pickSr);
      c.send({ type: 'response.create' });
      const done = await c.waitFor((e) => {
        allEvents.push(e);
        if ((e.type === 'response.output_item.added' || e.type === 'conversation.item.created') && e.item?.type === 'function_call') arrivals.push({ where: e.type, item: e.item });
        if (e.type === 'response.done') {
          const out = (Array.isArray(e.output) ? e.output : e.response?.output) || [];
          for (const item of out) if (item?.type === 'function_call') arrivals.push({ where: 'response.done.output', item });
          return true;
        }
        return e.type === 'error';
      }, 45000);
      console.log('本阶段事件序列:', allEvents.map((e) => e.type).join(', '));
      if (arrivals.length) {
        check('function_call 形态', true, `${arrivals[0].where}: ${JSON.stringify(arrivals[0].item)}`);
        const doneOut = (done && (Array.isArray(done.output) ? done.output : done.response?.output)) || [];
        console.log('response.done.output 完整内容:', JSON.stringify(doneOut).slice(0, 4000));
      } else {
        check('function_call 形态', false, `未到达;done=${JSON.stringify(done || {}).slice(0, 3000)}`);
      }
    }
    c.close();
  }

  fs.writeFileSync(path.join(OUT_DIR, 'transcripts.json'), JSON.stringify(transcripts, null, 2));
  finish();
}

function finish() {
  const fail = results.filter((r) => !r.ok);
  console.log(`\n===== 模拟验证结果: ${results.length - fail.length}/${results.length} 通过 =====`);
  if (localProc) { try { localProc.kill(); } catch {} }
  process.exit(fail.length ? 1 : 0);
}

process.on('unhandledRejection', (e) => {
  console.error('未处理异常:', e?.message || e);
  finish();
});

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main().catch((e) => { console.error('运行失败:', e?.message || e); finish(); });
