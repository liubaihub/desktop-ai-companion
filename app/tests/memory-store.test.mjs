/**
 * memory-store.test.mjs —— 记忆持久层单测
 * 运行:node --test tests/memory-store.test.mjs(或 npm test)
 *
 * 覆盖:读写落盘、会话切段、facts 去重淘汰、episodes 淘汰与删除、
 *      向后兼容(老数据无 episodes)、加密/解密失败备份、state 引用稳定性。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryStore, normFact } from '../src/main/memory-store.cjs';
import { SECRET_PREFIX } from '../src/main/memory-crypto.cjs';

const DAY = 86400000;
const now = Date.now();

/** 每个用例一份独立临时文件,避免相互干扰 */
function tmpFile(tag) {
  return path.join(os.tmpdir(), `mem-store-test-${tag}-${process.pid}.json`);
}

function makeStore(tag, config = {}, crypto = null) {
  const file = tmpFile(tag);
  try { fs.unlinkSync(file); } catch {}
  const store = createMemoryStore({ dataFile: () => file, crypto, config });
  return { store, file };
}

/** 模拟 safeStorage 的加解密(可逆;tag 用于造「解不开」的场景) */
function fakeCrypto(tag = 'k') {
  return {
    isAvailable: () => true,
    lockHistory: (arr) => (Array.isArray(arr) ? `${SECRET_PREFIX}${tag}:${JSON.stringify(arr)}` : arr),
    unlockHistory: (v) => {
      if (typeof v !== 'string' || !v.startsWith(SECRET_PREFIX)) return v;
      const body = v.slice(SECRET_PREFIX.length);
      if (!body.startsWith(`${tag}:`)) return null; // 换了密钥上下文 -> 解密失败
      return JSON.parse(body.slice(tag.length + 1));
    },
  };
}

// ---------- 基础读写 ----------

test('store: appendHistory 正常累积', () => {
  const { store } = makeStore('append', { memory: { maxHistory: 5 } });
  store.load();
  const r1 = store.appendHistory('user', '第一条', { idleMs: 120 * 60 * 1000 });
  assert.equal(r1.segment, null, '第一轮不该切出待归档片段');
  store.appendHistory('assistant', '收到');
  store.appendHistory('user', '第二条');
  assert.equal(store.state.history.length, 3);
});

test('store: 空闲超时后切出待归档片段', () => {
  const { store } = makeStore('idle', { memory: { maxHistory: 50 } });
  store.load();
  store.appendHistory('user', '第一条');
  store.appendHistory('assistant', '收到');
  store.appendHistory('user', '第二条');
  // idleMs = -1 模拟「上一条距今已超空闲阈值」(真实是 2 小时,测试里不真等)
  const r = store.appendHistory('user', '隔了很久的新一句', { idleMs: -1 });
  assert.ok(Array.isArray(r.segment));
  assert.equal(r.segment.length, 3, '应切出 3 条待归档');
  assert.equal(r.segment[0].content, '第一条');
});

test('store: 超长会话未空闲也强制切段(避免一次塞太多原文)', () => {
  const { store } = makeStore('long', { memory: { maxHistory: 500, episodeMaxPendingTurns: 5 } });
  store.load();
  for (let i = 0; i < 4; i++) store.appendHistory('user', `第${i}句`);
  assert.equal(store.appendHistory('user', 'x').segment, null, '4 轮还没到 5 轮阈值');
  const r = store.appendHistory('user', '第5句');
  assert.ok(Array.isArray(r.segment), '未归档轮数达到阈值应切段');
});

test('store: markArchived 之后不再重复切出同一段', () => {
  const { store } = makeStore('mark', { memory: { maxHistory: 50 } });
  store.load();
  store.appendHistory('user', 'a');
  store.appendHistory('user', 'b');
  const r = store.appendHistory('user', 'c', { idleMs: -1 });
  assert.ok(Array.isArray(r.segment));
  store.markArchived();
  const r2 = store.appendHistory('user', 'd', { idleMs: -1 });
  assert.equal(r2.segment, null, '已归档的段不该再切一次');
});

