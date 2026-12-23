import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PcmPlayer } from '../src/renderer/voice/audio-io.js';

// 轻量 Web Audio mock:只实现 PcmPlayer 用到的接口,并记录连接关系。
function installAudioMock() {
  const connections = []; // {from,to}
  const started = [];

  class MockNode {
    connect(target) { connections.push({ from: this, to: target }); return target; }
  }
  class MockSource extends MockNode {
    constructor() {
      super();
      this.buffer = null;
      this.onended = null;
    }
    start(when) {
      started.push(when);
      this._when = when;
    }
    stop() { if (this.onended) this.onended(); }
  }
  class MockBuffer {
    constructor(ch, len, sr) {
      this.numberOfChannels = ch;
      this.length = len;
      this.sampleRate = sr;
      this._data = new Float32Array(len);
    }
    copyToChannel(arr) { this._data.set(arr); }
    getChannelData() { return this._data; }
  }
  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.destination = new MockNode();
      this._gain = null;
    }
    createGain() { this._gain = new MockNode(); return this._gain; }
    createBuffer(ch, len, sr) { return new MockBuffer(ch, len, sr); }
    createBufferSource() { return new MockSource(); }
    resume() { this.state = 'running'; return Promise.resolve(); }
  }

  globalThis.AudioContext = MockAudioContext;
  return { connections, started, MockSource, MockAudioContext };
}

// 造一小段非静音 PCM16 的 base64(200 个采样,幅度约 0.5)
function pcmB64(n = 200, value = 16000) {
  const bytes = new Uint8Array(n * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) view.setInt16(i * 2, value, true);
  return Buffer.from(bytes).toString('base64');
}

test('enqueue 的音源必须 connect 到 gain(扬声器无声回归)', () => {
  const { connections } = installAudioMock();
  const player = new PcmPlayer({ sampleRate: 40000 });
  player.enqueue(pcmB64());

  assert.ok(player.gain, 'gain 节点应已创建');
  // 关键断言:存在 source -> gain 的连接。漏掉它,音源悬空 => start() 正常却没声。
  const hasLink = connections.some((c) => c.to === player.gain);
  assert.ok(hasLink, '音源必须连接到 gain(再由 gain 连 destination)');
});

test('gain 已连接到 destination(最终到扬声器)', () => {
  const { connections } = installAudioMock();
  const player = new PcmPlayer({ sampleRate: 40000 });
  player.enqueue(pcmB64());
  const hasLink = connections.some((c) => c.from === player.gain && c.to === player.ctx.destination);
  assert.ok(hasLink, 'gain 必须连接到 destination');
});

test('enqueue 会调度 start 且标记 playing', () => {
  const { started } = installAudioMock();
  const player = new PcmPlayer({ sampleRate: 40000 });
  player.enqueue(pcmB64());
  assert.equal(started.length, 1, '应调用一次 source.start');
  assert.equal(player.playing, true);
});

test('stop 后清空音源且不再 playing', () => {
  installAudioMock();
  const player = new PcmPlayer({ sampleRate: 40000 });
  player.enqueue(pcmB64());
  player.stop();
  assert.equal(player.playing, false);
  assert.equal(player.sources.size, 0);
});

test('音量分窗跟随 PCM 静音；停止后旧回调不能污染下一段播放或发自然结束事件', () => {
  installAudioMock();
  const originalTimeout = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
  const scheduled = [];
  globalThis.setTimeout = (callback, delay) => { const item = { callback, delay, cleared: false }; scheduled.push(item); return item; };
  globalThis.clearTimeout = (item) => { item.cleared = true; };
  try {
    const levels = []; let idle = 0;
    const player = new PcmPlayer({ sampleRate: 3000, onAmplitude: (level) => levels.push(level), onIdle: () => idle++ });
    const bytes = Buffer.concat([Buffer.from(pcmB64(100), 'base64'), Buffer.from(pcmB64(100, 0), 'base64')]);
    player.enqueue(bytes.toString('base64'));
    const first = scheduled.slice(); assert.equal(first.length, 2);
    assert.ok(first[1].delay > first[0].delay);
    first[0].callback(); first[1].callback(); assert.ok(levels[0] > 0.4); assert.equal(levels[1], 0);
    const oldSource = [...player.sources][0];
    player.stop(); assert.equal(idle, 0); assert.equal(player._levelTimers.size, 0);
    player.enqueue(pcmB64(100)); const levelCount = levels.length;
    first[0].callback(); oldSource.onended(); assert.equal(levels.length, levelCount); assert.equal(player.playing, true);
    const nextSource = [...player.sources][0]; nextSource.onended();
    assert.equal(player.playing, false); assert.equal(levels.at(-1), 0); assert.equal(idle, 1);
    assert.equal(player._levelTimers.size, 0);
  } finally { globalThis.setTimeout = originalTimeout; globalThis.clearTimeout = originalClear; }
});
