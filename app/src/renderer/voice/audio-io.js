/**
 * 音频 I/O:麦克风采集(PCM16,采样率/分片时长可配)与实时播放器(PCM16 流)。
 *
 * 采集:
 * - AudioContext 按传入 sampleRate 重采样(本地管线 16k;云端实时 24k,浏览器自动完成),
 *   AudioWorklet 以 Blob 方式内联,免额外构建产物。
 * - 输出 PCM16 字节分片。本地管线直接发二进制,云端只在发送前转 base64。
 * - 分片时长 chunkMs 默认 64ms;云端实时按官方建议缩短到 32ms(VAD 触发更跟手)。
 *
 * VAD:
 * - 简单能量门限 + 迟滞:噪声地板自适应;语音≥300ms 视为说话,
 *   静音≥450ms 视为说完 —— 用于睡眠期唤醒门控(段级送云端转写)与 client_vad 场景。
 *
 * 播放:
 * - 接收 base64 PCM 增量,顺序调度 BufferSource;
 *   stop() 支持打断(barge-in),gain 斜坡防爆音。
 */

// 纯函数 base64 编码:AudioWorkletGlobalScope 不提供 btoa,必须自带,
// 否则 _flush 首次调用即抛 ReferenceError,采集静默(真机麦克风无声的根因)。
// 同时在主线程与 worklet(经 toString 注入)复用,Node 单测可直接验证。
export function base64Encode(bytes, len) {
  const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const n = len ?? bytes.length;
  let out = '';
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const trip = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += CHARS[(trip >> 18) & 63];
    out += CHARS[(trip >> 12) & 63];
    out += CHARS[(trip >> 6) & 63];
    out += CHARS[trip & 63];
  }
  const rem = n - i;
  if (rem === 1) {
    const trip = bytes[i] << 16;
    out += CHARS[(trip >> 18) & 63] + CHARS[(trip >> 12) & 63] + '==';
  } else if (rem === 2) {
    const trip = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += CHARS[(trip >> 18) & 63] + CHARS[(trip >> 12) & 63] + CHARS[(trip >> 6) & 63] + '=';
  }
  return out;
}

const WORKLET_SRC = `
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this._buf = new Int16Array(65536);
    this._idx = 0;
    // 分片时长由宿主按 (sampleRate * chunkMs) 折算注入:本地 16k/64ms=1024,云端 24k/32ms=768
    this._chunkTarget = Math.max(128, (options && options.processorOptions && options.processorOptions.chunkTarget) || 1024);
  }
  process(inputs) {
    const ch = inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const s = Math.max(-1, Math.min(1, ch[i]));
      this._buf[this._idx++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._idx >= this._chunkTarget) {
        this._flush();
        this._idx = 0;
      }
    }
    return true;
  }
  _flush() {
    const copy = this._buf.slice(0, this._idx);
    this.port.postMessage({ pcm: copy.buffer }, [copy.buffer]);
  }
}
registerProcessor('capture-processor', CaptureProcessor);
`;

export function pcmToBase64(pcm) {
  const bytes = pcm instanceof ArrayBuffer
    ? new Uint8Array(pcm)
    : new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  return base64Encode(bytes, bytes.length);
}

export function fastRmsPcm(pcm) {
  const view = pcm instanceof ArrayBuffer
    ? new DataView(pcm)
    : new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const n = view.byteLength >> 1;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(i * 2, true) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

export function int16Base64ToFloat32(b64) {
  const raw = atob(b64);
  const buf = new ArrayBuffer(raw.length);
  const view = new DataView(buf);
  for (let i = 0; i < raw.length; i++) view.setUint8(i, raw.charCodeAt(i));
  const n = raw.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return { samples: out };
}

/** 麦克风采集器 */
export class MicCapture {
  constructor({ onChunk, onLevel, sampleRate = 16000, chunkMs = 64, audioProc = {} }) {
    this.onChunk = onChunk; // (pcmArrayBuffer) => void
    this.onLevel = onLevel; // (rms:number)=>void
    this.sampleRate = sampleRate; // 浏览器会把设备流重采样到该率(本地 16k / 云端 24k)
    this.chunkMs = chunkMs;
    // 采集端音频处理开关:默认全开(外放场景防自激);声学对照实验时可关。
    this.audioProc = {
      echoCancellation: audioProc.echoCancellation !== false,
      noiseSuppression: audioProc.noiseSuppression !== false,
      autoGainControl: audioProc.autoGainControl !== false,
    };
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.running = false;
    this.gateOpen = true; // push-to-talk 时由外部控制
    // VAD 状态
    this.noiseFloor = 0.008;
    this.speech = false;
    this.speechStartAt = 0;
    this.lastVoiceAt = 0;
    this.onSpeechStart = null; // ()=>void
    this.onSpeechEnd = null; // ()=>void
  }

  async start() {
    if (this.running) return;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: this.audioProc.echoCancellation,
          noiseSuppression: this.audioProc.noiseSuppression,
          autoGainControl: this.audioProc.autoGainControl,
        },
      });
      this.ctx = new AudioContext({ sampleRate: this.sampleRate });
      const chunkTarget = Math.max(128, Math.round((this.sampleRate * this.chunkMs) / 1000));
      const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
      try {
        await this.ctx.audioWorklet.addModule(moduleUrl);
      } finally {
        URL.revokeObjectURL(moduleUrl); // 释放,防多次 start/stop 泄漏
      }
      const src = this.ctx.createMediaStreamSource(this.stream);
      this.node = new AudioWorkletNode(this.ctx, 'capture-processor', { processorOptions: { chunkTarget } });
      this.node.port.onmessage = ({ data }) => {
        // 门控只影响云端转发(onChunk),VAD/能量律动始终运行
        const pcm = data.pcm;
        const rms = fastRmsPcm(pcm);
        this.onLevel?.(rms);
        this._feedVad(rms);
        // 诊断统计(物理闭环排查用):采集帧数 / 实际转发帧数 / 最大电平
        try {
          const st = (globalThis.__micStats ||= { frames: 0, forwarded: 0, max: 0, gateOpen: true });
          st.frames++;
          st.max = Math.max(st.max, rms);
          st.gateOpen = this.gateOpen;
          if (this.gateOpen) st.forwarded++;
        } catch {}
        if (this.gateOpen) this.onChunk?.(pcm);
      };
      src.connect(this.node);
      // 不连 destination:避免回环
      this.running = true;
    } catch (err) {
      // getUserMedia 成功后 Worklet 初始化也可能失败，失败路径必须释放声卡。
      this.stop();
      throw err;
    }
  }

  _feedVad(rms) {
    // 自适应噪声地板
    if (rms < this.noiseFloor * 1.4) {
      this.noiseFloor = this.noiseFloor * 0.999 + rms * 0.001;
    }
    const threshold = Math.max(this.noiseFloor * 2.5, this.noiseFloor + 0.006);
    const now = performance.now();
    if (!this.speech && rms > threshold) {
      this.speech = true;
      this.speechStartAt = now;
      this.lastVoiceAt = now;
      this.onSpeechStart?.();
    } else if (this.speech) {
      if (rms > threshold) this.lastVoiceAt = now;
      const silenceMs = now - this.lastVoiceAt;
      const speechLen = now - this.speechStartAt;
      if (silenceMs > 450 || (speechLen > 8000 && silenceMs > 250)) {
        if (speechLen > 300) this.onSpeechEnd?.();
        this.speech = false;
      }
    }
  }

  stop() {
    if (this.node) this.node.port.onmessage = null;
    try { this.node?.disconnect(); } catch {}
    for (const track of this.stream?.getTracks() || []) {
      try { track.stop(); } catch {}
    }
    try { this.ctx?.close()?.catch(() => {}); } catch {}
    this.running = false;
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.speech = false;
    this.speechStartAt = 0;
    this.lastVoiceAt = 0;
  }
}

