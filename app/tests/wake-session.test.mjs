import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAwakeSeconds, LocalPipelineSession } from '../src/renderer/voice/local-pipeline.js';
import { bus } from '../src/renderer/bus.js';

// ---------- 最小浏览器全局桩 ----------
const realWindow = globalThis.window;
const realWS = globalThis.WebSocket;
const realAudioCtx = globalThis.AudioContext;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

/** 截获睡眠定时器:记录延时,且不真正执行 */
function installHarness() {
  const timers = [];
  let id = 0;
  globalThis.setTimeout = (fn, ms) => {
    const t = { id: ++id, fn, ms };
    timers.push(t);
    return t.id;
  };
  globalThis.clearTimeout = (tid) => {
    const i = timers.findIndex((t) => t.id === tid);
    if (i >= 0) timers.splice(i, 1);
  };
  globalThis.window = {
    companion: {
      on: () => () => {},
      addHistory: async () => {},
      chatStart: async () => ({ ok: false }),
      chatAbort: async () => {},
      subHide: async () => {},
    },
  };
  globalThis.WebSocket = class { static OPEN = 1; };
  globalThis.AudioContext = class {
    constructor() {}
    createGain() { return { connect() {} }; }
    connect() {}
  };
  return timers;
}

function restore() {
  if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
  if (realWS === undefined) delete globalThis.WebSocket; else globalThis.WebSocket = realWS;
  if (realAudioCtx === undefined) delete globalThis.AudioContext; else globalThis.AudioContext = realAudioCtx;
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
}

function makeSession(voice = {}) {
  return new LocalPipelineSession({
    config: {
      voice: { wakeRequired: true, wakeWord: '小硕', ...voice },
      persona: { name: '小硕' },
      localPipeline: {},
    },
  });
}

test('normalizeAwakeSeconds:0=常醒, 非法回退 300, 越界封顶', () => {
  assert.equal(normalizeAwakeSeconds(0), 0);
  assert.equal(normalizeAwakeSeconds(-5), 0);
  // 默认 5 分钟(且每轮对话后自动续期)。一度改成 60s,真机反馈太短,已回退。
  assert.equal(normalizeAwakeSeconds('abc'), 300);
  assert.equal(normalizeAwakeSeconds(undefined), 300);
  assert.equal(normalizeAwakeSeconds(120), 120);
  assert.equal(normalizeAwakeSeconds(999999), 86400);
});

test('默认 300 秒:唤醒后排一个 300_000ms 睡眠定时器', () => {
  const timers = installHarness();
  try {
    const s = makeSession();
    s.awake = true;
    s._resetSleepTimer();
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 300_000);
    assert.equal(s.alwaysAwake, false);
  } finally { restore(); }
});

test('常醒模式(awakeSeconds=0):唤醒后不排睡眠定时器', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 0 });
    assert.equal(s.alwaysAwake, true);
    s.awake = true;
    s._resetSleepTimer();
    assert.equal(timers.length, 0);
  } finally { restore(); }
});

test('reloadConfig:改时长后热生效,按新延时重排定时器', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300 });
    s.awake = true;
    s._resetSleepTimer();
    assert.equal(timers[0].ms, 300_000);

    s.reloadConfig({
      voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 60 },
      persona: { name: '小硕' },
      localPipeline: {},
    });
    assert.equal(s.awakeSeconds, 60);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 60_000);
  } finally { restore(); }
});

test('reloadConfig:运行中切到常醒,清掉睡眠定时器', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 60 });
    s.awake = true;
    s._resetSleepTimer();
    assert.equal(timers.length, 1);

    s.reloadConfig({
      voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 0 },
      persona: { name: '小硕' },
      localPipeline: {},
    });
    assert.equal(s.alwaysAwake, true);
    assert.equal(timers.length, 0);
  } finally { restore(); }
});

test('sleepNow:唤醒态调用后立即入睡', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300 });
    s.awake = true;
    const did = s.sleepNow();
    assert.equal(did, true);
    assert.equal(s.awake, false);
    assert.equal(s.sleeping, true);
  } finally { restore(); }
});

// ---------- 单句回睡(可选的"防旁人插话"手段;默认关) ----------
// 一度默认开,但真机反馈太激进:唤醒后只处理一句就回睡,想连着说两句就来不及。

test('oneShot:默认关闭(必须显式开启)', () => {
  const timers = installHarness();
  try {
    assert.equal(makeSession().oneShot, false);
    assert.equal(makeSession({ oneShot: false }).oneShot, false);
    assert.equal(makeSession({ oneShot: true }).oneShot, true);
  } finally { restore(); }
});

