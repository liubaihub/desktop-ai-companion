/**
 * memory-policy.test.mjs —— 模型 ID 迁移 + 记忆注入策略 单测
 * 运行:node --test tests/memory-policy.test.mjs(或 npm test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_POLICY,
  migrateModelIds,
  pickInjectableHistory,
  pairMessages,
  buildFactTerms,
  selectFacts,
} from '../src/main/memory-policy.cjs';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// ---------- 模型 ID 迁移 ----------

test('迁移:过期的对话模型 glm-4-flash 被换成现行免费档', () => {
  const cfg = { bigmodel: { chatModel: 'glm-4-flash' } };
  const changed = migrateModelIds(cfg);
  assert.equal(cfg.bigmodel.chatModel, MODEL_POLICY.chatModel);
  assert.equal(changed.length, 1);
  assert.match(changed[0], /chatModel: glm-4-flash -> glm-4\.7-flash/);
});

test('保留:glm-4-flash-250414 是现役免费备胎,不被迁移', () => {
  const cfg = { localPipeline: { llm: { fallback: { model: 'glm-4-flash-250414' } } } };
  const changed = migrateModelIds(cfg);
  assert.equal(cfg.localPipeline.llm.fallback.model, 'glm-4-flash-250414');
  assert.deepEqual(changed, []);
});

test('迁移:视觉模型 glm-4v-flash -> glm-4.6v-flash', () => {
  const cfg = { bigmodel: { visionModel: 'glm-4v-flash' } };
  migrateModelIds(cfg);
  assert.equal(cfg.bigmodel.visionModel, MODEL_POLICY.visionModel);
});

test('迁移:4 条模型路径全部覆盖(chat/vision/llm.model/fallback.model)', () => {
  const cfg = {
    bigmodel: { chatModel: 'glm-4-flash', visionModel: 'glm-4v-flash' },
    localPipeline: { llm: { model: 'glm-4-flash', fallback: { model: 'glm-4-flash-250414' } } },
  };
  migrateModelIds(cfg);
  assert.equal(cfg.bigmodel.chatModel, 'glm-4.7-flash');
  assert.equal(cfg.bigmodel.visionModel, 'glm-4.6v-flash');
  assert.equal(cfg.localPipeline.llm.model, 'glm-4.7-flash');
  // 250414 是现役备胎,原样保留
  assert.equal(cfg.localPipeline.llm.fallback.model, 'glm-4-flash-250414');
});

test('迁移:模型 ID 大小写/空格不敏感,且不认识的不动', () => {
  const cfg = { bigmodel: { chatModel: ' GLM-4-FLASH ' }, localPipeline: { llm: { fallback: { model: 'deepseek-flash' } } } };
  migrateModelIds(cfg);
  assert.equal(cfg.bigmodel.chatModel, 'glm-4.7-flash');
  assert.equal(cfg.localPipeline.llm.fallback.model, 'deepseek-flash');
});

test('迁移:看门狗只在仍是旧默认值(8000)时才升到 3000,不覆盖用户手调值', () => {
  const legacy = { localPipeline: { llm: { firstTokenTimeoutMs: 8000 } } };
  migrateModelIds(legacy);
  assert.equal(legacy.localPipeline.llm.firstTokenTimeoutMs, MODEL_POLICY.firstTokenTimeoutMs);

  const custom = { localPipeline: { llm: { firstTokenTimeoutMs: 1500 } } };
  const changed = migrateModelIds(custom);
  assert.equal(custom.localPipeline.llm.firstTokenTimeoutMs, 1500);
  assert.deepEqual(changed, []);
});

test('迁移:从未配置过的模板兜底(deepseek 无 Key)换成同 Key 的免费备胎', () => {
  const cfg = { localPipeline: { llm: { fallback: { provider: 'deepseek', model: 'deepseek-flash', apiKey: '', baseUrl: '' } } } };
  const changed = migrateModelIds(cfg);
  assert.equal(cfg.localPipeline.llm.fallback.provider, 'glm');
  assert.equal(cfg.localPipeline.llm.fallback.model, MODEL_POLICY.fallbackModel);
  assert.equal(changed.length, 1);
});

test('迁移:已经配了 DeepSeek Key 的兜底绝不被改写(尊重用户选择)', () => {
  const cfg = { localPipeline: { llm: { fallback: { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'sk-xxxx' } } } };
  assert.deepEqual(migrateModelIds(cfg), []);
  assert.equal(cfg.localPipeline.llm.fallback.provider, 'deepseek');
  assert.equal(cfg.localPipeline.llm.fallback.model, 'deepseek-flash');
});

test('迁移:自定义过端点的兜底即使没 Key 也不改写', () => {
  const cfg = { localPipeline: { llm: { fallback: { provider: 'deepseek', model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:8000/v1' } } } };
  migrateModelIds(cfg);
  assert.equal(cfg.localPipeline.llm.fallback.provider, 'deepseek');
});

test('迁移:无需迁移时返回空数组(调用方据此不回写磁盘)', () => {
  const cfg = { bigmodel: { chatModel: 'glm-4.7-flash' }, localPipeline: { llm: { firstTokenTimeoutMs: 3000 } } };
  assert.deepEqual(migrateModelIds(cfg), []);
});

test('迁移:缺节点不抛错(老配置可能什么都没有)', () => {
  assert.doesNotThrow(() => migrateModelIds({}));
  assert.doesNotThrow(() => migrateModelIds(undefined));
});

// ---------- 会话窗口 ----------

const mk = (role, content, ts) => ({ role, content, ts });

test('会话窗口:注入条数受 injectMax 约束(取最新的)', () => {
  const now = Date.now();
  const hist = [mk('user', 'a', now - 5 * MIN), mk('assistant', 'b', now - 4 * MIN), mk('user', 'c', now - 3 * MIN), mk('assistant', 'd', now - 2 * MIN)];
  const got = pickInjectableHistory(hist, { now, injectMax: 2 });
  assert.deepEqual(got.map((m) => m.content), ['c', 'd']);
});

test('会话窗口:超过空闲阈值后开新会话,旧对话不再注入', () => {
  const now = Date.now();
  const hist = [
    mk('user', '三天前的闲聊', now - 3 * 24 * HOUR),
    mk('assistant', '三天前的回复', now - 3 * 24 * HOUR),
    mk('user', '刚才说的', now - 1 * MIN),
    mk('assistant', '刚才的回复', now),
  ];
  const got = pickInjectableHistory(hist, { now, injectMax: 8, sessionIdleMs: 2 * HOUR });
  assert.deepEqual(got.map((m) => m.content), ['刚才说的', '刚才的回复']);
});

test('会话窗口:恰好等于空闲阈值仍算同一会话(边界取 >)', () => {
  const now = Date.now();
  const gap = 2 * HOUR;
  const hist = [mk('user', 'x', now - gap), mk('assistant', 'y', now)];
  const got = pickInjectableHistory(hist, { now, injectMax: 8, sessionIdleMs: gap });
  assert.equal(got.length, 2);
});

test('会话窗口:脏数据不炸且被跳过(无 role / 空内容 / 非对话角色)', () => {
  const now = Date.now();
  const hist = [null, { role: 'tool', content: 'x', ts: now }, { role: 'user', content: '   ', ts: now }, mk('user', '有效的', now)];
  const got = pickInjectableHistory(hist, { now, injectMax: 8 });
  assert.deepEqual(got.map((m) => m.content), ['有效的']);
});

test('会话窗口:老数据没有 ts 也不会崩(按"现在"处理,视为同一会话)', () => {
  const hist = [mk('user', '老数据', undefined), mk('assistant', '老回复', undefined)];
  const got = pickInjectableHistory(hist, { injectMax: 8 });
  assert.equal(got.length, 2);
});

test('会话窗口:injectMax=0 时完全不注入(保留只答不问的能力)', () => {
  const now = Date.now();
  const got = pickInjectableHistory([mk('user', 'a', now)], { now, injectMax: 0 });
  assert.deepEqual(got, []);
});

// ---------- 角色配对 ----------

test('角色配对:连续的 user 被并成一条(指令路径不写 assistant 时的兜底)', () => {
  const out = pairMessages([{ role: 'user', content: '打开微信' }, { role: 'user', content: '音量小点' }, { role: 'user', content: '下一首' }]);
  assert.deepEqual(out, [{ role: 'user', content: '打开微信\n音量小点\n下一首' }]);
});

test('角色配对:已经交替的不动', () => {
  const input = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }];
  assert.deepEqual(pairMessages(input), input);
});

test('角色配对:合并的是相邻同角色,不跨角色吞并', () => {
  const out = pairMessages([
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'u2' },
  ]);
  assert.deepEqual(out.map((m) => m.content), ['u1', 'a1\na2', 'u2']);
});

test('角色配对:非法 role 与空内容被过滤', () => {
  const out = pairMessages([{ role: 'system', content: 'sys' }, { role: 'user', content: '' }, { role: 'user', content: 'hi' }]);
  assert.deepEqual(out, [{ role: 'user', content: 'hi' }]);
});

// ---------- facts 打分注入 ----------

test('facts:关键词命中的优先于纯新鲜的', () => {
  const now = Date.now();
  const facts = [
    { text: '用户 Project Phoenix 的截止日期是周五', ts: now - 30 * 24 * HOUR },
    { text: '用户喜欢喝美式咖啡', ts: now },
  ];
  const picked = selectFacts(facts, 'Project Phoenix 那个项目进展如何', { now, limit: 1 });
  assert.equal(picked.length, 1);
  assert.match(picked[0].text, /Project Phoenix/);
});

test('facts:数量受 limit 约束,且按时间正序返回(便于阅读)', () => {
  const now = Date.now();
  const facts = Array.from({ length: 30 }, (_, i) => ({ text: `事实${i}`, ts: now - (30 - i) * MIN }));
  const picked = selectFacts(facts, '', { now, limit: 10 });
  assert.equal(picked.length, 10);
  const ts = picked.map((f) => f.ts);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
});

test('facts:无任何输入时仍能选出"最近"的(时间衰减保底)', () => {
  const now = Date.now();
  const facts = [
    { text: '很久以前的一句交代', ts: now - 400 * 24 * HOUR },
    { text: '上周交代的事', ts: now - 7 * 24 * HOUR },
  ];
  const picked = selectFacts(facts, '', { now, limit: 1 });
  assert.equal(picked[0].text, '上周交代的事');
});

test('facts:同等新鲜度下,hitCount 高的优先被想起(形成"越用越优先")', () => {
  const now = Date.now();
  const ts = now - 3 * 24 * HOUR; // 两条一样旧,排除 recency 影响
  const plain = { text: '用户的工位在 3 楼东侧', ts };
  const used = { text: '用户不喜欢开早会', ts, hitCount: 10 };
  const picked = selectFacts([plain, used], '', { now, limit: 1 });
  assert.equal(picked[0].text, '用户不喜欢开早会');
});

test('facts:limit=0 / 空数组 / 脏数据 都不炸且返回空', () => {
  const now = Date.now();
  assert.deepEqual(selectFacts([{ text: 'a', ts: now }], '', { now, limit: 0 }), []);
  assert.deepEqual(selectFacts([], '', { now }), []);
  assert.deepEqual(selectFacts([null, { text: '   ' }], '', { now }), []);
});

test('facts 分词:CJK 取 2-gram,英文取整词,大小写不敏感', () => {
  const terms = buildFactTerms('Project Phoenix 项目 进展');
  assert.ok(terms.includes('project'));
  assert.ok(terms.includes('phoenix'));
  assert.ok(terms.includes('项目'));
  assert.ok(terms.includes('进展'));
  assert.deepEqual(buildFactTerms(''), []);
});