test('store: 启动时可用 pendingSegment 补归档(隔夜重开的关键路径)', () => {
  const file = tmpFile('startup');
  try { fs.unlinkSync(file); } catch {}
  const old = Date.now() - 10 * 3600 * 1000;
  fs.writeFileSync(
    file,
    JSON.stringify({
      history: [
        { role: 'user', content: '昨天聊的', ts: old },
        { role: 'assistant', content: '嗯', ts: old + 1000 },
      ],
      facts: [],
    }),
    'utf8',
  );
  const store = createMemoryStore({ dataFile: () => file, config: { memory: { sessionIdleMinutes: 120 } } });
  store.load();
  const seg = store.pendingSegment();
  assert.ok(Array.isArray(seg) && seg.length === 2, '隔夜的未归档段应在启动时被取到');
  store.markArchived();
  assert.equal(store.pendingSegment(), null);
  try { fs.unlinkSync(file); } catch {}
});

// ---------- facts ----------

test('store: fact 归一化去重(差一个空格/标点算同一条)', () => {
  const { store } = makeStore('dedupe');
  store.load();
  const f1 = store.addFact('老大在做 AI 桌面伴侣');
  const f2 = store.addFact('老大在做AI桌面伴侣');
  assert.equal(f1.added, true);
  assert.equal(f2.added, false);
  assert.equal(store.state.facts.length, 1);
  assert.equal(normFact('老大在做 AI 桌面伴侣'), normFact('老大在做AI桌面伴侣'));
});

test('store: 空文本不入 facts', () => {
  const { store } = makeStore('empty-fact');
  store.load();
  assert.equal(store.addFact('   ').added, false);
  assert.equal(store.state.facts.length, 0);
});

test('store: facts 超限按打分淘汰,用户显式记的受保护', () => {
  const { store } = makeStore('prune', { memory: { factsMax: 3 } });
  store.load();
  // 3 条用户显式记忆受保护
  store.addFact('用户事实一', { source: 'user' });
  store.addFact('用户事实二', { source: 'user' });
  store.addFact('用户事实三', { source: 'user' });
  // 再塞 5 条自动抽取的:配额只有 3,自动的被全部淘汰,受保护的三条一条不少
  for (let i = 0; i < 5; i++) store.addFact(`自动事实${i}`, { source: 'auto' });
  const texts = store.state.facts.map((f) => f.text);
  assert.ok(texts.includes('用户事实一'), '用户显式记忆不该被淘汰');
  assert.ok(texts.includes('用户事实三'), '用户显式记忆不该被淘汰');
  assert.ok(!texts.some((t) => t.startsWith('自动事实')), '自动抽取的应先被淘汰');
  assert.equal(store.state.facts.length, 3);
});

test('store: 自动 facts 超限时确实会淘汰(不被保护)', () => {
  const { store } = makeStore('prune2', { memory: { factsMax: 5 } });
  store.load();
  for (let i = 0; i < 20; i++) store.addFact(`自动事实${i}`, { source: 'auto' });
  assert.ok(store.state.facts.length <= 5, `应被压到 5 条以内,实际 ${store.state.facts.length}`);
});

// ---------- episodes ----------

test('store: addEpisode 字段裁剪与默认值', () => {
  const { store } = makeStore('add-ep');
  store.load();
  const ep = store.addEpisode({
    summary: '聊了 RVC 部署',
    startTs: now - DAY,
    endTs: now - DAY + 60000,
    turns: 12,
    topics: ['RVC', 'CUDA'],
    salience: 2, // 越界应被夹到 1
  });
  assert.ok(ep.id);
  assert.equal(ep.turns, 12);
  assert.equal(ep.salience, 1);
  assert.deepEqual(ep.topics, ['RVC', 'CUDA']);
});

test('store: 空摘要的 episode 不落盘(没内容可记就别留空壳)', () => {
  const { store } = makeStore('empty-ep');
  store.load();
  assert.equal(store.addEpisode({ summary: '  ' }), null);
  assert.equal(store.addEpisode(null), null);
  assert.equal(store.state.episodes.length, 0);
});