test('oneShot:开启时一轮答完就回睡(不依赖 awakeSeconds 计时)', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300, oneShot: true });
    s.awake = true;
    s._maybeEndTurn();
    assert.equal(s.awake, false, '开启单句回睡时,一轮结束应当即回睡');
    assert.equal(s.sleeping, true);
    assert.equal(timers.length, 0, '既然已睡,不该再留睡眠定时器');
  } finally { restore(); }
});

test('oneShot:默认(关)下一轮答完仍在唤醒态,并按 awakeSeconds 续期', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300 });
    s.awake = true;
    s._maybeEndTurn();
    assert.equal(s.awake, true, '默认不该自动入睡(否则来不及说第二句)');
    assert.equal(timers.length, 1, '应重排睡眠定时器,即"每轮对话后自动续期"');
    assert.equal(timers[0].ms, 300_000);
  } finally { restore(); }
});

test('oneShot:常醒模式优先(显式选了常醒就不自动睡)', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 0, oneShot: true });
    assert.equal(s.alwaysAwake, true);
    s.awake = true;
    s._maybeEndTurn();
    assert.equal(s.awake, true, '常醒与单句回睡语义冲突时以常醒为准');
    assert.equal(timers.length, 0);
  } finally { restore(); }
});

test('oneShot:还在回答/播放时不算一轮结束', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300, oneShot: true });
    s.awake = true;
    s._answering = true;
    s._maybeEndTurn();
    assert.equal(s.awake, true, '回答未结束不应回睡');
    s._answering = false;
    s._openJobs.add(1);
    s._maybeEndTurn();
    assert.equal(s.awake, true, '还有待播音频时不应回睡');
    s._openJobs.clear();
    s.player.playing = true;
    s._maybeEndTurn();
    assert.equal(s.awake, true, '还在播放时不应回睡');
  } finally { restore(); }
});

test('oneShot:reloadConfig 可热改', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ oneShot: true });
    assert.equal(s.oneShot, true);
    s.reloadConfig({ voice: { wakeRequired: true, wakeWord: '小硕', oneShot: false }, persona: {}, localPipeline: {} });
    assert.equal(s.oneShot, false);
    s.reloadConfig({ voice: { wakeRequired: true, wakeWord: '小硕', oneShot: true }, persona: {}, localPipeline: {} });
    assert.equal(s.oneShot, true);
  } finally { restore(); }
});

// ---------- 唤醒那一句本身不该被当成"一轮对话" ----------
// 真机 bug:唤醒成功后,唤醒词被当成问题丢给大脑 -> 白回一句,且这一轮被算作"已处理",
// 配合单句回睡会立刻回睡 —— 表现就是"唤醒成功却还没来得及说话就又睡了"。

test('唤醒只叫了一声:不进大脑、不产生一轮(单句回睡下也不会立刻睡)', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300, oneShot: true });
    const seen = [];
    const off = bus.on('voice:user-final', (t) => seen.push(t));
    s.awake = false; // 先睡觉
    s._onUserFinal({ text: '小硕' });
    off();
    assert.equal(s.awake, true, '应该被唤醒');
    assert.deepEqual(seen, [], '唤醒词本身不该被当成指令/问题丢给大脑');
  } finally { restore(); }
});

test('唤醒只叫了一声:近音写法(小树/小说)同样只唤醒、不产生一轮', () => {
  const timers = installHarness();
  try {
    for (const w of ['小树', '小舒', '小说', '小朔', '小树。']) {
      const s = makeSession({ awakeSeconds: 300 });
      const seen = [];
      const off = bus.on('voice:user-final', (t) => seen.push(t));
      s.awake = false;
      s._onUserFinal({ text: w });
      off();
      assert.equal(s.awake, true, `「${w}」应当能唤醒`);
      assert.deepEqual(seen, [], `「${w}」不该被当成一轮对话`);
    }
  } finally { restore(); }
});

test('唤醒 + 指令一口气说:剥掉唤醒词,只把后面的当指令', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300 });
    const seen = [];
    const off = bus.on('voice:user-final', (t) => seen.push(t));
    s.awake = false;
    s._onUserFinal({ text: '小树，打开微信' });
    off();
    assert.equal(s.awake, true);
    assert.deepEqual(seen, ['打开微信'], '应剥掉句首唤醒词(含近音),只留指令');
  } finally { restore(); }
});

test('未唤醒时旁人说话:不唤醒、不产生一轮', () => {
  const timers = installHarness();
  try {
    const s = makeSession({ awakeSeconds: 300 });
    const seen = [];
    const off = bus.on('voice:user-final', (t) => seen.push(t));
    s.awake = false;
    s._onUserFinal({ text: '今天午饭吃什么' });
    off();
    assert.equal(s.awake, false, '没有唤醒词不该唤醒');
    assert.deepEqual(seen, [], '睡眠态旁人的话不该被执行');
  } finally { restore(); }
});
