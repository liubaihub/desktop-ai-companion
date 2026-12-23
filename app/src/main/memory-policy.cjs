'use strict';
/**
 * memory-policy.cjs —— 纯策略层(不 require electron,可被 node --test 直接单测)
 *
 * 承载三类"易变策略",把它们从 main.cjs 的电子流程里抽出来:
 *   1. 云端模型选型与旧 ID 迁移(MODEL_POLICY / migrateModelIds)
 *   2. 对话历史的注入窗口与角色配对(pickInjectableHistory / pairMessages)
 *   3. 长期事实 facts 的打分挑选(selectFacts / buildFactTerms)
 *
 * 设计口径:
 * · 全部为纯函数,入参显式传入 now,便于测试与回放;
 * · 对历史/事实不做破坏性修改,只返回新的数组;
 * · 老数据缺字段(无 ts / 无 role)一律按"可用"处理,绝不抛错。
 */

// ---------- 1. 云端模型策略 ----------

/**
 * 主力/兜底/视觉三个模型的现行 ID。
 * 语音助手是「单人低频 + 极低延迟敏感」场景,故选型只看三件事:首包、口语自然度、工具调用。
 * · glm-4.7-flash   : 免费档,200K 上下文,日常闲聊 + 指令兜底
 * · glm-4-flash-250414 : 免费旧版,首包极快(实测 ~0.4s),与 4.7 不同限流池,
 *                       专做免费档排队(1305)时的秒切备胎;工具调用可用
 * · glm-4.6v-flash  : 免费档视觉模型,屏幕理解
 * 注:glm-4.7-flashx 是付费版,未开通付费的 Key 切过去会失败,故不用作默认备胎。
 */
const MODEL_POLICY = Object.freeze({
  chatModel: 'glm-4.7-flash',
  fallbackModel: 'glm-4-flash-250414',
  visionModel: 'glm-4.6v-flash',
  // 语音场景:链路已有 ASR 0.5s + TTS 首包 1.1s,大脑再卡 8 秒等于用户早走了
  firstTokenTimeoutMs: 3000,
});

/** 需要迁移的模型 ID(已下线/停服)。值为 null 表示"认得但不动它"。 */
const LEGACY_MODEL_MAP = Object.freeze({
  // glm-4-flash-250414 仍在免费服役(独立限流池),保留为备胎,不再迁移
  'glm-4-flash': MODEL_POLICY.chatModel,
  'glm-4v-flash': MODEL_POLICY.visionModel,
  // deepseek-flash 仍在提供服务,不在迁移表内
});

/** 参与模型 ID 迁移的配置路径(点分)。 */
const MODEL_PATHS = Object.freeze([
  'bigmodel.chatModel',
  'bigmodel.visionModel',
  'localPipeline.llm.model',
  'localPipeline.llm.fallback.model',
]);

/** 旧的看门狗默认值:只在仍是这个值时才升级(避免覆盖用户手调的结果)。 */
const LEGACY_FIRST_TOKEN_TIMEOUT_MS = 8000;

