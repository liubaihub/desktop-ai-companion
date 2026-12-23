'use strict';
/**
 * memory-episode.cjs —— 情景记忆(L2)策略层,纯函数,可直接 node --test
 *
 * 与 memory-policy.cjs 同风格:不 require electron,入参显式传 now,不做破坏性修改。
 * 职责四件:
 *   1. shouldArchive      —— 判断「这段会话该归档了吗」
 *   2. buildSummaryRequest —— 造归档用的 LLM 请求(防幻觉约束都写在这里)
 *   3. parseSummaryReply  —— 解析模型输出,容错优先,失败返回 null 交给降级
 *   4. selectEpisodes     —— 本轮该召回哪几条过往
 */

// buildFactTerms 优先复用项目里已有的实现(放到 src/main/ 下时自动生效),
// 取不到就用等价内置版兜底 —— 这样本文件单独拷到任何目录都能跑测试。
let buildFactTerms = (query) => {
  const s = String(query || '').trim().toLowerCase();
  if (!s) return [];
  const terms = new Set();
  for (const run of s.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    terms.add(run);
    for (let i = 0; i + 2 <= run.length; i++) terms.add(run.slice(i, i + 2));
  }
  for (const w of s.match(/[a-z0-9]{2,}/g) || []) terms.add(w);
  return [...terms];
};
try {
  buildFactTerms = require('./memory-policy.cjs').buildFactTerms || buildFactTerms;
} catch {}

const DAY_MS = 86400000;

// ---------- 1. 归档触发 ----------

/**
 * 是否该对刚结束的这段会话做归档。
 *
 * 触发条件(三选一):
 *   · 空闲超过 idleMs(说明这段会话已经结束,不会再有下文)
 *   · 累计未归档轮数超过 maxPendingTurns(超长会话强制切段,避免一次塞太多原文)
 *   · force=true(应用退出前 / 手动触发)
 *
 * @param {{lastTs?:number, pendingTurns?:number}} state
 * @param {{now?:number, idleMs?:number, maxPendingTurns?:number, force?:boolean}} opts
 */
function shouldArchive(state = {}, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const idleMs = Number(opts.idleMs) || 120 * 60 * 1000;
  const maxPendingTurns = Number(opts.maxPendingTurns) || 30;
  if (opts.force) return true;

  const lastTs = Number(state.lastTs) || 0;
  if (lastTs && now - lastTs > idleMs) return true;

  const pendingTurns = Number(state.pendingTurns) || 0;
  return pendingTurns >= maxPendingTurns;
}

// ---------- 2. 造归档请求 ----------

/**
 * 造一次「记忆压缩」请求。注意:不带人格 prompt、不带历史,是一个干净的独立请求。
 *
 * 防幻觉的三条硬约束写死在 system 里:
 *   · 只基于原文,禁止补充
 *   · facts 只写用户明确说出口的,最多 3 条
 *   · 没值得记的就返回空
 *
 * @param {Array<{role:string, content:string, ts?:number}>} messages 本段会话原文
 * @returns {{system:string, user:string, temperature:number, maxTokens:number}}
 */
function buildSummaryRequest(messages, opts = {}) {
  const chars = Number(opts.maxSourceChars) || 3000;
  const lines = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const who = m.role === 'user' ? '老大' : '你';
    lines.push(`${who}: ${String(m.content ?? '').slice(0, 300)}`);
  }
  const body = lines.join('\n');

  const system = [
    '你是记忆压缩器,负责把一段对话压缩成将来能回忆起来的条目。',
    '严格约束:',
    '1. 只依据给定的对话原文,禁止添加原文没有的信息、禁止推测、禁止脑补因果;',
    '2. summary 用第二人称写给「你」自己看(如「和老大聊了…」),不超过 80 字,保留具体名词和数字;',
    '3. facts 只写老大明确说出口的、将来仍成立的事实(如身份、偏好、正在做的事),最多 3 条,没有就留空数组;',
    '4. topics 是最多 5 个关键词,用于将来检索;',
    '5. 只输出一个 JSON 对象,不要解释、不要 Markdown 代码块。',
  ].join('\n');

  const user = [
    '对话原文如下:',
    '---',
    body.slice(-chars),
    '---',
    '输出格式:{"summary":"...","topics":["..."],"facts":["..."]}',
  ].join('\n');

  return { system, user, temperature: 0.2, maxTokens: 300 };
}

// ---------- 3. 解析与降级 ----------

/**
 * 解析模型输出。容错优先:代码块包裹、前后废话、非法 JSON 一律尝试抢救,
 * 实在不行返回 null(调用方走规则降级),绝不抛错打断对话链路。
 *
 * @returns {{summary:string, topics:string[], facts:string[]}|null}
 */
function parseSummaryReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;

  // 剥 ```json ... ``` 包裹
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;

  // 从第一个 { 到最后一个 },容忍前后废话
  const s = candidate.indexOf('{');
  const e = candidate.lastIndexOf('}');
  if (s < 0 || e <= s) return null;

  let obj;
  try {
    obj = JSON.parse(candidate.slice(s, e + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const summary = String(obj.summary ?? '').trim().slice(0, 200);
  const pickList = (v, n, len) =>
    (Array.isArray(v) ? v : [])
      .map((x) => String(x ?? '').trim().slice(0, len))
      .filter(Boolean)
      .slice(0, n);

  const topics = pickList(obj.topics, 5, 20);
  const facts = pickList(obj.facts, 3, 120);
  if (!summary && !topics.length && !facts.length) return null;
  return { summary, topics, facts };
}

/**
 * 规则降级摘要:LLM 不可用 / 超时 / 解析失败时用。
 * 只拼关键词,不做任何推断 —— 粗糙但绝不会编造。
 */
function fallbackSummary(messages, opts = {}) {
  const take = Number(opts.take) || 6;
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role !== 'user') continue;
    const c = String(m.content ?? '').trim().slice(0, 30);
    if (c) out.push(c);
    if (out.length >= take) break;
  }
  if (!out.length) return null;
  return { summary: `聊了:${out.join('、')}`, topics: [], facts: [] };
}

