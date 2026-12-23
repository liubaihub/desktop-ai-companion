/**
 * pinyin-equiv 单测 —— 近音等价类的边界行为。
 *
 * 这层放宽匹配是有风险的,所以测试重点不只是"能匹配",还有"不该匹配的别匹配":
 * 变体表剔除了会构成常用词的字(器/笑/管/公),这些取舍必须有测试守着。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { equivClass, equivSeq, MEASURE_GUARD } from '../src/renderer/sense/pinyin-equiv.js';

test('equivClass:表内字返回字符组,表外字原样返回', () => {
  assert.equal(equivClass('关'), '[关观官冠灌惯贯]');
  assert.ok(equivClass('关').startsWith('[') && equivClass('关').endsWith(']'));
  assert.equal(equivClass('电'), '电'); // 未收录
  assert.equal(equivClass(''), '');
});

test('equivSeq:逐字展开', () => {
  const s = equivSeq('关机');
  assert.equal(s, '[关观官冠灌惯贯][机几基击积鸡饥讥极级即集]');
  assert.ok(new RegExp(s).test('关机'));
  assert.ok(new RegExp(s).test('观机'));
  assert.ok(new RegExp(s).test('关几'));
  assert.ok(new RegExp(s).test('公机') === false, '公不在严格集内(会与「管几个人」冲突)');
});

test('equivSeq:未收录的字不展开,保证短语结构不变', () => {
  assert.equal(equivSeq('关电脑'), '[关观官冠灌惯贯]电脑');
  assert.equal(equivSeq(''), '');
});

test('broad 选项:取消方向可以收更远音的字(误判无害,换召回)', () => {
  const strict = equivSeq('关机');
  const broad = equivSeq('关机', { broad: true });
  assert.notEqual(strict, broad);
  assert.ok(new RegExp(broad).test('管机'), 'broad 应能匹配「管机」');
  assert.ok(!new RegExp(strict).test('管机'), '严格集不应匹配「管机」');
  // broad 只放宽「关」,其它字不变
  assert.ok(new RegExp(broad).test('关机'));
});

test('等价类不得吞掉量词(「关几个窗口」不能被当成关机)', () => {
  const re = new RegExp(equivSeq('关机') + MEASURE_GUARD);
  assert.ok(re.test('关机'));
  assert.ok(re.test('关几'));
  assert.ok(!re.test('关几个'), '量词护栏应挡住「关几个」');
  assert.ok(!re.test('关几次'));
  assert.ok(!re.test('关几下'));
});

test('量词护栏不影响合法说法(不含 时/了/吧 等虚词)', () => {
  const re = new RegExp(equivSeq('关机') + MEASURE_GUARD);
  assert.ok(re.test('关机时提醒我'), '「关机时」是合法说法,护栏不该挡');
  assert.ok(re.test('关机了'));
  assert.ok(re.test('关机吧'));
  assert.ok(re.test('关机'));
  // 护栏只收量词
  for (const w of ['时', '了', '吧', '吗', '呢', '的', '后', '前']) {
    assert.ok(!MEASURE_GUARD.includes(w), `护栏不该包含虚词「${w}」`);
  }
});

test('变体表刻意剔除会构成常用词的字(防误判)', () => {
  // 「重器」(国之重器)不该被当成重启
  assert.ok(!new RegExp(equivSeq('重启')).test('重器'), '器 不应在 启 的变体里');
  // 「取笑」不该被当成取消
  assert.ok(!new RegExp(equivSeq('取消', { broad: true })).test('取笑'), '笑 不应在 消 的变体里');
});

test('broad 的已知代价:「管几」会命中 —— 但它只用于取消方向,误判无害', () => {
  // 取消方向的模式前面必带 取消/别/不用/先别 等词,所以误判的最坏结果只是
  // 回答一句「当前没有待取消的关机/重启」,不会真的关机或重启。
  // 严格集(关机/重启方向)不受影响 —— 这是刻意的风险分区。
  assert.ok(new RegExp(equivSeq('关机', { broad: true })).test('管几'));
  assert.ok(!new RegExp(equivSeq('关机')).test('管几'));
});

test('等价类可安全拼进更大的正则(字符组不与既有分支冲突)', () => {
  const re = new RegExp(`(${equivSeq('重启')}|重新启动)`);
  assert.ok(re.test('重启'));
  assert.ok(re.test('从启'));
  assert.ok(re.test('重新启动'));
  assert.ok(!re.test('重汽'));
});
