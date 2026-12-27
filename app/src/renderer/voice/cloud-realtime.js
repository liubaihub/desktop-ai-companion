/**
 * CloudRealtimeSession —— 阶跃星辰 StepFun Realtime 云端实时语音会话(渲染层编排)。
 *
 * 与 LocalPipelineSession 同一对外接口,main.js 按 config.mode 二选一装配:
 *   start / stop / dispose / wake / sleep / sleepNow / sleeping / started / state
 *   interrupt / setMicGate / micOpen / addScreenContext / speak / answerUtterance / sendText
 *   reloadConfig
 *
 * 分工:
 *   主进程 realtime-client.cjs = 传输(wss + Authorization 头,API Key 永不过 IPC 明文)
 *   本文件                     = 协议编排(会话配置/音频流/转写/唤醒门/打断/工具回传)
 *   云端                       = server VAD 断句 + 语音到语音对话 + 用户转写 + 工具调用决策
 *
 * 两态(与本地管线同一套唤醒语义):
 *   睡眠:音频不上传。MicCapture 能量 VAD 检出人声段 → append+commit → 云端转写回调
 *         → 复用 containsWakeFuzzy/leadingWakeRemainder 近音判定;未唤醒则
 *         conversation.item.delete 清掉这段痕迹。静音期零流量零计费。
 *   醒来:session.update 开 server_vad,自动断句自动应答;转写回调发 voice:user-final
 *         (main.js 危险拦截/电源二次确认仍生效);正则指令在云端模式**不**走本地执行 ——
 *         工具统一由云端 function calling 裁决,避免"正则跑一遍 + 云端工具又跑一遍"双执行。
 *
 * 事件对齐本地管线:app:state / voice:user-final / voice:level / subtitle:asr(-done) /
 *   subtitle:partial / chat:assistant-final / session:started / session:stopped
 */
import { bus, AppState } from '../bus.js';
import { MicCapture, PcmPlayer, pcmToBase64 } from './audio-io.js';
import { correctAsr, containsWakeFuzzy, isNoiseTranscript, leadingWakeRemainder } from '../sense/asr-correct.js';
import { normalizeAwakeSeconds } from './local-pipeline.js';
import { voiceInstructionHint } from './realtime-voices.js';

// 云端链路音频参数。协议仅约定 pcm16;24k 与官方播放示例一致,采样率可用 config.realtime.inputSampleRate 覆盖。
export const CLOUD_INPUT_SAMPLE_RATE = 24000;
export const CLOUD_CHUNK_MS = 32;
const SLEEP_PREROLL_CHUNKS = Math.ceil(800 / CLOUD_CHUNK_MS);
const SLEEP_BUF_MAX = Math.ceil(30000 / CLOUD_CHUNK_MS);

function cloudAudio(chunk) {
  return typeof chunk === 'string' ? chunk : pcmToBase64(chunk);
}
// 语音路径转写防重窗口:server_vad 已自动应答这段音频,main.js 兜底又交同句文本时直接跳过
const VOICE_ECHO_WINDOW_MS = 5000;

/**
 * 组装 session.update 载荷。
 * - voice 只在"本连接首次"下发(服务端约定:首次音频输出后 voice 不可再改);
 * - serverVad=false 时 turn_detection 置 null(睡眠期:绝不自动应答)。
 */
export function buildSessionPayload({ instructions, tools, voice, serverVad, vadSilenceMs }) {
  const silence = Math.min(2000, Math.max(100, Math.round(Number(vadSilenceMs) || 500)));
  const session = {
    instructions: String(instructions || ''),
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    turn_detection: serverVad
      ? { type: 'server_vad', silence_duration_ms: silence, prefix_padding_ms: 250 }
      : null,
  };
  if (voice) session.voice = voice;
  if (Array.isArray(tools) && tools.length) session.tools = tools;
  return { type: 'session.update', session };
}

/** 从 output_item / created 事件里解析 function_call(参数为一次性完整 JSON 字符串,容错对象形态) */
export function parseFunctionCall(item) {
  if (!item || item.type !== 'function_call' || !item.name) return null;
  let args = {};
  try {
    if (typeof item.arguments === 'string' && item.arguments.trim()) args = JSON.parse(item.arguments);
    else if (item.arguments && typeof item.arguments === 'object') args = item.arguments;
  } catch {
    args = {};
  }
  return { callId: item.call_id || item.id || '', name: item.name, args };
}

/**
 * function_call 参数流式累积器(实测 stepaudio-3 形态,2026-10-04):
 *   output_item.added 先到,argument 字段**尚未生成**(status=incomplete);
 *   参数经 response.function_call_arguments.delta 逐段拼接,.done(或 response.done.output
 *   里的完整 item)才算就绪。直接拿 added 时的 item 执行会得到空参数。
 */
export class FunctionCallTracker {
  constructor() {
    this._pending = new Map(); // callId -> { callId, name, argsText }
  }

  /** item 到达(output_item.added / conversation.item.created)。返回就绪的 fc,参数未生成返回 null。 */
  register(item) {
    if (!item || item.type !== 'function_call' || !item.name) return null;
    const key = item.call_id || item.id || '';
    if (!key) return null;
    if (typeof item.arguments === 'string' && item.arguments.length) return parseFunctionCall(item);
    if (!this._pending.has(key)) {
      this._pending.set(key, { callId: key, name: item.name, argsText: '' });
    }
    return null;
  }

