/**
 * LocalPipelineSession —— 本地语音管线 v2 的渲染层客户端(耳 + 嘴)。
 *
 * 架构(v2):
 *   Python backend 只做 **VAD/ASR + TTS 合成**,不碰声卡、不持对话状态、不调文字模型;
 *   麦克风采集与播放都在渲染层 —— 于是 Chromium 的 echoCancellation/noiseSuppression
 *   真正生效(v1 用 sounddevice 裸采集,外放场景全靠"丢弃 ASR 文本"兜底);
 *   大脑(文字模型 + 记忆 + 意图 + 唤醒门控)统一在 Electron 侧,与其他模式同源。
 *
 * 对外接口:
 *   start / stop / dispose / wake / sleep / sleeping / started / state
 *   interrupt / setMicGate / micOpen / addScreenContext / speak / answerUtterance
 *
 * 一轮对话:
 *   mic(16k) --binary ws--> ears --asr.final--> 唤醒门 --> bus('voice:user-final')
 *                                                        |
 *                            命中本地指令 -> task-runner 执行 -> session.speak(结果)
 *                            未命中     -> session.answerUtterance -> 主进程 chat:start
 *                                         --chat:delta--> 分句 --tts.say--> mouth
 *                                         --tts.audio--> PcmPlayer(可被 barge-in 打断)
 */
import { bus, AppState } from '../bus.js';
import { MicCapture, PcmPlayer } from './audio-io.js';
import { splitChunks, flushChunks, chunkOptsFor } from './sentence-chunker.js';
import { correctAsr, containsWakeFuzzy, isNoiseTranscript, leadingWakeRemainder } from '../sense/asr-correct.js';

const PROTOCOL = 2;

/**
 * 规范化"持续聆听秒数"。
 * - 0 表示常醒(永不自动入睡);
 * - 非法/负数回退缺省 300;
 * - 上限 86400(24h),防止误填天文数字。
 */
export function normalizeAwakeSeconds(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 300; // 缺省 5 分钟;交互后会自动续期,足够连着聊
  if (n <= 0) return 0;
  return Math.min(Math.floor(n), 86400);
}

export class LocalPipelineSession {
  constructor({ config }) {
    this.config = config;
    this.url = config.localPipeline?.wsUrl || 'ws://127.0.0.1:8797';
    // 可选鉴权口令:后端设了 LOCAL_PIPELINE_TOKEN 时才需要配 wsToken
    const wsToken = config.localPipeline?.wsToken;
    if (wsToken) {
      try {
        const u = new URL(this.url);
        u.searchParams.set('token', wsToken);
        this.url = u.toString();
      } catch {}
    }
    this.state = 'stopped';
    this.started = false;
    this._starting = false;
    this._gen = 0;          // 启动链路代际号(stop()/再 start() 都会推进,作废旧续体)
    this._micGeneration = 0;
    this.engines = {};

    this.mic = null;
    this.ws = null;
    this.player = new PcmPlayer({
      sampleRate: 16000,
      onAmplitude: (rms) => bus.emit('voice:level', rms),
    });

    // ---- 唤醒门控(渲染层自守;后端不再参与) ----
    this.wakeRequired = config.voice?.wakeRequired === true;
    this.wakeWord = config.voice?.wakeWord || config.persona?.name || '小硕';
    // awakeSeconds: 持续聆听秒数。**0 = 常醒,永不自动入睡**;缺省 300。
    this.awakeSeconds = normalizeAwakeSeconds(config.voice?.awakeSeconds);
    this.alwaysAwake = this.awakeSeconds === 0;
    // oneShot:唤醒后只处理一句话就回睡。**默认关** —— 实测太激进:每句都要重新唤醒,
    // 想连着说两句就来不及。它是"防旁人插话"的可选手段(配合更短的 awakeSeconds 用),
    // 不是默认姿势;用户显式选常醒(awakeSeconds=0)时以常醒为准。
    this.oneShot = config.voice?.oneShot === true;
    this.awake = !this.wakeRequired;
    this._sleepTimer = null;

    // ---- 嘴(逐句合成/播放) ----
    this._jobId = 0;
    this._openJobs = new Set();
    this._chunkOpts = chunkOptsFor(config.localPipeline?.tts?.engine);
    this._buf = '';
    this._chunksEmitted = 0; // 本轮已出声的段数:分句器据此判断"是否首段"
    this._pendingText = '';
    this._chatReqId = null;
    this._answering = false;

    // ---- 播放状态上报(后端据此做回声规避与打断判定) ----
    this._playbackTimer = null;
    this._playbackReported = false;

    this.screenNote = null;
    this._off = [];
    this._offChat = [];

    // ---- 后端(WS 8797)由主进程随应用自动拉起,启动瞬间可能还没监听 ----
    // 连接失败时退避重试,并在主进程推送 pipeline:status=ready 时立刻被唤醒重连。
    this._kickResolvers = [];
    this._reconnecting = false;
    this._lastBackendErrAt = 0; // 后端失败提示去重时间戳
    this._micRms = 0;           // 最近一次采集电平(诊断用)
    this._micPeak = 0;          // 自上次 ASR 结果以来的采集峰值(诊断用)
    try {
      const off = window.companion.on?.('pipeline:status', ({ status, info } = {}) => {
        if (status === 'ready') { this._kickConnect(); return; }
        // 后端明确失败(超时/重启超限):给出口,别让界面无声卡在"正在启动"
        if (status === 'error') this._onBackendError(info || {});
      });
      if (off) this._off.push(off);
    } catch {}

    // ---- 端到端延迟埋点(本地管线重构计划 P4 / 云模型选型的验证依据) ----
    // 一轮只记一次:t0=发起大脑请求,llmFirst=首个增量,firstSayAt=首句送 TTS,
    // 首个音频包到手时统一上报给主进程写 [latency] 日志。
    this._lat = null;
  }

