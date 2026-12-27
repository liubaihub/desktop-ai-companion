import test from 'node:test';
import assert from 'node:assert/strict';
import { MicCapture, PcmPlayer, fastRmsB64, fastRmsPcm, pcmToBase64 } from '../src/renderer/voice/audio-io.js';
import { LocalPipelineSession } from '../src/renderer/voice/local-pipeline.js';
import { CloudRealtimeSession } from '../src/renderer/voice/cloud-realtime.js';
import { bus } from '../src/renderer/bus.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function override(t, key, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });
}
function harness(t, rtToolRun = async () => ({ ok: true, spoken: '完成' })) {
  const sent = [], history = [];
  override(t, 'window', { companion: {
    on: () => () => {}, rtSend: (event) => { sent.push(event); return true; }, rtClose() {},
    addHistory: async (...entry) => { history.push(entry); }, rtToolRun,
  } });
  override(t, 'WebSocket', class { static OPEN = 1; });
  return { sent, history };
}
function cloud() {
  const session = new CloudRealtimeSession({ config: { voice: { awakeSeconds: 0 } } });
  session.started = true;
  return session;
}

test('PCM RMS uses signed 16-bit samples and rejects low amplitude noise as speech', () => {
  const samples = Int16Array.from([-1, 1, -1, 1]);
  assert.equal(fastRmsB64(Buffer.from(samples.buffer).toString('base64')), 1 / 32768);
  const loud = Int16Array.from([-16384, 16384]);
  assert.equal(fastRmsB64(Buffer.from(loud.buffer).toString('base64')), 0.5);
  assert.equal(fastRmsPcm(loud.buffer), 0.5);
  assert.equal(pcmToBase64(loud.buffer), Buffer.from(loud.buffer).toString('base64'));
  const mic = new MicCapture({}); let speechStarts = 0;
  mic.onSpeechStart = () => speechStarts++;
  for (let i = 0; i < 50; i++) mic._feedVad(fastRmsB64(Buffer.from(samples.buffer).toString('base64')));
  assert.equal(speechStarts, 0);
});

