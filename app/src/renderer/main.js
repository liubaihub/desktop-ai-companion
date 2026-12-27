/**
 * 渲染层入口:装配「悬浮球 + 大脑 + 语音」。
 *
 * 模式一览(resolvedMode 由主进程按密钥/配置解析):
 *   local   本地语音管线(Python:SenseVoice ASR + TTS)
 *   cloud   云端实时语音(阶跃星辰 StepFun Realtime,语音到语音 + function calling)
 *   demo    零密钥演示(本机脚本回复)
 *
 * 指令链路(本地模式):正则(parseIntent)秒响应 -> 未命中且像指令 -> LLM 函数调用兜底
 *          -> 命中即由主进程 task-runner 本地执行,字幕反馈结果。
 *          云端模式:确定性系统指令同样走本地正则秒执行(实测云端模型经常口头应付不调工具),
 *          云端 function_call 保留为兜底,两路结果由主进程意图去重(4s)防双执行。
 */
import { bus } from './bus.js';
import { Orb } from './ui/orb.js';
import { LocalPipelineSession, normalizeAwakeSeconds } from './voice/local-pipeline.js';
import { CloudRealtimeSession } from './voice/cloud-realtime.js';
import { lookAtScreen } from './sense/screen.js';
import { parseIntent, looksLikeCommand, dangerousIntent, powerIntent, readConfirm } from './sense/intents.js';

/**
 * 云端模式下允许本地正则直执的意图白名单。
 * 刻意排除 trash(删除文件):云端转写质量波动,误听误删代价不可逆;删除仍只在本地模式开放。
 */
const CLOUD_LOCAL_TYPES = new Set([
  'open',
  'volume_up', 'volume_down', 'volume_mute', 'volume_unmute', 'volume_set', 'volume_query',
  'brightness_up', 'brightness_down', 'brightness_set', 'brightness_query',
  'screenshot', 'lock',
  'minimize_all', 'close_window', 'switch_window',
  'media_playpause', 'media_next', 'media_prev',
  'search_web', 'time', 'weather',
  'reminder', 'reminder_list', 'reminder_cancel',
  'look_screen',
]);

/** 无任何云端凭据时的本机演示回复 */
async function demoReply(text) {
  const canned = [
    '演示模式:点 ⚙️ 填入密钥,我就能真正开口说话、听懂指令啦。',
    '语音指令示例:"打开微信""音量小点""截个屏""下一首""今天天气怎么样"。',
    '也可以试试"搜一下今天新闻""帮我记一下明天开会"。',
  ];
  await new Promise((r) => setTimeout(r, 400));
  return canned[text.length % canned.length];
}