  /** 开启新一轮埋点。asrMs 由后端随 asr.final 一起给出(定稿解码耗时)。 */
  _latStart(asrMs) {
    this._lat = {
      t0: Date.now(), // 用户这段话落地那一刻(用户视角的起点)
      llmStart: null, // 真正把请求交给云端大脑的时刻(闲聊轮才非空)
      asrMs: Number.isFinite(Number(asrMs)) ? Number(asrMs) : null,
      llmFirst: null,
      firstSayAt: null,
      reported: false,
    };
  }

  /**
   * 首音频到手 -> 结算本轮各段耗时,由主进程统一写 [latency] 日志。
   * 没有走文字模型的分支(本地指令/速记)llmFirst 为空,kind 标 intent —— 这类轮次
   * 的耗时结构跟闲聊完全不同,混在一组统计里会把平均值带偏。
   */
  _latSettle() {
    const l = this._lat;
    if (!l || l.reported) return;
    l.reported = true;
    const now = Date.now();
    const payload = {
      kind: l.llmFirst ? 'chat' : 'intent',
      asrMs: l.asrMs,
      // llm 段从"这一轮真正问出去了"起算,不把正则判定/AI 兜底的排队时间混进来
      llmFirstMs: l.llmFirst ? l.llmFirst - (l.llmStart || l.t0) : null,
      ttsFirstMs: l.firstSayAt ? now - l.firstSayAt : null,
      totalMs: now - l.t0,
    };
    try {
      window.companion.reportLatency?.(payload);
    } catch {}
  }

  get sleeping() {
    return this.wakeRequired && !this.awake;
  }

  // ================= 生命周期 =================

  start() {
    if (this.started || this._starting || this._reconnecting) return;
    this._starting = true;
    // 代际号而非布尔量:启动异步链路里若用户 stop() 后又立刻 start(),
    // 布尔会被新 start 重置,旧续体照样往下跑 -> 两个 MicCapture 同时往一个 ws 灌音频。
    const gen = ++this._gen;
    this.player.unlock(); // 由「🎙」点击手势解锁自动播放策略
    this._subChatEvents();

    (async () => {
      let ws;
      try {
        ws = await this._connectWithRetry(gen);
      } catch (err) {
        if (gen === this._gen && err?.message !== 'stale') {
          this._starting = false;
          // 自动拉起失败(找不到后端/启动异常)时才提示,文案改为引导检查后端组件
          this._fail(`本地语音引擎没启动起来:${err.message}`);
        }
        return;
      }
      let mic = null;
      let micErr = null;
      try {
        mic = await this._openMic();
      } catch (err) {
        micErr = err;
      }
      if (gen !== this._gen) {
        // 作废就回收自己建起来的资源,绝不碰新代际的 mic/ws
        try { mic?.stop(); } catch {}
        try { ws?.close(); } catch {}
        return;
      }
      this.mic = mic;
      if (micErr) {
        this._starting = false;
        this._fail(`麦克风不可用:${micErr.message}`);
        return;
      }
      this._starting = false;
      this.started = true;
      this._setState(this.awake ? AppState.LISTENING : 'sleeping');
      bus.emit('session:started');
      if (this.sleeping) {
        bus.emit('ui:subtitle-flash', `😴 睡眠模式:叫我「${this.wakeWord}」开始对话`);
      }
      this._resetSleepTimer();
    })();
  }

