import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { normalizeAwakeSeconds } from '../src/renderer/voice/local-pipeline.js';
import { parseIntent, looksLikeCommand, dangerousIntent, powerIntent, readConfirm } from '../src/renderer/sense/intents.js';

// Exercise the real boot orchestration with inert UI/session/IPC adapters. No microphone,
// config files, system commands or network requests are available in this harness.
async function boot(config, mode = 'cloud') {
  const listeners = new Map(), events = [], tasks = [], timers = new Set(), sessions = [];
  const bus = {
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); },
    emit(name, payload) { events.push([name, payload]); return Promise.all((listeners.get(name) || []).map((fn) => fn(payload))); },
  };
  let currentConfig = config, currentMode = mode, orb;
  class MockOrb {
    constructor() { orb = this; }
    applyUiConfig() { return Promise.resolve(); }
    setModeBadge() {} setBadgeLink() {} setMicMutedUI() {} expand() {} togglePanel() {}
    onMuteButton(fn) { this.mute = fn; }
    onTextSubmit(fn) { this.text = fn; }
    onSavedConfig(fn) { this.saved = fn; }
    onSleepNow(fn) { this.sleep = fn; }
    onOrbClick(fn) { this.click = fn; }
  }
  class Session {
    constructor({ config }) { this.config = config; this.answers = []; this.spoken = []; this.context = []; sessions.push(this); }
    start() { this.started = true; }
    dispose() { this.started = false; }
    reloadConfig(config) { this.config = config; return {}; }
    answerUtterance(text) { this.answers.push(text); }
    speak(text) { this.spoken.push(text); }
    addScreenContext(text) { this.context.push(text); }
    interrupt() {}
  }
  const context = {
    Orb: MockOrb, LocalPipelineSession: Session, CloudRealtimeSession: Session,
    bus, normalizeAwakeSeconds, parseIntent, looksLikeCommand, dangerousIntent, powerIntent, readConfirm,
    URLSearchParams, location: { search: '' }, document: { body: {} },
    console: { info() {}, error() {} },
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    lookAtScreen: async () => {},
    window: { companion: {
      getConfig: async () => ({
        config: currentConfig,
        resolvedMode: currentMode,
        secretState: { 'realtime.apiKey': !!(currentConfig.realtime?.apiKey) },
      }), on() {},
      addHistory: async () => {}, addFact: async () => true, resolveIntent: async () => null,
      runTask: async (intent) => { tasks.push(intent); return { ok: true, spoken: '完成' }; },
      pipelineEnsure: async () => {},
    } },
  };
  const source = fs.readFileSync(new URL('../src/renderer/main.js', import.meta.url), 'utf8')
    .replace(/^import .+;\r?\n/gm, '')
    .replace('  boot().catch((err) => {', '  globalThis.bootPromise = boot().catch((err) => {');
  vm.runInNewContext(source, context, { filename: 'renderer/main.js' });
  await context.bootPromise;
  assert.equal(context.document.body.innerHTML, undefined, 'renderer boot should succeed');
  return { orb, sessions, bus, tasks, timers, events, async save(next, mode = currentMode) {
    currentConfig = next; currentMode = mode; await orb.saved(next);
  } };
}

test('cloud sleep wake question explicitly answers once while ordinary voice remains automatic', async () => {
  const app = await boot({ voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 0 } });
  await app.bus.emit('voice:user-final', { text: '你好吗', needsAnswer: true });
  assert.deepEqual(app.sessions[0].answers, ['你好吗']);
  await app.bus.emit('voice:user-final', '今天感觉怎么样');
  assert.deepEqual(app.sessions[0].answers, ['你好吗']);
});

test('cloud wake commands execute locally and dangerous requests never become chat', async () => {
  const app = await boot({ voice: { awakeSeconds: 0 } });
  await app.bus.emit('voice:user-final', { text: '音量大点', needsAnswer: true });
  assert.equal(app.tasks.length, 1); assert.equal(app.tasks[0].type, 'volume_up');
  await app.bus.emit('voice:user-final', { text: '格式化硬盘', needsAnswer: true });
  assert.equal(app.tasks.length, 1); assert.deepEqual(app.sessions[0].answers, []);
});

test('text wake settings hot apply and awakeSeconds zero does not schedule sleep', async () => {
  const app = await boot({ voice: { wakeRequired: false } });
  const config = { voice: { wakeRequired: true, wakeWord: '阿云', awakeSeconds: 0 } };
  await app.save(config);
  await app.orb.text('你好吗'); await app.orb.text('小硕你好吗');
  assert.deepEqual(app.sessions[0].answers, []);
  await app.orb.text('阿云你好吗');
  assert.deepEqual(app.sessions[0].answers, ['阿云你好吗']); assert.equal(app.timers.size, 0);
  await app.save({ voice: { wakeRequired: false } }); await app.orb.text('你开心吗');
  assert.equal(app.sessions[0].answers.length, 2);
});

test('local typed chat still answers when the voice engine has not started', async () => {
  const app = await boot({ voice: { wakeRequired: false } }, 'local');
  app.sessions[0].started = false;
  await app.orb.text('你好吗');
  assert.deepEqual(app.sessions[0].answers, ['你好吗']);
});

test('demo-to-local mode changes preserve screen context subscription', async () => {
  const app = await boot({ voice: {} }, 'demo');
  await app.save({ voice: {} }, 'local');
  await app.bus.emit('screen:note', '合成测试屏幕摘要');
  assert.deepEqual(app.sessions[0].context, ['合成测试屏幕摘要']);
  assert.deepEqual(app.sessions[0].spoken, ['我看了一下,合成测试屏幕摘要']);
});

test('only StepFun key in demo mode prompts switching to cloud', async () => {
  const app = await boot({ mode: 'auto', voice: {}, realtime: { apiKey: 'step-test' } }, 'demo');
  const toasts = app.events.filter(([name]) => name === 'ui:toast').map(([, payload]) => payload?.text || '');
  assert.equal(toasts.some((text) => text.includes('云端')), true);
});