  /** response.function_call_arguments.delta:按段拼接参数 */
  appendDelta(key, piece) {
    const call = this._pending.get(String(key || ''));
    if (call && typeof piece === 'string') call.argsText += piece;
  }

  /** response.function_call_arguments.done(或 response.done.output 兜底)。返回就绪的 fc 或 null。 */
  finalize(key, finalArgsStr) {
    const k = String(key || '');
    const call = this._pending.get(k);
    if (!call) {
      // 没经过 register 的极端情况:无从知道工具名,放弃(下次响应会重新走 register)
      return null;
    }
    if (typeof finalArgsStr === 'string' && finalArgsStr) call.argsText = finalArgsStr;
    this._pending.delete(k);
    let args = {};
    try {
      args = call.argsText.trim() ? JSON.parse(call.argsText) : {};
    } catch {
      args = {};
    }
    return { callId: call.callId, name: call.name, args };
  }

  clear() {
    this._pending.clear();
  }
}

/** 睡眠期唤醒判定(与本地 asr.final 同一套近音逻辑的薄包装,便于单测) */
export function judgeWake(txt, wakeWord, hotwords = []) {
  const t = String(txt || '');
  if (!containsWakeFuzzy(t, wakeWord, hotwords)) return { wake: false, rest: '' };
  return { wake: true, rest: leadingWakeRemainder(t, wakeWord) };
}

export class CloudRealtimeSession {
  constructor({ config }) {
    this.config = config;
    this.state = 'stopped';
    this.started = false;
    this._starting = false;
    this._gen = 0; // 代际号:stop()/再 start() 作废旧续体(与本地管线同一套防串扰)
    this._micGeneration = 0;

    // ---- 唤醒门控(渲染层自守,与本地同语义) ----
    this.wakeRequired = config.voice?.wakeRequired === true;
    this.wakeWord = config.voice?.wakeWord || config.persona?.name || '小硕';
    this.awakeSeconds = normalizeAwakeSeconds(config.voice?.awakeSeconds);
    this.alwaysAwake = this.awakeSeconds === 0;
    this.oneShot = config.voice?.oneShot === true;
    this.awake = !this.wakeRequired;
    this._sleepTimer = null;

    // ---- 音频 ----
    this.mic = null;
    this.player = new PcmPlayer({
      sampleRate: 24000,
      onAmplitude: (rms) => bus.emit('voice:level', rms),
      onIdle: () => {
        this._maybeCreateAfterTools();
        this._maybeEndTurn();
      },
    });
    this._sleepRecording = false; // 睡眠期:能量 VAD 判定正在说话,收集中
    this._sleepBuf = [];          // 睡眠期人声段缓冲(base64 分片)
    this._sleepPre = [];          // 起音前约 800ms,避免唤醒词开头被切掉
    this._sleepSent = 0;          // 已成功送出的缓冲片数,失败重试时不重复发送

    // ---- 会话配置(主进程注入 persona/记忆/工具表,Key 不过渲染层) ----
    this._instructions = '';
    this._tools = [];
    this._voiceSentForConn = false;

    // ---- 响应与工具状态 ----
    this._activeResponse = false;
    this._curResp = null;
    this._respHadVoice = false;    // 本响应模型是否已口播(同轮工具调用则不再触发二次应答)
    this._gotAudioDelta = false;
    this._pendingCalls = [];
    this._toolInFlight = false;
    this._toolGeneration = 0;
    this._responseAfterTools = false;
    this._handledCalls = new Set();
    this._callTracker = new FunctionCallTracker();
    this._asrPartial = '';         // 用户语音实时转写的累积缓冲(字幕)

    // ---- 防重复/埋点 ----
    this._lastVoiceTranscript = '';
    this._lastVoiceTranscriptAt = 0;
    this._lastEnsureAt = 0; // _ensureConnected 节流
    this._retryCreate = null; // "ongoing response" 撞车后的一次性补发定时器
    this._flushRetry = null; // 睡眠期断线语音的重试定时器
    this._sessionReady = false; // session.update 是否已被服务端确认(唤醒语音的门控)
    this._sessionReadyFallback = null;
    this._lat = null;

    this.screenNote = null;
    this._off = [];
  }

  get sleeping() {
    return this.wakeRequired && !this.awake;
  }

  // ================= 生命周期 =================

