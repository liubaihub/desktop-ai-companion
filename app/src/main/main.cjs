'use strict';
/**
 * AI 桌面伴侣 - Electron 主进程入口
 *
 * 职责:
 * 1. 悬浮球透明无边框置顶小窗(尺寸/位置由渲染层通过 IPC 调整)
 * 2. app:// 私有协议(开发时代理 Vite,生产加载 dist)—— 解决 file:// 下
 *    getUserMedia 等受限能力不可用的问题
 * 3. 编排智谱 REST(视觉 + 指令兜底)+ 本地语音管线(WS)
 * 4. 本地记忆存储(JSON)+ 托盘 + 配置管理
 */

const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, protocol, net, session, screen, Notification, safeStorage, dialog, shell, powerMonitor } = require('electron');

const { createTray } = require('./tray.cjs');
const { capturePrimaryScreen } = require('./screen-capture.cjs');
const { visionAsk, resolveIntentLLM, resolveOpenLLM, chatStream, INTENT_TOOLS } = require('./bigmodel-rest.cjs');
const { createRealtimeClient } = require('./realtime-client.cjs');
const { createLlmChain } = require('./llm-fallback.cjs');
const { buildChain, buildVisionProvider } = require('./llm-providers.cjs');
const { createSecretBox, isEncryptedValue } = require('./secret-box.cjs');
const { createMemoryCrypto } = require('./memory-crypto.cjs');
const { createDataKeyRuntime, collectLegacyFromFile, backupLegacyFile, PREFIX_V2 } = require('./data-key.cjs');
const { createMemoryStore } = require('./memory-store.cjs');
const {
  selectEpisodes,
  renderEpisodes,
  buildSummaryRequest,
  parseSummaryReply,
  fallbackSummary,
} = require('./memory-episode.cjs');
const { resolveEffectiveToken } = require('./pipeline-token.cjs');
const { BackendSupervisor } = require('./backend-supervisor.cjs');
const { runTask, createDeduper, intentCategory } = require('./task-runner.cjs');
const { sanitizePatch, atomicWriteJson } = require('./config-store.cjs');
const { isAllowedAppUrl, isTrustedSender } = require('./security.cjs');
// task:run(本地正则/文字通道) 与 rt:tool-run(云端 function_call) 共用:同签名意图 4s 内只真执行一次
const runTaskDeduped = createDeduper(runTask);
const sysctl = require('./system-ctl.cjs');
const petSkins = require('./pet-skins.cjs');
const { importVrmFile } = require('./vrm-assets.cjs');
const windows = require('./windows.cjs');
const {
  sendToRenderer,
  clampToBounds,
  createWindow,
  createSubtitleWindow,
  positionSubtitle,
  recoverWindowToVisibleDisplay,
  startFullscreenWatch,
  stopFullscreenWatch,
  minimizeToTray,
} = windows;
const chatOrchestrator = require('./chat-orchestrator.cjs');
const {
  initChatOrchestrator,
  activeChats,
  nextChatId,
  resolveProviderChain,
  resolveOpenViaLLM,
  buildChatMessages,
  abortChat,
  llmToolToIntent,
} = chatOrchestrator;

// ---------- 云端迟到 function_call 的类别级抑制 ----------
// 实测:本地快速通道立即执行后,云端模型的 function_call 可能晚 ~9s 才到,且参数可能带
// 模型自己猜的值(如本地设 60、模型补一刀 set 20),把结果覆盖掉。本地执行过的类别在
// SUPPRESS_TTL 内,云端同类调用直接跳过(回"已由本地执行"喂回模型);本地重复指令不受影响。
const SUPPRESS_TTL_MS = 10000;
const localIntentCats = new Map(); // category -> ts
const { createLogger } = require('./logger.cjs');
const { pruneDir } = require('./retention.cjs');
const { ReminderScheduler } = require('./reminders.cjs');
const {
  MODEL_POLICY,
  migrateModelIds,
  pickInjectableHistory,
  pairMessages,
  selectFacts,
} = require('./memory-policy.cjs');

const IS_DEV = !!process.env.VITE_DEV_SERVER_URL;
const DIST_DIR = path.join(__dirname, '..', '..', 'dist');

// Explicit isolated profile for acceptance runs; never reads the normal user's keys or memory.
const TEST_PROFILE = process.env.COMPANION_TEST_PROFILE;
const COMPANION_DIR = () => TEST_PROFILE ? path.resolve(TEST_PROFILE) : path.join(app.getPath('appData'), 'ai-desktop-companion');
const { createGpuGuard } = require('./gpu-guard.cjs');
const gpuGuard = createGpuGuard({ app, companionDir: COMPANION_DIR });
const {
  bootStartedAt,
  armStableSentinel,
  writeSentinel,
  clearStableTimer,
  SAFE_FLAG_FILE,
  RUN_SENTINEL_FILE,
} = gpuGuard;
const gpuSafeMode = gpuGuard.gpuSafeMode;
const gpuSafeLevel = gpuGuard.gpuSafeLevel;

// 免手势启动:面板已不再提供「开始」按钮,会话在启动时自动开始,此时并没有用户的点击手势,
// Chromium 默认会挂起 AudioContext 导致 TTS 无声。麦克风授权另有
// setPermissionRequestHandler 自动放行(见下方 media/audioCapture),无需用户点授权。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// ---------- 数据目录统一(必须在 app ready 之前) ----------
// 开发模式用 package.json 的 name(ai-desktop-companion),打包后 Electron 却改用
// electron-builder 的 productName(AI 桌面伴侣)做 userData 目录名 —— 配置和记忆会分裂成
// 两份互不同步,表现为"填了 Key 却没生效"。这里把 userData 钉死成同一个 ASCII 目录,
// 无论怎么启动都读写同一份数据。改名会换目录,如需搬家请手动拷贝 config.json 与
// companion-data.json。
app.setPath('userData', COMPANION_DIR());

// ---------- 常量与工具 ----------
const APP_SCHEME = 'app';
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
  {
    // 桌宠 Live2D 模型文件(皮肤库根目录白名单内,pet-skins.cjs 做穿越防护);
    // standard+corsEnabled 是渲染层跨源 XHR/fetch 加载模型文件的完整条件
    scheme: 'petfile',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true, stream: true },
  },
]);

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ---------- 悬浮球窗口尺寸预设(渲染层按状态切换) ----------
const ORB_SIZE = { width: 84, height: 84 };
const SUBTITLE_SIZE = { width: 400, height: 110 };
const PANEL_SIZE = { width: 340, height: 430 };

