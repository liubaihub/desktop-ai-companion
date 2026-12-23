'use strict';
/**
 * AI 语音助手 - Electron 主进程入口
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
const { app, BrowserWindow, ipcMain, protocol, net, session, screen, Notification, safeStorage, dialog, shell } = require('electron');

const { createTray } = require('./tray.cjs');
const { capturePrimaryScreen } = require('./screen-capture.cjs');
const { visionAsk, resolveIntentLLM, resolveOpenLLM, chatStream, INTENT_TOOLS } = require('./bigmodel-rest.cjs');
const { createRealtimeClient } = require('./realtime-client.cjs');
const { createLlmChain } = require('./llm-fallback.cjs');
const { buildChain, buildVisionProvider } = require('./llm-providers.cjs');
const { createSecretBox, isEncryptedValue } = require('./secret-box.cjs');
const { createMemoryCrypto } = require('./memory-crypto.cjs');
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
// task:run(本地正则/文字通道) 与 rt:tool-run(云端 function_call) 共用:同签名意图 4s 内只真执行一次
const runTaskDeduped = createDeduper(runTask);
const sysctl = require('./system-ctl.cjs');
const petSkins = require('./pet-skins.cjs');
const { importVrmFile } = require('./vrm-assets.cjs');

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

// ---------- GPU 崩溃自降级(双击图标也能在受限机器上启动) ----------
// 部分机器(GPU 驱动异常 / 沙箱被企业策略拦截)GPU 子进程会连续崩溃,最终
// "GPU process isn't usable" FATAL 闪退。策略:
//   - userData/gpu-safe-mode.flag 存在(或显式 COMPANION_SAFE_FLAGS=1)→ 直接以
//     no-sandbox + disable-gpu 软件渲染启动;
//   - 否则正常启动,但在启动窗口(20s)内一旦观测到 GPU 进程崩溃,立即落标记并
//     app.relaunch() 自重启降级一次。正常机器永不触发,零副作用。
// Explicit isolated profile for acceptance runs; never reads the normal user's keys or memory.
const TEST_PROFILE = process.env.COMPANION_TEST_PROFILE;
const COMPANION_DIR = () => TEST_PROFILE ? path.resolve(TEST_PROFILE) : path.join(app.getPath('appData'), 'ai-desktop-companion');
const SAFE_FLAG_FILE = () => path.join(COMPANION_DIR(), 'gpu-safe-mode.flag');
// 启动哨兵:记录"本次启动是否已稳定存活"。若上次启动写了 started 却没来得及写
// stable(进程在窗口就绪后 6s 内崩溃 / FATAL),下次双击即可判定本机启动早期会死,
// 自动持久化进入软件渲染兼容模式 —— 不依赖崩溃事件的派发时机。
const RUN_SENTINEL_FILE = () => path.join(COMPANION_DIR(), 'run-sentinel.json');
const STABLE_DELAY_MS = 6000;
let stableTimer = null;

function readSentinel() {
  try { return JSON.parse(fs.readFileSync(RUN_SENTINEL_FILE(), 'utf8')); } catch { return null; }
}
function writeSentinel(obj) {
  try { fs.writeFileSync(RUN_SENTINEL_FILE(), JSON.stringify(obj), 'utf8'); } catch {}
}
function armStableSentinel() {
  if (stableTimer) clearTimeout(stableTimer);
  // 两种模式都标记:窗口已创建且 6s 未崩即视为本次启动健康(兼容模式是"健康的软件渲染")。
  stableTimer = setTimeout(() => writeSentinel({ startedAt: bootStartedAt, stable: true }), STABLE_DELAY_MS);
}
// 上一次启动在"稳定窗口"内异常消失(典型即 GPU FATAL),且是几分钟内的新鲜记录。
function previousDiedEarly() {
  const s = readSentinel();
  if (!s || s.stable === true || !s.startedAt) return false;
  const ageMin = (Date.now() - s.startedAt) / 60000;
  return ageMin >= 0 && ageMin < 10;
}

const bootStartedAt = Date.now();
let gpuSafeMode = process.env.COMPANION_SAFE_FLAGS === '1';
if (!gpuSafeMode) {
  try {
    if (fs.existsSync(SAFE_FLAG_FILE())) {
      const content = fs.readFileSync(SAFE_FLAG_FILE(), 'utf8');
      if (content.includes('[auto]')) {
        // 0.9 起:历史版本自动写入的降级标记只信一次 —— 自动清除,给 GPU 再试一次。
        // 缘由:一次 0.2.x 时代的早期崩溃留下标记,让应用 15 天来一直禁 GPU 软件渲染,
        // 桌宠 Live2D 上线后变成 30fps 纯 CPU 光栅化(CPU 占用居高不下)。
        // 真有 GPU 问题:启动哨兵 6s 内观测到崩溃会再降级(写不带 [auto] 的持久标记),自愈闭环不变。
        fs.unlinkSync(SAFE_FLAG_FILE());
        console.error('[gpu] 自动降级标记已过期,清除后按 GPU 模式启动(若再崩会自动持久降级)。');
      } else {
        gpuSafeMode = true;
      }
    }
  } catch {}
}
// 第二层:即便没有持久标记,上一次启动早期崩过 → 本次直接降级并落持久标记。
if (!gpuSafeMode && previousDiedEarly()) {
  gpuSafeMode = true;
  try { fs.writeFileSync(SAFE_FLAG_FILE(), new Date().toISOString() + '\nprevious launch died before stable\n', 'utf8'); } catch {}
  console.error('[gpu] 检测到上次启动在稳定前退出,本次自动切换软件渲染兼容模式。');
}
// 非安全模式:埋下哨兵,并监听 GPU 崩溃(即时降级;事件派发得到时生效,派发不到由哨兵兜底)。
if (!gpuSafeMode) {
  writeSentinel({ startedAt: bootStartedAt, stable: false });
  const engageSafeModeAndRelaunch = (reason) => {
    if (globalThis.__gpuSafeEngaged) return;
    globalThis.__gpuSafeEngaged = true;
    console.error('[gpu] 启动期 GPU 不可用(', reason, '),落兼容标记并以软件渲染自重启。');
    // 不带 [auto]:持久降级标记,下次启动直接尊重(0.9 起 [auto] 标记会被自动清除,
    // 若降级标记也带 [auto] 会在真坏 GPU 的机器上无限"清→崩→清"循环)
    try { fs.writeFileSync(SAFE_FLAG_FILE(), new Date().toISOString() + '\n' + reason + '\n', 'utf8'); } catch {}
    try { app.relaunch(); } catch {}
    try { app.exit(0); } catch { try { app.quit(); } catch {} }
  };
  const onGone = (details) => {
    const type = String((details && details.type) || '');
    const reason = String((details && details.reason) || '');
    const isGpu = /GPU/i.test(type);
    const isFatalKind = ['crashed', 'abnormal-exit', 'launch-failed', 'oom'].includes(reason);
    if (!isGpu || !isFatalKind || globalThis.__quitting) return;
    engageSafeModeAndRelaunch('child-process-gone:' + reason);
  };
  app.on('child-process-gone', (_e, details) => onGone(details));
  // 旧版事件名(部分 Electron 版本对启动早期 GPU FATAL 只发这个)
  app.on('gpu-process-crashed', (_e, killed) =>
    engageSafeModeAndRelaunch('gpu-process-crashed:' + (killed ? 'killed' : 'crashed')));
  app.on('render-process-gone', (_e, details) => {
    if (details && /GPU/i.test(String(details.reason || ''))) {
      engageSafeModeAndRelaunch('render-gone:' + details.reason);
    }
  });
}
if (gpuSafeMode) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu');
}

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
    // 密文字段解密进内存;若发现明文密钥且加密可用,立即加密重写(一次性迁移)
    unlockSecrets(config);
    if (hasPlaintextSecrets(config) && secretBox?.isAvailable()) {
      saveConfig(config);
      console.error('[config] 已将明文密钥加密落盘(safeStorage)');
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
    fs.writeFileSync(store, JSON.stringify(toWrite, null, 2), 'utf8');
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

/** 载入后:密文字段解密进内存(解密失败置空,由 secretBox 告警) */
function unlockSecrets(cfg) {
  for (const p of SECRET_PATHS) {
    const v = cfgGetPath(cfg, p);
    if (isEncryptedValue(v)) cfgSetPath(cfg, p, secretBox ? secretBox.unlock(v) : '');
  }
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

/** 是否存在待迁移的明文密钥 */
function hasPlaintextSecrets(cfg) {
  return SECRET_PATHS.some((p) => {
    const v = cfgGetPath(cfg, p);
    return typeof v === 'string' && v && !isEncryptedValue(v);
  });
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
  config,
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

/** 一次归档:先同步记账(markArchived),再异步跑 LLM;失败一律降级为规则摘要 */
function archiveSegment(segment) {
  if (!Array.isArray(segment) || !segment.length) return;
  memStore.markArchived(); // 同步:无论成败这段都不再重复归档
  // 立即落盘而不是等 400ms 防抖:真机踩过 —— 归档刚起步进程就崩(GPU FATAL),
  // archivedTurns 没写下去,下次启动把同一段再归档一遍,于是多出一条重复的「过往」。
  // 代价是崩在归档中途会丢这一段的摘要(原始 history 仍在磁盘),比重复记忆可接受。
  memStore.saveNow();
  if (archiveBusy) return; // 串行化:同时只跑一次,避免并发写同一批 episodes
  archiveBusy = true;
  archiveSegmentAsync(segment)
    .catch((err) => {
      memLog('warn', '[memory] 归档异常:', err?.message);
    })
    .finally(() => { archiveBusy = false; });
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
  if (!parsed || !String(parsed.summary || '').trim()) return;

  const ep = memStore.addEpisode({
    startTs,
    endTs,
    turns,
    summary: parsed.summary,
    topics: parsed.topics || [],
    // 段越长说明聊得越久,默认给稍高的显著度(0.5 起,最多 0.9)
    salience: Math.min(0.9, 0.5 + turns / 100),
  });
  if (!ep) return;

  // 同一次 LLM 调用顺带抽出的长期事实,零额外成本写入(source:'auto' 可被淘汰)
  for (const t of parsed.facts || []) {
    memStore.addFact(t, { source: 'auto', ts: endTs });
  }
  memLog('info', '[memory] 已归档一段会话:', `${turns} 轮 ->`, ep.summary.slice(0, 40));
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

let win = null;
let subWin = null; // 独立字幕气泡窗(收起状态的字幕显示层,不拦鼠标)
let lastSubHtml = ''; // 字幕窗最近一次内容(加载完成时重发,防首帧丢失)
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

// ---------- 对话大脑(全模式唯一的文字模型入口) ----------
// requestId -> { abort, aborted } ;本地管线模式由渲染层调用,实时模式不经过这里。
const activeChats = new Map();
let chatSeq = 0;

/**
 * 文字模型链:主模型在前、可用备模型在后。
 * 端点解析(智谱/DeepSeek/任意 OpenAI 兼容中转、地址归一化、thinking 注入策略)
 * 全部收敛到 llm-providers.cjs,这里只做 config 透传,便于单测。
 */
function resolveProviderChain() {
  return buildChain(config);
}

// ---------- 桌宠皮肤库 ----------
/** 皮肤根目录:导入库固定在 userData;外部目录取设置(空则回落 D:\桌宠\皮肤,存在才启用) */
function petSkinRoots() {
  const importedRoot = path.join(app.getPath('userData'), 'petskins');
  let externalRoot = String(config.ui?.petSkinsDir || '').trim();
  if (!externalRoot && fs.existsSync(petSkins.DEFAULT_EXTERNAL_DIR)) externalRoot = petSkins.DEFAULT_EXTERNAL_DIR;
  const bundledRoot = IS_DEV ? path.join(__dirname, '..', 'renderer', 'public', 'pets') : path.join(DIST_DIR, 'pets');
  return { importedRoot, externalRoot, bundledRoot };
}

/**
 * 「打开X」万能解析(双模型链):网站→url / 软件→正式名 / 不确定→search。
 * 全链失败返回 null(task-runner 会落百度搜索兜底,绝不空手)。
 */
async function resolveOpenViaLLM(target) {
  for (const p of resolveProviderChain()) {
    try {
      const r = await resolveOpenLLM({
        apiBase: p.apiBase,
        apiKey: p.apiKey,
        model: p.model,
        target,
        extraBody: p.extraBody,
      });
      if (!r) return null;
      if (r.name === 'open_url' && r.args?.url) return { kind: 'url', value: String(r.args.url) };
      if (r.name === 'open_app' && r.args?.target) return { kind: 'app', name: String(r.args.target) };
      if (r.name === 'web_search') return { kind: 'search', query: String(r.args?.query || target) };
      return null;
    } catch (err) {
      logger?.warn('[open-llm]', `provider=${p.provider} 打开目标解析失败: ${err.message}`);
    }
  }
  return null;
}

/** 组装送模型的消息:system(persona+记忆) [+ 屏幕上下文] + 近期历史 + 本轮输入 */
function buildChatMessages({ text, context, extraMessages }) {
  const tail = String(text || '').trim();
  const messages = [{ role: 'system', content: buildInstructions({ query: tail }) }];
  if (context) messages.push({ role: 'system', content: String(context).slice(0, 800) });

  // 只在「当前会话」里取最近若干条:空闲超过 sessionIdleMinutes 就当作新会话,
  // 旧对话留磁盘作回顾但不进 prompt(避免隔夜串味 + 省 prefill 时间)。
  const hist = pickInjectableHistory(memData.history, {
    injectMax: Number(config.memory?.injectHistoryMax) || 8,
    sessionIdleMs: (Number(config.memory?.sessionIdleMinutes) || 120) * 60 * 1000,
  });
  // 指令路径若没有回写 assistant,history 里会出现连续的 user —— 模型看到的是三个人在说话。
  // 这里做兜底合并(不凭空编 assistant),真正的修法在写入侧。
  const paired = pairMessages(hist);
  // 渲染层会先把本轮用户句写进 history,这里剔掉尾部重复,避免同一句出现两次
  if (tail) {
    while (paired.length && paired[paired.length - 1].role === 'user' && paired[paired.length - 1].content === tail) {
      paired.pop();
    }
  }
  messages.push(...paired);
  if (Array.isArray(extraMessages)) messages.push(...extraMessages);
  if (tail) messages.push({ role: 'user', content: tail.slice(0, 2000) });
  return messages;
}

function abortChat(requestId, reason = 'user barge-in') {
  const entry = activeChats.get(requestId);
  if (!entry) return false;
  entry.aborted = true;
  try {
    entry.abort(reason);
  } catch {}
  return true;
}

// ---------- 渲染层事件转发 ----------
function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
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
  return backendSup.start(backendCtx());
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

// ---------- 窗口位置工具:夹取到"最近显示器"工作区内(支持多屏拖动) ----------
function clampToBounds({ x, y, width, height, display } = {}) {
  const disp =
    display || screen.getDisplayNearestPoint({ x: Math.round(x || 0), y: Math.round(y || 0) });
  const { workArea } = disp;
  const w = Math.min(width, workArea.width);
  const h = Math.min(height, workArea.height);
  return {
    x: Math.min(Math.max(workArea.x, x), workArea.x + workArea.width - w),
    y: Math.min(Math.max(workArea.y, y), workArea.y + workArea.height - h),
    width: w,
    height: h,
  };
}

// ---------- 窗口 ----------
function createWindow() {
  const orbPos = config.ui?.orbPos;
  const { workArea } = screenSafe();
  const w = ORB_SIZE.width;
  const h = ORB_SIZE.height;
  const fallback = {
    x: workArea.x + workArea.width - w - (config.ui?.marginRight ?? 24),
    y: workArea.y + workArea.height - h - (config.ui?.marginBottom ?? 20),
  };
  const pos = orbPos ? clampToBounds({ ...orbPos, width: w, height: h }) : fallback;
  const wantTop = config.ui?.alwaysOnTop !== false; // 悬浮球默认置顶

  win = new BrowserWindow({
    width: w,
    height: h,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    alwaysOnTop: wantTop,
    skipTaskbar: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    show: !config.ui?.startMinimized,
    backgroundColor: '#00000000',
    icon: app.isPackaged ? path.join(process.resourcesPath, 'icon.ico')
      : path.join(__dirname, '..', '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 只用 contextBridge/ipcRenderer,沙箱内可用 —— 开启以缩小攻击面
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (wantTop) win.setAlwaysOnTop(true, 'screen-saver');
  win.on('show', () => sendToRenderer('win:visibility', true));
  win.on('hide', () => sendToRenderer('win:visibility', false));
  win.webContents.on('did-finish-load', () => sendToRenderer('win:visibility', win.isVisible()));
  // 渲染层 console 落文件日志:warn/error 常驻(打包版没有 devtools,报错必须可查);
  // COMPANION_DEBUG=1 时全量转发到 stdout
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const loc = sourceId ? ` (${path.basename(String(sourceId))}:${line})` : '';
    if (process.env.COMPANION_DEBUG === '1') {
      console.log(`[renderer:${level}] ${message}${loc}`);
    }
    if (level >= 2) {
      try {
        const fn = level >= 3 ? logger?.error : logger?.warn;
        fn?.('[renderer]', String(message).slice(0, 300), loc);
      } catch {}
    }
  });
  win.on('close', (e) => {
    // 关闭窗口=隐藏到托盘,退出走托盘菜单
    if (!(globalThis.__quitting)) {
      e.preventDefault();
      win.hide();
    }
  });
  if (IS_DEV) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadURL(`${APP_SCHEME}://host/index.html`);
  }
}

function screenSafe() {
  return { workArea: screen.getPrimaryDisplay().workArea };
}

/**
 * 最小化到托盘（替代无边框窗口缺失的系统"最小化"）。
 * 点 ✕ 时:先用字幕气泡 + 托盘气泡明确告知"程序没退出",短暂停留后再隐藏,
 * 避免窗口瞬间全消失被误认为程序已关闭。
 */
let __minimizeBusy = false;
async function minimizeToTray({ notify = true } = {}) {
  if (!win || win.isDestroyed() || __minimizeBusy) return false;
  __minimizeBusy = true;
  try {
    if (notify) {
      // 1) 字幕气泡:借独立字幕窗先显示一句提示(窗口尚未隐藏,可正常定位)
      try {
        lastSubHtml = '🗕 已最小化到托盘,点托盘图标就能唤回';
        if (subWin && !subWin.isDestroyed()) {
          subWin.webContents.send('sub:content', lastSubHtml);
          positionSubtitle();
          subWin.showInactive();
        }
      } catch {}
      // 2) 托盘气泡:隐藏后仍持续提醒,这是"进程还在"的关键信号
      try {
        trayCtl?.displayBalloon?.({
          title: 'AI 语音助手仍在运行',
          content: '已最小化到托盘,点托盘图标唤回;右键选「退出」才会结束程序。',
        });
      } catch {}
      // 停留片刻让用户读到字幕,再隐藏(太短像没提示,太长像卡顿)
      await new Promise((r) => setTimeout(r, 1300));
    }
    win.hide();
    if (subWin && !subWin.isDestroyed()) subWin.hide();
  } finally {
    __minimizeBusy = false;
  }
  return true;
}

// ---------- 独立字幕气泡窗 ----------
// 收起状态的字幕不再把主窗撑大到 420px(避免闪烁/球位跳动),而是显示在
// 单独一个透明置顶小窗里:球旁右侧(右缘不够放左侧),跟随球移动,不拦鼠标。
function createSubtitleWindow() {
  subWin = new BrowserWindow({
    width: SUBTITLE_SIZE.width,
    height: SUBTITLE_SIZE.height,
    x: 0,
    y: 0,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false, // 绝不抢焦点
    alwaysOnTop: config.ui?.alwaysOnTop !== false,
    skipTaskbar: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (config.ui?.alwaysOnTop !== false) subWin.setAlwaysOnTop(true, 'screen-saver');
  // 字幕只是显示层,鼠标全部穿透(不挡用户点屏幕上的东西)
  subWin.setIgnoreMouseEvents(true, { forward: true });
  // 首帧可能错过内容推送,加载完成后若仍可见则重发一次
  subWin.webContents.on('did-finish-load', () => {
    if (lastSubHtml && subWin && !subWin.isDestroyed()) {
      subWin.webContents.send('sub:content', lastSubHtml);
    }
  });
  subWin.on('close', (e) => {
    if (!globalThis.__quitting) {
      e.preventDefault();
      subWin.hide();
    }
  });
  if (IS_DEV) {
    subWin.loadURL(`${process.env.VITE_DEV_SERVER_URL}?view=subtitle`);
  } else {
    subWin.loadURL(`${APP_SCHEME}://host/index.html?view=subtitle`);
  }
}

/** 把字幕窗摆到悬浮球旁边:默认球右侧,右侧放不下则左侧;垂直与球居中 */
function positionSubtitle() {
  if (!subWin || subWin.isDestroyed() || !win || win.isDestroyed() || !win.isVisible()) return;
  const [ow, oh] = win.getSize();
  const [ox, oy] = win.getPosition();
  const sw = SUBTITLE_SIZE.width;
  const sh = SUBTITLE_SIZE.height;
  const gap = 8;
  const wa = screen.getDisplayNearestPoint({ x: ox, y: oy }).workArea;
  let sx = ox + ow + gap;
  if (sx + sw > wa.x + wa.width) sx = ox - gap - sw;
  let sy = Math.round(oy + oh / 2 - sh / 2);
  sy = Math.min(Math.max(wa.y, sy), wa.y + wa.height - sh);
  subWin.setPosition(Math.max(wa.x, Math.round(sx)), sy);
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
}

// ---------- AI 指令兜底:LLM 工具调用 -> 本地意图 ----------
function llmToolToIntent({ name, args = {} }) {
  switch (name) {
    case 'open_app':
      return { type: 'open', target: args.target };
    case 'open_url':
      return { type: 'open', target: args.url };
    case 'trash_file':
      return { type: 'trash', target: args.target };
    case 'volume':
      if (args.action === 'query') return { type: 'volume_query' };
      if (args.action === 'up') return { type: 'volume_up' };
      if (args.action === 'down') return { type: 'volume_down' };
      if (args.action === 'mute') return { type: 'volume_mute' };
      if (args.action === 'unmute') return { type: 'volume_unmute' };
      if (typeof args.percent === 'number') return { type: 'volume_set', value: args.percent };
      return null;
    case 'brightness':
      if (args.action === 'query') return { type: 'brightness_query' };
      if (args.action === 'up') return { type: 'brightness_up' };
      if (args.action === 'down') return { type: 'brightness_down' };
      if (typeof args.percent === 'number') return { type: 'brightness_set', value: args.percent };
      return null;
    case 'screenshot':
      return { type: 'screenshot' };
    case 'lock_screen':
      return { type: 'lock' };
    case 'minimize_all':
      return { type: 'minimize_all' };
    case 'close_window':
      return { type: 'close_window' };
    case 'switch_window':
      return { type: 'switch_window' };
    case 'media':
      if (args.action === 'next') return { type: 'media_next' };
      if (args.action === 'prev') return { type: 'media_prev' };
      return { type: 'media_playpause' };
    case 'web_search':
      return { type: 'search_web', target: args.query };
    case 'weather':
      return { type: 'weather', target: args.city || null };
    case 'set_reminder': {
      // LLM 兜底补齐正则覆盖不到的提醒说法
      const at =
        typeof args.hour === 'number'
          ? { hour: args.hour, minute: typeof args.minute === 'number' ? args.minute : 0, dayOffset: Math.min(2, Math.max(0, args.dayOffset || 0)) }
          : undefined;
      return {
        type: 'reminder',
        note: args.note,
        ...(at ? { at } : typeof args.minutes === 'number' ? { delayMinutes: args.minutes } : {}),
      };
    }
    case 'remember_note':
      return { type: 'note', target: args.text };
    default:
      return null;
  }
}

// ---------- IPC ----------
function wireIpc() {
  // 密钥不跨 IPC 边界:渲染层只拿得到脱敏配置 + 各密钥"是否已配置"的布尔态
  ipcMain.handle('cfg:get', () => {
    const outConfig = maskSecrets(config);
    // 注入管线鉴权令牌(只进返回给渲染层的克隆,不写真实 config、不落盘、不进设置表单):
    // 渲染层 LocalPipelineSession 连接时作为 ?token= 携带,对端 Python 据此放行。
    if (pipelineAuth.authEnabled && pipelineAuth.token) {
      outConfig.localPipeline = outConfig.localPipeline || {};
      outConfig.localPipeline.wsToken = pipelineAuth.token;
    }
    return {
      config: outConfig,
      secretState: secretState(config),
      paths: { userData: app.getPath('userData'), configStore: configStorePath() },
      resolvedMode: resolveMode(),
    };
  });

  ipcMain.handle('cfg:save', (_e, patch) => {
    config = deepMerge(config, patch);
    const result = saveConfig(config);
    // 保存成功后回传完整新配置(含注入的 wsToken,不落盘),供渲染层"保存即热生效",
    // 不必强制重启应用。复用 cfg:get 同一套脱敏/令牌注入口径。
    if (result?.ok) {
      const outConfig = maskSecrets(config);
      if (pipelineAuth.authEnabled && pipelineAuth.token) {
        outConfig.localPipeline = outConfig.localPipeline || {};
        outConfig.localPipeline.wsToken = pipelineAuth.token;
      }
      result.config = outConfig;
    }
    return result;
  });

  /** 记忆读取。limit 限制回传条数(首屏只要概览时别把 200 条全搬到渲染层) */
  ipcMain.handle('mem:get', (_e, { historyLimit, factsLimit, episodesLimit } = {}) => {
    const facts = Array.isArray(memData.facts) ? memData.facts : [];
    const history = Array.isArray(memData.history) ? memData.history : [];
    const episodes = Array.isArray(memData.episodes) ? memData.episodes : [];
    const hl = Math.max(0, Number(historyLimit) || 0);
    const fl = Math.max(0, Number(factsLimit) || 0);
    const el = Math.max(0, Number(episodesLimit) || 0);
    return {
      facts: fl ? facts.slice(-fl) : facts,
      history: hl ? history.slice(-hl) : history,
      // 过往:面板按时间倒序展示(最近的在前),注入时另按「关键词+时间」重新打分
      episodes: (el ? episodes.slice(-el) : episodes).slice().reverse(),
      // memory Policy 实际生效值:注入条数 != 磁盘条数,面板要显示对用户有意义的那一组
      policy: {
        maxHistory: Number(config.memory?.maxHistory) || 200,
        injectHistoryMax: Number(config.memory?.injectHistoryMax) || 8,
        injectFactsMax: Number(config.memory?.injectFactsMax) || 20,
        injectEpisodesMax: Number(config.memory?.injectEpisodesMax) || 5,
        sessionIdleMinutes: Number(config.memory?.sessionIdleMinutes) || 120,
      },
      totals: {
        facts: facts.length,
        history: history.length,
        episodes: episodes.length,
        reminders: Array.isArray(memData.reminders) ? memData.reminders.length : 0,
      },
      injected: buildInjectablePreview(),
    };
  });

  /** 当前这一轮真正会送进模型的东西(用于面板「我到底记住了什么」自查) */
  function buildInjectablePreview() {
    const hist = pickInjectableHistory(memData.history, {
      injectMax: Number(config.memory?.injectHistoryMax) || 8,
      sessionIdleMs: (Number(config.memory?.sessionIdleMinutes) || 120) * 60 * 1000,
    });
    return { history: hist, factsCount: Array.isArray(memData.facts) ? memData.facts.length : 0 };
  }

  ipcMain.handle('mem:add-fact', (_e, text) => addFactInternal(text));

  ipcMain.handle('mem:clear-facts', () => memStore.clearFacts());

  /** 删除一条错误的过往( hallucinated 摘要的可纠正性是验收红线 ) */
  ipcMain.handle('mem:remove-episode', (_e, id) => {
    const ok = memStore.removeEpisode(String(id || ''));
    if (ok) logger?.warn('[memory] 用户删除了一条过往记忆', String(id || ''));
    return ok;
  });

  /** 清空全部记忆:history + facts + episodes + reminders。用户对自己数据的最终控制权。 */
  ipcMain.handle('mem:clear-all', () => {
    // 必须走 store.clearAll():外部直接置空数组会让 archivedTurns 与实际长度失同步,
    // 之后的会话归档会切出错误的片段。
    const ok = memStore.clearAll();
    logger?.warn('[memory] 用户已清空全部记忆(facts/history/episodes/reminders)');
    return ok;
  });

  function addFactInternal(text) {
    // 统一走 store:归一化去重(「老大在做 AI 桌面伴侣」与去掉空格的写法算同一条)
    // + 按打分淘汰而不是硬丢头部,与自动抽取的 facts 共用一套口径。
    return memStore.addFact(text, { source: 'user' }).added;
  }

  ipcMain.handle('mem:add-history', (_e, { role, content }) => {
    if (!['user', 'assistant'].includes(role)) throw new Error('bad role');
    appendHistory(role, content);
    return true;
  });

  ipcMain.handle('screen:capture', async (_e, opts) => capturePrimaryScreen(opts));

  ipcMain.handle('vision:ask', async (_e, { imageDataUrl, question }) => {
    // 看屏幕默认走智谱视觉模型(独立一把 bigmodel 配置),与聊天大脑解耦:
    // 没配智谱 Key(例如大脑用的是中转站)时优雅降级,不影响聊天与本地指令。
    const vp = buildVisionProvider(config);
    if (!vp) throw new Error('未配置智谱视觉 Key:看屏幕需要在 bigmodel 配置一个智谱 Key');
    return visionAsk({
      apiBase: vp.apiBase,
      apiKey: vp.apiKey,
      model: vp.model,
      imageDataUrl,
      question: question || '请用不超过80个字简要描述屏幕上最重要的内容。',
    });
  });

  /** AI 指令兜底:正则没听懂时由 LLM 函数调用理解 -> 返回本地意图或 null */
  ipcMain.handle('intent:resolve', async (_e, { text }) => {
    // 与对话大脑同一条双模型链:主模型挂了/没配时自动落到备模型,
    // 让"只有 DeepSeek Key"的本地模式同样听得懂含糊说法。
    const chain = resolveProviderChain();
    for (const p of chain) {
      try {
        const r = await resolveIntentLLM({
          apiBase: p.apiBase,
          apiKey: p.apiKey,
          model: p.model,
          text,
          extraBody: p.extraBody,
        });
        // 模型明确判定"不是指令"就不必再问备模型;只有传输/服务端失败才继续下一个
        return r ? llmToolToIntent(r) : null;
      } catch (err) {
        logger?.warn('[intent]', `provider=${p.provider} 指令解析失败: ${err.message}`);
      }
    }
    return null;
  });

  /** 本地任务执行(打开/删除/系统控制/媒体/查询/提醒/速记);去重防"本地+云端工具"双执行 */
  ipcMain.handle('task:run', async (_e, payload) => {
    const res = await runTaskDeduped(payload || {}, {
      weatherCity: config.weather?.city || '',
      reminders: scheduler,
      addFact: addFactInternal,
      resolveOpenLLM: resolveOpenViaLLM,
    });
    // 记录本地刚执行过的类别:云端迟到的同类 function_call 会被抑制,防止覆盖本地结果
    const cat = intentCategory(payload?.type);
    if (cat && res?.ok && !res?.deduped) localIntentCats.set(cat, Date.now());
    return res;
  });

  /** 本机应用列表(设置页「本机应用」区块:查看/刷新) */
  ipcMain.handle('apps:list', (_e, opts = {}) => sysctl.startAppsList({ refresh: opts?.refresh === true }));

  // ---------- 桌宠皮肤 ----------
  ipcMain.handle('pet:list', () => petSkins.listSkins(petSkinRoots()));

  ipcMain.handle('pet:import', async () => {
    const roots = petSkinRoots();
    const r = await dialog.showOpenDialog(win, {
      title: '选择要导入的皮肤文件夹(内含 *.model3.json)',
      defaultPath: roots.externalRoot || roots.importedRoot,
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
    const src = r.filePaths[0];
    const check = petSkins.checkImportDir(src);
    if (!check.ok) {
      logger?.warn('[pet]', `导入被拒:${src} — ${check.reason}`);
      return { ok: false, reason: check.reason };
    }
    try {
      const dest = petSkins.uniqueImportDir(roots.importedRoot, path.basename(src));
      petSkins.copyDir(src, dest);
      logger?.info('[pet]', `皮肤已导入:${dest}`);
      return { ok: true, id: `imported/${path.basename(dest)}` };
    } catch (err) {
      logger?.warn('[pet]', `导入失败:${err.message}`);
      return { ok: false, reason: err.message };
    }
  });

  ipcMain.handle('pet:import-vrm', async () => {
    const result = await dialog.showOpenDialog(win, { title: '导入 3D 角色', properties: ['openFile'], filters: [{ name: 'VRM 角色', extensions: ['vrm'] }] });
    if (result.canceled || !result.filePaths?.length) return { ok: false, canceled: true };
    try { return { ok: true, ...importVrmFile(result.filePaths[0], petSkinRoots().importedRoot) }; }
    catch (err) { return { ok: false, reason: err.message }; }
  });

  ipcMain.handle('pet:open-folder', () => {
    const dir = petSkinRoots().importedRoot;
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir).then((r) => ({ ok: !r, error: r }));
  });

  /** 本地管线大脑:发起一次流式对话。增量走 chat:delta,结束 chat:done,异常 chat:error。
   *  历史/记忆由主进程单一组装;凭据只留在主进程,不再经 WebSocket 传给 Python。 */
  ipcMain.handle('chat:start', (_e, { text, context, requestId } = {}) => {
    const id = requestId || `c${++chatSeq}`;
    const chain = resolveProviderChain();
    if (!chain.length) {
      sendToRenderer('chat:error', {
        requestId: id,
        message: '未配置可用的文字模型端点:请到 ⚙️ 设置里选择服务商(智谱 / DeepSeek / 自定义中转)并填写接口地址、API Key、模型名称',
      });
      return { ok: false, requestId: id };
    }
    const messages = buildChatMessages({ text, context });
    const entry = { aborted: false, abort: null };
    activeChats.set(id, entry);
    // 链式执行:GLM 失败/首包超时自动切 DeepSeek(规则见 llm-fallback.cjs)
    const ftm = Math.max(0, Number(config.localPipeline?.llm?.firstTokenTimeoutMs ?? 8000));
    llmChain
      .run({ id, entry, chain, messages, firstTokenTimeoutMs: ftm })
      .catch((err) => logger?.error('[llm-fallback] 链式执行异常', err))
      .finally(() => activeChats.delete(id));
    return { ok: true, requestId: id };
  });

  /** 打断:掐断在途的文字模型流(不带 id = 全部) */
  ipcMain.on('chat:abort', (_e, requestId) => {
    if (requestId) {
      abortChat(requestId);
      return;
    }
    for (const id of [...activeChats.keys()]) abortChat(id);
  });

  /**
   * 端到端延迟埋点(本地管线重构计划 P4)。
   * 渲染层把各段耗时送回来统一入日志 —— 云模型选型能否兑现,唯一依据就是这些数字:
   * asr_final=ASR 定稿解码 · llm_first=大模型首包 · tts_first=首个音频包 · total=本轮可感知总耗时
   */
  ipcMain.on('diag:latency', (_e, m = {}) => {
    const ms = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : '-');
    logger?.info(
      '[latency]',
      `asr_final=${ms(m.asrMs)} llm_first=${ms(m.llmFirstMs)} tts_first=${ms(m.ttsFirstMs)} total=${ms(m.totalMs)} kind=${m.kind || 'chat'}`
    );
  });

  // ---- 悬浮球窗口尺寸/位置(渲染层按状态切换:球 / 球+字幕 / 面板) ----  // keep: 哪条边不动。'left'/'right' 水平锚,'top'/'bottom' 垂直锚;球固定在窗口左上,默认 'left-top'
  ipcMain.handle('win:set-size', (_e, { width, height, keep = 'left-top' }) => {
    if (!win || win.isDestroyed()) return false;
    const [oldW, oldH] = win.getSize();
    const [x, y] = win.getPosition();
    const w = Math.max(60, Math.min(Math.round(Number(width) || 84), 1200));
    const h = Math.max(60, Math.min(Math.round(Number(height) || 84), 1200));
    let nx = x;
    let ny = y;
    if (String(keep).includes('right')) nx = x + (oldW - w);
    if (String(keep).includes('bottom')) ny = y + (oldH - h);
    win.setBounds(clampToBounds({ x: nx, y: ny, width: w, height: h }));
    positionSubtitle();
    return true;
  });

  ipcMain.handle('win:get-bounds', () => (win && !win.isDestroyed() ? win.getBounds() : null));

  /** 最近显示器的工作区(供渲染层决定展开方向:右缘不够就向左展开) */
  ipcMain.handle('screen:work-area', (_e, { x, y } = {}) => {
    const wa = screen.getDisplayNearestPoint({ x: Math.round(x || 0), y: Math.round(y || 0) }).workArea;
    return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
  });

  ipcMain.handle('win:set-position', (_e, { x, y } = {}) => {
    if (!win || win.isDestroyed()) return false;
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return false;
    const [w, h] = win.getSize();
    win.setBounds(clampToBounds({ x: Math.round(Number(x)), y: Math.round(Number(y)), width: w, height: h }));
    positionSubtitle();
    return true;
  });

  ipcMain.handle('win:hide', (_e, opts = {}) => {
    // 统一走"最小化到托盘":带字幕 + 托盘气泡提示,默认通知;
    // 显式传 { silent:true } 时直接隐藏(供需要静默收起的内部场景)。
    if (opts && opts.silent === true) {
      win?.hide();
      if (subWin && !subWin.isDestroyed()) subWin.hide();
      return true;
    }
    return minimizeToTray({ notify: true });
  });

  ipcMain.handle('win:toggle-visible', () => {
    if (!win) return false;
    if (win.isVisible()) {
      win.hide();
      subWin?.hide();
    } else {
      win.show();
    }
    return win.isVisible();
  });

  // ---- 独立字幕气泡窗 ----
  ipcMain.handle('sub:render', (_e, html) => {
    if (!subWin || subWin.isDestroyed()) return false;
    lastSubHtml = String(html || '');
    subWin.webContents.send('sub:content', lastSubHtml);
    return true;
  });
  ipcMain.handle('sub:show', () => {
    if (!subWin || subWin.isDestroyed()) return false;
    positionSubtitle(); // 先摆位再显示,避免闪现到 0,0
    if (!subWin.isVisible()) subWin.showInactive();
    return true;
  });
  ipcMain.handle('sub:hide', () => {
    if (subWin && !subWin.isDestroyed()) subWin.hide();
    return true;
  });

  // 本地语音后端状态 / 手动重启(渲染层据此显示"正在启动本地语音引擎")
  ipcMain.handle('pipeline:status', () => {
    const s = backendSup?.status || 'idle';
    let locate = null;
    if (backendSup) {
      const r = backendSup.locate(backendCtx());
      locate = { ok: r.ok, reason: r.reason, candidates: r.candidates };
    }
    return { status: s, autoStart: config.localPipeline?.autoStart !== false, locate };
  });
  ipcMain.handle('pipeline:restart', async () => {
    try {
      if (backendSup) await backendSup.stop();
    } catch {}
    return startBackend();
  });

  /** 渲染层切回本地模式时按需拉起 Python 后端(supervisor.start 对 ready/starting 幂等) */
  ipcMain.handle('pipeline:ensure', async () => {
    if (config.localPipeline?.autoStart === false) return { ok: false, reason: 'auto-start-disabled' };
    try {
      await startBackend();
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
    return { ok: true, status: backendSup?.status || 'idle' };
  });

  // ---- 云端实时语音(StepFun Realtime):传输代理,协议语义在渲染层 ----
  ipcMain.handle('rt:connect', async () => {
    const apiKey = config.realtime?.apiKey || '';
    if (!apiKey) return { ok: false, error: '未配置阶跃星辰 API Key:请到 ⚙️「云端实时语音」填写' };
    // 初连重试 3 次:实测 api.stepfun.com 的 CDN 节点存在间歇性丢包(TCP 偶发 ETIMEDOUT),
    // 会话内的掉线由传输层退避重连兜底,这里的重试只覆盖"第一次连不上"的窗口。
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await realtimeClient().connect({
          apiKey,
          model: config.realtime?.model || 'stepaudio-3-realtime-preview',
          apiBase: config.realtime?.apiBase || '',
        });
        return { ok: true };
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return { ok: false, error: lastErr?.message || String(lastErr) };
  });
  ipcMain.on('rt:send', (_e, event) => {
    // 轻校验:只放行带 type 的 JSON 对象(音频分片约几 KB;上限防滥用)
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type.length > 64) return;
    try {
      if (JSON.stringify(event).length > 2 * 1024 * 1024) return;
    } catch {
      return;
    }
    realtimeClient().send(event);
  });
  ipcMain.on('rt:close', () => rtClient?.close());
  ipcMain.handle('rt:state', () => ({
    connected: rtClient?.connected || false,
    model: config.realtime?.model || '',
  }));
  ipcMain.handle('rt:session-config', () => ({
    instructions: buildInstructions({ realtime: true }),
    tools: realtimeToolDefs(),
  }));

  /** 云端 function_call 执行桥:与 AI 指令兜底同一套 工具->意图->task-runner 映射 */
  ipcMain.handle('rt:tool-run', async (_e, { name, args } = {}) => {
    const intent = llmToolToIntent({ name: String(name || ''), args: args || {} });
    if (!intent) {
      logger?.info('[rt-tool]', `未映射的工具调用 name=${String(name || '')}`);
      return { ok: false, spoken: '这个操作我还没有学会。' };
    }
    // 类别级抑制:本地快速通道刚执行过同类指令,云端迟到的调用直接跳过(实测模型晚 ~9s
    // 才发 function_call,且参数可能是它自己猜的值,会把本地刚调好的音量又覆盖掉)
    const cat = intentCategory(intent.type);
    if (cat && Date.now() - (localIntentCats.get(cat) || 0) < SUPPRESS_TTL_MS) {
      logger?.info('[rt-tool]', `${name} 在本地执行后 ${SUPPRESS_TTL_MS}ms 内迟到,已跳过`);
      return { ok: true, spoken: '这一步我刚刚已经执行过了。' };
    }
    try {
      const res = await runTaskDeduped(intent, {
        weatherCity: config.weather?.city || '',
        reminders: scheduler,
        addFact: addFactInternal,
        resolveOpenLLM: resolveOpenViaLLM,
      });
      logger?.info(
        '[rt-tool]',
        `${name} ${JSON.stringify(args || {}).slice(0, 100)} -> ${res?.ok ? 'ok' : 'fail'}${res?.deduped ? '(4s内重复,复用上次结果)' : ''} "${String(res?.spoken || '').slice(0, 40)}"`,
      );
      return { ok: !!res?.ok, spoken: res?.spoken || (res?.ok ? '办好了~' : '没办成…') };
    } catch (err) {
      logger?.warn('[rt-tool]', `${name} 执行异常: ${err?.message || err}`);
      return { ok: false, spoken: `任务执行出错:${err?.message || err}` };
    }
  });

  /**
   * 诊断元数据落盘。**只接受显式白名单字段**(数值/布尔/事件名),
   * 从源头上杜绝把对话正文写进明文日志 —— 那会毁掉记忆加密的隐私初衷。
   */
  const DIAG_FIELDS = { ev: 'str', len: 'num', ms: 'num', peak: 'num', noise: 'bool', str: 'str' };
  ipcMain.on('diag:note', (_e, p) => {
    try {
      if (!p || typeof p !== 'object') return;
      const safe = {};
      for (const [k, kind] of Object.entries(DIAG_FIELDS)) {
        const v = p[k];
        if (kind === 'num' && typeof v === 'number' && Number.isFinite(v)) safe[k] = v;
        else if (kind === 'bool' && typeof v === 'boolean') safe[k] = v;
        else if (kind === 'str' && typeof v === 'string' && v.length <= 160) safe[k] = v;
      }
      if (Object.keys(safe).length) logger?.info('[diag]', JSON.stringify(safe));
    } catch {}
  });

  ipcMain.handle('app:quit', () => {
    saveMemNow();
    globalThis.__quitting = true;
    app.quit();
    return true;
  });

  ipcMain.handle('shell:open-external', (_e, url) => {
    try {
      const u = new URL(url);
      if (['https:', 'http:'].includes(u.protocol)) require('electron').shell.openExternal(u.href);
      return true;
    } catch {
      return false;
    }
  });
}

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
    win?.show();
  });

  app.whenReady().then(() => {
    // 密钥落盘加密(Windows 走 DPAPI);须在 app ready 后创建
    secretBox = createSecretBox({
      isAvailable: () => {
        try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
      },
      encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, 'base64')),
      warn: (msg) => console.error('[config]', msg),
    });
    // 记忆 history 加密(与密钥同源一套 safeStorage,四处都用同一份 DPAPI)
    memCrypto = createMemoryCrypto({
      isAvailable: () => {
        try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
      },
      encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
      decrypt: (b64) => safeStorage.decryptString(Buffer.from(b64, 'base64')),
      warn: (msg) => console.error('[memory]', msg),
    });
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

    registerProtocolHandler();
    grantPermissions();
    wireIpc();

    // 本地定时提醒(数据随记忆持久化)
    scheduler = new ReminderScheduler({
      getStore: () => memData,
      persist: saveMemSoon,
      notify: (note) => {
        try {
          if (Notification.isSupported()) {
            new Notification({ title: 'AI 语音助手', body: String(note || ''), silent: false }).show();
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
      win,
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
          if (!win || win.isDestroyed()) return;
          const wantTop = config.ui?.alwaysOnTop !== false;
          win.setAlwaysOnTop(wantTop, wantTop ? 'screen-saver' : 'normal');
          if (subWin && !subWin.isDestroyed()) subWin.setAlwaysOnTop(wantTop, wantTop ? 'screen-saver' : 'normal');
        },
      },
    });

    app.on('before-quit', () => {
      globalThis.__quitting = true;
      // 用户主动退出(托盘)不算"启动早期崩溃",标记本次健康,避免下次误降级。
      if (!globalThis.__gpuSafeEngaged) writeSentinel({ startedAt: bootStartedAt, stable: true });
      if (stableTimer) clearTimeout(stableTimer);
      scheduler?.stop();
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