  start() {
    if (this.started || this._starting) return;
    this._starting = true;
    const gen = ++this._gen;
    this.player.unlock(); // 借用户手势解锁自动播放策略
    this._subRt();

    (async () => {
      const conn = await window.companion.rtConnect().catch((err) => ({ ok: false, error: String(err?.message || err) }));
      if (gen !== this._gen) return;
      if (!conn?.ok) {
        this._starting = false;
        const err = conn?.error || '云端语音连接失败';
        if (/鉴权|API Key|401|403/.test(err)) {
          this._fail(err);
          return;
        }
        bus.emit('ui:toast', { kind: 'warn', text: `${err}，网络恢复后会自动重连` });
        this._armCloudRetry();
        return;
      }
      const cfg = await window.companion.rtSessionConfig().catch(() => null);
      if (gen !== this._gen) return;
      if (!cfg?.instructions) {
        this._starting = false;
        this._fail('获取云端会话配置失败');
        return;
      }
      this._instructions = cfg.instructions;
      this._tools = Array.isArray(cfg.tools) ? cfg.tools : [];
      this._applySession();

      let mic = null;
      let micErr = null;
      try {
        mic = await this._openMic();
      } catch (err) {
        micErr = err;
      }
      if (gen !== this._gen) {
        try { mic?.stop(); } catch {}
        return;
      }
      if (micErr) {
        this._starting = false;
        this._fail(`麦克风不可用:${micErr.message}`);
        return;
      }
      this.mic = mic;
      this._starting = false;
      this.started = true;
      this._waitingRetry = false;
      this._bindDeviceChange();
      this._setState(this.awake ? AppState.LISTENING : 'sleeping');
      bus.emit('session:started');
      if (this.sleeping) {
        bus.emit('ui:subtitle-flash', `😴 睡眠模式:叫我「${this.wakeWord}」开始对话`);
      }
      this._resetSleepTimer();
    })();
  }

  stop() {
    this._gen++;
    this._micGeneration++;
    this._toolGeneration++;
    this.started = false;
    this._starting = false;
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    clearTimeout(this._retryCreate);
    this._retryCreate = null;
    clearTimeout(this._flushRetry);
    this._flushRetry = null;
    clearTimeout(this._sessionReadyFallback);
    this._sessionReadyFallback = null;
    this._sleepBuf.length = 0;
    this._sleepPre.length = 0;
    this._sleepSent = 0;
    this._waitingRetry = false;
    clearTimeout(this._cloudRetry);
    this._cloudRetry = null;
    this._unbindDeviceChange();
    try { window.companion.rtClose(); } catch {}
    this.mic?.stop();
    this.mic = null;
    this.player.stop();
    this._activeResponse = false;
    this._curResp = null;
    this._pendingCalls.length = 0;
    this._toolInFlight = false;
    this._responseAfterTools = false;
    this._callTracker.clear();
    this._asrPartial = '';
    this._sleepRecording = false;
    this._sleepBuf.length = 0;
    this._sleepPre.length = 0;
    this._sleepSent = 0;
    this._setState('stopped');
    bus.emit('session:stopped');
  }

  dispose() {
    this.stop();
    this.player.dispose();
    this._off.forEach((off) => { try { off(); } catch {} });
    this._off = [];
  }

  _fail(msg) {
    bus.emit('ui:toast', { kind: 'error', text: msg });
    this.stop();
  }

  _setState(s) {
    this.state = s;
    bus.emit('app:state', s);
  }

  // ================= 订阅主进程推送 =================

  _subRt() {
    if (this._off.length) return;
    // 传输层随 stop() 关闭、start() 重建,事件不会跨会话串扰;订阅随 dispose() 释放
    const offEvt = window.companion.on('rt:event', (evt) => this._onCloudEvent(evt));
    const offSt = window.companion.on('rt:status', (p) => this._onRtStatus(p));
    this._off = [offEvt, offSt];
  }

  _armCloudRetry() {
    this._waitingRetry = true;
    this._subRt();
    clearTimeout(this._cloudRetry);
    this._cloudRetry = setTimeout(() => {
      this._cloudRetry = null;
      if (!this.started && !this._starting) this.start();
    }, 5000);
  }

  _bindDeviceChange() {
    if (this._onDeviceChange || typeof navigator === 'undefined' || !navigator.mediaDevices?.addEventListener) return;
    this._onDeviceChange = () => {
      if (this.started) this._restartMicSoon();
    };
    navigator.mediaDevices.addEventListener('devicechange', this._onDeviceChange);
  }

  _unbindDeviceChange() {
    if (!this._onDeviceChange) return;
    try { navigator.mediaDevices?.removeEventListener('devicechange', this._onDeviceChange); } catch {}
    this._onDeviceChange = null;
  }

  _onRtStatus({ status, info } = {}) {
    if (!this.started) {
      if (status === 'connected' && this._waitingRetry && !this._starting) {
        this._waitingRetry = false;
        clearTimeout(this._cloudRetry);
        this._cloudRetry = null;
        this.start();
      }
      return; // 初次连接的 session.update 由 start() 自己发
    }
    switch (status) {
      case 'connected': {
        // 重连成功(含 30 分钟主动续期):新会话需重放配置,voice 在新会话可重设。
        // 不再发字幕:服务端空闲 ~60s 踢线一次,重连是常态,连状态点(面板徽标)都够用
        this._voiceSentForConn = false;
        this._handledCalls.clear();
        this._callTracker.clear();
        this._activeResponse = false;
        this._pendingCalls.length = 0;
        this._toolGeneration++;
        this._toolInFlight = false;
        this._responseAfterTools = false;
        this._applySession();
        if (this._sleepBuf.length) this._flushSleepBuffer(); // 补送断线期间攒下的唤醒语音
        this._setState(this.awake ? AppState.LISTENING : 'sleeping');
        break;
      }
      case 'reconnecting':
      case 'disconnected':
        // 静默:传输层在自动重连,连接状态由面板徽标的状态点呈现,不打扰字幕区
        break;
      case 'error':
        if (info?.reason === 'auth') {
          bus.emit('ui:toast', { kind: 'error', text: `云端语音连接失败:${info?.detail || '请检查网络与 Key'}` });
        }
        break;
      default:
        break;
    }
  }