function getByPath(obj, dotted) {
  let cur = obj;
  for (const k of dotted.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function setByPath(obj, dotted, v) {
  const keys = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = v;
}

/**
 * 就地升级配置里的过期模型 ID / 首包超时。
 * @returns {string[]} 变更描述(空数组 = 无需迁移,调用方据此决定要不要回写磁盘)
 */
function migrateModelIds(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const changed = [];

  for (const p of MODEL_PATHS) {
    const cur = getByPath(cfg, p);
    if (typeof cur !== 'string' || !cur) continue;
    const next = LEGACY_MODEL_MAP[cur.trim().toLowerCase()];
    if (next && next !== cur) {
      setByPath(cfg, p, next);
      changed.push(`${p}: ${cur} -> ${next}`);
    }
  }

  // 兜底模型:模板默认值(provider=deepseek + model=deepseek-flash 且从未配过 Key / baseUrl)
  // 说明这家伙一直没用起来 —— 换成同 Key 的 GLM-4.7-FlashX,免费档被限流时才真的接得住。
  // 已经配了 DeepSeek Key 或自定义过端点的视为用户有意选择,一律不动。
  const fb = getByPath(cfg, 'localPipeline.llm.fallback');
  if (
    fb && typeof fb === 'object' &&
    String(fb.provider).toLowerCase() === 'deepseek' &&
    String(fb.model).toLowerCase() === 'deepseek-flash' &&
    !fb.apiKey && !fb.baseUrl
  ) {
    fb.provider = 'glm';
    fb.model = MODEL_POLICY.fallbackModel;
    changed.push(`localPipeline.llm.fallback: deepseek/deepseek-flash(未配置) -> glm/${MODEL_POLICY.fallbackModel}`);
  }

  const ft = getByPath(cfg, 'localPipeline.llm.firstTokenTimeoutMs');
  if (ft === LEGACY_FIRST_TOKEN_TIMEOUT_MS) {
    setByPath(cfg, 'localPipeline.llm.firstTokenTimeoutMs', MODEL_POLICY.firstTokenTimeoutMs);
    changed.push(`localPipeline.llm.firstTokenTimeoutMs: ${LEGACY_FIRST_TOKEN_TIMEOUT_MS} -> ${MODEL_POLICY.firstTokenTimeoutMs}`);
  }

  return changed;
}

// ---------- 2. 会话历史:注入窗口 + 角色配对 ----------

const HOUR_MS = 60 * 60 * 1000;

/**
 * 挑选本轮要送进模型的对话历史。
 *
 * 两条边界:
 * · 会话窗口 —— 相邻两条消息间隔超过 sessionIdleMs 即视为「新会话」,窗口内只保留最新会话的消息。
 *              旧对话仍留磁盘作回顾,但不进 prompt(既省 token 又避免串味)。
 * · 注入条数 —— 只取窗口内最近 injectMax 条。
 *
 * @param {Array<{role:string, content:string, ts?:number}>} history 磁盘上的全量历史(按时间正序)
 * @param {{now?:number, injectMax?:number, sessionIdleMs?:number}} opts
 * @returns {Array<{role:string, content:string}>}
 */
function pickInjectableHistory(history, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const injectMax = Math.max(0, Math.floor(opts.injectMax ?? 8));
  const sessionIdleMs = Math.max(0, Number(opts.sessionIdleMs) || 2 * HOUR_MS);
  if (!Array.isArray(history) || !injectMax) return [];

  // 裸查出可用于注入的消息(脏数据防御:无角色/无内容/非 user|assistant 一律跳过)
  const usable = [];
  for (const h of history) {
    if (!h || typeof h !== 'object') continue;
    if (h.role !== 'user' && h.role !== 'assistant') continue;
    const content = String(h.content ?? '').trim();
    if (!content) continue;
    usable.push({ role: h.role, content, ts: Number(h.ts) || now });
  }

  // 从尾部回溯找会话起点:usable[i-1] 与 usable[i] 之间出现超过空闲阈值的间隔,
  // 说明 i 之前属于旧会话(这里用 start=i 而非 i-1,否则会把 prev_session 的最后一条也算进来)。
  let start = 0;
  for (let i = usable.length - 1; i > 0; i--) {
    if (usable[i].ts - usable[i - 1].ts > sessionIdleMs) {
      start = i;
      break;
    }
  }
  const window = usable.slice(start);
  return window.slice(-injectMax).map((m) => ({ role: m.role, content: m.content.slice(0, 800) }));
}

/**
 * 角色配对:把连续同角色的消息并成一条。
 *
 * 语音助手的指令路径只会写 user(执行结果原先不回写 history),于是连下三条指令后
 * 送给模型的是「user / user / user」——模型看到的是三个人在说话,指代全部失效。
 * 这里做的是**兜底**:合并同角色相邻消息,而不是凭空编一条 assistant 占位
 * (占位等于向上下文里注入模型自己没说过的话)。真正的修法在写入侧:
 * 指令执行后把 res.spoken 补写为 assistant。
 */
function pairMessages(messages, { separator = '\n' } = {}) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = String(m.content ?? '').trim();
    if (!content) continue;
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content = `${prev.content}${separator}${content}`.slice(0, 2000);
    else out.push({ role: m.role, content: content.slice(0, 2000) });
  }
  return out;
}

// ---------- 3. 长期事实 facts 的打分挑选 ----------

/**
 * 从用户当前这句话里抽出用于命中 facts 的关键词组。
 * CJK 取连续片段本身与 2-gram,英文/数字取整个单词;过长句子不做细碎切分。
 */
function buildFactTerms(query) {
  const s = String(query || '').trim().toLowerCase();
  if (!s) return [];
  const terms = new Set();
  for (const run of s.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    terms.add(run);
    for (let i = 0; i + 2 <= run.length; i++) terms.add(run.slice(i, i + 2));
  }
  for (const w of s.match(/[a-z0-9]{2,}/g) || []) terms.add(w);
  return [...terms];
}

/**
 * facts 打分:关键词命中优先 > 使用频次 > 新鲜度衰减。
 * 单乘 ←: 温度衰减用一周半衰,保证"上周交代的事"仍能进榜,但不会一直压住今天的新事。
 */
function scoreFact(fact, terms, now) {
  const raw = String((fact && fact.text) || '');
  // 分词结果统一小写(见 buildFactTerms),匹配侧也必须小写,否则 "Project" 永远命中不了 "project"
  const text = raw.toLowerCase();
  const ageDays = Math.max(0, (now - (Number(fact?.ts) || 0)) / 86400000);
  const recency = 1 / (1 + ageDays / 7);
  let kw = 0;
  if (terms.length && text) {
    for (const t of terms) {
      if (text.includes(t)) kw += 1 / (1 + Math.max(0, text.length - t.length) / 20);
    }
    kw = Math.min(1, kw / 2);
  }
  const usage = Math.min(1, (Number(fact?.hitCount) || 0) / 10) * 0.3;
  return kw * 3 + usage + recency;
}

/**
 * 挑出本轮要注入 system prompt 的 facts。
 * @param {Array<{text:string, ts?:number, hitCount?:number}>} facts
 * @param {string} query 用户本轮输入(用于关键词加权)
 * @param {{now?:number, limit?:number}} opts
 * @returns {Array<object>} 命中的 fact 对象(按时间正序,便于阅读)
 */
function selectFacts(facts, query, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const limit = Math.max(0, Math.floor(opts.limit ?? 20));
  if (!Array.isArray(facts) || !facts.length || !limit) return [];
  const terms = buildFactTerms(query);
  return facts
    .filter((f) => f && String(f.text || '').trim())
    .map((f, i) => ({ f, i, s: scoreFact(f, terms, now) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .sort((a, b) => (Number(a.f.ts) || 0) - (Number(b.f.ts) || 0))
    .map((x) => x.f);
}

module.exports = {
  MODEL_POLICY,
  LEGACY_MODEL_MAP,
  MODEL_PATHS,
  migrateModelIds,
  pickInjectableHistory,
  pairMessages,
  buildFactTerms,
  scoreFact,
  selectFacts,
  getByPath,
  setByPath,
};