test('store: episodes 超限按重要度淘汰', () => {
  const { store } = makeStore('prune-ep', { memory: { episodesMax: 2 } });
  store.load();
  store.addEpisode({ summary: 'ep1', startTs: now - 3 * DAY, salience: 0.1 });
  store.addEpisode({ summary: 'ep2', startTs: now - 2 * DAY, salience: 0.9 });
  store.addEpisode({ summary: 'ep3', startTs: now - 1 * DAY, salience: 0.5 });
  assert.equal(store.state.episodes.length, 2);
  const ids = store.state.episodes.map((e) => e.summary);
  assert.ok(ids.includes('ep2'), '高 salience 应保留');
  assert.ok(!ids.includes('ep1'), '最低 salience 应先被淘汰');
});

test('store: removeEpisode 可删错误记忆(验收红线)', () => {
  const { store } = makeStore('rm-ep');
  store.load();
  const a = store.addEpisode({ summary: '要删的', startTs: now });
  store.addEpisode({ summary: '要留的', startTs: now + 1000 });
  assert.equal(store.removeEpisode(a.id), true);
  assert.equal(store.state.episodes.length, 1);
  assert.equal(store.state.episodes[0].summary, '要留的');
  assert.equal(store.removeEpisode('不存在'), false);
});

test('store: 同一段被重复归档时丢弃(崩溃后重开去重)', () => {
  const { store } = makeStore('dup');
  store.load();
  const first = store.addEpisode({ summary: '聊了 RVC 部署', startTs: now - DAY, endTs: now - DAY + 60000 });
  assert.ok(first, '第一次应写入');
  assert.equal(store.addEpisode({ summary: '聊了 RVC 部署', startTs: now - DAY, endTs: now - DAY + 60000 }), null, '同段重来应丢弃');
  assert.equal(store.state.episodes.length, 1);
  // 时间相差超过 6 小时的同名摘要不算重复(确实聊过两次同样的话题)
  assert.ok(store.addEpisode({ summary: '聊了 RVC 部署', startTs: now, endTs: now }));
  assert.equal(store.state.episodes.length, 2);
});

test('store: 加载时自愈历史重复条目', () => {
  const file = tmpFile('dup-load');
  try { fs.unlinkSync(file); } catch {}
  fs.writeFileSync(
    file,
    JSON.stringify({
      history: [],
      facts: [],
      episodes: [
        { id: 'a', summary: '同一段', startTs: now - DAY, endTs: now - DAY },
        { id: 'b', summary: '同一段', startTs: now - DAY + 5000, endTs: now - DAY + 5000 },
        { id: 'c', summary: '另一段', startTs: now - DAY, endTs: now - DAY },
      ],
    }),
    'utf8',
  );
  const store = createMemoryStore({ dataFile: () => file, config: {} });
  store.load();
  assert.equal(store.state.episodes.length, 2, '重复的 b 应在载入时就被去掉');
  assert.deepEqual(store.state.episodes.map((e) => e.id), ['a', 'c']);
  try { fs.unlinkSync(file); } catch {}
});

// ---------- 落盘与兼容 ----------

test('store: 落盘与再读结构一致', () => {
  const { store, file } = makeStore('persist', { memory: { maxHistory: 5 } });
  store.load();
  store.appendHistory('user', '一句话');
  store.addFact('一条事实');
  store.addEpisode({ summary: '一段过往', startTs: now });
  store.markArchived();
  store.saveNow();
  const reread = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(reread.facts) && Array.isArray(reread.episodes));
  assert.equal(reread.facts.length, 1);
  assert.equal(reread.episodes.length, 1);
  try { fs.unlinkSync(file); } catch {}
});

test('store: 老版本 companion-data.json(无 episodes/profile)向后兼容', () => {
  const file = tmpFile('legacy');
  try { fs.unlinkSync(file); } catch {}
  fs.writeFileSync(file, JSON.stringify({ history: [{ role: 'user', content: '老数据', ts: now }], facts: [] }), 'utf8');
  const store = createMemoryStore({ dataFile: () => file, config: {} });
  store.load();
  assert.equal(store.state.history.length, 1);
  assert.ok(Array.isArray(store.state.episodes));
  assert.equal(store.state.episodes.length, 0);
  assert.ok(Array.isArray(store.state.reminders));
  try { fs.unlinkSync(file); } catch {}
});

