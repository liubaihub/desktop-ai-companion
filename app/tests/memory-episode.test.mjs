/**
 * memory-episode.test.mjs —— 情景记忆(L2)策略层单测
 * 运行:node --test tests/memory-episode.test.mjs(或 npm test)
 *
 * 覆盖:摘要解析容错、规则降级、归档触发、召回排序、渲染措辞。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldArchive,
  buildSummaryRequest,
  parseSummaryReply,
  fallbackSummary,
  detectTimeHint,
  selectEpisodes,
  renderEpisodes,
} from '../src/main/memory-episode.cjs';
import { buildFactTerms } from '../src/main/memory-policy.cjs';

const DAY = 86400000;
const HOUR = 3600000;
const now = Date.now();

// ---------- parseSummaryReply:容错优先,绝不抛错 ----------

test('parse: 纯 JSON', () => {
  const r = parseSummaryReply('{"summary":"聊了RVC","topics":["RVC"],"facts":["老大在部署RVC"]}');
  assert.equal(r.summary, '聊了RVC');
  assert.deepEqual(r.topics, ['RVC']);
  assert.deepEqual(r.facts, ['老大在部署RVC']);
});

test('parse: ```json 代码块包裹', () => {
  assert.equal(parseSummaryReply('```json\n{"summary":"a","topics":[],"facts":[]}\n```').summary, 'a');
});

test('parse: 前后带废话也能抢救', () => {
  assert.equal(parseSummaryReply('好的,结果如下 {"summary":"b","topics":["x"]} 希望有帮助').summary, 'b');
});

test('parse: 非法 / 空 / 全空字段一律返回 null,不抛错', () => {
  assert.equal(parseSummaryReply('我不是 JSON'), null);
  assert.equal(parseSummaryReply(''), null);
  assert.equal(parseSummaryReply(null), null);
  assert.equal(parseSummaryReply(undefined), null);
  assert.equal(parseSummaryReply('{"summary":"","topics":[],"facts":[]}'), null);
});

test('parse: 字段类型不对也不炸(string 当数组)', () => {
  const r = parseSummaryReply('{"summary":"s","topics":"不是数组","facts":null}');
  assert.equal(r.summary, 's');
  assert.deepEqual(r.topics, []);
  assert.deepEqual(r.facts, []);
});

// ---------- buildSummaryRequest:防幻觉约束必须写死 ----------

test('buildSummaryRequest: 三防幻觉约束 + 低温度', () => {
  const req = buildSummaryRequest([
    { role: 'user', content: '在部署 RVC' },
    { role: 'assistant', content: '卡在哪了' },
  ]);
  assert.match(req.system, /禁止添加原文没有的信息/);
  assert.match(req.system, /最多 3 条/);
  assert.equal(req.temperature, 0.2);
  assert.ok(req.maxTokens > 0 && req.maxTokens <= 300);
  assert.match(req.user, /RVC/);
  // 独立请求:绝不带人格 prompt、不带历史之外的东西
  assert.equal(req.system.includes('[当前时间]'), false);
});

// ---------- fallbackSummary:只拼 user 轮次,绝不推断 ----------

test('fallback: 只取 user 轮次拼关键词', () => {
  const fb = fallbackSummary([
    { role: 'user', content: '今天天气不错' },
    { role: 'assistant', content: '是的' },
    { role: 'user', content: '帮我记一下' },
  ]);
  assert.ok(fb.summary.startsWith('聊了:'));
  assert.ok(fb.summary.includes('今天天气不错'));
  assert.ok(!fb.summary.includes('是的'));
});

test('fallback: 全是 assistant 时返回 null(没有可依据的原文)', () => {
  assert.equal(fallbackSummary([{ role: 'assistant', content: '嗯' }]), null);
});

// ---------- shouldArchive:三种触发 ----------

test('shouldArchive: 空闲 / 超长 / 强制', () => {
  assert.equal(shouldArchive({ lastTs: now - 3 * HOUR, pendingTurns: 4 }, { now }), true);
  assert.equal(shouldArchive({ lastTs: now - 60000, pendingTurns: 4 }, { now }), false);
  assert.equal(shouldArchive({ lastTs: now - 60000, pendingTurns: 40 }, { now }), true);
  assert.equal(shouldArchive({ lastTs: now - 60000, pendingTurns: 1 }, { now, force: true }), true);
});

// ---------- detectTimeHint ----------

test('detectTimeHint: 上次/最近 -> recent;第一次/最开始 -> oldest', () => {
  assert.equal(detectTimeHint('上次我们聊了什么'), 'recent');
  assert.equal(detectTimeHint('最近在忙啥'), 'recent');
  assert.equal(detectTimeHint('我们第一次聊 RVC 是什么时候'), 'oldest');
  assert.equal(detectTimeHint('今天天气'), null);
});

// ---------- selectEpisodes:召回排序 ----------

const eps = [
  { id: 'a', startTs: now - 30 * DAY, endTs: now - 30 * DAY, summary: '第一次聊到 RVC 变声模型', topics: ['RVC'], salience: 0.5 },
  { id: 'b', startTs: now - 1 * DAY, endTs: now - 1 * DAY, summary: '部署 CUDA 版本不匹配', topics: ['CUDA'], salience: 0.5 },
  { id: 'c', startTs: now - 60 * DAY, endTs: now - 60 * DAY, summary: '聊了食堂的饭', topics: ['吃饭'], salience: 0.2 },
];

test('select: 关键词命中硬优先于时间', () => {
  const ids = selectEpisodes(eps, '上次说的 CUDA 版本问题解决了吗', { now, limit: 2 }).map((e) => e.id);
  assert.ok(ids.includes('b'), 'CUDA 相关应被召回');
  assert.ok(!ids.includes('c'), '无关且更旧的应被排除');
});

test('select: 「上次」召回最近的 episode', () => {
  const ids = selectEpisodes(eps, '上次我们聊了什么', { now, limit: 2 }).map((e) => e.id);
  assert.ok(ids.includes('b'));
});

test('select: 「第一次」召回最旧的相关条目,而不是靠年龄上榜的无关条目', () => {
  const ids = selectEpisodes(eps, '我们第一次聊 RVC 是什么时候', { now, limit: 1 }).map((e) => e.id);
  assert.deepEqual(ids, ['a']);
});

test('select: 空数组 / limit=0 / 非数组 都安全', () => {
  assert.equal(selectEpisodes([], 'x', { now }).length, 0);
  assert.equal(selectEpisodes(eps, 'x', { now, limit: 0 }).length, 0);
  assert.equal(selectEpisodes(null, 'x', { now }).length, 0);
});

test('select: 按时间正序返回,便于阅读', () => {
  const got = selectEpisodes(eps, '聊了什么', { now, limit: 3 });
  const ts = got.map((e) => e.startTs);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
});

test('select: 复用 memory-policy 的 buildFactTerms(两处分词口径一致)', () => {
  // CJK 取连续片段 + 2-gram,英文数字取整词并统一小写 —— 与 facts 命中用的是同一套
  const terms = buildFactTerms('部署 CUDA 版本');
  assert.ok(terms.includes('部署'));
  assert.ok(terms.includes('版本'));
  assert.ok(terms.includes('cuda'));
});

// ---------- renderEpisodes ----------

test('render: 标题与相对时间正确', () => {
  const rendered = renderEpisodes([eps[1], eps[0]], { now });
  assert.ok(rendered.startsWith('[你记得的过往]'));
  assert.ok(rendered.includes('昨天'), '1 天前 -> 昨天');
  // 30 天整已越过「N 天前」区间,落到「M月D日」 —— 与注入给模型的措辞必须一致
  const d = new Date(now - 30 * DAY);
  assert.ok(rendered.includes(`${d.getMonth() + 1}月${d.getDate()}日`));
});

test('render: 今天 / N天前 两档措辞', () => {
  assert.ok(renderEpisodes([{ startTs: now - 2 * HOUR, summary: 'x' }], { now }).includes('今天'));
  assert.ok(renderEpisodes([{ startTs: now - 5 * DAY, summary: 'x' }], { now }).includes('5天前'));
});

test('render: 每条按 maxChars 截断', () => {
  const long = [{ id: 'x', startTs: now, summary: '一'.repeat(200) }];
  const rendered = renderEpisodes(long, { now, maxChars: 20 });
  assert.ok(rendered.includes('一'.repeat(20)));
  assert.ok(!rendered.includes('一'.repeat(21)));
});

test('render: 空列表 / 空摘要 -> 空串(不注入空标题)', () => {
  assert.equal(renderEpisodes([], { now }), '');
  assert.equal(renderEpisodes([{ summary: '' }], { now }), '');
});