  /** 主进程文字模型流(全模式同源的那个大脑) */
  _subChatEvents() {
    this._offChat.forEach((off) => { try { off(); } catch {} });
    const mine = (p) => !this._chatReqId || p?.requestId === this._chatReqId;
    this._offChat = [
      window.companion.on('chat:delta', (p) => {
        if (!this._answering || !p?.text || !mine(p)) return;
        this._onChatDelta(p.text);
      }),
      window.companion.on('chat:done', (p) => {
        if (!this._answering && !this._chatReqId) return;
        if (!mine(p)) return;
        if (p?.aborted) {
          this._chatReqId = null;
          this._answering = false;
          this._maybeEndTurn();
          return;
        }
        this._onChatDone(p);
      }),
      window.companion.on('chat:error', (p) => {
        if (!this._answering && !this._chatReqId) return;
        if (!mine(p)) return;
        this._onChatError(p);
      }),
    ];
  }

  /** @param {number} gen 本次启动的代际号:旧 socket 不得再影响当前会话,也不得顶替新连接 */
  _connect(gen) {
    return new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(err);
        return;
      }
      const stale = () => gen !== this._gen;
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('连接超时'));
      }, 8000);
      ws.onopen = () => {
        clearTimeout(timer);
        if (stale()) {
          try { ws.close(); } catch {}
          reject(new Error('stale'));
          return;
        }
        ws.send(JSON.stringify({ type: 'config', data: this._engineConfig() }));
        ws.send(JSON.stringify({ type: 'start' }));
        resolve(ws);
      };
      ws.onmessage = (ev) => {
        if (stale()) return; // 作废后这条连接的消息一律不进会话状态
        try {
          this._onMsg(JSON.parse(ev.data));
        } catch (err) {
          console.error('[local-pipeline] 消息解析失败:', err);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败'));
      };
      ws.onclose = () => {
        clearTimeout(timer);
        // 尚未 open 就被关掉(常见于启动瞬间点了停止):让续体落地,别永久悬挂。
        // 已经 resolve 过则此调用是 no-op。
        reject(new Error('连接已关闭'));
        // 已在会话中却断开:多半是后端被自动重启/崩溃恢复,原地自动重连,不打断用户。
        if (!stale() && this.started) this._handleDrop(gen);
      };
    });
  }

  /**
   * 启动期连接:后端由主进程自动拉起,启动瞬间可能还没监听 8797。
   * 在 ~75s 窗口内按 0.4s 起指数退避重试,并可被主进程 pipeline:status=ready 立即唤醒;
   * 超过窗口仍连不上才抛错(start() 据此提示)。代际失效立即结束。
   */
  async _connectWithRetry(gen) {
    const DEADLINE = Date.now() + 75_000;
    let attempt = 0;
    let hinted = false;
    for (;;) {
      if (gen !== this._gen) throw new Error('stale');
      try {
        return await this._connect(gen);
      } catch (err) {
        if (gen !== this._gen) throw new Error('stale');
        if (err?.message === 'stale') throw err;
        if (Date.now() > DEADLINE) {
          throw new Error(`${err?.message || '连接失败'}(本地语音引擎长时间未就绪)`);
        }
        if (!hinted) {
          hinted = true;
          bus.emit('ui:subtitle-flash', '⏳ 正在启动本地语音引擎,请稍候…');
        }
        // 退避:0.4,0.8,1.5,3,3… 秒;期间收到 ready 推送则提前重试
        const base = Math.min(3000, 400 * 2 ** attempt);
        attempt += 1;
        await this._waitKick(gen, base);
      }
    }
  }

  /** 等待 delay 或主进程 pipeline:status=ready 唤醒,先到先走。 */
  _waitKick(gen, delay) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(watch);
        this._kickResolvers = this._kickResolvers.filter((r) => r !== finish);
        resolve();
      };
      const timer = setTimeout(finish, delay);
      this._kickResolvers.push(finish);
      // 代际变了别再等
      const watch = setInterval(() => {
        if (gen !== this._gen) { clearInterval(watch); finish(); }
      }, 200);
      timer.unref?.();
      watch.unref?.();
    });
  }

  _kickConnect() {
    const rs = this._kickResolvers.splice(0);
    rs.forEach((r) => { try { r(); } catch {} });
  }

  /** 运行中后端断开(自动重启/崩溃恢复):复用现有麦克风,只重建 WS,不打断用户。 */
  async _handleDrop(gen) {
    if (this._reconnecting) return;
    this._reconnecting = true;
    this.started = false;
    this.interrupt('backend disconnected');
    try { bus.emit('ui:subtitle-flash', '⏳ 语音引擎重连中…'); } catch {}
    const deadline = Date.now() + 60_000;
    let attempt = 0;
    while (Date.now() < deadline && gen === this._gen) {
      try {
        const ws = await this._connect(gen); // 成功时 this.ws 已更新,麦克风继续往里推
        if (gen !== this._gen) { try { ws.close(); } catch {} break; }
        this.started = true;
        this._reconnecting = false;
        this._setState(this.awake ? AppState.LISTENING : 'sleeping');
        try { bus.emit('ui:subtitle-flash', '✅ 语音引擎已重连'); } catch {}
        return;
      } catch (err) {
        if (err?.message === 'stale' || gen !== this._gen) return;
        await this._waitKick(gen, Math.min(3000, 500 * 2 ** attempt));
        attempt += 1;
      }
    }
    if (gen === this._gen) {
      this._starting = false;
      this._fail('语音引擎连接已断开且长时间无法恢复,请检查本地语音服务');
    }
  }

  /** 只送引擎参数:提示词与 API Key 不再经 WS(大脑在 Electron) */
  _engineConfig() {
    const lp = this.config.localPipeline || {};
    const v = this.config.voice || {};
    return {
      silence_ms: v.silenceMs ?? 600,
      bargein_ms: v.bargeInMs ?? 220,
      preroll_ms: v.prerollMs ?? 800,
      partial_ms: v.partialMs ?? 800,
      vad_threshold: v.vadThreshold ?? 0.5,
      tts: {
        engine: lp.tts?.engine || 'auto',
        model: lp.tts?.model || 'vits-zh-hf-fanchen-C',
        ref_audio: lp.tts?.refAudio || '',
        voice: lp.tts?.voice ?? 0,
        speed: lp.tts?.speed ?? 1.0,
        output_sr: lp.tts?.outputSr ?? 0,
        // RVC 变声(音色):有配置才下发,字段与 backend/app/config.py 的 tts.rvc 对齐
        ...(lp.tts?.rvc
          ? {
              rvc: {
                enabled: lp.tts.rvc.enabled === true,
                model: lp.tts.rvc.model || 'haoshengyin',
                api_url: lp.tts.rvc.apiUrl || 'http://127.0.0.1:5050',
                device: lp.tts.rvc.device || 'cpu:0',
                autostart: lp.tts.rvc.autostart !== false,
                f0up_key: lp.tts.rvc.f0upKey ?? 0,
                index_rate: lp.tts.rvc.indexRate ?? 0.5,
                protect: lp.tts.rvc.protect ?? 0.33,
              },
            }
          : {}),
      },
    };
  }

  /** 建并启动采集,返回实例(由调用方在代际校验通过后才挂到 this.mic,避免旧续体顶替新 mic) */
  async _openMic() {
    const mic = new MicCapture({
      onChunk: (b64) => this._sendAudio(b64), // MicCapture 内部已按 gateOpen 门控
      audioProc: this.config.voice?.audioProc || {},
      // 采集电平:仅用于诊断(判断"识别差"到底是音量过低/噪声过高,还是模型问题),不外发
      onLevel: (rms) => {
        this._micRms = rms;
        this._micPeak = Math.max(this._micPeak || 0, rms);
      },
    });
    mic.gateOpen = !(this.config.voice?.pushToTalkDefault === true);
    mic.onSpeechStart = () => {
      if (!this.sleeping) bus.emit('app:state', AppState.LISTENING);
    };
    await mic.start();
    return mic;
  }

  _sendAudio(b64) {
    if (this.ws?.readyState !== WebSocket.OPEN || !b64) return;
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    this.ws.send(bytes.buffer);
  }

  /**
   * 保存设置后调用:热应用新配置,不必重启应用。
   * - 更新 this.config、唤醒词、分句参数;
   * - 向已连接的 ws 热下发引擎参数(语速/RVC/静音阈值等),后端即时生效;
   * - 仅当"采集处理开关"变化时才重启麦克风(浏览器 getUserMedia 约束需重建)。
   * @returns {object} {restartNeeded:boolean, changedMicProc:boolean}
   */
  reloadConfig(newConfig) {
    const oldWakeRequired = this.wakeRequired;
    const oldProc = this.config.voice?.audioProc || {};
    const newProc = newConfig.voice?.audioProc || {};
    const changedMicProc =
      oldProc.echoCancellation !== newProc.echoCancellation ||
      oldProc.noiseSuppression !== newProc.noiseSuppression ||
      oldProc.autoGainControl !== newProc.autoGainControl;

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
    this._chunkOpts = chunkOptsFor(newConfig.localPipeline?.tts?.engine);

    // 引擎参数热下发(后端 server 处理语速/RVC/VAD 等)
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'config', data: this._engineConfig() }));
    }

    // 唤醒窗口时长/常醒热生效:当前正醒着就按新值重排定时器(不必重启)。
    this._resetSleepTimer();

    // 采集处理约束变化:需要重建麦克风才能真正生效
    if (changedMicProc && this.started) {
      this._restartMicSoon();
    }
    // 换引擎 / RVC 开关或模型变更:涉及后端重新加载引擎,仍建议重启
    return { changedMicProc };
  }

  /** 后台平滑重启麦克风(保持会话其余状态) */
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

  stop() {
    if (!this.started && !this._starting && !this._reconnecting && !this.mic && !this.ws) return;
    this._gen++;   // 作废在途的启动续体(见 start)
    this._micGeneration++;
    this.started = false;
    this._starting = false;
    this._reconnecting = false;
    this._kickConnect();
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    this._stopPlaybackWatch();
    this.mic?.stop();
    this.mic = null;
    this.player.stop();
    this._stopChat();
    this._stopMouth();
    try {
      this.ws?.close();
    } catch {}
    this.ws = null;
    this._playbackReported = false;
    this._setState('stopped');
    bus.emit('session:stopped');
  }

  dispose() {
    this.stop();
    this.player.dispose();
    this._offChat.forEach((off) => { try { off(); } catch {} });
    this._offChat = [];
    this._off.forEach((off) => {
      try { off(); } catch {}
    });
    this._off = [];
  }

  _fail(msg) {
    bus.emit('ui:toast', { kind: 'error', text: msg });
    this.stop();
  }

  /**
   * 主进程判定后端失败(超时 / 反复崩溃重启超限)时的出口提示。
   * 不再让界面静默停在"正在启动"——明确告知失败原因并指路设置面板的「重试连接」。
   * 同一原因 15s 内只提示一次,避免与启动重试路径重复刷屏。
   */
  _onBackendError(info = {}) {
    const now = Date.now();
    if (this._lastBackendErrAt && now - this._lastBackendErrAt < 15000) return;
    this._lastBackendErrAt = now;
    const reason = info.reason || '';
    const text =
      reason === 'too-many-restarts'
        ? '⚠️ 语音引擎反复崩溃,已停止自动重启。请到 ⚙️ 检查后端目录后点「重试连接」'
        : reason === 'ready-timeout'
          ? '⚠️ 语音引擎启动超时。首次加载模型较慢,可稍等或到 ⚙️ 点「重试连接」'
          : '⚠️ 语音引擎未就绪。请到 ⚙️ 检查后端状态并点「重试连接」';
    try { bus.emit('ui:subtitle-flash', text); } catch {}
    try { bus.emit('ui:toast', { kind: 'error', text }); } catch {}
  }

  _setState(s) {
    this.state = s;
    bus.emit('app:state', s);
  }

  // ================= 唤醒门控 =================

  wake() {
    if (!this.wakeRequired) return;
    const was = !this.awake;
    this.awake = true;
    this._resetSleepTimer();
    if (was) {
      bus.emit('ui:subtitle-flash', '🌙 已唤醒~我在听,请讲');
      this._setState(AppState.LISTENING);
    }
  }

  sleep(silent = false) {
    if (!this.wakeRequired) return;
    this.awake = false;
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    this.player.stop();
    this._setState('sleeping');
    if (!silent) bus.emit('ui:subtitle-flash', `😴 我先睡啦,叫我「${this.wakeWord}」再聊`);
  }

  _resetSleepTimer() {
    clearTimeout(this._sleepTimer);
    this._sleepTimer = null;
    // 常醒模式(awakeSeconds=0):不排睡眠定时器,唤醒后永久聆听。
    if (this.wakeRequired && this.awake && !this.alwaysAwake) {
      this._sleepTimer = setTimeout(() => this.sleep(), this.awakeSeconds * 1000);
    }
  }

  /** 立即入睡(面板"立即入睡"按钮 / 保密场景一键停听)。返回是否真的睡了。 */
  sleepNow() {
    if (!this.wakeRequired) return false;
    this.sleep(false);
    return true;
  }

  _containsWake(text) {
    return String(text || '').includes(this.wakeWord);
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

  /** 屏幕摘要在下一轮回答里作为上下文带上 */
  addScreenContext(text) {
    this.screenNote = { text: String(text || ''), ts: Date.now() };
  }

  // ================= 一轮对话 =================

  /** 诊断元数据上报:只发长度/电平/耗时,永不含文本内容(内容明文落盘会毁掉记忆加密的隐私初衷)。 */
  _diagNote(payload) {
    try { window.companion.diagNote?.(payload); } catch {}
  }

  /** 用户自定义热词(config.voice.hotwords):内置热词表在 sense/hotwords.js,这里只是用户的加法。 */
  _hotwords() {
    const hw = this.config?.voice?.hotwords;
    return Array.isArray(hw) ? hw : [];
  }

  _onUserFinal(m) {
    // ASR 后处理:纠正同音字/近音误识、唤醒词近音,降低后续唤醒/指令/理解歧义
    let txt = correctAsr(String(m.text || ''), { wakeWord: this.wakeWord, hotwords: this._hotwords() });
    // 诊断:本次语音的采集峰值电平 + 文本长度 + 解码耗时(用于区分"没听清"与"听错了")
    const peak = Number(this._micPeak || 0);
    this._micPeak = 0;
    const noise = !txt || isNoiseTranscript(txt);
    this._diagNote({ ev: 'asr', len: txt ? txt.length : 0, ms: Number(m.ms) || 0, peak: Number(peak.toFixed(4)), noise });
    if (noise) {
      // 静音/噪声幻觉(实测出现「。」「Yeah.」):丢弃,别拿去问大脑换来莫名其妙的对答
      bus.emit('subtitle:asr-done');
      return;
    }
    console.info(`[acoustic][asr.final] ${txt}`);
    bus.emit('subtitle:asr', txt);
    bus.emit('subtitle:asr-done');
    if (m.emotion) bus.emit('voice:emotion', m.emotion);

    // 用户接着开口 = 抢话:先掐断正在生成/播放的回答
    if (this._answering || this._openJobs.size || this.player.playing) {
      this.interrupt('user re-speaks');
    }

    if (this.sleeping) {
      if (containsWakeFuzzy(txt, this.wakeWord, this._hotwords())) {
        // 先剥掉句首的唤醒词(含近音:「小树」「小说」…)再看还剩什么
        const rest = leadingWakeRemainder(txt, this.wakeWord);
        this.wake();
        if (!rest) {
          // 只是叫了一声唤醒词 —— 醒来等下一句就好,千万别把唤醒词当问题丢给大脑:
          // 送去问会白回一句("我在呢"),而且这一轮会被算作"已处理",
          // 配合「说完一句就回睡」会立刻回睡,用户根本来不及说话(真机实测踩过)。
          this._setState(AppState.LISTENING);
          return;
        }
        // 「小硕,打开微信」这类唤醒 + 指令一口气说:只把后面的内容当指令
        txt = rest;
      } else {
        bus.emit('ui:subtitle-flash', `😴 叫我「${this.wakeWord}」才会醒哦`);
        this._setState('sleeping');
        return;
      }
    } else {
      this._resetSleepTimer();
    }

    window.companion.addHistory('user', txt).catch(() => {});
    // 先记下 ASR 定稿解码耗时,本轮真正的心跳的形状在这才开始铺开
    this._latStart(m.ms?.decode);
    // main.js:危险拒绝 / 正则秒响应 / AI 函数调用兜底;都没命中时回调 answerUtterance
    bus.emit('voice:user-final', txt);
  }

  /** 闲聊/问答:交给主进程的文字模型(记忆与历史由主进程单一组装) */
  async answerUtterance(text) {
    const t = String(text || '').trim();
    if (!t) return;
    if (this.ws?.readyState !== WebSocket.OPEN) {
      bus.emit('ui:toast', { kind: 'warn', text: '本地管线未连接,无法回答。' });
      return;
    }
    this._answering = true;
    this._buf = '';
    this._chunksEmitted = 0; // 本轮还没出过声:分句器据此选用"首段短、后续长"的门槛
    this._pendingText = '';
    this._setState(AppState.THINKING);
    // 埋点:此刻才真正把请求交给云端大脑(此前还要过正则/AI 兜底判定)
    if (!this._lat) this._latStart(null);
    this._lat.llmStart = Date.now();

    let context = '';
    if (this.screenNote?.text) {
      context = `（用户刚让你看了他的屏幕,内容摘要:${this.screenNote.text.slice(0, 400)}。若他接着问与屏幕有关的问题,请基于此回答。）`;
      this.screenNote = null;
    }
    try {
      const r = await window.companion.chatStart({ text: t, context });
      if (!r?.ok) {
        this._answering = false;
        this._maybeEndTurn();
        return;
      }
      this._chatReqId = r.requestId;
    } catch (err) {
      this._answering = false;
      bus.emit('ui:toast', { kind: 'error', text: `大脑调用失败:${err.message}` });
      this._maybeEndTurn();
    }
  }

  /** 打字输入与语音走同一条路(意图优先,再由 main.js 决定是否 answerUtterance) */
  sendText(text) {
    this.answerUtterance(text);
    return true;
  }

  /** 直接朗读一段文本(本地指令结果等),不经过文字模型 */
  speak(text) {
    const t = String(text || '').trim();
    if (!t) return;
    // 直接朗读路径(打字指令结果/速记/危险拒绝/看屏幕口播)接管本轮:
    // 1) 掐断在途闲聊回复,否则旧回复的 chat:done 会把废弃文本写进历史、残留半句还会被 flush 出声;
    // 2) 停嘴,否则已排队的旧音频要先播完才轮得到这句(语音路径 main.js 已先 interrupt(),重复调用无副作用)。
    this._stopChat();
    this._stopMouth();
    // 分段也走同一套分句器(词边界保护 / 首段短后续长)。
    // 否则整段直送后端,会被后端那套"不知道词边界"的朴素切分再切一次 —— 两套规则不一致。
    const { chunks, rest } = splitChunks(t, this._chunkOpts);
    for (const p of [...chunks, ...flushChunks(rest)]) this._say(p);
  }

  _onChatDelta(piece) {
    if (this._lat && this._lat.llmFirst === null) this._lat.llmFirst = Date.now(); // 云端大脑首包
    this._pendingText += piece;
    bus.emit('subtitle:partial', this._pendingText);
    this._buf += piece;
    // first 必须由调用方标注:splitChunks 是无状态的,自己记不住"本轮是否已出过声"
    const { chunks, rest } = splitChunks(this._buf, { ...this._chunkOpts, first: this._chunksEmitted === 0 });
    this._buf = rest;
    if (chunks.length) this._chunksEmitted += chunks.length;
    for (const c of chunks) this._say(c);
    if (chunks.length) this._setState(AppState.SPEAKING);
  }

  _onChatDone(m) {
    const full = String(m?.content ?? this._pendingText).trim();
    if (full) console.info(`[acoustic][reply.final] ${full}`);
    if (this._buf) {
      for (const c of flushChunks(this._buf)) this._say(c);
      this._buf = '';
    }
    this._chatReqId = null;
    this._answering = false;
    if (full) {
      bus.emit('chat:assistant-final', full);
      window.companion.addHistory('assistant', full).catch(() => {});
    }
    this._pendingText = '';
    this._maybeEndTurn();
  }

  _onChatError(m) {
    this._chatReqId = null;
    this._answering = false;
    this._buf = '';
    if (m?.message) bus.emit('ui:toast', { kind: 'error', text: `本地管线大脑:${m.message}` });
    this._maybeEndTurn();
  }

  // ================= 嘴 =================

  _say(text) {
    if (!text || this.ws?.readyState !== WebSocket.OPEN) return;
    if (this._lat && this._lat.firstSayAt === null) this._lat.firstSayAt = Date.now(); // 本轮首句送合成
    const id = ++this._jobId;
    this._openJobs.add(id);
    this.ws.send(JSON.stringify({ type: 'tts.say', id, text }));
    this._watchPlayback();
  }

  /** 掐断在途回答(文字模型侧) */
  _stopChat() {
    if (this._chatReqId) window.companion.chatAbort(this._chatReqId);
    this._chatReqId = null;
    this._answering = false;
    this._buf = '';
    this._pendingText = '';
  }

  /** 停嘴(播放 + 后端合成侧);保留用户正在说的这一段,不发 reset_vad */
  _stopMouth() {
    this._openJobs.clear();
    this.player.stop();
    this._stopPlaybackWatch();
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'tts.cancel' }));
    this._reportPlayback(false);
  }

  /** 打断:掐断生成 + 停止合成 + 清空播放 */
  interrupt(reason) {
    this._stopChat();
    this._stopMouth();
    this._setState(this.awake ? AppState.LISTENING : 'sleeping');
    if (reason) console.info('[local-pipeline] 打断:', reason);
  }

  _maybeEndTurn() {
    if (this._answering || this._openJobs.size || this.player.playing) return;
    this._reportPlayback(false);
    this._stopPlaybackWatch();
    // 单句模式:这一轮答完就回睡。唤醒门控本来就挡住未唤醒时的输入,
    // 所以窗口越短,旁人说话被当成指令的机会越小(实测的干扰就是靠这条治的)。
    if (this.oneShot && this.wakeRequired && this.awake && !this.alwaysAwake) {
      this.sleep(false);
      return;
    }
    this._setState(this.awake ? AppState.LISTENING : 'sleeping');
    this._resetSleepTimer();
  }

  // ================= 播放状态回报 =================

  _watchPlayback() {
    if (this._playbackTimer) return;
    this._playbackTimer = setInterval(() => {
      this._reportPlayback(this.player.playing);
      if (!this.player.playing) this._maybeEndTurn();
    }, 120);
  }

  _stopPlaybackWatch() {
    clearInterval(this._playbackTimer);
    this._playbackTimer = null;
  }

  _reportPlayback(playing) {
    const p = !!playing;
    if (p === this._playbackReported) return;
    this._playbackReported = p;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'playback', playing: p }));
    }
    if (p) this._setState(AppState.SPEAKING);
  }

  // ================= WS 消息 =================

  _onMsg(m) {
    switch (m.type) {
      case 'hello':
        if (m.protocol !== PROTOCOL) {
          this._fail(
            `本地管线协议不匹配(服务端 v${m.protocol},此版本需 v${PROTOCOL}):请到 ⚙️ 检查后端组件版本。`,
          );
          return;
        }
        this.engines = m.engines || {};
        if (this.engines.tts) this._chunkOpts = chunkOptsFor(this.engines.tts);
        console.info('[local-pipeline] 引擎:', this.engines);
        break;
      case 'ready':
        this.engines = { ...this.engines, ...(m.engines || {}) };
        if (this.engines.tts) this._chunkOpts = chunkOptsFor(this.engines.tts);
        bus.emit('ui:toast', {
          kind: 'ok',
          text: `本地语音就绪:ASR ${this.engines.asr || '—'} / TTS ${this.engines.tts || '—'}`,
        });
        break;
      case 'speech':
        if (m.speaking && !this.sleeping) this._setState(AppState.LISTENING);
        break;
      case 'bargein':
        this.interrupt('barge-in');
        break;
      case 'asr.partial':
        bus.emit('subtitle:asr', String(m.text || ''));
        break;
      case 'asr.final':
        this._onUserFinal(m);
        break;
      case 'tts.begin':
        if (m.sr && this.player.sampleRate !== m.sr) this.player.sampleRate = m.sr;
        break;
      case 'tts.audio':
        // 打断后 _openJobs 已清空:在途的旧音频直接丢弃,不再出声
        if (!this._openJobs.has(m.id)) break;
        this._reportPlayback(true);
        this._latSettle(); // 出声了:本轮延迟结算完毕
        this.player.enqueue(m.b64);
        break;
      case 'tts.end':
        this._openJobs.delete(m.id);
        this._maybeEndTurn();
        break;
      case 'info':
      case 'progress':
        bus.emit('ui:subtitle-flash', m.data || m.desc || '');
        break;
      case 'error':
        bus.emit('ui:toast', { kind: 'error', text: `本地管线:${m.data || ''}` });
        break;
      default:
        break;
    }
  }
}