test('store: 损坏的 JSON 不清空、不抛错', () => {
  const file = tmpFile('broken');
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  const store = createMemoryStore({ dataFile: () => file, config: {} });
  assert.doesNotThrow(() => store.load());
  assert.deepEqual(store.state.history, []);
  const broken = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(path.basename(file) + '.bak-'));
  assert.ok(broken.length >= 1);
  try { fs.unlinkSync(file); } catch {}
  for (const name of broken) try { fs.unlinkSync(path.join(path.dirname(file), name)); } catch {}
});

test('store: 损坏文件会从上一份备份恢复', () => {
  const file = tmpFile('restore');
  fs.writeFileSync(`${file}.bak`, JSON.stringify({ facts: [{ text: '还在', ts: now, source: 'user' }], history: [], episodes: [], reminders: [] }), 'utf8');
  fs.writeFileSync(file, '{ 坏了', 'utf8');
  const store = createMemoryStore({ dataFile: () => file, config: {} });
  store.load();
  assert.equal(store.state.facts[0].text, '还在');
  try { fs.unlinkSync(file); } catch {}
  try { fs.unlinkSync(`${file}.bak`); } catch {}
});

test('store: 更具体的事实会更新旧事实', () => {
  const { store, file } = makeStore('fact-detail');
  store.load();
  store.addFact('我喜欢猫');
  const updated = store.addFact('我喜欢猫,但是对猫毛过敏');
  assert.equal(updated.added, true);
  assert.equal(store.state.facts.length, 1);
  assert.equal(store.state.facts[0].text, '我喜欢猫,但是对猫毛过敏');
  try { fs.unlinkSync(file); } catch {}
});

test('store: 老 facts 缺 source 时兜成 user(否则超限时会被误淘汰)', () => {
  const file = tmpFile('src-migrate');
  try { fs.unlinkSync(file); } catch {}
  fs.writeFileSync(file, JSON.stringify({ facts: [{ text: '老记忆', ts: now }], history: [] }), 'utf8');
  const store = createMemoryStore({ dataFile: () => file, config: {} });
  store.load();
  assert.equal(store.state.facts[0].source, 'user');
  try { fs.unlinkSync(file); } catch {}
});

// ---------- 加密 ----------

test('store: history 与 episodes 都走加密落盘', () => {
  const { store, file } = makeStore('enc', { memory: {} }, fakeCrypto('k1'));
  store.load();
  store.appendHistory('user', '私密对话');
  store.addEpisode({ summary: '含原文的摘要', startTs: now });
  store.saveNow();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(typeof raw.history === 'string' && raw.history.startsWith(SECRET_PREFIX), 'history 必须是密文');
  assert.ok(typeof raw.episodes === 'string' && raw.episodes.startsWith(SECRET_PREFIX), 'episodes 必须是密文');
  assert.equal(raw.facts.length, 0);
  // 再读能还原
  const store2 = createMemoryStore({ dataFile: () => file, crypto: fakeCrypto('k1'), config: {} });
  store2.load();
  assert.equal(store2.state.history.length, 1);
  assert.equal(store2.state.episodes.length, 1);
  try { fs.unlinkSync(file); } catch {}
});

test('store: 解密失败 -> 备份原文件 + 回退空数组(绝不静默丢数据)', () => {
  const { store, file } = makeStore('dec-fail', { memory: {} }, fakeCrypto('k1'));
  store.load();
  store.appendHistory('user', '私密对话');
  store.saveNow();

  // 换密钥上下文再开:unlockHistory 返回 null
  const store2 = createMemoryStore({ dataFile: () => file, crypto: fakeCrypto('k2'), config: {} });
  store2.load();
  assert.deepEqual(store2.state.history, [], '解密失败应回退空数组而不是拿到密文字符串');
  assert.deepEqual(store2.state.episodes, []);
  const bak = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`mem-store-test-dec-fail-${process.pid}.json.bak-`));
  assert.ok(bak.length >= 1, '原文件必须已备份');
  for (const n of bak) fs.unlinkSync(path.join(os.tmpdir(), n));
  try { fs.unlinkSync(file); } catch {}
});