// ---------- 4. 召回 ----------

/**
 * 识别用户话里的时间指代,用于给对应时间段的 episode 加权。
 * 「上次/昨天/上周」→ recent;「第一次/最开始/刚认识」→ oldest。
 */
function detectTimeHint(query) {
  const q = String(query || '');
  if (/上次|上回|昨天|前天|前几天|上周|上周[一二三四五六日天]|最近/.test(q)) return 'recent';
  if (/第一次|最开始|起初|刚认识|一开始/.test(q)) return 'oldest';
  return null;
}

/**
 * 单条 episode 打分:关键词命中 > 时间邻近 > 重要度。
 * 时间衰减用 14 天半衰(比 facts 的 7 天更缓 —— 情景记忆衰减太快就没东西可召回了)。
 */
function scoreEpisode(ep, terms, now, opts = {}) {
  const hint = opts.hint || null;
  const text = `${String(ep?.summary || '')} ${(Array.isArray(ep?.topics) ? ep.topics : []).join(' ')}`.toLowerCase();
  const ageDays = Math.max(0, (now - (Number(ep?.endTs) || Number(ep?.startTs) || 0)) / DAY_MS);

  let kw = 0;
  if (terms.length && text.trim()) {
    for (const t of terms) if (text.includes(t)) kw += 1;
    kw = Math.min(1, kw / 2);
  }

  let recency = 1 / (1 + ageDays / 14);
  // 时间指代只在确有其事(kw > 0)时才加权:否则「最旧但完全不相关」的条目
  // 会靠着年龄分挤掉真正命中的条目。
  if (kw > 0) {
    if (hint === 'recent') recency += ageDays <= 3 ? 0.6 : 0;
    if (hint === 'oldest') recency = 1 / (1 + 1 / (1 + ageDays));
  }

  const salience = Math.min(1, Math.max(0, Number(ep?.salience) || 0)) * 0.3;
  // recency 与 kw 挂钩:没命中关键词的条目,光靠「新」不该压过命中的
  return kw * 2 + recency * (0.5 + kw) + salience;
}

/**
 * 挑出本轮要注入的 episodes。
 * @param {Array<object>} episodes
 * @param {string} query 用户本轮输入
 * @param {{now?:number, limit?:number}} opts
 * @returns {Array<object>} 按时间正序(便于阅读)
 */
function selectEpisodes(episodes, query, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const limit = Math.max(0, Math.floor(opts.limit ?? 5));
  if (!Array.isArray(episodes) || !episodes.length || !limit) return [];

  const terms = buildFactTerms(query).map((t) => t.toLowerCase());
  const hint = detectTimeHint(query);
  const epText = (ep) =>
    `${String(ep?.summary || '')} ${(Array.isArray(ep?.topics) ? ep.topics : []).join(' ')}`.toLowerCase();

  return episodes
    .filter((ep) => ep && typeof ep === 'object')
    .map((ep, i) => ({
      ep,
      i,
      // 关键词命中是硬门槛:命中的永远排在没命中的前面,不足时再用后者补位
      kwHit: terms.length ? terms.some((t) => epText(ep).includes(t)) : false,
      s: scoreEpisode(ep, terms, now, { hint }),
    }))
    .sort((a, b) => (b.kwHit ? 1 : 0) - (a.kwHit ? 1 : 0) || b.s - a.s || a.i - b.i)
    .slice(0, limit)
    .sort((a, b) => (Number(a.ep.startTs) || 0) - (Number(b.ep.startTs) || 0))
    .map((x) => x.ep);
}

/**
 * 把 episodes 渲染成注入 system prompt 的文本。
 * 「你记得的过往」这个措辞是刻意选的 —— 让模型进入回忆语境,而不是在读检索结果。
 */
function renderEpisodes(episodes, opts = {}) {
  const maxChars = Number(opts.maxChars) || 80;
  // now 可显式传入:一是单测能固定时间,二是「几天前」的措辞要与真正注入的那一刻一致
  const now = Number(opts.now) || Date.now();
  const lines = [];
  for (const ep of Array.isArray(episodes) ? episodes : []) {
    const text = String(ep?.summary || '').slice(0, maxChars);
    if (!text) continue;
    const d = new Date(Number(ep.startTs) || now);
    const days = Math.max(0, Math.round((now - Number(ep.startTs || 0)) / DAY_MS));
    const when = days <= 0 ? '今天' : days === 1 ? '昨天' : days < 30 ? `${days}天前` : `${d.getMonth() + 1}月${d.getDate()}日`;
    lines.push(`- ${when}:${text}`);
  }
  return lines.length ? `[你记得的过往]\n${lines.join('\n')}` : '';
}

module.exports = {
  shouldArchive,
  buildSummaryRequest,
  parseSummaryReply,
  fallbackSummary,
  detectTimeHint,
  scoreEpisode,
  selectEpisodes,
  renderEpisodes,
};