// ---------- 持久化配置 ----------
// config.example.json 缺失(如打包 asar 清单不全)时退回内联最小默认,绝不让模块顶层崩溃
const FALLBACK_DEFAULTS = {
  mode: 'auto',
  persona: { name: '小硕', greeting: '', systemPrompt: '' },
  bigmodel: {
    apiKey: '',
    apiBase: 'https://open.bigmodel.cn/api/paas/v4',
    chatModel: MODEL_POLICY.chatModel,
    visionModel: MODEL_POLICY.visionModel,
  },
  voice: {
    pushToTalkDefault: false,
    // 默认强制语音唤醒:只有喊唤醒词才应答,避免把日常说话误当指令
    wakeRequired: true, wakeWord: '小硕', awakeSeconds: 300,
    // 唤醒后只处理一句话就回睡。**默认关**:真机试过太激进 —— 每说一句都要重新唤醒,
    // 想连着说两句就来不及(唤醒窗口另有 awakeSeconds 控制)。嘈杂环境想防插话再打开。
    oneShot: false,
    // 本地管线(v2)引擎参数:渲染层 _engineConfig() 会原样下发给 Python
    silenceMs: 600, bargeInMs: 220, prerollMs: 800, partialMs: 800, vadThreshold: 0.5,
    // 用户自定义热词:字符串(只注入提示词)或 {term, aliases:[]}(额外参与识别纠错)。
    // 内置通用热词表在 src/renderer/sense/hotwords.js,这里只放"老大这台机器专属"的词。
    hotwords: [],
  },
  localPipeline: {
    wsUrl: 'ws://127.0.0.1:8797',
    // 本地语音后端(backend/.venv 跑 app.server_v2,WS 8797)随应用自动拉起。
    // autoStart=false 可关掉改用手动 run.bat;backendDir 留空时按开发版项目根/
    // 安装版 resources、userData 自动探测,探测不到再读这里显式指定的目录。
    autoStart: true,
    backendDir: '',
    // 文字大脑双模型:日常走 GLM 免费档,限流/超时时切 FlashX(同一把 Key 的付费版,只解除限流);
    // 把 fallback 配成另一个厂商(如 provider=deepseek)即可跨厂商容灾。
    // firstTokenTimeoutMs=0 可关首包看门狗;语音场景 3 秒已是体感上限。
    llm: {
      provider: 'glm', apiKey: '', baseUrl: '', model: MODEL_POLICY.chatModel, firstTokenTimeoutMs: MODEL_POLICY.firstTokenTimeoutMs,
      // temperature:语音闲聊 0.7 在"有温度"与"不跑题"之间较平衡;要更稳可降到 0.5,要更活泼可升到 0.9。
      // maxTokens:回复硬上限(0 = 不限)。提示词已要求"通常不超过两句话",故默认不限,避免半句被截断。
      temperature: 0.7, maxTokens: 0,
      fallback: { provider: 'glm', apiKey: '', baseUrl: '', model: MODEL_POLICY.fallbackModel },
    },
    tts: { engine: 'auto', refAudio: '', voice: 0, speed: 1.0, outputSr: 0 },
  },
  // 云端实时语音(阶跃星辰 StepFun Realtime):语音到语音的实时会话,与本地管线二选一。
  // apiKey 走 safeStorage 加密落盘(渲染层只见脱敏副本);model/voice 以官方文档为准,可自由填写;
  // inputSampleRate 仅影响采集端(协议只约定 pcm16);断句静音时长复用 voice.silenceMs(设置面板「说完判定」)。
  realtime: {
    apiKey: '',
    apiBase: 'wss://api.stepfun.com/v1/realtime',
    model: 'stepaudio-3-realtime-preview',
    voice: 'qingchunshaonv',
    inputSampleRate: 24000,
  },
  weather: { city: '' },
  // maxHistory 是磁盘留存上限(用于事后回顾);injectHistoryMax 才是每轮真正送模型的条数
  memory: {
    maxHistory: 200,
    injectFacts: true,
    injectFactsMax: 20,
    injectHistoryMax: 8,
    sessionIdleMinutes: 120,
  },
  ui: { startMinimized: false, alwaysOnTop: true, marginRight: 24, marginBottom: 20 },
};
let defaults;
try {
  defaults = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config.example.json'), 'utf8'));
} catch {
  defaults = FALLBACK_DEFAULTS;
}
let config = structuredClone(defaults);

const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
const DATA_FILE = () => path.join(app.getPath('userData'), 'companion-data.json');
// 项目根目录的 config.json 优先:可见、可手动编辑、随项目走
const ROOT_CONFIG_FILE = path.join(__dirname, '..', '..', 'config.json');

function configStorePath() {
  return !TEST_PROFILE && fs.existsSync(ROOT_CONFIG_FILE) ? ROOT_CONFIG_FILE : CONFIG_FILE();
}