  /**
   * 空闲踢线懒重连的补偿:传输层对「长连接被服务端正常关闭」延迟 10s 再重连,
   * 这里在用户真正需要链路的时刻(唤醒/开口/打字)主动立即拉起,体感零等待。
   * 3s 节流避免每次说话都查一遍状态。
   */
  _ensureConnected() {
    if (typeof window === 'undefined' || !window.companion?.rtState || !this.started) return;
    const now = Date.now();
    if (this._lastEnsureAt && now - this._lastEnsureAt < 3000) return;
    this._lastEnsureAt = now;
    try {
      window.companion
        .rtState()
        .then((st) => {
          if (st?.connected || !this.started) return;
          return window.companion.rtConnect?.()?.catch(() => {});
        })
        .catch(() => {});
    } catch {}
  }

  // ================= 会话配置 =================

  async _send(event) {
    try {
      const ok = await window.companion.rtSend(event);
      return ok !== false;
    } catch {
      return false;
    }
  }

  _applySession() {
    if (!this._instructions) return;
    // 门控:session.update 到达服务端有延迟,期间 commit 会被拒("commit when server vad",
    // 实测睡眠期唤醒语音整句蒸发)。收到 session.updated 或 1.5s 兜底后才放行缓冲语音。
    this._sessionReady = false;
    clearTimeout(this._sessionReadyFallback);
    this._sessionReadyFallback = setTimeout(() => {
      if (!this._sessionReady) {
        this._sessionReady = true; // 确认事件丢失时悲观放行,别把唤醒憋死
        this._flushSleepBuffer();
      }
    }, 1500);
    const first = !this._voiceSentForConn;
    this._voiceSentForConn = true;
    const model = this.config.realtime?.model || '';
    const voice = this.config.realtime?.voice || '';
    this._send(
      buildSessionPayload({
        // step-audio-2-mini 要求 instructions 注明男/女声(官方文档),其余模型 hint 为空串
        instructions: this._instructions + voiceInstructionHint(model, voice),
        tools: this._tools,
        voice: first ? voice : '',
        serverVad: !this.sleeping,
        vadSilenceMs: this.config.voice?.silenceMs ?? 600,
      }),
    );
  }

  /** 保存设置后热应用。返回 { changedMicProc, restartNeeded }(与本地管线同契约) */
  reloadConfig(newConfig) {
    const old = this.config;
    const oldWakeRequired = this.wakeRequired;
    this.config = newConfig;
    this.wakeRequired = newConfig.voice?.wakeRequired === true;
    this.wakeWord = newConfig.voice?.wakeWord || newConfig.persona?.name || '小硕';
    this.awakeSeconds = normalizeAwakeSeconds(newConfig.voice?.awakeSeconds);
    this.alwaysAwake = this.awakeSeconds === 0;
    this.oneShot = newConfig.voice?.oneShot === true;
    if (oldWakeRequired !== this.wakeRequired) {
      this.awake = !this.wakeRequired;
      if (this.started) this._setState(this.awake ? AppState.LISTENING : 'sleeping');
    }

    const restartNeeded =
      (old.realtime?.model || '') !== (newConfig.realtime?.model || '') ||
      (old.realtime?.voice || '') !== (newConfig.realtime?.voice || '') ||
      (old.realtime?.apiBase || '') !== (newConfig.realtime?.apiBase || '');

    const srChanged =
      (Number(old.realtime?.inputSampleRate) || CLOUD_INPUT_SAMPLE_RATE) !==
      (Number(newConfig.realtime?.inputSampleRate) || CLOUD_INPUT_SAMPLE_RATE);
    const oldProc = old.voice?.audioProc || {};
    const newProc = newConfig.voice?.audioProc || {};
    const changedMicProc =
      srChanged ||
      oldProc.echoCancellation !== newProc.echoCancellation ||
      oldProc.noiseSuppression !== newProc.noiseSuppression ||
      oldProc.autoGainControl !== newProc.autoGainControl;

    this._resetSleepTimer();
    if (this.started) {
      // persona/热词/记忆可能已变:重取指令并重放配置(断句静音等一并生效)
      window.companion
        .rtSessionConfig()
        .then((cfg) => {
          if (cfg?.instructions) {
            this._instructions = cfg.instructions;
            this._tools = Array.isArray(cfg.tools) ? cfg.tools : [];
            this._applySession();
          }
        })
        .catch(() => {});
      if (changedMicProc && this.mic) this._restartMicSoon();
    }
    return { changedMicProc, restartNeeded };
  }

  _restartMicSoon() {
    const generation = ++this._micGeneration;
    const old = this.mic;
    this.mic = null;
    (async () => {
      try {
        old?.stop();
      } catch {}
      try {
        const mic = await this._openMic();
        if (this.started && generation === this._micGeneration) this.mic = mic;
        else mic.stop();
      } catch (e) {
        bus.emit('ui:toast', { kind: 'error', text: `麦克风重启失败:${e.message}` });
      }
    })();
  }

  // ================= 唤醒门控 =================

