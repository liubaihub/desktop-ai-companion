'use strict';
/**
 * 对话大脑:文字模型链、消息组装、打断和工具到意图的映射。
 * 从 main.cjs 原样搬出,配置/记忆/日志在调用时读取。
 */
const { buildChain } = require('./llm-providers.cjs');
const { resolveOpenLLM } = require('./bigmodel-rest.cjs');
const { pickInjectableHistory, pairMessages } = require('./memory-policy.cjs');

let deps = {
  getConfig: () => ({}),
  getLogger: () => null,
  getMemData: () => ({ history: [] }),
  buildInstructions: () => '',
};

function initChatOrchestrator(next) {
  deps = { ...deps, ...next };
}

// requestId -> { abort, aborted } ;本地管线模式由渲染层调用,实时模式不经过这里。
const activeChats = new Map();
let chatSeq = 0;

function nextChatId() {
  return `c${++chatSeq}`;
}

/**
 * 文字模型链:主模型在前、可用备模型在后。
 * 端点解析(智谱/DeepSeek/任意 OpenAI 兼容中转、地址归一化、thinking 注入策略)
 * 全部收敛到 llm-providers.cjs,这里只做 config 透传,便于单测。
 */
function resolveProviderChain() {
  return buildChain(deps.getConfig());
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
      deps.getLogger()?.warn('[open-llm]', `provider=${p.provider} 打开目标解析失败: ${err.message}`);
    }
  }
  return null;
}

/** 组装送模型的消息:system(persona+记忆) [+ 屏幕上下文] + 近期历史 + 本轮输入 */
function buildChatMessages({ text, context, extraMessages }) {
  const config = deps.getConfig();
  const memData = deps.getMemData();
  const tail = String(text || '').trim();
  const messages = [{ role: 'system', content: deps.buildInstructions({ query: tail }) }];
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
        ...(args.repeat === 'daily' ? { repeat: 'daily' } : {}),
        ...(at ? { at } : typeof args.minutes === 'number' ? { delayMinutes: args.minutes } : {}),
      };
    }
    case 'remember_note':
      return { type: 'note', target: args.text };
    default:
      return null;
  }
}

module.exports = {
  initChatOrchestrator,
  activeChats,
  nextChatId,
  resolveProviderChain,
  resolveOpenViaLLM,
  buildChatMessages,
  abortChat,
  llmToolToIntent,
};