async function boot() {
  let { config, resolvedMode: bootMode, secretState } = await window.companion.getConfig();
  let mode = bootMode; // 设置面板切换模式后会重赋值(会话随之重建)

  const orb = new Orb();
  orb.showAsrSubtitle = config.ui?.showAsrSubtitle === true; // 监听时是否显示用户转写字幕(默认关)
  orb.applyUiConfig(config).catch(() => {}); // 桌宠形态(异步挂载,失败自动回落悬浮球)

  // —— 面板模式徽标 + 连接状态点(云端随 rt 状态,本地随会话启停) ——
  orb.setModeBadge(mode);
  window.companion.on('rt:status', (p) => {
    if (mode === 'cloud') orb.setBadgeLink(p?.status === 'connected');
  });
  bus.on('session:started', () => {
    if (mode === 'local') orb.setBadgeLink(true);
  });
  bus.on('session:stopped', () => {
    if (mode === 'local') orb.setBadgeLink(false);
  });
  // 托盘「打开设置面板」:展开面板并直开设置页
  window.companion.on('ui:open-settings', () => {
    orb.expand();
    orb.openSettings?.();
  });

  // 主进程推送的通知(如定时提醒到期)→ 面板 toast(收起时自动走字幕气泡)
  window.companion.on('app:notice', ({ kind, text }) => bus.emit('ui:toast', { kind: kind || 'ok', text: text || '' }));

  let session = null;

  bus.emit('app:state', 'idle');
  console.info(`[companion] mode=${mode}`);

  /**
   * 角色配对(写入侧):凡是用户看得见回执的分支都要补一条 assistant,
   * 否则 history 里会留下连续的 user,模型看到的是"几个人在轮流说话"。
   * 写进去的必须是纯文本(不带 emoji 前缀),因为它会被回灌进 prompt。
   */
  function addAssistant(text) {
    const t = String(text || '').trim();
    if (t) window.companion.addHistory('assistant', t).catch(() => {});
  }

  // ---------- 唤醒门(文字通道) ----------
  let wakeRequired = config.voice?.wakeRequired === true;
  let wakeWord = config.voice?.wakeWord || config.persona?.name || '小硕';
  let textAwake = !wakeRequired;
  let textSleepTimer = null;
  function textResetSleep() {
    clearTimeout(textSleepTimer);
    const awakeSeconds = normalizeAwakeSeconds(config.voice?.awakeSeconds);
    if (wakeRequired && textAwake && awakeSeconds !== 0) {
      textSleepTimer = setTimeout(() => {
        textAwake = false;
        bus.emit('ui:subtitle-flash', `😴 我先睡啦,叫我「${wakeWord}」再聊`);
      }, awakeSeconds * 1000);
    }
  }

  // ---------- 指令执行 ----------
  async function executeIntent(intent) {
    // 看屏幕:纯渲染层动作(截图 + 视觉模型),不经 task-runner
    if (intent?.type === 'look_screen') {
      await lookAtScreen({});
      addAssistant('我看了一下你的屏幕。');
      return { ok: true };
    }
    bus.emit('app:state', 'thinking');
    const res = await window.companion.runTask(intent).catch((err) => ({
      ok: false,
      spoken: `任务执行出错:${err.message}`,
    }));
    if (res?.needConfirm && res.token) {
      beginPending({ kind: 'trash', token: res.token, spoken: res.spoken });
      return res;
    }
    bus.emit('ui:subtitle-flash', res.spoken || (res.ok ? '办好了~' : '没办成…'));
    bus.emit('app:state', 'idle');
    // 文字通道触发的指令,结果要念出来(语音通道云端模式由模型播报 function_call 结果)
    if (session?.started && res?.spoken && session?.speak) session.speak(res.spoken);
    // 执行结果回写为 assistant:下一句"再大声点""关掉它"才消解得开
    addAssistant(res?.spoken);
    return res;
  }

  // ---------- 二次确认:关机/重启,以及删除文件 ----------
  // 第一次只询问、绝不执行。12 秒内没确认自动作废,避免日后随口一句"好的"误触。
  const ACTION_CONFIRM_MS = 12000;
  let pendingAction = null; // { kind:'shutdown'|'restart'|'trash', token?, timer }

  function sayLine(text) {
    bus.emit('ui:subtitle-flash', text);
    if (session?.started && session?.speak) session.speak(text.replace(/[⛔🌙😴🎙🔇👀⚠️]/g, '').trim());
  }

  function clearPendingAction(silent) {
    if (pendingAction?.timer) clearTimeout(pendingAction.timer);
    const had = !!pendingAction;
    pendingAction = null;
    if (had && !silent) sayLine('已取消这次操作。');
  }

  function beginPending({ kind, token, spoken }) {
    if (pendingAction?.timer) clearTimeout(pendingAction.timer);
    sayLine(spoken);
    addAssistant(spoken);
    pendingAction = {
      kind,
      token,
      timer: setTimeout(() => {
        if (pendingAction) {
          pendingAction = null;
          sayLine('确认超时,我就当你不想操作啦。');
        }
      }, ACTION_CONFIRM_MS),
    };
  }

  /**
   * 处理待确认操作和电源语句。
   * @returns 'handled'=已消费这句 | null=无关,继续正常流程
   */
  function handlePower(rawText) {
    const text = String(rawText || '').replaceAll(wakeWord, '').trim();

    if (pendingAction) {
      const ans = readConfirm(text);
      const pending = pendingAction;
      if (ans === 'yes') {
        if (pending.timer) clearTimeout(pending.timer);
        pendingAction = null;
        if (pending.kind === 'trash') {
          executeIntent({ type: 'trash_confirm', token: pending.token });
        } else {
          const verb = pending.kind === 'shutdown' ? '关机' : '重启';
          addAssistant(`好的,我这就安排${verb}。`);
          executeIntent({ type: pending.kind === 'shutdown' ? 'power_shutdown' : 'power_restart', value: 30 });
        }
        return 'handled';
      }
      if (ans === 'no') {
        clearPendingAction(false);
        addAssistant('好的,先不操作。');
        return 'handled';
      }
      if (pending.timer) clearTimeout(pending.timer);
      pendingAction = null;
      return null;
    }

    const power = powerIntent(text);
    if (!power) return null;

    if (power === 'cancel') {
      executeIntent({ type: 'power_cancel' });
      return 'handled';
    }

    const verb = power === 'shutdown' ? '关机' : '重启';
    beginPending({
      kind: power,
      spoken: `⚠️ 确定要${verb}吗?说「确认${verb}」我就安排,说「取消」或不理我就当没这回事。`,
    });
    return 'handled';
  }

  /** AI 兜底:正则没听懂、但话听起来像指令时,交给 LLM 函数调用理解(端点由主进程挑) */
  async function tryAiIntent(text) {
    if (!looksLikeCommand(text)) return null;
    const intent = await window.companion.resolveIntent(text).catch(() => null);
    return intent || null;
  }

  // ---------- 用户文本统一入口 ----------
  /** 速记:写入长期记忆(文字与语音路径共用) */
  async function handleQuickNote(body) {
    const ok = await window.companion.addFact(body).catch(() => false);
    bus.emit('ui:subtitle-flash', ok ? `🧠 已记住:${body}` : '这条我已经记过了~');
    // 文字通道:字幕里的 emoji 不该被念出来,单独给一句干净口播
    if (session?.started && session?.speak) session.speak(ok ? '好的,我记住啦。' : '这条我早就记住啦。');
    addAssistant(ok ? `好的,我记住了:${body}。` : '这条我早就记住啦。');
  }

  async function handleUserQuery(text) {
    text = String(text || '').trim();
    if (!text) return;

    // 唤醒门:睡眠中必须被称呼
    if (wakeRequired) {
      if (!textAwake) {
        if (text.includes(wakeWord)) {
          textAwake = true;
          textResetSleep();
          bus.emit('ui:subtitle-flash', '🌙 已唤醒~');
        } else {
          bus.emit('app:state', 'sleeping');
          bus.emit('ui:subtitle-flash', `😴 叫我「${wakeWord}」才会醒哦`);
          return;
        }
      } else {
        textResetSleep();
      }
    }

    window.companion.addHistory('user', text).catch(() => {});

    // 危险操作显式拒绝(关机/重启/格式化/清空等),绝不滑进闲聊
    const danger = dangerousIntent(text);
    if (danger) {
      bus.emit('app:state', 'idle');
      bus.emit('ui:subtitle-flash', `⛔ 涉及「${danger.word}」的操作我可不会做,安全第一～`);
      if (session?.started && session?.speak) session.speak('这类操作我可不会做,安全第一。');
      addAssistant(`这类操作我可不会做,安全第一(涉及${danger.word})。`);
      return;
    }

    // 电源操作:关机/重启二次确认(在普通指令与闲聊之前优先解释)
    if (handlePower(text) === 'handled') return;

    // 本地任务意图(优先于大脑,零 API 依赖)
    const intent = parseIntent(text.replace(wakeWord, ''));
    if (intent) {
      await executeIntent(intent);
      return;
    }

    // "记一下"本地速记
    const note = text.match(/^记一下[:：,，]?\s*(.+)$/);
    if (note) {
      await handleQuickNote(note[1]);
      return;
    }

    // AI 指令兜底
    const aiIntent = await tryAiIntent(text);
    if (aiIntent) {
      await executeIntent(aiIntent);
      return;
    }

    if (mode === 'demo') {
      bus.emit('app:state', 'thinking');
      const reply = await demoReply(text);
      bus.emit('ui:subtitle-flash', reply);
      bus.emit('app:state', 'idle');
      addAssistant(reply);
      return;
    }

    if (mode === 'local' && session) {
      // 文字模型在主进程,不依赖 Python。引擎没起来时仍可打字聊天。
      session.answerUtterance(text);
      return;
    }

    if (mode === 'cloud') {
      if (session?.started) {
        session.answerUtterance(text);
        return;
      }
      bus.emit('ui:toast', {
        kind: 'warn',
        text: '云端语音还没连上,请到 ⚙️ 检查阶跃 API Key 与网络。',
      });
      return;
    }
  }

  // ---------- 语音落定 -> 指令(本地 ASR / 云端转写提供文本) ----------
  bus.on('voice:user-final', async (txt) => {
    const needsAnswer = txt?.needsAnswer === true;
    const t = String(typeof txt === 'object' ? txt?.text || '' : txt || '').trim();
    if (!t) return;
    const danger = dangerousIntent(t);
    if (danger) {
      session?.interrupt?.('danger command');
      bus.emit('app:state', 'idle');
      bus.emit('ui:subtitle-flash', `⛔ 涉及「${danger.word}」的操作我可不会做,安全第一～`);
      if (session?.started && session?.speak) session.speak('这类操作我可不会做,安全第一。');
      addAssistant(`这类操作我可不会做,安全第一(涉及${danger.word})。`);
      return;
    }
    if (mode === 'cloud') {
      // 云端实时模式分两层:
      // 1) 确定性系统指令(音量/亮度/打开/搜索/提醒等)走本地正则秒执行——不再依赖云端模型
      //    发起 function_call(实测正式会话里模型常口头应付不调工具,指令全部落空);
      //    执行前掐断模型对这段音频的自动应答,结果由 session.speak() 播报。
      //    删除类(trash)不放开:云端转写质量波动,误听误删代价高。
      // 2) 其余交给云端模型自动应答(server_vad 已触发,不显式 answerUtterance 以免重复);
      //    云端 function_call 仍保留为兜底,与本地通路由主进程 4s 意图去重防双执行。
      if (powerIntent(t) || (pendingAction && readConfirm(String(t).replaceAll(wakeWord, '').trim()))) {
        session?.interrupt?.('voice power');
      }
      if (handlePower(t) === 'handled') return;
      const intent = parseIntent(t);
      if (intent && CLOUD_LOCAL_TYPES.has(intent.type)) {
        session?.interrupt?.('voice command');
        await executeIntent(intent);
        return;
      }
      // LLM 指令兜底:正则没接住但话像指令(如「找个B站的网址」「打开腾讯网」)→
      // 走智谱函数调用解析(与本地模式同一套 intent:resolve 链),命中可本地执行的
      // 意图就掐断模型闲聊、执行、语音确认;否则维持云端模型自动应答。
      if (looksLikeCommand(t)) {
        const aiIntent = await tryAiIntent(t);
        if (aiIntent && CLOUD_LOCAL_TYPES.has(aiIntent.type)) {
          session?.interrupt?.('voice command');
          await executeIntent(aiIntent);
          return;
        }
      }
      if (needsAnswer) session?.answerUtterance?.(t);
      return;
    }
    // 语音速记(与文字路径同能力):先掐断模型抢话再写记忆
    const note = t.match(/^记一下[:：,，]?\s*(.+)$/);
    if (note) {
      session?.interrupt?.('voice note');
      await handleQuickNote(note[1]);
      return;
    }
    // 电源操作:关机/重启二次确认(与文字路径同一状态机);先掐断模型抢话,再由状态机播报
    if (powerIntent(t) || (pendingAction && readConfirm(String(t).replaceAll(wakeWord, '').trim()))) {
      session?.interrupt?.('voice power');
    }
    if (handlePower(t) === 'handled') return;
    const intent = parseIntent(t);
    if (!intent) {
      // AI 兜底(异步,不打断当前对话;命中即执行并掐断模型应答)
      const aiIntent = await tryAiIntent(t);
      if (!aiIntent) {
        // 不是指令 -> 交给大脑。实时模式由云端模型自己应答;本地管线大脑在本地,需显式发问。
        session?.answerUtterance?.(t);
        return;
      }
      session?.interrupt?.('voice command');
      await executeIntent(aiIntent);
      return;
    }
    // 正则秒响应:先掐断实时模型即将出口的应答,避免抢话
    session?.interrupt?.('voice command');
    await executeIntent(intent);
  });

  // ---------- 会话装配(本地/云端同接口,按运行模式二选一) ----------
  function createSession(cfg, resolvedMode) {
    if (resolvedMode === 'cloud') return new CloudRealtimeSession({ config: cfg });
    if (resolvedMode === 'local') return new LocalPipelineSession({ config: cfg });
    return null;
  }
  session = createSession(config, mode);
  // 屏幕摘要:会话负责把它念出来(本地没有云端大脑会主动接话)
  bus.on('screen:note', (t) => {
    session?.addScreenContext?.(t);
    if (session?.started) session.speak(`我看了一下,${t}`);
  });

  // ---------- 悬浮球接线 ----------
  // 面板不再有「开始/看屏幕」按钮:会话随程序启动自动开始,看屏幕改为语音触发。
  orb.onMuteButton(() => {
    if (!session) {
      bus.emit('ui:toast', { kind: 'warn', text: '演示模式:去 ⚙️ 填一个文字模型 Key 才有语音链路。' });
      return;
    }
    if (!session.started) {
      // 没连上(比如后端没启动)——点麦克风即重试一次
      session.start();
      return;
    }
    // 门控统一走 session.setMicGate(mic.gateOpen 唯一真相;不传参=翻转)
    const open = session.setMicGate();
    orb.setMicMutedUI(!open);
    bus.emit('ui:subtitle-flash', open ? '🎙 麦克风已打开' : '🔇 麦克风已关闭');
  });

  orb.onTextSubmit((t) => handleUserQuery(t));

  // 设置保存后:热应用配置。模式切换(本地/云端/演示)会重建会话,故回调必须无条件注册
  // (演示模式启动时 session 为 null,不注册就永远切不出来);本地模式的"换引擎/RVC 变更"
  // 仍提示重启,其余参数即时生效。
  orb.onSavedConfig(async (newConfig) => {
    const nextWakeRequired = newConfig.voice?.wakeRequired === true;
    const nextWakeWord = newConfig.voice?.wakeWord || newConfig.persona?.name || '小硕';
    if (nextWakeRequired !== wakeRequired || nextWakeWord !== wakeWord) textAwake = !nextWakeRequired;
    config = newConfig;
    wakeRequired = nextWakeRequired;
    wakeWord = nextWakeWord;
    textResetSleep();
    // 字幕开关等 UI 即时项:无论是否切模式都要热应用
    orb.showAsrSubtitle = newConfig.ui?.showAsrSubtitle === true;
    // 桌宠(开关/换肤/大小)热应用
    await orb.applyUiConfig(newConfig).catch(() => {});
    // 模式切换:拆旧会话,按新模式重建并启动(cfg:get 的 resolvedMode 由主进程按真实密钥解析)
    const { resolvedMode: nextMode } = await window.companion.getConfig();
    if (nextMode !== mode) {
      const fromMode = mode;
      session?.dispose?.();
      orb.setModeBadge(nextMode);
      orb.setBadgeLink(false);
      mode = nextMode;
      session = createSession(newConfig, mode);
      if (mode === 'local') {
        // 云端模式下 Python 不会随应用启动,切回本地时按需拉起(会话内自带 75s 重试窗口)
        window.companion.pipelineEnsure?.().catch(() => {});
      }
      session?.start();
      bus.emit(
        'ui:subtitle-flash',
        mode === 'cloud'
          ? '✅ 已切换到云端实时语音(阶跃)'
          : mode === 'local'
            ? '✅ 已切换到本地语音管线'
            : '已切换到演示模式',
      );
      console.info(`[companion] mode ${fromMode} -> ${mode}`);
      return false;
    }
    if (!session) return false;
    const oldCfg = session.config;
    const oldTts = oldCfg.localPipeline?.tts || {};
    const oldRvc = oldTts.rvc || {};
    const engineChanged = (oldTts.engine || 'auto') !== (newConfig.localPipeline?.tts?.engine || 'auto');
    const vitsModelChanged = (oldTts.model || 'vits-zh-hf-fanchen-C') !== (newConfig.localPipeline?.tts?.model || 'vits-zh-hf-fanchen-C');
    const rvcToggleChanged = !!oldRvc.enabled !== !!newConfig.localPipeline?.tts?.rvc?.enabled;
    const rvcModelChanged = (oldRvc.model || '') !== (newConfig.localPipeline?.tts?.rvc?.model || '');
    const rvcDeviceChanged = (oldRvc.device || '') !== (newConfig.localPipeline?.tts?.rvc?.device || '');
    const rl = session.reloadConfig(newConfig) || {};
    if (mode === 'cloud' && rl.restartNeeded) {
      // 模型/音色变更需要新会话(voice 在旧会话首次出声后已锁定):直接热重建,无需重启应用
      session.dispose();
      session = createSession(newConfig, mode);
      session.start();
      return false;
    }
    return engineChanged || vitsModelChanged || rvcToggleChanged || rvcModelChanged || rvcDeviceChanged || !!rl.restartNeeded;
  });

  // 立即入睡:停止聆听,需重新喊唤醒词
  orb.onSleepNow(() => {
    session?.sleepNow?.();
  });

  // 开机即自动开始:连后端 + 开麦 + 进入睡眠等唤醒词,全程无需点击授权
  if (session) {
    session.start();
  }

  window.companion.on('app:resume', () => {
    if (!session) return;
    session._restartMicSoon?.();
    if (mode === 'cloud') window.companion.rtConnect?.().catch(() => {});
    if (mode === 'local' && !session.started) session.start();
  });

  // 单击球:睡眠中先唤醒,否则开合面板
  orb.onOrbClick(() => {
    if (session?.started && session.sleeping) {
      session.wake();
      return;
    }
    orb.togglePanel();
  });

  if (mode === 'demo') {
    bus.emit('ui:toast', { kind: 'ok', text: '演示模式:点 ⚙️ 填入密钥即可解锁语音对话与指令。' });
  }
  // 选了云端但缺 Key:主进程已回落,这里指路补 Key,避免"以为在云端实际在本地"的错觉
  if (config.mode === 'cloud' && mode !== 'cloud') {
    bus.emit('ui:toast', { kind: 'warn', text: '云端模式还没配阶跃 API Key,已临时回落。请到 ⚙️「云端实时语音」填写 Key。' });
  }
  // 只填了阶跃 Key 时 auto 会落到演示/本地,需要明确提示改成云端模式
  if (secretState?.['realtime.apiKey'] && mode !== 'cloud' && config.mode !== 'cloud') {
    bus.emit('ui:toast', { kind: 'warn', text: '已保存阶跃 Key。要用云端实时语音,请到 ⚙️ 把运行模式改成「云端」。' });
  }
}

const IS_SUBTITLE_VIEW = new URLSearchParams(location.search).get('view') === 'subtitle';

if (IS_SUBTITLE_VIEW) {
  // 独立字幕气泡窗:只跑 subtitle.js,不装配悬浮球/会话
  import('./subtitle.js').then(({ bootSubtitle }) => bootSubtitle()).catch((err) => {
    console.error('[subtitle] 启动失败:', err);
  });
} else {
  boot().catch((err) => {
    document.body.innerHTML = `<pre style="color:#f88;padding:24px">启动失败:\n${err.stack || err}</pre>`;
  });
}