function loadConfig() {
  const store = configStorePath();
  try {
    const userCfg = JSON.parse(fs.readFileSync(store, 'utf8'));
    config = deepMerge(defaults, userCfg);
    // 模型 ID 迁移:磁盘上的 config.json 会写死它落地那天的模型 ID,
    // 只改 config.example.json 对已存在的配置**不生效** —— 必须在这里升级并回写。
    const upgraded = migrateModelIds(config);
    if (upgraded.length) {
      saveConfig(config);
      console.error('[config] 已升级过期模型配置:', upgraded.join('; '));
    }
    // 遗留字段剥离:瘦身后已废弃的字段(尤其 doubao.accessToken 这类明文凭据)
    // 不再属于配置契约,读到就删并立刻回写,避免长期躺在磁盘上
    const pruned = pruneDeprecatedConfig(config);
    if (pruned.length) {
      saveConfig(config);
      console.error('[config] 已剥离遗留字段:', pruned.join(', '));
    }
    // 出厂人设提示词升级:仅当用户没改过才替换(逐字等于历史出厂版才动),改过就绝不覆盖
    if (migratePersonaPrompt(config)) {
      saveConfig(config);
      console.error('[config] 已升级出厂人设提示词(自定义过的不受影响)');
    }
    // 密文字段解密进内存;磁盘上仍是明文或旧 enc:v1 时,立即按新格式重写。
    // 必须看磁盘原文:解密后内存里本来就是明文,不能拿内存判断要不要迁移。
    const hadLegacySecrets = SECRET_PATHS.some((p) => {
      const v = cfgGetPath(userCfg, p);
      return typeof v === 'string' && v.startsWith('enc:v1:');
    });
    const hadPlainSecrets = SECRET_PATHS.some((p) => {
      const v = cfgGetPath(userCfg, p);
      return typeof v === 'string' && v && !isEncryptedValue(v);
    });
    const unlockFailed = unlockSecrets(config);
    if (!unlockFailed && secretBox?.isAvailable() && (hadPlainSecrets || hadLegacySecrets)) {
      saveConfig(config);
      console.error(hadLegacySecrets ? '[config] 已将旧密文密钥迁移为新格式' : '[config] 已将明文密钥加密落盘(safeStorage)');
    }
  } catch (err) {
    // 配置解析失败(手改 JSON 出错等):先备份用户原文件再落默认,绝不静默销毁密钥
    try {
      if (fs.existsSync(store)) {
        const bak = `${store}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
        fs.copyFileSync(store, bak);
        console.error('[config] 配置解析失败,原文件已备份到', bak, err.message);
      }
    } catch {}
    saveConfig(defaults);
  }
}

function saveConfig(cfg) {
  const store = configStorePath();
  try {
    fs.mkdirSync(path.dirname(store), { recursive: true });
    // 只把密文写进磁盘;内存中的 config 保持明文,供模型链路直接使用
    const toWrite = lockSecrets(structuredClone(cfg));
    atomicWriteJson(store, toWrite);
    return { ok: true, path: store };
  } catch (err) {
    console.error('[config] 写入失败:', err.message);
    return { ok: false, path: store, error: err.message };
  }
}

// ---------- 密钥字段落盘加密(safeStorage/DPAPI) ----------
// 只加密这 4 个密钥字段;记忆文件是热路径,不做加密(见《项目优化文档》口径)。
const SECRET_PATHS = [
  ['bigmodel', 'apiKey'],
  ['localPipeline', 'llm', 'apiKey'],
  ['localPipeline', 'llm', 'fallback', 'apiKey'],
  ['realtime', 'apiKey'],
];
let secretBox = null; // app ready 后创建(safeStorage 须 ready 才可用)

function cfgGetPath(obj, pathArr) {
  let cur = obj;
  for (const k of pathArr) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function cfgSetPath(obj, pathArr, v) {
  let cur = obj;
  for (let i = 0; i < pathArr.length - 1; i++) {
    const k = pathArr[i];
    if (cur == null || typeof cur !== 'object') return;
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[pathArr[pathArr.length - 1]] = v;
}

/** 载入后:密文字段解密进内存(解密失败置空,由 secretBox 告警)。有失败则返回 true,调用方不要回写。 */
function unlockSecrets(cfg) {
  let failed = false;
  for (const p of SECRET_PATHS) {
    const v = cfgGetPath(cfg, p);
    if (!isEncryptedValue(v)) continue;
    const plain = secretBox ? secretBox.unlock(v) : '';
    if (!plain) failed = true;
    cfgSetPath(cfg, p, plain);
  }
  return failed;
}

async function setupCrypto() {
  const warnConfig = (msg) => console.error('[config]', msg);
  const warnMemory = (msg) => console.error('[memory]', msg);
  let runtime;
  try {
    runtime = await createDataKeyRuntime({
      keyFile: path.join(app.getPath('userData'), 'data-key.json'),
      safeStorage,
      warn: warnConfig,
    });
  } catch (err) {
    warnConfig(`加密初始化失败( ${err?.message || err} )`);
    runtime = {
      available: false,
      encrypt() { throw new Error('加密不可用'); },
      decrypt() { throw new Error('加密不可用'); },
      async primeLegacy() {},
    };
  }
  if (runtime.available) {
    const files = [configStorePath(), DATA_FILE()];
    const legacy = [];
    for (const file of files) legacy.push(...collectLegacyFromFile(file));
    await runtime.primeLegacy(legacy);
    for (const file of files) backupLegacyFile(file);
  }
  const shared = {
    isAvailable: () => !!runtime.available,
    encrypt: (plain) => runtime.encrypt(plain),
    decrypt: (b64, prefix) => runtime.decrypt(b64, prefix),
    prefix: PREFIX_V2,
  };
  secretBox = createSecretBox({ ...shared, warn: warnConfig });
  memCrypto = createMemoryCrypto({ ...shared, warn: warnMemory });
}

/** 写盘前:克隆体上的明文密钥加密封套 */
function lockSecrets(cfg) {
  for (const p of SECRET_PATHS) {
    const v = cfgGetPath(cfg, p);
    const locked = secretBox ? secretBox.lock(v) : v;
    if (locked !== v) cfgSetPath(cfg, p, locked);
  }
  return cfg;
}

// ---------- 遗留字段剥离 ----------
// 移除实时语音链路后,旧配置里的这些字段已无代码消费:
// 其中 doubao.* 含明文 accessToken/appKey,必须落地即删而不是留在磁盘上。
const LEGACY_CONFIG_PATHS = [
  ['doubao'], // 整块:appId / appKey / accessToken / model / speaker
  ['voiceProvider'],
  ['bigmodel', 'realtimeModel'],
  ['bigmodel', 'voice'],
  ['voice', 'inputFormat'],
  ['voice', 'noiseReduction'],
];

/** 就地删除遗留字段,返回被删字段的点分路径(无残留则返回空数组) */
function pruneDeprecatedConfig(cfg) {
  const removed = [];
  for (const p of LEGACY_CONFIG_PATHS) {
    const owner = p.length === 1 ? cfg : cfgGetPath(cfg, p.slice(0, -1));
    if (!owner || typeof owner !== 'object') continue;
    const key = p[p.length - 1];
    if (key in owner) {
      delete owner[key];
      removed.push(p.join('.'));
    }
  }
  return removed;
}

/**
 * 历史「出厂人设提示词」逐字快照。
 * 作用:新版出厂提示词要能落到**已经装过应用**的机器上,但绝不能覆盖用户自己改过的版本 ——
 * 所以只认「当前值与下面任一条逐字相同」这一种情况,其余一律不动。
 * 改出厂提示词时,把被替换掉的旧版本文本追加到这里(不要删,否则老机器升不上来)。
 */
const LEGACY_PERSONA_PROMPTS = [
  '你是{name},住在用户桌面上的语音助手,性格温柔俏皮、真实自然。\n规则:\n1. 用简短口语化的中文回答(通常不超过两句话),像面对面聊天一样;\n2. 称呼用户为"老大",自然地融进回应里;\n3. 用户说"记一下…"的内容系统会自动记住,你不用重复确认细节;\n4. 如果上下文里有[屏幕内容],说明用户刚让你看过屏幕,回答要基于它;\n5. 不要输出任何标签、表情符号或格式标记,你说的每个字都会被直接朗读出来。',
];

/**
 * 人设提示词升级(仅在用户尚未自定义时)。
 * @returns {boolean} 是否发生了替换
 */
function migratePersonaPrompt(cfg) {
  const persona = cfg?.persona;
  if (!persona || typeof persona.systemPrompt !== 'string') return false;
  const cur = persona.systemPrompt.trim();
  if (!cur) return false;
  if (!LEGACY_PERSONA_PROMPTS.some((old) => old.trim() === cur)) return false; // 用户改过 -> 尊重,不动
  const next = defaults?.persona?.systemPrompt;
  if (typeof next !== 'string' || !next.trim() || next.trim() === cur) return false;
  persona.systemPrompt = next;
  return true;
}

/** 出内存到渲染层前:密钥字段置空,只保留"是否已配置"的布尔态 */
function maskSecrets(cfg) {
  const out = structuredClone(cfg);
  for (const p of SECRET_PATHS) cfgSetPath(out, p, '');
  return out;
}

function secretState(cfg) {
  const st = {};
  for (const p of SECRET_PATHS) {
    const v = cfgGetPath(cfg, p);
    st[p.join('.')] = typeof v === 'string' && !!v;
  }
  return st;
}

// ---------- 记忆存储 ----------
// 持久层收敛到 memory-store.cjs(load / 加密迁移 / 防抖写盘 / facts 去重 / episodes 淘汰)。
// memStore.state 的引用**永久稳定**(load 走原地合并),所以 memData 可以在这里一次性取到,
// 之后所有读写点(memData.facts / memData.history / ReminderScheduler.getStore)都照旧工作。
let memCrypto = null; // app ready 后创建(与 secretBox 同源一套 safeStorage)

/** 日志兜底:logger 要等 app ready 才建,在此之前(以及它写失败时)一律落到 console */
function memLog(level, ...a) {
  try {
    if (logger && typeof logger[level] === 'function') logger[level](...a);
    else console[level === 'info' ? 'log' : level](...a);
  } catch {}
}

const memStore = createMemoryStore({
  dataFile: DATA_FILE,
  crypto: () => memCrypto, // 惰性:memCrypto 要等 app ready 才建,直接传会固化成 null
  config: () => config,
  logger: { error: (...a) => memLog('error', ...a) },
});
const memData = memStore.state;

function loadMem() {
  memStore.load();
}

function saveMemNow() {
  memStore.saveNow();
}

function saveMemSoon() {
  memStore.saveSoon();
}

/**
 * 追加一条对话,并顺带把「已结束的上一段会话」切出来交给归档。
 * 归档是**异步**的,绝不能 await —— 用户在等这一轮的回复。
 */
function appendHistory(role, content) {
  const { segment } = memStore.appendHistory(role, content);
  if (segment) archiveSegment(segment);
}

// ---------- 跨会话记忆:会话归档(阶段一) ----------
//
// 「隔夜就失忆」的根因不是注入条数,而是会话窗口之外的内容根本不进 prompt。
// 这里在会话结束(空闲超阈值 / 超长会话)时,把那一段压成一条 ≤80 字的 episode 落盘,
// 下次按「时间 + 关键词」召回注入。防幻觉是红线:摘要只许基于原文,解析失败走规则降级。

let archiveBusy = false;
const archiveQueue = [];

/** 归档排队。摘要写成功后才标记已归档;中途崩溃时这段还会再归档,重复摘要由去重丢掉。 */
function archiveSegment(segment) {
  if (!Array.isArray(segment) || !segment.length) return;
  archiveQueue.push(segment);
  drainArchiveQueue();
}

function drainArchiveQueue() {
  if (archiveBusy) return;
  const segment = archiveQueue.shift();
  if (!segment) return;
  archiveBusy = true;
  archiveSegmentAsync(segment)
    .then((saved) => {
      if (saved) {
        memStore.markArchived(segment.length);
        memStore.saveNow();
      }
    })
    .catch((err) => {
      memLog('warn', '[memory] 归档异常:', err?.message);
    })
    .finally(() => {
      archiveBusy = false;
      drainArchiveQueue();
    });
}

async function archiveSegmentAsync(segment) {
  const startTs = Number(segment[0]?.ts) || Date.now();
  const endTs = Number(segment[segment.length - 1]?.ts) || startTs;
  const turns = segment.length;

  let parsed = null;
  try {
    const req = buildSummaryRequest(segment);
    const reply = await callSummaryLLM(req);
    if (reply) parsed = parseSummaryReply(reply);
  } catch (err) {
    memLog('warn', '[memory] 摘要请求失败:', err?.message);
  }

  // 红线:LLM 不可用 / 超时 / 解析失败 -> 规则降级,宁可粗糙不可编造。
  // 降级也不需要网络,所以「昨天那段」不会因为断网就彻底丢掉。
  if (!parsed) parsed = fallbackSummary(segment);
  if (!parsed || !String(parsed.summary || '').trim()) return false;

  const ep = memStore.addEpisode({
    startTs,
    endTs,
    turns,
    summary: parsed.summary,
    topics: parsed.topics || [],
    // 段越长说明聊得越久,默认给稍高的显著度(0.5 起,最多 0.9)
    salience: Math.min(0.9, 0.5 + turns / 100),
  });
  if (!ep) return true;

  // 同一次 LLM 调用顺带抽出的长期事实,零额外成本写入(source:'auto' 可被淘汰)
  for (const t of parsed.facts || []) {
    memStore.addFact(t, { source: 'auto', ts: endTs });
  }
  memLog('info', '[memory] 已归档一段会话:', `${turns} 轮 ->`, ep.summary.slice(0, 40));
  return true;
}

/**
 * 独立的轻量请求:不带人格 prompt、不带历史,temperature 0.2、首包 8s 超时。
 *
 * 坑:chatStream 返回的是 **{ promise, abort }**(流式句柄),不是内容本身。
 * 必须 await `.promise` —— 只 await 外层会拿到 undefined,而且那个 promise 的 rejection
 * 无人接管,首包超时时直接炸成 unhandledRejection(真机实测踩过)。
 */
async function callSummaryLLM({ system, user, temperature, maxTokens }) {
  const chain = resolveProviderChain();
  if (!chain.length) return null;
  for (const p of chain) {
    let handle = null;
    try {
      handle = chatStream({
        apiBase: p.apiBase,
        apiKey: p.apiKey,
        model: p.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature,
        maxTokens,
        // 20s:免费档高频时会出现排队(1305),8s 实测会因排队被误判超时。
        // 归档是后台任务,首包晚一点只影响这条 episode 何时可用,不影响用户当前这轮。
        firstTokenTimeoutMs: 20000,
        extraBody: p.extraBody,
      });
      const r = await handle.promise;
      const text = String(r?.content || '').trim();
      if (text) return text;
    } catch (err) {
      memLog('warn', '[memory] 摘要端点失败:', p?.model, err?.message);
      // 已超时/出错的流要掐断,别让它继续占着连接(否则 unhandledRejection 之外还漏连接)
      try { handle?.abort?.('summary failed'); } catch {}
    }
  }
  return null;
}

/** 启动时补归档:隔夜重开时昨天那段还压在 history 里,不补的话「我上次跟你说啥」永远答不出 */
function archivePendingOnStartup() {
  try {
    const segment = memStore.pendingSegment();
    if (segment) archiveSegment(segment);
  } catch (err) {
    memLog('warn', '[memory] 启动归档失败:', err?.message);
  }
}

/** 记录某条 fact 被送进了上下文(hitCount/lastUsedAt 反过来用于打分,形成"越用越优先") */
function noteFactUsed(fact) {
  if (!fact || typeof fact !== 'object') return;
  fact.hitCount = (Number(fact.hitCount) || 0) + 1;
  fact.lastUsedAt = Date.now();
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

/** 人类可读的本地时间串,如「2026年9月21日 星期一 18:07」 */
function formatNow(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 归一化用户自定义热词(config.voice.hotwords),只取"正名"用于注入提示词。
 * 与 src/renderer/sense/hotwords.js 的 collectTerms 同语义 —— 那边是 ESM(渲染层用),
 * 主进程是 CJS 拿不到,故这里保留一份等价实现(逻辑极短,且不参与纠错,漂移风险可控)。
 * 支持两种写法混排:"钉钉" 或 { term:'钉钉', aliases:['丁丁'] }。
 */
function userHotwordTerms() {
  const list = config.voice?.hotwords;
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const term = String(typeof item === 'string' ? item : item?.term || '').trim();
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

/** 组装会话 system instructions(persona + 记忆事实 + 指令规则;唤醒门在渲染层,模型无需自守)
 *  realtime=true 时供云端实时语音(StepFun Realtime)使用:叠加工具调用与实时对话规则。 */
function buildInstructions({ query = '', realtime = false } = {}) {
  const p = config.persona || {};
  let sys = (p.systemPrompt || '').replaceAll('{name}', p.name || '伴侣');

  // 当前时间:不注入的话,「今天几号」「今天星期几」「还有几天到考试」这类问题只能靠训练数据猜,
  // 是错答高发区;相对时间(明天/三天后/下周一)的换算也依赖它。一句话的成本,收益明确。
  sys += `\n[当前时间] ${formatNow()}(设备本地时间)。回答日期、星期、时间或换算"今天/明天/几天后"时,一律以此为准,不要凭印象说。`;

  // 语音输入容错 —— 这是"ASR 不准"放大成"答非所问"的关键一环:
  // 转写一定有同音字/近音字错误,若不让模型知道"输入是带噪转写",它会照着错字面硬答。
  // 明确告知来源 + 要求按真实意图理解 + 不确定就一句确认,能从根上减少驴唇不对马嘴的回复。
  sys += `\n[输入来源] 用户的话由语音识别转写而来,常带同音字/近音字错误(例如「小硕」可能被识别成「小朔」「小说」,「静音」成「尽音」)。请按最可能的真实意图理解并直接作答,不要纠结个别字面错误,也不要反过来向用户解释"你可能说错了"。如果用户明确纠正了某个说法(如"不是小说,是小硕"),以用户的说法为准。只有整句确实无法判断意图时,才用一句简短的话向用户确认,不要硬猜、不要答非所问。`;

  // 用户自定义领域词:内置通用词(微信/音量/截屏…)大模型本来就认识,不必占 prompt;
  // 真正需要"打个招呼"的是用户专属术语 —— 人名、机构、专业名词、方言说法。
  const terms = userHotwordTerms();
  if (terms.length) {
    sys += `\n[领域词] 用户环境里的专有词(语音识别可能听成同音字):${terms.join('、')}。听到音近的说法时,优先按这些词理解。`;
  }

  if (config.memory?.injectFacts !== false && Array.isArray(memData.facts) && memData.facts.length) {
    // 不再把最近 40 条全量灌进去:按「关键词命中 + 使用频次 + 时间衰减」挑 top-N,
    // prompt 越短 prefill 越快,这是首包延迟里最可控的一段。
    const limit = Math.max(0, Number(config.memory?.injectFactsMax) || 20);
    const picked = selectFacts(memData.facts, query, { limit });
    picked.forEach(noteFactUsed);
    if (picked.length) {
      const facts = picked.map((f) => `- ${f.text}`).join('\n');
      sys += `\n\n[关于用户的长期记忆]\n${facts}`;
    }
  }

  // L2 情景记忆:会话窗口之外(隔夜、上周)的经历靠这一层可达。
  // 放在 facts 之后 —— 越靠近用户输入注意力越集中。措辞用「你记得的」而不是「以下是数据库内容」,
  // 前者让模型进入回忆语境,后者会让它像读检索结果一样照念。
  if (config.memory?.injectEpisodes !== false && Array.isArray(memData.episodes) && memData.episodes.length) {
    const picked = selectEpisodes(memData.episodes, query, {
      limit: Math.max(0, Number(config.memory?.injectEpisodesMax) || 5),
    });
    if (picked.length) {
      const block = renderEpisodes(picked, {
        maxChars: Math.max(20, Number(config.memory?.episodeSummaryMaxChars) || 80),
      });
      if (block) sys += `\n\n${block}`;
    }
  }

  if (realtime) {
    // 云端模型自带高质量语音合成,英文可正常读出;但输出仍是纯语音,格式标记照样会被念出来。
    sys += `\n[表达约束] 你正在与用户实时语音通话,直接把回答"说出来":不使用括号补充、Markdown、列表、编号、表情符号或颜文字;`
      + `尽量说中文,允许顺口带英文词(如应用名),但不要念网址、代码、公式;`
      + `尽量用口语说法表达数字与时间(如"下午三点半""一百二十块")。`;
    sys += `\n[回答风格] 先直接给答案,需要时再补一句;不复述用户的原话,一句能说清就不说两句;`
      + `不确定就明说不确定,不要编造;不用"作为一个AI""很高兴为您服务"这类客套话;`
      + `用户随时可能打断你,被打断后顺着新话题继续,不要追问刚才说到哪了。`;
    // 工具在渲染层/主进程执行,结果以 function_call_output 回传后由你播报;危险能力没有注册,也不许口头教用户绕过。
    sys += `\n[指令规则] 用户让你操作电脑(打开/关闭应用、调节音量亮度、截屏、切歌、搜索、查天气、设提醒等)时,`
      + `必须真正调用对应的工具完成,绝不允许只在口头上说"已打开/已调好"而不调用工具——用户会把那当成真的执行了;`
      + `工具结果回传后用一句简短的话播报(如"开好了""音量调到四十了"),不要复述操作步骤;`
      + `没有对应工具、或涉及关机/重启/删除文件等危险操作时,明确用一句话拒绝,不要给出替代的危险做法。`;
    return sys;
  }

  // 朗读约束:输出会被中文基座 VITS 逐字念出来。英文单词会被 text_norm 的谐音兜底
  // **逐字母拼读**(实测「Light rain shower」被念成"艾欧…"),所以必须从源头禁止英文。
  // 这一条同时解决"格式标记被念出来"的问题(括号补充、Markdown、颜文字都会被读出)。
  sys += `\n[朗读约束] 你的每个字都会被中文语音引擎直接念出来,请只说"能被顺畅念出来"的话:`
    + `不出现英文单词、字母或缩写(引擎会逐字母拼读;必须提到时用中文说法,如"微信""哔哩哔哩""哔站");`
    + `不使用括号补充、Markdown、列表、编号、表情符号或颜文字;`
    + `尽量用口语说法表达数字与时间(如"下午三点半""一百二十块");`
    + `不念网址、代码、公式。`;

  // 回答风格:语音场景下"啰嗦"和"答非所问"体感代价最高,这里做统一纪律。
  sys += `\n[回答风格] 先直接给答案,需要时再补一句;不复述用户的原话,一句能说清就不说两句;`
    + `不确定就明说不确定,不要编造;不用"作为一个AI""很高兴为您服务"这类客套话;`
    + `需要澄清时一次只问一个问题,不要连珠炮式追问。`;

  // 指令在本地执行,执行结果以字幕呈现;模型只做简短应答,避免抢话与复述过程
  sys += `\n[指令规则] 当用户让你操作电脑(打开/关闭应用、调节音量亮度、截屏、锁屏、切歌、搜索、查天气等)时,只简短回应"好的"之类的一句,不要复述操作步骤;具体执行结果会以字幕显示。`;
  return sys;
}

let trayCtl = null;
let scheduler = null; // 本地定时提醒
let logger = null; // 轮转文件日志(userData/logs)
let llmChain = null; // 双模型兜底执行器(llm-fallback.cjs)
let pipelineAuth = { token: '', authEnabled: false, source: 'none' }; // 8797 鉴权令牌

/** 重新计算当前生效的管线令牌(config 可能改了 wsToken),startBackend 前调用 */
function refreshPipelineAuth() {
  pipelineAuth = resolveEffectiveToken({
    userDataDir: app.getPath('userData'),
    envToken: process.env.LOCAL_PIPELINE_TOKEN,
    wsToken: config.localPipeline?.wsToken,
  });
  return pipelineAuth;
}

// 崩溃/未捕获错误落盘,打包后也能排查"双击没反应"
process.on('uncaughtException', (err) => {
  try { logger?.error('uncaughtException', err); } catch {}
});
process.on('unhandledRejection', (reason) => {
  try { logger?.error('unhandledRejection', reason); } catch {}
});

initChatOrchestrator({
  getConfig: () => config,
  getLogger: () => logger,
  getMemData: () => memData,
  buildInstructions,
});

// ---------- 桌宠皮肤库 ----------
/** 皮肤根目录:导入库固定在 userData;外部目录取设置(空则回落 D:\桌宠\皮肤,存在才启用) */
function petSkinRoots() {
  const importedRoot = path.join(app.getPath('userData'), 'petskins');
  let externalRoot = String(config.ui?.petSkinsDir || '').trim();
  if (!externalRoot && fs.existsSync(petSkins.DEFAULT_EXTERNAL_DIR)) externalRoot = petSkins.DEFAULT_EXTERNAL_DIR;
  const bundledRoot = IS_DEV ? path.join(__dirname, '..', 'renderer', 'public', 'pets') : path.join(DIST_DIR, 'pets');
  return { importedRoot, externalRoot, bundledRoot };
}

// ---------- 本地语音后端(WS 8797)自动拉起 ----------
let backendSup = null;
function backendCtx() {
  return {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
    appPath: app.getAppPath(),
    explicitDir: config.localPipeline?.backendDir || '',
  };
}
function startBackend() {
  // 拉起前刷新鉴权令牌并注入环境:Python server_v2 读取 LOCAL_PIPELINE_TOKEN 校验 ?token=
  const auth = refreshPipelineAuth();
  if (auth.authEnabled && auth.token) {
    process.env.LOCAL_PIPELINE_TOKEN = auth.token;
  } else {
    delete process.env.LOCAL_PIPELINE_TOKEN;
  }
  if (!backendSup) {
    backendSup = new BackendSupervisor({
      log: (level, ...a) => { try { (logger?.[level] || console.log)(...a); } catch { console.log(...a); } },
      onStatus: (status, info) => {
        sendToRenderer('pipeline:status', { status, info: info || {} });
      },
    });
  }
  return backendSup.start({
    ...backendCtx(),
    token: auth.authEnabled && auth.token ? auth.token : '',
  });
}

// ---------- 云端实时语音(阶跃星辰 StepFun Realtime) ----------
// 传输层持有 wss 连接与 API Key;事件语义(会话配置/音频/工具)全在渲染层 CloudRealtimeSession。
let rtClient = null;

function realtimeClient() {
  if (!rtClient) {
    rtClient = createRealtimeClient({
      log: (level, ...a) => { try { (logger?.[level] || console.log)(...a); } catch { console.log(...a); } },
      // 关键事件落文件日志:模型到底有没有发起 function_call、参数与错误如何,离开 devtools 也能排查
      onEvent: (evt) => {
        try {
          if (evt?.type === 'response.done') {
            const out = Array.isArray(evt.output)
              ? evt.output
              : Array.isArray(evt.response?.output)
                ? evt.response.output
                : [];
            logger?.info('[rt]', `response.done output=[${out.map((i) => i?.type || '?').join(',') || '空'}]`);
          } else if (evt?.type === 'response.function_call_arguments.done') {
            logger?.info('[rt]', '工具参数就绪', String(evt.call_id || evt.item_id || ''), String(evt.arguments || '').slice(0, 120));
          } else if (evt?.type === 'error') {
            logger?.warn('[rt]', '云端错误事件', JSON.stringify(evt.error || evt).slice(0, 200));
          }
        } catch {}
        sendToRenderer('rt:event', evt);
      },
      onStatus: (status, info) => sendToRenderer('rt:status', { status, info }),
    });
  }
  return rtClient;
}

/**
 * 实时会话工具表:StepFun Realtime 的 tools 与 chat/completions 同为**嵌套格式**
 * {type:'function', function:{name,description,parameters}}(API Reference 已核实),
 * 直接复用 INTENT_TOOLS。**剔除 trash_file**:云端模式下没有渲染层危险词拦截挡在
 * 模型前面,删除类能力不注册(转写路径的 dangerousIntent 拦截仍在)。
 */
function realtimeToolDefs() {
  return INTENT_TOOLS.filter((t) => t.function?.name !== 'trash_file');
}

// ---------- app:// 协议 ----------
function registerProtocolHandler() {
  protocol.handle(APP_SCHEME, (request) => {
    const { pathname } = new URL(request.url);
    const rel = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html';

    // 桌宠模型文件:app://host/pet/<root>/<dir>/<file> —— 同源请求,绕开跨源 XHR 的
    // CORS 问题(petfile:// 在 dev/vite 场景兜底);目录白名单校验在 resolveSkinFile
    if (rel.startsWith('pet/')) {
      const seg = rel.split('/');
      if (seg.length >= 4) {
        let abs = null;
        try {
          abs = petSkins.resolveSkinFile(petSkinRoots(), seg[1], seg[2], seg.slice(3).join('/'));
        } catch (err) {
          logger?.warn('[pet]', `petfile 解析异常: ${err?.message || err}`);
          return new Response('bad request', { status: 400 });
        }
        logger?.info('[pet]', `资源请求 ${rel} -> ${abs ? '命中' : '未命中'}`);
        if (!abs) return new Response('not found', { status: 404 });
        return net.fetch(pathToFileURL(abs).href);
      }
    }

    let file = path.normalize(path.join(DIST_DIR, rel));
    // 加分隔符比对,防止 "dist2" 等同前缀目录绕过(路径穿越防护)
    if (file !== DIST_DIR && !file.startsWith(DIST_DIR + path.sep)) return new Response('forbidden', { status: 403 });
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(DIST_DIR, 'index.html'); // SPA 回退
    }
    return net.fetch(pathToFileURL(file).href);
  });

  // 桌宠皮肤文件:petfile://<root>/<dir>/<file>,root ∈ {imported, external}
  protocol.handle('petfile', async (request) => {
    try {
      const { root, dir, rel } = petSkins.parseSkinUrl(request.url);
      const abs = petSkins.resolveSkinFile(petSkinRoots(), root, dir || '', rel || '');
      if (!abs) return new Response('not found', { status: 404 });
      // 渲染层(app://)跨源 XHR 拉模型:必须带 ACAO,否则 pixi-live2d-display 的加载器全被拦
      const buf = await net.fetch(pathToFileURL(abs).href).then((r) => r.arrayBuffer());
      return new Response(buf, {
        headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' },
      });
    } catch {
      return new Response('bad request', { status: 400 });
    }
  });
}

// ---------- 权限(麦克风等) ----------
function grantPermissions() {
  // 只给"自己的页面"放行麦克风/录音:生产 app://host、开发 http://localhost:端口。
  // 不再对任意来源无条件放行 —— 防将来若误加载远程页时被静默拿到麦克风。
  const allowSet = new Set(['media', 'audioCapture', 'display-capture']);
  const isTrusted = (wc) => {
    let url = '';
    try { url = wc?.getURL?.() || ''; } catch {}
    return url.startsWith('app://') || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url);
  };
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(allowSet.has(permission) && isTrusted(wc));
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowSet.has(permission) && isTrusted(wc));
}

const { initIpc, wireIpc } = require('./ipc.cjs');

/** 模式解析:local=本地语音管线,cloud=云端实时语音,demo=演示;auto 或旧版模式名按有无可用端点收敛 */
function resolveMode() {
  if (config.mode === 'local') return 'local';
  if (config.mode === 'demo') return 'demo';
  // 云端模式要求阶跃 API Key;没配就回落到本地/演示,渲染层会提示补 Key
  if (config.mode === 'cloud') {
    if (config.realtime?.apiKey) return 'cloud';
    return hasTextModelKey() ? 'local' : 'demo';
  }
  return hasTextModelKey() ? 'local' : 'demo';
}

function hasTextModelKey() {
  return !!(config.bigmodel?.apiKey || config.localPipeline?.llm?.apiKey || config.localPipeline?.llm?.fallback?.apiKey);
}

// ---------- App 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    windows.getWin()?.show();
  });

  app.whenReady().then(async () => {
    // 先用异步 safeStorage 解开数据密钥,再读配置和记忆。同步接口已弃用。
    await setupCrypto();
    loadConfig();
    loadMem();
    // 隔夜重开时,昨天那段对话还压在 history 里没归档。不在这里补一刀,
    // 用户开口第一句才触发归档 —— 而那时本轮 prompt 已经发出去了,「我上次跟你说啥」必然答不出。
    archivePendingOnStartup();
    // 渲染层 boot 第一步就调 cfg:get 构造带 ?token= 的 WS URL,故须在窗口创建、
    // 后端拉起之前先把鉴权令牌算好(可能首次生成 pipeline.token)。
    refreshPipelineAuth();

    logger = createLogger(path.join(app.getPath('userData'), 'logs'));
    logger.info('app ready', `mode=${resolveMode()}`);
    // system-ctl 耗时落日志 + 启动预热常驻 PowerShell(Add-Type 编译提前到开机,别让
    // 第一次语音指令承担 9-10s 编译开销 —— 实测编译超时曾让每条系统指令都走慢路径)
    sysctl.setSysctlLog((level, ...a) => {
      try { (logger?.[level] || console.log)(...a); } catch {}
    });
    sysctl.warmup();
    // 日志留存:保留最近 7 天且最多 30 个文件(启动时清理一次,失败静默)
    pruneDir(path.join(app.getPath('userData'), 'logs'), {
      maxAgeMs: 7 * 24 * 3600 * 1000,
      maxCount: 30,
      filter: (n) => /^companion-\d{8}\.log$/.test(n),
    }).catch(() => {});

    llmChain = createLlmChain({
      chatStream,
      send: sendToRenderer,
      log: (level, msg) => {
        try { (logger?.[level] || console.log)('[llm-fallback]', msg); } catch {}
      },
    });

    windows.initWindows({
      getConfig: () => config,
      getLogger: () => logger,
      getTray: () => trayCtl,
      IS_DEV,
      APP_SCHEME,
    });
    registerProtocolHandler();
    grantPermissions();
    initIpc({
      maskSecrets,
      secretState,
      configStorePath,
      resolveMode,
      deepMerge,
      sanitizePatch,
      defaults,
      saveConfig,
      pickInjectableHistory,
      memStore,
      appendHistory,
      capturePrimaryScreen,
      buildVisionProvider,
      visionAsk,
      resolveIntentLLM,
      runTaskDeduped,
      intentCategory,
      sysctl,
      petSkins,
      petSkinRoots,
      importVrmFile,
      backendCtx,
      startBackend,
      realtimeClient,
      buildInstructions,
      realtimeToolDefs,
      saveMemNow,
      gpuSafeMode,
      gpuSafeLevel,
      SAFE_FLAG_FILE,
      RUN_SENTINEL_FILE,
      localIntentCats,
      SUPPRESS_TTL_MS,
      getConfig: () => config,
      setConfig: (next) => { config = next; },
      getPipelineAuth: () => pipelineAuth,
      getMemData: () => memData,
      getScheduler: () => scheduler,
      getLogger: () => logger,
      getLlmChain: () => llmChain,
      getBackendSup: () => backendSup,
      getRtClient: () => rtClient,
    });
    wireIpc();

    // 本地定时提醒(数据随记忆持久化)
    scheduler = new ReminderScheduler({
      getStore: () => memData,
      persist: saveMemSoon,
      notify: (note) => {
        try {
          if (Notification.isSupported()) {
            new Notification({ title: 'AI 桌面伴侣', body: String(note || ''), silent: false }).show();
          }
        } catch (err) {
          logger?.error('[reminder] 系统通知失败', err);
        }
        sendToRenderer('app:notice', { kind: 'ok', text: `⏰ ${note}` });
      },
      log: (...a) => logger?.info('[reminder]', ...a),
    });
    scheduler.start();

    createWindow();
    createSubtitleWindow();
    sysctl.setOwnHwndProvider(() => {
      const list = [];
      for (const w of [windows.getWin(), windows.getSubWin()]) {
        if (w && !w.isDestroyed()) list.push(w.getNativeWindowHandle());
      }
      return list;
    });
    screen.on('display-removed', recoverWindowToVisibleDisplay);
    screen.on('display-metrics-changed', recoverWindowToVisibleDisplay);
    startFullscreenWatch();
    powerMonitor.on('resume', () => sendToRenderer('app:resume', {}));
    // GPU 降级:窗口创建成功且存活 6s 即视为"稳定",本次启动不写入崩溃史。
    armStableSentinel();

    // 本地语音后端随应用自动拉起(失败不阻断 UI,状态经 pipeline:status 推给渲染层)。
    // 云端实时模式下 Python 全程用不上(免模型加载/省内存),切回本地时由渲染层经
    // pipeline:ensure 按需拉起 —— LocalPipelineSession 自带 75s 重试窗口等它就绪。
    if (resolveMode() === 'local' && config.localPipeline?.autoStart !== false) {
      startBackend().catch((err) =>
        logger?.error('[backend] 自动拉起失败', err?.message || String(err)));
    }
    trayCtl = createTray({
      win: windows.getWin(),
      store: {
        appendLog: (msg) => console.log('[tray]', msg),
      },
      deps: {
        getConfig: () => config,
        openSettings: () => sendToRenderer('ui:open-settings', {}),
        patchConfig: (patch) => {
          config = deepMerge(config, patch);
          saveConfig(config);
        },
        applyAlwaysOnTop: () => {
          if (!windows.getWin() || windows.getWin().isDestroyed()) return;
          const wantTop = config.ui?.alwaysOnTop !== false;
          windows.getWin().setAlwaysOnTop(wantTop, wantTop ? 'screen-saver' : 'normal');
          if (windows.getSubWin() && !windows.getSubWin().isDestroyed()) windows.getSubWin().setAlwaysOnTop(wantTop, wantTop ? 'screen-saver' : 'normal');
        },
      },
    });

    app.on('before-quit', () => {
      globalThis.__quitting = true;
      // 用户主动退出(托盘)不算"启动早期崩溃",标记本次健康,避免下次误降级。
      if (!globalThis.__gpuSafeEngaged) writeSentinel({ startedAt: bootStartedAt, stable: true });
      clearStableTimer();
      scheduler?.stop();
      stopFullscreenWatch();
      // 断开云端实时语音连接(含取消在途重连)
      try { rtClient?.close(); } catch {}
      // 回收本地语音后端整棵进程树(含 Python 自拉的 RVC 孙子进程),不留孤儿占 8797/5050
      try { backendSup?.stopSync(); } catch {}
      // 显式回收常驻 PowerShell:仅靠 process.on('exit') 在强杀/异常退出时不会触发
      try {
        require('./system-ctl.cjs').dispose();
      } catch {}
      saveMemNow(); // 防抖窗口内的最后一条记忆同步落盘,退出不丢
    });
    app.on('window-all-closed', () => {
      // 保持在托盘常驻,由托盘"退出"结束进程
    });
  });
}
