import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOTWORDS,
  toConfusionMap,
  mergeUserHotwords,
  collectTerms,
} from '../src/renderer/sense/hotwords.js';

// ---------- 表本身的结构合法性 ----------
// 这些断言是"防手滑"的护栏:往表里加词时若违反收录原则,测试立刻红,而不是等用户被误改文本。

test('HOTWORDS:每条都有 term / category / aliases,且都非空', () => {
  assert.ok(HOTWORDS.length > 20, `表太小了(${HOTWORDS.length} 条),可能被误删`);
  for (const e of HOTWORDS) {
    assert.equal(typeof e.term, 'string', `${JSON.stringify(e)} 缺 term`);
    assert.ok(e.term.trim().length >= 2, `term 太短:${e.term}`);
    assert.equal(typeof e.category, 'string', `${e.term} 缺 category`);
    assert.ok(e.category.trim().length > 0, `${e.term} category 为空`);
    assert.ok(Array.isArray(e.aliases), `${e.term} 的 aliases 必须是数组`);
  }
});

test('HOTWORDS:别名长度 >= 2,且不与正名相同(单字替换/自替换都太危险)', () => {
  for (const e of HOTWORDS) {
    for (const a of e.aliases) {
      assert.equal(typeof a, 'string', `${e.term} 的别名不是字符串`);
      const alias = a.trim();
      assert.ok(alias.length >= 2, `${e.term} 的别名过短:${alias}`);
      assert.notEqual(alias, e.term, `${e.term} 的别名与正名相同`);
    }
  }
});

test('HOTWORDS:同一个正名不重复出现', () => {
  const seen = new Map();
  for (const e of HOTWORDS) {
    assert.ok(!seen.has(e.term), `正名重复:${e.term}`);
    seen.set(e.term, true);
  }
});

test('HOTWORDS:同一别名不指向两个不同正名(避免替换结果随机)', () => {
  const owner = new Map();
  for (const e of HOTWORDS) {
    for (const a of e.aliases) {
      const alias = a.trim();
      const prev = owner.get(alias);
      assert.ok(
        prev === undefined || prev === e.term,
        `别名「${alias}」同时指向「${prev}」和「${e.term}」`,
      );
      owner.set(alias, e.term);
    }
  }
});

test('HOTWORDS:别名不得同时是另一个词的"正名"(会连锁替换两次)', () => {
  const terms = new Set(HOTWORDS.map((e) => e.term));
  for (const e of HOTWORDS) {
    for (const a of e.aliases) {
      assert.ok(!terms.has(a.trim()), `「${a}」既是别名又是正名,会产生连锁替换`);
    }
  }
});

// ---------- toConfusionMap ----------
test('toConfusionMap:正常摊平成 误识 -> 正名', () => {
  const map = toConfusionMap([{ term: '微信', category: '软件', aliases: ['微心', '威信'] }]);
  assert.deepEqual(map, { 微心: '微信', 威信: '微信' });
});

test('toConfusionMap:跳过单字/自替换/无别名的条目', () => {
  const map = toConfusionMap([
    { term: '好', category: 'x', aliases: ['号'] },        // 正名过短 -> 整条跳过
    { term: '微信', category: 'x', aliases: ['微'] },      // 别名过短 -> 跳过该别名
    { term: '微信', category: 'x', aliases: ['微信'] },    // 自替换 -> 跳过
    { term: '钉钉', category: 'x', aliases: [] },          // 无别名 -> 无产出
  ]);
  assert.deepEqual(map, {});
});

test('toConfusionMap:同一别名冲突时先到先得,不覆盖', () => {
  const map = toConfusionMap([
    { term: '微信', category: 'x', aliases: ['威信'] },
    { term: '威信牌', category: 'x', aliases: ['威信'] },
  ]);
  assert.equal(map['威信'], '微信');
});

test('toConfusionMap:显式传 null / 非数组视为"没有词",不抛', () => {
  assert.deepEqual(toConfusionMap(null), {});
  assert.deepEqual(toConfusionMap('oops'), {});
  // 省略参数 = 用内置表(这是 asr-correct.js 的正常调用方式)
  assert.deepEqual(toConfusionMap(), toConfusionMap(HOTWORDS));
  assert.ok(Object.keys(toConfusionMap()).length > 20);
});

test('mergeUserHotwords:用户声明的正名会被摘出"错写形式",不产生连锁替换', () => {
  // 回归:内置表有 维信 -> 微信;用户又声明 维信 是正名(别名 微心)。
  // 若不摘除 维信,就会出现 微心 -> 维信 -> 微信 的连锁,用户自定义失效。
  const base = toConfusionMap([{ term: '微信', category: 'x', aliases: ['维信'] }]);
  const out = mergeUserHotwords(base, [{ term: '维信', aliases: ['微心'] }]);
  assert.equal(out['微心'], '维信');
  assert.equal(out['维信'], undefined, '正名不能再作为待替换的错写形式');
});

// ---------- mergeUserHotwords(用户自定义词) ----------
test('mergeUserHotwords:只有带别名的对象才参与纠错,纯字符串跳过', () => {
  const base = { 微心: '微信' };
  const out = mergeUserHotwords(base, [
    '深圳大学',                                        // 字符串:只进提示词,纠错层无事可做
    { term: '丁真', aliases: ['钉针', '丁珍'] },        // 对象:参与纠错
  ]);
  assert.equal(out['微心'], '微信', '内置词必须保留');
  assert.equal(out['钉针'], '丁真');
  assert.equal(out['丁珍'], '丁真');
  assert.equal(out['深圳大学'], undefined);
});

test('mergeUserHotwords:用户声明显式优先于内置(用户更懂自己的口音)', () => {
  const base = { 微心: '微信' };
  const out = mergeUserHotwords(base, [{ term: '维信', aliases: ['微心'] }]);
  assert.equal(out['微心'], '维信');
});

test('mergeUserHotwords:不改动入参(纯函数)', () => {
  const base = { 微心: '微信' };
  mergeUserHotwords(base, [{ term: '丁真', aliases: ['钉针'] }]);
  assert.deepEqual(base, { 微心: '微信' });
});

test('mergeUserHotwords:脏数据安全跳过', () => {
  const out = mergeUserHotwords({}, [
    null,
    42,
    { term: '丁', aliases: ['钉'] },
    { aliases: ['钉针'] },
    { term: '丁真', aliases: ['钉针', '', null] },
  ]);
  assert.deepEqual(out, { 钉针: '丁真' });
});

// ---------- collectTerms(供云端提示词注入) ----------
test('collectTerms:字符串与对象混排都能取到正名,并去重', () => {
  assert.deepEqual(
    collectTerms(['深圳大学', { term: '丁真', aliases: ['钉针'] }, '深圳大学', { term: '钉钉' }]),
    ['深圳大学', '丁真', '钉钉'],
  );
});

test('collectTerms:丢弃过短/空/非数组输入', () => {
  assert.deepEqual(collectTerms(['好', '', null, 7]), []);
  assert.deepEqual(collectTerms(null), []);
  assert.deepEqual(collectTerms(undefined), []);
});