test('store: 旧 enc:v1 记忆加载后改写成新密文(并备份)', () => {
  const file = tmpFile('legacy-v1');
  try { fs.unlinkSync(file); } catch {}
  const hist = [{ role: 'user', content: '旧密文对话', ts: now }];
  fs.writeFileSync(file, JSON.stringify({
    history: `${SECRET_PREFIX}k1:${JSON.stringify(hist)}`,
    episodes: `${SECRET_PREFIX}k1:${JSON.stringify([])}`,
    facts: [],
  }), 'utf8');
  const crypto = {
    isAvailable: () => true,
    lockHistory: (arr) => (Array.isArray(arr) ? `enc:v2:k1:${JSON.stringify(arr)}` : arr),
    unlockHistory: (v) => {
      if (typeof v !== 'string') return v;
      if (v.startsWith('enc:v2:k1:')) return JSON.parse(v.slice('enc:v2:k1:'.length));
      if (v.startsWith(`${SECRET_PREFIX}k1:`)) return JSON.parse(v.slice(`${SECRET_PREFIX}k1:`.length));
      if (v.startsWith('enc:v1:') || v.startsWith('enc:v2:')) return null;
      return v;
    },
  };
  const store = createMemoryStore({ dataFile: () => file, crypto, config: {} });
  store.load();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(String(raw.history).startsWith('enc:v2:'), '旧密文应改写成 enc:v2');
  assert.equal(store.state.history[0].content, '旧密文对话');
  const bak = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`mem-store-test-legacy-v1-${process.pid}.json.bak-`));
  assert.ok(bak.length >= 1, '迁移前必须备份');
  for (const n of bak) fs.unlinkSync(path.join(os.tmpdir(), n));
  try { fs.unlinkSync(file); } catch {}
});

test('store: 明文 history 首次加载即迁移为密文(并备份)', () => {
  const file = tmpFile('migrate');
  try { fs.unlinkSync(file); } catch {}
  fs.writeFileSync(file, JSON.stringify({ history: [{ role: 'user', content: '明文旧数据', ts: now }], facts: [] }), 'utf8');
  const store = createMemoryStore({ dataFile: () => file, crypto: fakeCrypto('k1'), config: {} });
  store.load();
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(String(raw.history).startsWith(SECRET_PREFIX), '应已加密重写');
  assert.equal(store.state.history.length, 1, '迁移不能丢数据');
  const bak = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`mem-store-test-migrate-${process.pid}.json.bak-`));
  assert.ok(bak.length >= 1, '迁移前必须备份');
  for (const n of bak) fs.unlinkSync(path.join(os.tmpdir(), n));
  try { fs.unlinkSync(file); } catch {}
});

// ---------- 引用稳定性与清空 ----------

test('store: load 之后 state 引用不变(main.cjs 长期持有 memData 的前提)', () => {
  const { store, file } = makeStore('ref');
  const before = store.state;
  store.load(); // 文件不存在也会走完整路径
  fs.writeFileSync(file, JSON.stringify({ history: [{ role: 'user', content: 'x', ts: now }], facts: [] }), 'utf8');
  store.load();
  assert.equal(store.state, before, 'load 必须原地合并,不能重新赋值');
  assert.equal(store.state.history.length, 1);
  try { fs.unlinkSync(file); } catch {}
});

test('store: clearAll 一并重置归档计数器(否则后续切片全乱)', () => {
  const { store } = makeStore('clear', { memory: { maxHistory: 50 } });
  store.load();
  store.appendHistory('user', 'a');
  store.appendHistory('user', 'b');
  store.appendHistory('user', 'c', { idleMs: -1 });
  store.markArchived();
  store.clearAll();
  assert.deepEqual(store.state.history, []);
  assert.deepEqual(store.state.episodes, []);
  assert.equal(store.state.archivedTurns, 0);
  // 清空后再攒两轮并触发切段:若 archivedTurns 残留,这里会切出空数组或越界片段
  store.appendHistory('user', '新一');
  store.appendHistory('assistant', '嗯');
  const r = store.appendHistory('user', '新二', { idleMs: -1 });
  assert.ok(Array.isArray(r.segment));
  assert.equal(r.segment.length, 2);
  assert.deepEqual(r.segment.map((m) => m.content), ['新一', '嗯']);
});
