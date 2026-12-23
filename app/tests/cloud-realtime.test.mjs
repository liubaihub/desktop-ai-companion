/**
 * 云端实时语音(StepFun Realtime)纯函数单测:
 *   - buildSessionPayload:session.update 载荷组装(VAD 开关/静音钳制/voice/tools)
 *   - parseFunctionCall:function_call 事件解析(含坏参数容错)
 *   - judgeWake:睡眠期唤醒判定(与本地管线同一套近音逻辑)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSessionPayload,
  parseFunctionCall,
  judgeWake,
  FunctionCallTracker,
  CloudRealtimeSession,
} from '../src/renderer/voice/cloud-realtime.js';
import { voicesForModel, voiceInstructionHint, voiceLabel } from '../src/renderer/voice/realtime-voices.js';

const TEST_CONFIG = {
  mode: 'cloud',
  persona: { name: '小硕' },
  voice: { wakeRequired: true, wakeWord: '小硕', awakeSeconds: 300, oneShot: false, pushToTalkDefault: false },
  realtime: { model: 'step-audio-2', voice: 'qingchunshaonv', inputSampleRate: 24000 },
};

test('CloudRealtimeSession: 构造即完成唤醒门控装配(与本地管线同语义)', () => {
  const s = new CloudRealtimeSession({ config: TEST_CONFIG });
  assert.equal(s.wakeRequired, true);
  assert.equal(s.wakeWord, '小硕');
  assert.equal(s.awake, false); // 唤醒门开启:起始为睡眠态
  assert.equal(s.sleeping, true);
  assert.equal(s.started, false);
});

test('CloudRealtimeSession: 免唤醒配置 -> 起始即醒(server_vad 常开)', () => {
  const s = new CloudRealtimeSession({
    config: { ...TEST_CONFIG, voice: { ...TEST_CONFIG.voice, wakeRequired: false } },
  });
  assert.equal(s.sleeping, false);
  const p = buildSessionPayload({ instructions: 'sys', serverVad: !s.sleeping, vadSilenceMs: 600 });
  assert.equal(p.session.turn_detection.type, 'server_vad');
});

test('CloudRealtimeSession: reloadConfig 检测 model/voice/apiBase 变更要求重建会话', () => {
  const s = new CloudRealtimeSession({ config: TEST_CONFIG });
  const same = s.reloadConfig(TEST_CONFIG);
  assert.equal(same.restartNeeded, false);
  const changed = s.reloadConfig({ ...TEST_CONFIG, realtime: { ...TEST_CONFIG.realtime, model: 'step-audio-2-mini' } });
  assert.equal(changed.restartNeeded, true);
});

// ---------- FunctionCallTracker(实测:参数经 arguments.delta 流式送达,item 到达时为 incomplete) ----------

test('FunctionCallTracker: item 先到无参数,经 delta 拼接后 finalize 出完整调用', () => {
  const t = new FunctionCallTracker();
  // output_item.added:status=incomplete,arguments 尚未生成
  assert.equal(
    t.register({ type: 'function_call', name: 'open_app', call_id: 'call_1', arguments: '' }),
    null,
    '参数未就绪不应返回 fc',
  );
  t.appendDelta('call_1', '{"tar');
  t.appendDelta('call_1', 'get": "微信"}');
  const fc = t.finalize('call_1');
  assert.deepEqual(fc, { callId: 'call_1', name: 'open_app', args: { target: '微信' } });
});

test('FunctionCallTracker: item 直带完整参数时 register 即返回(个别实现形态)', () => {
  const t = new FunctionCallTracker();
  const fc = t.register({ type: 'function_call', name: 'media', call_id: 'c2', arguments: '{"action":"next"}' });
  assert.deepEqual(fc, { callId: 'c2', name: 'media', args: { action: 'next' } });
});

test('FunctionCallTracker: arguments.done 携带的最终参数覆盖累积片段', () => {
  const t = new FunctionCallTracker();
  t.register({ type: 'function_call', name: 'open_app', call_id: 'c3' });
  t.appendDelta('c3', '{"target": "微');
  const fc = t.finalize('c3', '{"target": "网易云音乐"}');
  assert.deepEqual(fc.args, { target: '网易云音乐' });
});

test('FunctionCallTracker: 未登记的 finalize 返回 null;坏参数 JSON 容错为空对象', () => {
  const t = new FunctionCallTracker();
  assert.equal(t.finalize('unknown'), null);
  t.register({ type: 'function_call', name: 'weather', call_id: 'c4' });
  t.appendDelta('c4', '{broken');
  const fc = t.finalize('c4');
  assert.deepEqual(fc, { callId: 'c4', name: 'weather', args: {} });
});

test('FunctionCallTracker: 非工具项与缺 call_id 一律忽略', () => {
  const t = new FunctionCallTracker();
  assert.equal(t.register({ type: 'message', role: 'user' }), null);
  assert.equal(t.register({ type: 'function_call', name: 'open_app' }), null);
  assert.equal(t.register(null), null);
});

// ---------- 音色表(实测固化的程序内常量) ----------

test('音色表: stepaudio-3-realtime-preview 有 5 个实测有效音色', () => {
  const v = voicesForModel('stepaudio-3-realtime-preview');
  assert.equal(v.length, 5);
  assert.ok(v.includes('qingchunshaonv'));
  assert.ok(v.includes('linjiajiejie'));
});

test('音色表: mini 档不含 linjiajiejie(实测被拒);未知模型回退默认表', () => {
  assert.ok(!voicesForModel('step-audio-2-mini').includes('linjiajiejie'));
  assert.deepEqual(voicesForModel('some-new-model'), voicesForModel('stepaudio-3-realtime-preview'));
  assert.deepEqual(voicesForModel(''), voicesForModel('stepaudio-3-realtime-preview'));
});

test('音色提示: 仅 mini 档需要在 instructions 注明男/女声', () => {
  assert.equal(voiceInstructionHint('step-audio-2-mini', 'wenrounansheng'), '请用男声说话。');
  assert.equal(voiceInstructionHint('step-audio-2-mini', 'qingchunshaonv'), '请用女声说话。');
  assert.equal(voiceInstructionHint('step-audio-2-mini', ''), '请用女声说话。');
  assert.equal(voiceInstructionHint('stepaudio-3-realtime-preview', 'wenrounansheng'), '');
  assert.equal(voiceInstructionHint('', ''), '');
});

test('音色标签: 已知音色出人话标签,未知原样返回', () => {
  assert.equal(voiceLabel('qingchunshaonv'), '青春少女');
  assert.equal(voiceLabel('linjiajiejie'), '邻家姐姐');
  assert.equal(voiceLabel('my-clone-id'), 'my-clone-id');
});

// ---------- buildSessionPayload ----------

test('buildSessionPayload: 醒态开 server_vad,静音时长进配置', () => {
  const p = buildSessionPayload({ instructions: 'sys', tools: [], voice: '', serverVad: true, vadSilenceMs: 600 });
  assert.equal(p.type, 'session.update');
  assert.equal(p.session.turn_detection.type, 'server_vad');
  assert.equal(p.session.turn_detection.silence_duration_ms, 600);
  assert.equal(p.session.input_audio_format, 'pcm16');
  assert.equal(p.session.output_audio_format, 'pcm16');
  assert.ok(!('voice' in p.session), '空 voice 不应下发');
  assert.ok(!('tools' in p.session), '空 tools 不应下发');
});

test('buildSessionPayload: 睡眠态 turn_detection 置 null(绝不自动应答)', () => {
  const p = buildSessionPayload({ instructions: 'sys', serverVad: false });
  assert.equal(p.session.turn_detection, null);
});

test('buildSessionPayload: 静音时长钳制到 100~2000ms', () => {
  const lo = buildSessionPayload({ instructions: '', serverVad: true, vadSilenceMs: 10 });
  const hi = buildSessionPayload({ instructions: '', serverVad: true, vadSilenceMs: 99999 });
  const bad = buildSessionPayload({ instructions: '', serverVad: true, vadSilenceMs: NaN });
  assert.equal(lo.session.turn_detection.silence_duration_ms, 100);
  assert.equal(hi.session.turn_detection.silence_duration_ms, 2000);
  assert.equal(bad.session.turn_detection.silence_duration_ms, 500);
});

test('buildSessionPayload: voice 与 tools 只在有值时携带', () => {
  const p = buildSessionPayload({
    instructions: 'sys',
    tools: [{ type: 'function', name: 'open_app', description: 'd', parameters: {} }],
    voice: 'qingchunshaonv',
    serverVad: true,
  });
  assert.deepEqual(p.session.tools.map((t) => t.name), ['open_app']);
  assert.equal(p.session.voice, 'qingchunshaonv');
});

// ---------- parseFunctionCall ----------

test('parseFunctionCall: 标准 function_call 项解析出 callId/name/args', () => {
  const fc = parseFunctionCall({
    type: 'function_call',
    name: 'open_app',
    call_id: 'call_1',
    arguments: '{"target":"微信"}',
  });
  assert.deepEqual(fc, { callId: 'call_1', name: 'open_app', args: { target: '微信' } });
});

test('parseFunctionCall: 坏参数 JSON 容错为空对象', () => {
  const fc = parseFunctionCall({ type: 'function_call', name: 'media', call_id: 'c2', arguments: '{broken' });
  assert.deepEqual(fc, { callId: 'c2', name: 'media', args: {} });
});

test('parseFunctionCall: 非工具项与缺 name 一律返回 null', () => {
  assert.equal(parseFunctionCall({ type: 'message', role: 'user' }), null);
  assert.equal(parseFunctionCall({ type: 'function_call' }), null);
  assert.equal(parseFunctionCall(null), null);
  assert.equal(parseFunctionCall(undefined), null);
});

// ---------- judgeWake(与本地管线同一套近音逻辑) ----------

test('judgeWake: 只叫唤醒词 -> wake 且无剩余内容', () => {
  assert.deepEqual(judgeWake('小硕', '小硕'), { wake: true, rest: '' });
  assert.deepEqual(judgeWake('嗯,小硕', '小硕'), { wake: true, rest: '' });
});

test('judgeWake: 唤醒+指令一口气 -> 剥词取指令', () => {
  const j = judgeWake('小硕,打开微信', '小硕');
  assert.equal(j.wake, true);
  assert.equal(j.rest, '打开微信');
});

test('judgeWake: shu 族近音唤醒(真机实测的混淆源)', () => {
  assert.deepEqual(judgeWake('小树', '小硕'), { wake: true, rest: '' });
  const j = judgeWake('小树打开微信', '小硕');
  assert.equal(j.wake, true);
  assert.equal(j.rest, '打开微信');
});

test('judgeWake: 未叫唤醒词 -> 不唤醒;清醒语料里的「小说」不误触', () => {
  assert.deepEqual(judgeWake('今天天气怎么样', '小硕'), { wake: false, rest: '' });
  // 「小说」只在句首作唤醒近音;句中出现的正常用词不算
  assert.equal(judgeWake('我想听一本小说', '小硕').wake, false);
});
