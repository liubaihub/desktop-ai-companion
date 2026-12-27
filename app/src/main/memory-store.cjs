'use strict';
/**
 * memory-store.cjs —— 记忆持久层(从 main.cjs:459-544 抽出 + 扩 episodes / profile)
 *
 * 用法(在 main.cjs 里替换掉原来的 memData / loadMem / saveMemNow / appendHistory):
 *
 *   const store = createMemoryStore({
 *     dataFile: () => path.join(app.getPath('userData'), 'companion-data.json'),
 *     crypto: () => memCrypto,    // 惰性取值(app ready 后才建);也可直接传对象
 *     config,                     // 引用 config 对象,改配置后立即生效
 *     logger: console,
 *   });
 *   store.load();
 *   const memData = store.state;  // 引用稳定,可长期持有
 *   const { segment } = store.appendHistory('user', '今天怎么样');
 *   if (segment) archiveLater(segment);   // 异步归档,不要 await
 *
 * 设计口径(沿用项目现有约定):
 *   · history / episodes 走加密落盘(含对话原文),facts / profile 留明文可手改;
 *   · 老数据缺字段一律兜住,用「DEFAULTS 打底 + parsed 覆盖」展开,绝不抛错;
 *   · 写盘走 400ms 防抖,避免每轮对话都全量 stringify;
 *   · state 对象**引用永久稳定**:load() 原地合并而非重新赋值,
 *     这样 main.cjs 里 `memData = store.state` 拿到的引用永远有效(ReminderScheduler 也靠它)。
 */

const fs = require('fs');
const { isEncryptedValue } = require('./memory-crypto.cjs');

const DEFAULTS = () => ({
  facts: [],
  history: [],
  episodes: [],
  profile: null,
  reminders: [],
  createdAt: Date.now(),
  lastArchiveTs: 0,
  archivedTurns: 0,
});

