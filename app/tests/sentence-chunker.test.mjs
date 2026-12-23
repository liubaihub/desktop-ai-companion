/**
 * sentence-chunker 单测 —— 流式分句的边界行为(短尾、强制切、多标点、空输入)。
 * 运行:npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitChunks, flushChunks, chunkOptsFor } from '../src/renderer/voice/sentence-chunker.js';

test('分句:达到 lo 后遇强标点即切', () => {
  const { chunks, rest } = splitChunks('今天天气不错。我们出去走走', { lo: 6, hi: 20 });
  assert.deepEqual(chunks, ['今天天气不错。']);
  assert.equal(rest, '我们出去走走');
});

test('分句:未达 lo 的小句留在缓冲区等下一批增量', () => {
  const { chunks, rest } = splitChunks('好的。', { lo: 8, hi: 20 });
  assert.deepEqual(chunks, []);
  assert.equal(rest, '好的。');
});

test('分句:无标点长文本硬切前要留前瞻余量(不抢先切出尾巴碎片)', () => {
  // 43 个「一」、hi=20:硬切要求缓冲达到 hi+HARD_LOOKAHEAD(8)=28 才允许;
  // 首刀切 20 字后剩 23 字,不足 28 -> 留到本轮结束再吐,避免把结尾切成碎片。
  const { chunks, rest } = splitChunks('一'.repeat(43), { lo: 8, hi: 20 });
  assert.deepEqual(chunks.map((c) => c.length), [20]);
  assert.equal(rest.length, 23);
  assert.equal(chunks.join('') + rest, '一'.repeat(43)); // 不丢字、不重复
});

test('分句:强制切时优先落在 [lo,hi] 内的标点', () => {
  const { chunks } = splitChunks('第一句很短,第二句也短,第三句稍微长一点点', { lo: 8, hi: 20 });
  assert.ok(chunks.length >= 1);
  assert.ok(chunks[0].length <= 20, `首片不应超过 hi: ${chunks[0]}`);
  assert.ok(/[,。]$/.test(chunks[0]), `首片应以标点结尾: ${chunks[0]}`);
});

test('分句:增量喂入跨块不丢字、不重复', () => {
  const deltas = ['好的,', '我帮你打开了', '微信。', '还需要', '什么吗?'];
  let buf = '';
  const out = [];
  for (const d of deltas) {
    buf += d;
    const r = splitChunks(buf, { lo: 8, hi: 20 });
    out.push(...r.chunks);
    buf = r.rest;
  }
  out.push(...flushChunks(buf));
  assert.equal(out.join(''), '好的,我帮你打开了微信。还需要什么吗?');
});

test('分句:空输入与纯空白', () => {
  assert.deepEqual(splitChunks('', { lo: 8, hi: 20 }), { chunks: [], rest: '' });
  assert.deepEqual(splitChunks('   ', { lo: 8, hi: 20 }).chunks, []);
  assert.deepEqual(flushChunks('   '), []);
});

test('分句:参数兜底(hi 必须大于 lo)', () => {
  const { chunks, rest } = splitChunks('一二三四五。六七八九十。', { lo: 30, hi: 5 });
  assert.equal(chunks.length, 0); // lo 比整段还长 -> 没有任何一片够格,全留 rest
  assert.ok(rest.length > 0);
  const { chunks: c2 } = splitChunks('一二三四五。六七八九十。', { lo: 3, hi: 5 });
  assert.ok(c2.length >= 2, `应切成多片: ${JSON.stringify(c2)}`);
});

test('引擎默认门槛:cosyvoice2 每句固定开销大 -> 段更长;vits 首段短后续长', () => {
  assert.deepEqual(chunkOptsFor('cosyvoice2'), {
    firstStrongLo: 6, firstWeakLo: 12, strongLo: 10, weakLo: 32, hi: 48,
  });
  assert.deepEqual(chunkOptsFor('sherpa-vits'), {
    firstStrongLo: 4, firstWeakLo: 8, strongLo: 6, weakLo: 24, hi: 30,
  });
  assert.deepEqual(chunkOptsFor(undefined), chunkOptsFor('sherpa-vits'));
});

test('门槛不对称的原因(VITS 2.5x 实时):首段门槛必须小于后续', () => {
  const o = chunkOptsFor('sherpa-vits');
  assert.ok(o.firstWeakLo < o.weakLo, '首段弱标点门槛必须更小,否则首声要等很久');
  assert.ok(o.firstStrongLo <= o.strongLo, '首段的强标点门槛不应更严');
});

test('硬切保护:不会把常用双字词拦腰截断(实测踩过的 提醒/记在)', () => {
  // 无标点、长度刚过 hi=20 —— 旧实现会把「提醒」切成「提」+「醒」
  const t1 = '如果你需要的话我可以帮你把这个任务加到提醒列表里面然后再通知你一次';
  const r1 = splitChunks(t1, { strongLo: 6, weakLo: 24, hi: 20, firstStrongLo: 4, firstWeakLo: 8 });
  const p1 = [...r1.chunks, ...flushChunks(r1.rest)];
  assert.equal(p1.join(''), t1);
  for (let i = 1; i < p1.length; i++) {
    assert.notEqual(p1[i - 1].slice(-1) + p1[i].slice(0, 1), '提醒', '「提醒」被切开');
  }
  assert.ok(p1.some((c) => c.includes('提醒')), '「提醒」应完整落在某一片里');

  const t2 = '这个数值是百分之六十五点八七你需要把它记在小本子上不要忘记';
  const r2 = splitChunks(t2, { strongLo: 6, weakLo: 24, hi: 20, firstStrongLo: 4, firstWeakLo: 8 });
  const p2 = [...r2.chunks, ...flushChunks(r2.rest)];
  assert.equal(p2.join(''), t2);
  for (let i = 1; i < p2.length; i++) {
    assert.notEqual(p2[i - 1].slice(-1) + p2[i].slice(0, 1), '记在', '「记在」被切开');
  }
});

test('硬切保护:不把数字串切开', () => {
  const NUM = '1234567890';
  const t = '啊'.repeat(18) + NUM + '啊'.repeat(10);
  const { chunks, rest } = splitChunks(t, { strongLo: 6, weakLo: 24, hi: 20, firstStrongLo: 4, firstWeakLo: 8 });
  const all = [...chunks, ...flushChunks(rest)];
  assert.equal(all.join(''), t);
  // 数字串必须完整落在某一片里(切点会被挪到数字左侧或右侧,而不是切在中间)
  assert.ok(
    all.some((c) => c.includes(NUM)),
    `数字串被切开了: ${JSON.stringify(all)}`,
  );
  for (const c of all) {
    assert.ok(!/^\d/.test(c) || !/\d$/.test(c) || c === NUM || !NUM.includes(c), `片段疑似截断数字: ${c}`);
  }
});

test('碎片治理:弱标点门槛提高后,不再出现 3 字独立成段(实测的「对吧？」)', () => {
  const t = '嗯，这个我记下了，就是明天下午两点提醒你去图书馆还书，对吧？';
  const o = chunkOptsFor('sherpa-vits');
  let rest = '';
  let emitted = 0;
  const out = [];
  for (const ch of t) {
    const r = splitChunks(rest + ch, { ...o, first: emitted === 0 });
    rest = r.rest;
    emitted += r.chunks.length;
    out.push(...r.chunks);
  }
  out.push(...flushChunks(rest));
  assert.equal(out.join(''), t);
  assert.ok(out.every((c) => c.trim().length >= 5), `不应有 5 字以下的碎片: ${JSON.stringify(out)}`);
});

test('first 选项:首段用短门槛(求快)、后续用长门槛(求自然)', () => {
  const text = '今天北京天气小雨，气温二十四度，体感二十二度，出门记得带把伞哦。';
  const o = chunkOptsFor('sherpa-vits');
  // 首段:弱标点门槛小(8) -> 第 9 字那个逗号就够格,首片很短,保证首声快
  // (VITS 合成 2.5x 实时,31 字要 3.08s;9 字只要 ~1s)
  const first = splitChunks(text, { ...o, first: true });
  assert.equal(first.chunks[0], '今天北京天气小雨，');
  // 后续段:弱标点门槛放大到 24 -> 同一段不再在逗号处切,而是等到句末标点
  const later = splitChunks(text, { ...o, first: false });
  assert.equal(later.chunks.length, 1, '高门槛下应整体成一片而不是切碎');
  assert.equal(later.chunks[0], text);
});

test('硬切余量:短的无标点文本整段保留,不做任何切分', () => {
  const t = '如果你需要的话我可以帮你把这个任务加到提醒列表里面然后再通知你一次';
  const o = chunkOptsFor('sherpa-vits');
  const { chunks, rest } = splitChunks(t, { ...o, first: true });
  assert.deepEqual(chunks, [], '33 字无标点 < hi+8=38,不该硬切');
  assert.equal(rest, t);
});