  wake() {
    if (!this.wakeRequired) return;
    const was = !this.awake;
    this.awake = true;
    this._resetSleepTimer();
    this._ensureConnected(); // 空闲期连接可能被服务端踢掉,唤醒瞬间立即补拉
    if (was) {
      bus.emit('ui:subtitle-flash', '🌙 已唤醒~我在听,请讲');
      this._setState(AppState.LISTENING);
      this._applySession(); // turn_detection -> server_vad,进入实时对话
    }
  }

  sleep(silent = false) {
    if (!this.wakeRequired) return;
    this.awake = false;
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    this._cancelActiveResponse();
    this.player.stop();
    this._setState('sleeping');
    if (!silent) bus.emit('ui:subtitle-flash', `😴 我先睡啦,叫我「${this.wakeWord}」再聊`);
    this._applySession(); // turn_detection -> null,防睡着后自动应答
  }

  _resetSleepTimer() {
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    if (this.wakeRequired && this.awake && !this.alwaysAwake) {
      this._sleepTimer = setTimeout(() => this.sleep(), this.awakeSeconds * 1000);
    }
  }

  sleepNow() {
    if (!this.wakeRequired) return false;
    this.sleep(false);
    return true;
  }

  /** push-to-talk 门控(不传参 = 翻转) */
  setMicGate(open) {
    if (open === undefined) {
      open = this.mic ? !this.mic.gateOpen : !(this.config.voice?.pushToTalkDefault === true);
    }
    if (this.mic) this.mic.gateOpen = open;
    (this.config.voice ||= {}).pushToTalkDefault = !open;
    return open;
  }

  get micOpen() {
    return this.mic ? this.mic.gateOpen : !(this.config.voice?.pushToTalkDefault === true);
  }