/** 归一化 fact 文本,用于去重(去空白与常见标点、符号,统一小写) */
function normFact(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 抽取「是否已结束、待归档」的那段会话。
 * 两个触发条件满足其一即可:
 *   · 上一条消息距今超过 idleMs(这段会话已经结束);
 *   · 自上次归档以来攒够 maxPendingTurns 轮(超长会话强制切段,避免一次塞太多原文)。
 * @returns {Array|null}
 */
function pendingSegmentFrom(state, { now = Date.now(), idleMs, maxPendingTurns = 30, minTurns = 2 } = {}) {
  if (!Array.isArray(state.history) || !state.history.length) return null;
  const pending = state.history.length - (Number(state.archivedTurns) || 0);
  if (pending < Math.max(1, Number(minTurns) || 1)) return null;

  const last = state.history[state.history.length - 1];
  const lastTs = Number(last?.ts) || Number(state.lastArchiveTs) || 0;
  const idle = Number(idleMs);
  if (Number.isFinite(idle) && lastTs && now - lastTs > idle) {
    return state.history.slice(Number(state.archivedTurns) || 0);
  }
  if (pending >= Number(maxPendingTurns)) {
    return state.history.slice(Number(state.archivedTurns) || 0);
  }
  return null;
}

/**
 * 去掉重复过往:摘要相同且开始时间相差 6 小时内的只保留最早一条。
 *
 * 为什么会重复(真机踩过):归档刚起步进程就崩,「这段已归档」的记账没落盘,
 * 下次启动把同一段再压一遍。落盘时机已在调用方修掉,这里做兜底 ——
 * 顺带能在加载时自愈历史上已经产生的重复条目。
 */
function dedupeEpisodes(list) {
  if (!Array.isArray(list) || list.length < 2) return list;
  const kept = [];
  for (const ep of list) {
    const s = String(ep?.summary || '').trim();
    const ts = Number(ep?.startTs) || 0;
    const dup = s && kept.some((k) => String(k?.summary || '').trim() === s && Math.abs((Number(k?.startTs) || 0) - ts) < 6 * 3600 * 1000);
    if (!dup) kept.push(ep);
  }
  return kept;
}

function createMemoryStore({ dataFile, crypto = null, config = {}, logger = null } = {}) {
  if (typeof dataFile !== 'function') throw new Error('memory-store: dataFile 必须是函数');

  // state 引用一旦给出就不再替换(load 走原地合并),供 main.cjs 长期持有
  const state = DEFAULTS();
  let saveTimer = null;

  // crypto 允许传函数:main.cjs 里的 memCrypto 要等 app ready 才建,
  // 传对象会在解构那一刻就固化成 null,所以这里惰性取值。
  const cryptoOf = () => (typeof crypto === 'function' ? crypto() : crypto) || null;
  // config 同样允许传函数。main.cjs 会重新赋值 config,传对象会一直读到启动时那一份。
  const configOf = () => (typeof config === 'function' ? config() : config) || {};

  const log = (...a) => {
    if (logger && typeof logger.error === 'function') logger.error(...a);
  };

  // ---------- 读 ----------

  function backup(reason) {
    try {
      const bak = `${dataFile()}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(dataFile(), bak);
      log('[memory]', reason, '原文件已备份到', bak);
    } catch {}
  }

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(dataFile(), 'utf8');
    } catch {
      return; // 首次运行,无记忆文件
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      backup('记忆文件损坏');
      const bak = `${dataFile()}.bak`;
      try {
        parsed = JSON.parse(fs.readFileSync(bak, 'utf8'));
        log('[memory]', '记忆文件损坏,已改用上一份备份');
      } catch {
        return; // 没有可用备份:保留默认值,损坏文件已经另存
      }
    }
    if (!parsed || typeof parsed !== 'object') return;

    // 解密:密文字符串 -> 数组;本来就是明文数组 -> 原样返回;解密失败 -> null
    const c = cryptoOf();
    const take = (v) => {
      const u = c ? c.unlockHistory(v) : v;
      if (isEncryptedValue(v) && u === null) return null; // 解密失败(如换了 Windows 用户)
      return Array.isArray(u) ? u : [];
    };

    const history = take(parsed.history);
    const episodes = take(parsed.episodes);
    const decryptFailed = history === null || episodes === null;
    if (decryptFailed) backup('记忆解密失败');

    // 原地合并:保持 state 引用不变
    Object.assign(state, DEFAULTS(), parsed, {
      history: history || [],
      episodes: dedupeEpisodes(episodes || []),
      facts: Array.isArray(parsed.facts) ? parsed.facts : [],
    });

    // 老数据没有 source 字段:历史上 facts 只能由用户显式「记一下」产生,一律兜成 'user',
    // 否则 pruneFacts 的「用户显式记忆受保护」判定会漏掉它们(超 300 条时被误淘汰)。
    for (const f of state.facts) {
      if (f && typeof f === 'object' && f.source !== 'auto' && f.source !== 'user') f.source = 'user';
    }

    // 迁移:老明文数组或旧 enc:v1 密文 + 加密可用 -> 备份后立即按当前格式重写
    const hadPlainHistory = Array.isArray(parsed.history) && !isEncryptedValue(parsed.history);
    const hadPlainEpisodes = (Array.isArray(parsed.episodes) && !isEncryptedValue(parsed.episodes))
      || (parsed.episodes === undefined && state.episodes.length > 0);
    const hadLegacyHistory = typeof parsed.history === 'string' && parsed.history.startsWith('enc:v1:');
    const hadLegacyEpisodes = typeof parsed.episodes === 'string' && parsed.episodes.startsWith('enc:v1:');
    if ((hadPlainHistory || hadPlainEpisodes || hadLegacyHistory || hadLegacyEpisodes) && c?.isAvailable?.() && !decryptFailed) {
      try {
        backup(hadLegacyHistory || hadLegacyEpisodes ? '旧密文记忆迁移' : '明文记忆迁移加密');
        saveNow();
        log(hadLegacyHistory || hadLegacyEpisodes ? '[memory] 已将旧密文记忆改写为新格式' : '[memory] 已将明文记忆加密落盘');
      } catch (err) {
        log('[memory] 记忆迁移备份失败,保持原文件:', err.message);
      }
    }
  }

  // ---------- 写 ----------

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      const c = cryptoOf();
      const lock = (v) => (c && c.isAvailable?.() ? c.lockHistory(v) : v);
      // 只把 history / episodes 密文写进磁盘;内存中的 state 保持明文数组供链路使用
      const toWrite = { ...state, history: lock(state.history), episodes: lock(state.episodes) };
      const file = dataFile();
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(toWrite, null, 2), 'utf8');
      if (fs.existsSync(file)) {
        try { fs.copyFileSync(file, `${file}.bak`); } catch {}
      }
      try {
        fs.renameSync(tmp, file);
      } catch {
        fs.copyFileSync(tmp, file);
        fs.unlinkSync(tmp);
      }
    } catch (err) {
      log('[memory] 写入失败:', err.message);
    }
  }

  function saveSoon() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }

  // ---------- history ----------

  /**
   * 追加一条对话,并顺带判断「上一会话是否已结束、该归档」。
   * @returns {{segment: Array|null}} segment 非空 = 有一段待归档会话,
   *          调用方拿去跑 buildSummaryRequest;归档前先 markArchived()。
   */
  function appendHistory(role, content, { idleMs, now = Date.now() } = {}) {
    const memory = configOf().memory || {};
    const max = Number(memory.maxHistory) || 200;
    const idle = Number(idleMs ?? (Number(memory.sessionIdleMinutes) || 120) * 60 * 1000);
    const maxPendingTurns = Number(memory.episodeMaxPendingTurns) || 30;
    const minTurns = Number(memory.episodeMinTurns) || 2;

    const segment = pendingSegmentFrom(state, { now, idleMs: idle, maxPendingTurns, minTurns });

    state.history.push({ role, content: String(content).slice(0, 4000), ts: now });
    while (state.history.length > max) {
      state.history.shift();
      state.archivedTurns = Math.max(0, state.archivedTurns - 1);
    }
    saveSoon();
    return { segment };
  }

  /** 启动时补归档:隔夜后重开,昨天那段还压在 history 里没归档,不补就永远答不出「上次聊了啥」 */
  function pendingSegment({ now = Date.now() } = {}) {
    const memory = configOf().memory || {};
    const idle = (Number(memory.sessionIdleMinutes) || 120) * 60 * 1000;
    return pendingSegmentFrom(state, {
      now,
      idleMs: idle,
      maxPendingTurns: Number(memory.episodeMaxPendingTurns) || 30,
      minTurns: Number(memory.episodeMinTurns) || 2,
    });
  }

  function markArchived(turns) {
    if (Number.isFinite(turns)) {
      state.archivedTurns = Math.min(state.history.length, (Number(state.archivedTurns) || 0) + Math.max(0, turns));
    } else {
      state.archivedTurns = state.history.length;
    }
    state.lastArchiveTs = Date.now();
    saveSoon();
  }

  // ---------- facts ----------

  /**
   * 写入一条长期事实。已存在(归一化后互为包含)则只刷新 ts,不重复新增。
   * @returns {{added: boolean, fact: object|null}}
   */
  function addFact(text, { source = 'user', ts = Date.now() } = {}) {
    const t = String(text || '').trim().slice(0, 200);
    if (!t) return { added: false, fact: null };
    const n = normFact(t);
    for (const f of state.facts) {
      const fn = normFact(f?.text);
      if (fn && (fn === n || fn.includes(n) || n.includes(fn))) {
        // 新说法更具体时更新原文,避免「我喜欢猫,但是对猫毛过敏」被旧的「我喜欢猫」吃掉
        if (n.includes(fn) && n !== fn) f.text = t;
        f.ts = ts;
        f.source = f.source === 'user' ? 'user' : source;
        saveSoon();
        return { added: n.includes(fn) && n !== fn, fact: f };
      }
    }
    const fact = { text: t, ts, hitCount: 0, lastUsedAt: 0, source };
    state.facts.push(fact);
    pruneFacts();
    saveSoon();
    return { added: true, fact };
  }

  /** 超限时按「打分最低」淘汰;hitCount >= 5 的与用户显式记的受保护 */
  function pruneFacts() {
    const max = Number(configOf().memory?.factsMax) || 300;
    if (state.facts.length <= max) return;
    const now = Date.now();
    const scored = state.facts.map((f, i) => ({
      i,
      protected: (Number(f?.hitCount) || 0) >= 5 || f?.source === 'user',
      s: (Number(f?.hitCount) || 0) * 0.5
        + 1 / (1 + Math.max(0, (now - (Number(f?.ts) || 0)) / 86400000) / 30),
    }));
    const drop = scored
      .filter((x) => !x.protected)
      .sort((a, b) => a.s - b.s)
      .slice(0, state.facts.length - max)
      .map((x) => x.i);
    if (!drop.length) return;
    const kill = new Set(drop);
    state.facts = state.facts.filter((_, i) => !kill.has(i));
  }

  // ---------- episodes ----------

  function addEpisode(ep) {
    if (!ep || !String(ep.summary || '').trim()) return null;
    // 同一段被重复归档时直接丢弃(详见 dedupeEpisodes 的说明)
    const s = String(ep.summary).trim();
    const ts = Number(ep.startTs) || Date.now();
    if (state.episodes.some((k) => String(k?.summary || '').trim() === s && Math.abs((Number(k?.startTs) || 0) - ts) < 6 * 3600 * 1000)) {
      return null;
    }
    const item = {
      id: ep.id || `e-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      startTs: Number(ep.startTs) || Date.now(),
      endTs: Number(ep.endTs) || Number(ep.startTs) || Date.now(),
      turns: Number(ep.turns) || 0,
      summary: String(ep.summary).slice(0, 200),
      topics: Array.isArray(ep.topics) ? ep.topics.slice(0, 5).map((x) => String(x).slice(0, 20)) : [],
      salience: Math.min(1, Math.max(0, Number(ep.salience) || 0.5)),
    };
    state.episodes.push(item);
    pruneEpisodes();
    saveSoon();
    return item;
  }

  function removeEpisode(id) {
    const before = state.episodes.length;
    state.episodes = state.episodes.filter((e) => e?.id !== id);
    if (state.episodes.length !== before) saveSoon();
    return state.episodes.length !== before;
  }

  /** 超限时先丢最旧最不重要的(月度合并可在上层做,这里只做兜底淘汰) */
  function pruneEpisodes() {
    const max = Number(configOf().memory?.episodesMax) || 500;
    if (state.episodes.length <= max) return;
    state.episodes = state.episodes
      .map((ep, i) => ({ ep, i }))
      .sort((a, b) => (Number(b.ep?.salience) || 0) - (Number(a.ep?.salience) || 0)
        || Number(b.ep?.startTs) - Number(a.ep?.startTs))
      .slice(0, max)
      .sort((a, b) => Number(a.ep?.startTs) - Number(b.ep?.startTs))
      .map((x) => x.ep);
  }

  // ---------- profile ----------

  function setProfile(text) {
    state.profile = { text: String(text || '').slice(0, 1000), updatedAt: Date.now() };
    saveSoon();
  }

  // ---------- 清空 ----------

  /**
   * 清空记忆。必须走这里而不是外部直接改 memData.history —— 否则 archivedTurns
   * 会与实际长度失同步,后续归档切片全乱。
   */
  function clearAll() {
    state.facts = [];
    state.history = [];
    state.episodes = [];
    state.reminders = [];
    state.archivedTurns = 0;
    state.lastArchiveTs = Date.now();
    saveNow();
    return true;
  }

  function clearFacts() {
    state.facts = [];
    saveSoon();
    return true;
  }

  return {
    load,
    saveNow,
    saveSoon,
    appendHistory,
    pendingSegment,
    markArchived,
    addFact,
    addEpisode,
    removeEpisode,
    setProfile,
    pruneFacts,
    pruneEpisodes,
    clearAll,
    clearFacts,
    get state() { return state; },
  };
}

module.exports = { createMemoryStore, normFact, pendingSegmentFrom, dedupeEpisodes };