test('failed AudioWorklet initialization releases tracks and AudioContext', async (t) => {
  let stopped = 0, closed = 0;
  override(t, 'navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => stopped++ }] }) } });
  override(t, 'AudioContext', class {
    audioWorklet = { addModule: async () => { throw new Error('worklet rejected'); } };
    close() { closed++; return Promise.resolve(); }
  });
  const mic = new MicCapture({});
  await assert.rejects(mic.start(), /worklet rejected/);
  assert.equal(stopped, 1); assert.equal(closed, 1);
  assert.equal(mic.running, false); assert.equal(mic.stream, null); assert.equal(mic.ctx, null);
});

test('player disposal closes its AudioContext and disconnects gain', (t) => {
  let closed = 0, disconnected = 0;
  override(t, 'AudioContext', class {
    createGain() { return { connect() {}, disconnect() { disconnected++; } }; }
    close() { closed++; return Promise.resolve(); }
  });
  const player = new PcmPlayer(); player.unlock(); player.dispose(); player.dispose();
  assert.equal(closed, 1); assert.equal(disconnected, 1); assert.equal(player.ctx, null);
});

test('local reconnect disposal stops microphone, closes socket and invalidates retries', (t) => {
  harness(t);
  const session = new LocalPipelineSession({ config: {} });
  let stopped = 0, closed = 0;
  session._reconnecting = true;
  session.mic = { stop() { stopped++; } }; session.ws = { close() { closed++; } };
  session.dispose();
  assert.equal(stopped, 1); assert.equal(closed, 1); assert.equal(session._reconnecting, false);
  assert.equal(session._gen, 1); assert.equal(session.mic, null); assert.equal(session.ws, null);
});

test('local retry delay releases its polling interval on timeout and ready signal', async (t) => {
  harness(t);
  const active = new Set(), realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  override(t, 'setInterval', (fn, ms) => { const id = realSet(fn, ms); active.add(id); return id; });
  override(t, 'clearInterval', (id) => { active.delete(id); realClear(id); });
  t.after(() => { for (const id of active) realClear(id); });
  const session = new LocalPipelineSession({ config: {} });
  await session._waitKick(0, 1); assert.equal(active.size, 0);
  const waiting = session._waitKick(0, 10000); session._kickConnect(); await waiting;
  assert.equal(active.size, 0); assert.equal(session._kickResolvers.length, 0); session.dispose();
});

for (const Type of [LocalPipelineSession, CloudRealtimeSession]) {
  test(`${Type.name}: overlapping microphone restarts recycle stale capture`, async (t) => {
    harness(t);
    const session = new Type({ config: {} }); session.started = true;
    const first = deferred(), second = deferred(); let requests = 0;
    session._openMic = () => (++requests === 1 ? first.promise : second.promise);
    const stopped = [];
    const oldMic = { stop() { stopped.push('stale'); } }, currentMic = { stop() { stopped.push('current'); } };
    session._restartMicSoon(); session._restartMicSoon();
    second.resolve(currentMic); await tick(); first.resolve(oldMic); await tick();
    assert.equal(session.mic, currentMic); assert.deepEqual(stopped, ['stale']);
    session.dispose(); assert.deepEqual(stopped, ['stale', 'current']);
  });
}

test('cloud tool queue runs sequentially and only creates a response after response.done', async (t) => {
  const first = deferred(), second = deferred(), executed = [];
  const { sent } = harness(t, async ({ name }) => { executed.push(name); await (name === 'first' ? first.promise : second.promise); return { ok: true, spoken: name }; });
  const session = cloud(); t.after(() => session.dispose());
  session._onCloudEvent({ type: 'response.created', id: 'response-1' });
  session._enqueueFunctionCall({ callId: 'a', name: 'first', args: {} });
  session._enqueueFunctionCall({ callId: 'b', name: 'second', args: {} });
  assert.deepEqual(executed, ['first']);
  first.resolve(); await tick(); assert.deepEqual(executed, ['first', 'second']);
  second.resolve(); await tick();
  assert.deepEqual(sent.filter((e) => e.item?.type === 'function_call_output').map((e) => e.item.call_id), ['a', 'b']);
  assert.equal(sent.filter((e) => e.type === 'response.create').length, 0);
  session._onCloudEvent({ type: 'response.done', output: [] });
  assert.equal(sent.filter((e) => e.type === 'response.create').length, 1);
  assert.equal(session._activeResponse, true);
});

test('cloud response.done during a tool waits for the last result before response.create', async (t) => {
  const pending = deferred(); const { sent } = harness(t, async () => { await pending.promise; return { ok: true }; });
  const session = cloud(); t.after(() => session.dispose());
  session._onCloudEvent({ type: 'response.created' });
  session._enqueueFunctionCall({ callId: 'a', name: 'first', args: {} });
  session._onCloudEvent({ type: 'response.done', output: [] });
  assert.equal(sent.some((e) => e.type === 'response.create'), false);
  pending.resolve(); await tick();
  assert.equal(sent.filter((e) => e.type === 'response.create').length, 1);
});

test('cloud late voice transcript prevents duplicate tool-summary response', async (t) => {
  const { sent } = harness(t); const session = cloud(); t.after(() => session.dispose());
  session._onCloudEvent({ type: 'response.created', id: 'response-1' });
  session._enqueueFunctionCall({ callId: 'a', name: 'first', args: {} }); await tick();
  session._onCloudEvent({ type: 'response.audio_transcript.delta', delta: '办好了' });
  session._onCloudEvent({ type: 'response.done', output: [] });
  assert.equal(sent.some((e) => e.type === 'response.create'), false);
  assert.equal(session._responseAfterTools, false);
});

test('cloud interrupted tools cannot emit a stale result or drain the next tool', async (t) => {
  const pending = deferred(); const executed = [];
  const { sent } = harness(t, async ({ name }) => { executed.push(name); await pending.promise; return { ok: true }; });
  const session = cloud(); t.after(() => session.dispose());
  session._enqueueFunctionCall({ callId: 'a', name: 'first', args: {} });
  session._enqueueFunctionCall({ callId: 'b', name: 'second', args: {} });
  session.interrupt('test'); pending.resolve(); await tick();
  assert.deepEqual(executed, ['first']);
  assert.equal(sent.some((e) => e.item?.type === 'function_call_output'), false);
  assert.equal(session._toolInFlight, false);
});

test('local pipeline sends microphone PCM as binary without a base64 round trip', (t) => {
  harness(t);
  const session = new LocalPipelineSession({ config: {} });
  const sent = [];
  session.ws = { readyState: 1, send: (payload) => sent.push(payload) };
  const pcm = Int16Array.from([1, -2, 3]).buffer;
  session._sendAudio(pcm);
  assert.equal(sent.length, 1);
  assert.equal(sent[0] instanceof ArrayBuffer, true);
  assert.deepEqual(new Uint8Array(sent[0]), new Uint8Array(pcm));
});

test('cloud microphone chunks stay binary until the realtime payload needs base64', (t) => {
  const { sent } = harness(t);
  const session = cloud();
  t.after(() => session.dispose());
  assert.equal(session.sleeping, false);
  const pcm = Int16Array.from([9, -9]).buffer;
  session._onMicChunk(pcm);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'input_audio_buffer.append');
  assert.equal(sent[0].audio, pcmToBase64(pcm));
});

test('cloud sleep buffer keeps preroll, caps at 30s, and does not clear until send succeeds', async (t) => {
  const { sent } = harness(t);
  let allow = false;
  window.companion.rtSend = (event) => {
    if (!allow) return false;
    sent.push(event);
    return true;
  };
  const session = new CloudRealtimeSession({ config: { voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 300 } } });
  session.started = true;
  session._sessionReady = true;
  t.after(() => session.dispose());
  for (let i = 0; i < 30; i++) session._onMicChunk(`pre-${i}`);
  session._onMicSpeechStart();
  assert.ok(session._sleepBuf.length >= 20, '起音时应带上约 800ms 预卷');
  for (let i = 0; i < 1200; i++) session._onMicChunk(`c-${i}`);
  assert.ok(session._sleepBuf.length <= Math.ceil(30000 / 32));
  await session._flushSleepBuffer();
  assert.ok(session._sleepBuf.length > 0, '发送失败时缓冲不能清空');
  allow = true;
  await session._flushSleepBuffer();
  assert.equal(session._sleepBuf.length, 0);
  assert.equal(sent.at(-1).type, 'input_audio_buffer.commit');
});

test('cloud wake sentence marks its remaining question for explicit reply and records it once', (t) => {
  const { sent, history } = harness(t);
  const session = new CloudRealtimeSession({ config: { voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 0 } } });
  session.started = true; t.after(() => session.dispose());
  const seen = [], off = bus.on('voice:user-final', (event) => seen.push(event)); t.after(off);
  session._onTranscript('小硕，你好吗', 'sleep-item');
  assert.deepEqual(seen, [{ text: '你好吗', needsAnswer: true }]);
  assert.deepEqual(history, [['user', '你好吗']]);
  assert.equal(sent[0].type, 'conversation.item.delete'); assert.equal(session.sleeping, false);
});