  /** 屏幕摘要注入会话,后续追问可直接基于它回答。
   *  注意:必须用 user 角色 —— 阶跃 Realtime 拒收 system 角色(request_params_invalid 400,实测 0.5.0)。 */
  addScreenContext(text) {
    const t = String(text || '').trim();
    if (!t) return;
    this.screenNote = { text: t, ts: Date.now() };
    this._send({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `[屏幕内容] 用户刚让你看了他的屏幕,内容摘要:${t.slice(0, 400)}。若他接着问与屏幕有关的问题,请基于此回答。`,
          },
        ],
      },
    });
  }

  _hotwords() {
    const hw = this.config?.voice?.hotwords;
    return Array.isArray(hw) ? hw : [];
  }

  // ================= 麦克风与音频流 =================

  async _openMic() {
    const sr = Number(this.config.realtime?.inputSampleRate) || CLOUD_INPUT_SAMPLE_RATE;
    const mic = new MicCapture({
      sampleRate: sr,
      chunkMs: CLOUD_CHUNK_MS,
      onChunk: (pcm) => this._onMicChunk(pcm),
      audioProc: this.config.voice?.audioProc || {},
      onLevel: () => {},
    });
    mic.gateOpen = !(this.config.voice?.pushToTalkDefault === true);
    mic.onSpeechStart = () => this._onMicSpeechStart();
    mic.onSpeechEnd = () => this._onMicSpeechEnd();
    await mic.start();
    return mic;
  }

  _onMicSpeechStart() {
    if (this.sleeping) {
      this._sleepRecording = true;
      this._sleepBuf = this._sleepPre.slice();
      this._sleepSent = 0;
      bus.emit('pet:heard'); // 桌宠提亮反馈「听到动静」;其他形态无订阅者,无副作用
      return;
    }
    // 醒着:能量 VAD 与服务端 speech_started 双保险提示聆听态
    if (this.started) this._setState(AppState.LISTENING);
  }

  _onMicSpeechEnd() {
    if (!this.sleeping || !this._sleepRecording) return;
    this._sleepRecording = false;
    // 留 120ms 收尾:触发判定结束的那一帧及其后的静音尾帧,是服务端 VAD 判断"说完了"的必要输入
    const gen = this._gen;
    setTimeout(() => {
      if (gen === this._gen) this._flushSleepBuffer();
    }, 120);
  }

  async _flushSleepBuffer() {
    if (!this._sleepBuf.length || !this.started) return;
    // 会话未就绪(刚发过 session.update)时不发:此刻 commit 会被服务端拒绝
    if (!this._sessionReady) {
      if (!this._flushRetry) {
        this._flushRetry = setTimeout(() => {
          this._flushRetry = null;
          this._flushSleepBuffer();
        }, 400);
      }
      return;
    }
    const chunks = this._sleepBuf;
    for (let i = this._sleepSent; i < chunks.length; i++) {
      if (chunks[i] && !(await this._send({ type: 'input_audio_buffer.append', audio: cloudAudio(chunks[i]) }))) {
        // 断线时保留尚未送出的语音,重连后从断点补送
        this._sleepSent = i;
        if (!this._flushRetry) {
          window.companion.diagNote?.({ ev: 'sleep_drop', len: chunks.length - i });
          this._flushRetry = setTimeout(() => {
            this._flushRetry = null;
            this._flushSleepBuffer();
          }, 800);
        }
        return;
      }
      this._sleepSent = i + 1;
    }
    if (await this._send({ type: 'input_audio_buffer.commit' })) {
      this._sleepBuf = [];
      this._sleepSent = 0;
      clearTimeout(this._flushRetry);
      this._flushRetry = null;
    } else if (!this._flushRetry) {
      this._flushRetry = setTimeout(() => {
        this._flushRetry = null;
        this._flushSleepBuffer();
      }, 800);
    }
  }

  _onMicChunk(pcm) {
    if (!pcm || !this.started) return;
    if (this.sleeping) {
      this._sleepPre.push(pcm);
      if (this._sleepPre.length > SLEEP_PREROLL_CHUNKS) this._sleepPre.shift();
      if (this._sleepRecording) {
        this._sleepBuf.push(pcm);
        if (this._sleepBuf.length > SLEEP_BUF_MAX) {
          const drop = this._sleepBuf.length - SLEEP_BUF_MAX;
          this._sleepBuf.splice(0, drop);
          this._sleepSent = Math.max(0, this._sleepSent - drop);
        }
      }
      return; // 睡眠期静音:零上传
    }
    this._send({ type: 'input_audio_buffer.append', audio: cloudAudio(pcm) });
  }

  // ================= 云端事件 =================

  _onCloudEvent(evt) {
    if (!evt || typeof evt.type !== 'string') return;
    switch (evt.type) {
      case 'session.updated':
        // 服务端已应用我们的会话配置(含 server_vad 开关):放行睡眠期缓冲的唤醒语音
        if (!this._sessionReady) {
          this._sessionReady = true;
          clearTimeout(this._sessionReadyFallback);
          this._sessionReadyFallback = null;
          this._flushSleepBuffer();
        }
        break;
      case 'input_audio_buffer.speech_started':
        this._onCloudSpeechStart();
        break;
      case 'conversation.item.input_audio_transcription.completed':
        this._onTranscript(evt.transcript, evt.item_id);
        break;
      case 'response.created':
        this._activeResponse = true;
        this._gotAudioDelta = false;
        this._respHadVoice = false;
        // StepFun 的 response.created 字段在事件顶层({id,status,output});兼容 OpenAI 风格 response.*
        this._curResp = { id: evt.id || evt.response?.id || '', createdAt: Date.now(), text: '' };
        if (this._lat && this._lat.respCreated === null) this._lat.respCreated = Date.now();
        break;
      case 'response.output_item.added':
      case 'conversation.item.created': {
        // 实测:模型"口播 + 工具调用"可在同一响应内出现;function_call item 到达时参数
        // 多为未生成(incomplete),须经 FunctionCallTracker 等流式参数就绪后才执行。
        const item = evt.item;
        if (item?.type === 'function_call') {
          const fc = this._callTracker.register(item);
          if (fc) this._enqueueFunctionCall(fc);
        }
        break;
      }
      case 'response.function_call_arguments.delta':
        this._callTracker.appendDelta(evt.call_id || evt.item_id, evt.delta);
        break;
      case 'response.function_call_arguments.done': {
        const fc = this._callTracker.finalize(evt.call_id || evt.item_id, typeof evt.arguments === 'string' ? evt.arguments : '');
        if (fc) this._enqueueFunctionCall(fc);
        break;
      }
      // 用户语音实时转写(与本地 asr.partial 同体验)
      case 'conversation.item.input_audio_transcription.delta':
        this._asrPartial = (this._asrPartial || '') + String(evt.delta || '');
        if (this._asrPartial) bus.emit('subtitle:asr', this._asrPartial);
        break;
      // 防丢首块:个别实现把首段音频放在 content_part.added.part.audio;
      // 已收到过 audio.delta 就不再并入(否则同一段音频会播两遍)
      case 'response.content_part.added': {
        const partAudio = evt.part?.audio;
        if (typeof partAudio === 'string' && partAudio && !this._gotAudioDelta) this._onAudioDelta(partAudio);
        break;
      }
      case 'response.audio.delta':
        this._onAudioDelta(evt.delta);
        break;
      case 'response.audio_transcript.delta':
        if (this._curResp && typeof evt.delta === 'string' && evt.delta) {
          this._respHadVoice = true;
          this._curResp.text += evt.delta;
          bus.emit('subtitle:partial', this._curResp.text);
        }
        break;
      case 'response.audio_transcript.done':
        this._onAssistantFinal(String(evt.transcript || this._curResp?.text || ''));
        break;
      case 'response.done': {
        // 兜底:个别实现的 function_call 参数只随 response.done.output 就绪(call_id 去重保证不重复执行)
        const doneOutput = Array.isArray(evt.output)
          ? evt.output
          : Array.isArray(evt.response?.output)
            ? evt.response.output
            : [];
        for (const item of doneOutput) {
          if (item?.type !== 'function_call') continue;
          const fc = typeof item.arguments === 'string' && item.arguments
            ? parseFunctionCall(item)
            : this._callTracker.finalize(item.call_id || item.id, typeof item.arguments === 'string' ? item.arguments : '');
          if (fc) this._enqueueFunctionCall(fc);
        }
        this._activeResponse = false;
        this._maybeCreateAfterTools();
        this._maybeEndTurn();
        break;
      }
      case 'response.cancelled':
        this._activeResponse = false;
        this._maybeEndTurn();
        break;
      case 'error':
        this._onCloudError(evt);
        break;
      default:
        break;
    }
  }

  /** 服务端 VAD 检测到用户开口(醒态) */
  _onCloudSpeechStart() {
    if (this.sleeping) return; // 睡眠期 server_vad 已关;收到即忽略
    this._asrPartial = '';
    this._ensureConnected(); // 开口瞬间若链路已被空闲踢线,立即补拉(音频分片重连成功前会被丢弃)
    if (this.player.playing || this._activeResponse) {
      // 抢话打断:停播 + 取消在途响应 + 丢弃未执行的工具调用(与本地 bargein 语义一致)
      this._cancelActiveResponse();
      this.player.stop();
      this._pendingCalls.length = 0;
      this._toolGeneration++;
      this._toolInFlight = false;
      this._callTracker.clear();
      this._responseAfterTools = false;
    }
    this._setState(AppState.LISTENING);
  }

  _onAudioDelta(b64) {
    if (!b64 || !this._activeResponse) return; // 打断后残留的增量直接丢弃
    this._gotAudioDelta = true;
    this._settleLat();
    this._reportPlayback(true);
    this.player.enqueue(b64);
  }

  _onAssistantFinal(text) {
    const t = text.trim();
    if (!t) return;
    bus.emit('subtitle:partial', t); // 定稿覆盖流式中间态
    bus.emit('chat:assistant-final', t);
    window.companion.addHistory('assistant', t).catch(() => {});
  }

  _onCloudError(evt) {
    // 兼容两种结构:OpenAI 风格 {error:{type,code,message}} 与 StepFun 文档的顶层 {code,message}
    const err = evt?.error || {};
    const msg = String(err.message || evt?.message || '未知错误').slice(0, 120);
    const code = String(err.code || evt?.code || '');
    console.warn('[cloud-realtime] 服务端错误:', err.type || code || '', msg);
    // cancel 竞态(响应已结束才收到 cancel)是良性错误,不弹提示
    if (/cancel/i.test(msg) || /cancel/i.test(String(err.type || '')) || /cancel/i.test(code)) return;
    // 本地确认语音的 response.create 偶与模型自动跟进的响应撞车("ongoing response already
    // exists"),导致确认语音丢失:等 600ms 让在途响应结束后补发一次(一次性,防循环)
    if (/ongoing response/i.test(msg)) {
      if (this._retryCreate == null && this.started) {
        this._retryCreate = setTimeout(() => {
          this._retryCreate = null;
          if (!this.started) return;
          this._activeResponse = false;
          this._send({ type: 'response.create' });
        }, 600);
      }
      return;
    }
    bus.emit('ui:toast', { kind: 'error', text: `云端语音:${msg}` });
  }

  // ================= 转写 -> 唤醒判定 / 指令派发 =================

  _onTranscript(rawText, itemId) {
    this._asrPartial = '';
    let txt = correctAsr(String(rawText || ''), { wakeWord: this.wakeWord, hotwords: this._hotwords() });
    const noise = !txt || isNoiseTranscript(txt);
    if (noise) {
      if (this.sleeping && itemId) this._deleteItem(itemId);
      bus.emit('subtitle:asr-done');
      return;
    }
    bus.emit('subtitle:asr', txt);
    bus.emit('subtitle:asr-done');

    if (this.sleeping) {
      // 睡眠期:这段音频只是唤醒判定材料,用完即删,不进对话上下文
      if (itemId) this._deleteItem(itemId);
      const j = judgeWake(txt, this.wakeWord, this._hotwords());
      // 只记「听到没/判中没」+句长(不进对话记忆);没判中时附转写前 24 字,
      // 便于看出云端把唤醒词听成了什么(调近音表用)
      window.companion.diagNote?.({
        ev: j.wake ? 'wake_ok' : 'wake_no',
        len: txt.length,
        ...(j.wake ? {} : { str: txt.slice(0, 24) }),
      });
      if (!j.wake) {
        bus.emit('ui:subtitle-flash', `😴 叫我「${this.wakeWord}」才会醒哦`);
        this._setState('sleeping');
        return;
      }
      this.wake();
      if (!j.rest) {
        // 只叫了一声唤醒词:醒来等下一句(与本地一致,不把唤醒词当问题)
        this._setState(AppState.LISTENING);
        return;
      }
      this._latStart();
      window.companion.addHistory('user', j.rest).catch(() => {});
      // 睡眠期 server_vad 关闭，原音频项也已删除。闲聊须由 main 显式发起，
      // 同时仍先经过危险指令拦截与本地意图处理。
      bus.emit('voice:user-final', { text: j.rest, needsAnswer: true });
      return;
    }

    // 醒态:转写上屏 + 写历史 + 派发(main.js 危险拦截/电源二次确认;其余由云端模型自动应答)
    this._lastVoiceTranscript = txt;
    this._lastVoiceTranscriptAt = Date.now();
    window.companion.addHistory('user', txt).catch(() => {});
    this._latStart();
    bus.emit('voice:user-final', txt);
  }

  _deleteItem(itemId) {
    if (!itemId) return;
    this._send({ type: 'conversation.item.delete', item_id: itemId });
  }

  // ================= 一轮对话 =================

  /** 打字输入(与语音同一云端大脑):文本项 + 触发应答 */
  answerUtterance(text) {
    const t = String(text || '').trim();
    if (!t) return;
    this._ensureConnected();
    // 防重复:server_vad 已对这段语音自动应答,voice:user-final 兜底又交进同句文本时跳过
    if (
      this._lastVoiceTranscriptAt &&
      Date.now() - this._lastVoiceTranscriptAt < VOICE_ECHO_WINDOW_MS &&
      t === this._lastVoiceTranscript
    ) {
      return;
    }
    this._cancelActiveResponse();
    this.player.stop();
    this._latStart();
    this._setState(AppState.THINKING);
    this._send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: t.slice(0, 2000) }] },
    });
    this._send({ type: 'response.create' });
  }

  /** 打字输入与语音同路(与本地管线同契约) */
  sendText(text) {
    this.answerUtterance(text);
    return true;
  }

  /**
   * 本地指令执行结果交给云端模型口头确认。
   * 必须 user 角色(system 会被阶跃 400 拒收);提示词让模型自然播报而非逐字朗读,
   * 结果同时进入对话上下文,后续「再大点」这类追问才能正确消解。
   */
  speak(text) {
    const t = String(text || '').replace(/[⛔🌙😴🎙🔇👀]/g, '').trim();
    if (!t) return;
    this._cancelActiveResponse();
    this.player.stop();
    this._setState(AppState.SPEAKING);
    this._send({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: `[系统执行结果] 刚才你代用户执行的本地操作已完成,结果:「${t.slice(0, 300)}」。请用一句简短的口语向用户播报确认,保持你的语气,不要提"系统"或"本地"字眼,不要复述本行格式。`,
          },
        ],
      },
    });
    this._send({ type: 'response.create' });
  }

  /** 掐断在途应答(响应生成 + 播放 + 工具队列) */
  interrupt(reason) {
    this._cancelActiveResponse();
    this.player.stop();
    this._pendingCalls.length = 0;
    this._toolGeneration++;
    this._toolInFlight = false;
    this._responseAfterTools = false;
    this._callTracker.clear();
    this._setState(this.awake ? AppState.LISTENING : 'sleeping');
    if (reason) console.info('[cloud-realtime] 打断:', reason);
  }

  _cancelActiveResponse() {
    if (this._activeResponse) this._send({ type: 'response.cancel' });
    this._activeResponse = false;
    this._curResp = null;
  }

  _maybeEndTurn() {
    if (this._activeResponse || this._toolInFlight || this._pendingCalls.length || this.player.playing) return;
    if (this.oneShot && this.wakeRequired && this.awake && !this.alwaysAwake) {
      this.sleep(false);
      return;
    }
    this._setState(this.awake ? AppState.LISTENING : 'sleeping');
    this._resetSleepTimer();
  }

  _reportPlayback(playing) {
    if (playing) this._setState(AppState.SPEAKING);
  }

  // ================= 工具调用(云端 function calling -> 本地 task-runner) =================

  _enqueueFunctionCall(fc) {
    if (!fc?.callId || this._handledCalls.has(fc.callId)) return;
    this._handledCalls.add(fc.callId);
    this._pendingCalls.push(fc);
    this._drainPendingCalls();
  }

  async _drainPendingCalls() {
    if (this._toolInFlight || !this._pendingCalls.length) return;
    const gen = this._gen;
    const toolGeneration = this._toolGeneration;
    this._toolInFlight = true;
    const current = () => gen === this._gen && toolGeneration === this._toolGeneration;
    try {
      while (this._pendingCalls.length && current()) {
        const fc = this._pendingCalls.shift();
        console.info('[cloud-realtime] 工具调用:', fc.name);
        const res = await window.companion
          .rtToolRun({ name: fc.name, args: fc.args })
          .catch((err) => ({ ok: false, spoken: `任务执行出错:${err?.message || err}` }));
        if (!current()) return;
        const spoken = String(res?.spoken || (res?.ok ? '办好了' : '没办成'));
        bus.emit('ui:subtitle-flash', spoken);
        window.companion.addHistory('assistant', spoken).catch(() => {});
        this._send({ type: 'conversation.item.create', item: {
          type: 'function_call_output', call_id: fc.callId,
          output: JSON.stringify({ ok: !!res?.ok, spoken }),
        } });
        if (!this._respHadVoice) this._responseAfterTools = true;
      }
    } finally {
      if (current()) {
        this._toolInFlight = false;
        // 已经口播的响应不再总结；未口播的响应也须等 response.done 和播放结束。
        if (this._respHadVoice) this._responseAfterTools = false;
        this._maybeCreateAfterTools();
        this._maybeEndTurn();
      }
    }
  }

  _maybeCreateAfterTools() {
    if (!this._responseAfterTools) return;
    if (this._respHadVoice) { this._responseAfterTools = false; return; }
    if (this._toolInFlight || this._pendingCalls.length || this._activeResponse || this.player.playing) return;
    this._responseAfterTools = false;
    this._activeResponse = true;
    this._send({ type: 'response.create' }).then((ok) => {
      if (!ok) this._activeResponse = false;
    });
  }

  // ================= 延迟埋点(与本地 [latency] 日志同口径) =================

  _latStart() {
    this._lat = { t0: Date.now(), respCreated: null, reported: false };
  }

  _settleLat() {
    const l = this._lat;
    if (!l || l.reported) return;
    l.reported = true;
    const now = Date.now();
    try {
      window.companion.reportLatency?.({
        kind: 'chat',
        asrMs: null,
        llmFirstMs: l.respCreated ? l.respCreated - l.t0 : null,
        ttsFirstMs: l.respCreated ? now - l.respCreated : null,
        totalMs: now - l.t0,
      });
    } catch {}
  }
}