export function fastRmsB64(b64) {
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return fastRmsPcm(bytes);
}

/** 实时音频流播放器(支持打断 + 幅度回报) */
export class PcmPlayer {
  constructor({ sampleRate = 24000, onAmplitude, onIdle } = {}) {
    this.sampleRate = sampleRate;
    this.onAmplitude = onAmplitude;
    this.onIdle = onIdle;
    this.ctx = null;
    this.gain = null;
    this.playing = false;
    this.startTime = 0;
    this.sources = new Set();
    this._generation = 0;
    this._levelTimers = new Set();
  }

  _ensureCtx() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  /** 必须在用户手势事件里调用一次,解锁自动播放策略 */
  unlock() {
    this._ensureCtx();
  }

  enqueue(base64Pcm) {
    this._ensureCtx();
    const { samples } = int16Base64ToFloat32(base64Pcm);
    if (!samples.length) return;
    const buf = this.ctx.createBuffer(1, samples.length, this.sampleRate);
    buf.copyToChannel(samples, 0);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    // 必须接到 gain(已连 destination):漏掉这行音源就是悬空节点,
    // start() 正常跑、缓冲峰值正常,但扬声器完全没声(历史回归 bug)。
    src.connect(this.gain);

    const now = this.ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.startTime || now + 0.02);
    src.start(startAt);
    this.startTime = startAt + samples.length / this.sampleRate;
    this.playing = true;
    this.sources.add(src);
    const generation = this._generation;
    const sourceTimers = new Set();
    src.onended = () => {
      if (generation !== this._generation) return;
      for (const timer of sourceTimers) { clearTimeout(timer); this._levelTimers.delete(timer); }
      sourceTimers.clear();
      this.sources.delete(src);
      if (this.sources.size === 0) {
        this.playing = false;
        this.startTime = 0;
        this.onAmplitude?.(0);
        this.onIdle?.();
      }
    };

    // 30 Hz envelopes follow the scheduled audio, including silence inside long chunks.
    // Generation and source checks reject callbacks queued before an interruption.
    if (this.onAmplitude) {
      const windowSize = Math.max(1, Math.round(this.sampleRate / 30));
      for (let offset = 0; offset < samples.length; offset += windowSize) {
        const end = Math.min(samples.length, offset + windowSize);
        let sum = 0;
        for (let i = offset; i < end; i++) sum += samples[i] * samples[i];
        const rms = Math.sqrt(sum / (end - offset));
        const timer = setTimeout(() => {
          this._levelTimers.delete(timer); sourceTimers.delete(timer);
          if (generation === this._generation && this.playing && this.sources.has(src)) this.onAmplitude?.(rms);
        }, Math.max(0, (startAt - now + offset / this.sampleRate) * 1000));
        this._levelTimers.add(timer); sourceTimers.add(timer);
      }
    }
  }

  /** 立即停止播放(barage-in) */
  stop() {
    this._generation++;
    for (const timer of this._levelTimers) clearTimeout(timer);
    this._levelTimers.clear();
    const sources = [...this.sources];
    this.sources.clear();
    this.startTime = 0;
    this.playing = false;
    for (const src of sources) {
      try {
        src.stop();
      } catch {}
    }
    this.onAmplitude?.(0);
  }

  dispose() {
    this.stop();
    try { this.gain?.disconnect(); } catch {}
    try { this.ctx?.close()?.catch(() => {}); } catch {}
    this.gain = null;
    this.ctx = null;
  }
}
