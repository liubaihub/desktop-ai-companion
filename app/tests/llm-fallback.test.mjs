/**
 * llm-fallback.test.mjs —— 双模型兜底链 + chatStream 首包看门狗 单测
 * 运行:node --test tests/llm-fallback.test.mjs(或 npm test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlmChain } from '../src/main/llm-fallback.cjs';
import { chatStream, resolveIntentLLM } from '../src/main/bigmodel-rest.cjs';

// ---------- 测试工具 ----------

/** 收集 send 事件 */
function makeSend() {
  const events = [];
  return { events, send: (ch, p) => events.push([ch, p]) };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 构造 fake chatStream 工厂:记录每次调用的 model,按脚本决定行为 */
function makeFakeChatStream(scripts) {
  // scripts: Map(model -> {deltas?, failBefore?, failAfterDeltas?, hang?})
  const calls = [];
  const fn = (opts) => {
    calls.push(opts.model);
    const s = scripts.get(opts.model) || {};
    let resolveP;
    let rejectP;
    const promise = new Promise((resolve, reject) => { resolveP = resolve; rejectP = reject; });
    setTimeout(() => {
      if (s.failBefore) { rejectP(s.failBefore); return; }
      for (const d of s.deltas || []) opts.onDelta?.(d);
      if (s.failAfterDeltas) { rejectP(s.failAfterDeltas); return; }
      resolveP({ content: (s.deltas || []).join('') });
    }, s.ttftMs ?? 5);
    return { promise, abort: () => rejectP(new Error('aborted by test')) };
  };
  fn.calls = calls;
  return fn;
}

// ---------- 链式执行器状态机 ----------

test('兜底链:主模型成功 → 不触发备模型', async () => {
  const cs = makeFakeChatStream(new Map([
    ['glm', { deltas: ['你好', '呀'] }],
    ['ds', { deltas: ['备'] }], // 不应被调用
  ]));
  const { send, events } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send });

  await chain.run({
    id: 'c1', entry: { aborted: false, abort: null },
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  });

  assert.deepEqual(cs.calls, ['glm']);
  assert.deepEqual(events.map((e) => e[0]), ['chat:delta', 'chat:delta', 'chat:done']);
  assert.equal(events.at(-1)[1].content, '你好呀');
  assert.equal(chain.health.consecPrimaryFail, 0);
});

test('兜底链:主模型首 delta 前失败 → 静默切备模型,替换 abort 句柄', async () => {
  const cs = makeFakeChatStream(new Map([
    ['glm', { failBefore: new Error('上游 API 500') }],
    ['ds', { deltas: ['备胎回答'] }],
  ]));
  const { send, events } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send });
  const entry = { aborted: false, abort: null };

  await chain.run({
    id: 'c2', entry,
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  });

  assert.deepEqual(cs.calls, ['glm', 'ds']);
  assert.equal(events.filter((e) => e[0] === 'chat:delta').length, 1);
  assert.equal(events.at(-1)[0], 'chat:done');
  assert.equal(events.at(-1)[1].content, '备胎回答');
  assert.equal(entry.aborted, false);
  assert.equal(chain.health.consecPrimaryFail, 1); // 失败 1 次,未达冷却阈值
});

test('兜底链:已出首包后失败 → 不切换,chat:error(防重复播报)', async () => {
  const cs = makeFakeChatStream(new Map([
    ['glm', { deltas: ['半'], failAfterDeltas: new Error('stream broken') }],
    ['ds', { deltas: ['备'] }], // 不应被调用
  ]));
  const { send, events } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send });

  await chain.run({
    id: 'c3', entry: { aborted: false, abort: null },
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  });

  assert.deepEqual(cs.calls, ['glm']); // 备模型未被调用
  assert.equal(events.at(-1)[0], 'chat:error');
  // 已出首包的失败不计入主模型"无响应"冷却计数
  assert.equal(chain.health.consecPrimaryFail, 0);
});

test('兜底链:用户打断优先 → done(aborted),不切换不报错', async () => {
  const cs = makeFakeChatStream(new Map([
    ['glm', { failBefore: new Error('timeout') }],
    ['ds', { deltas: ['备'] }],
  ]));
  const { send, events } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send });
  const entry = { aborted: true, abort: null }; // 已处于打断状态

  await chain.run({
    id: 'c4', entry,
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  });

  assert.deepEqual(cs.calls, []); // 连请求都不发
  assert.equal(events.at(-1)[0], 'chat:done');
  assert.equal(events.at(-1)[1].aborted, true);
});

test('兜底链:流中途被用户打断 → done(aborted),不切备', async () => {
  const cs = (opts) => {
    cs.calls.push(opts.model);
    let rejectP;
    const promise = new Promise((_, rej) => { rejectP = rej; });
    setTimeout(() => opts.onDelta?.('部分'), 5);
    return { promise, abort: () => rejectP(new Error('aborted')) };
  };
  cs.calls = [];
  const { send, events } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send });
  const entry = { aborted: false, abort: null };

  const running = chain.run({
    id: 'c5', entry,
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  });
  await delay(20); // 等首包出来
  entry.aborted = true;
  entry.abort?.();
  await running;

  assert.deepEqual(cs.calls, ['glm']);
  assert.equal(events.at(-1)[0], 'chat:done');
  assert.equal(events.at(-1)[1].aborted, true);
});

test('兜底链:主模型连续失败 2 次 → 冷却期内跳过主模型;主成功后清零', async () => {
  const scripts = new Map([
    ['glm', { failBefore: new Error('503') }],
    ['ds', { deltas: ['ok'] }],
  ]);
  const cs = makeFakeChatStream(scripts);
  const { send } = makeSend();
  const chain = createLlmChain({ chatStream: cs, send, consecThreshold: 2, cooldownMs: 60000 });
  const base = {
    entry: { aborted: false, abort: null },
    chain: [
      { provider: 'glm', model: 'glm', apiBase: 'a', apiKey: 'k' },
      { provider: 'deepseek', model: 'ds', apiBase: 'b', apiKey: 'k2' },
    ],
    messages: [],
  };

  await chain.run({ id: 'c6', ...base });
  assert.equal(chain.health.consecPrimaryFail, 1);
  assert.equal(cs.calls.at(-1), 'ds');
  assert.equal(chain.health.cooldownUntil, 0); // 1 次未达阈值

  await chain.run({ id: 'c7', ...base });
  assert.equal(chain.health.consecPrimaryFail, 2);
  assert.ok(chain.health.cooldownUntil > Date.now()); // 进入冷却

  // 冷却期内:直接从备模型开始,不再碰主模型
  await chain.run({ id: 'c8', ...base });
  assert.deepEqual(cs.calls.slice(-1), ['ds']);

  // 备模型成功不清零:冷却到期后主模型再失败 → 立刻重新冷却(半开探测失败)
  chain.health.cooldownUntil = 0; // 模拟冷却到期
  await chain.run({ id: 'c9', ...base });
  assert.equal(chain.health.consecPrimaryFail, 3);
  assert.ok(chain.health.cooldownUntil > Date.now());

  // 主模型成功 → 计数与冷却全部清零
  scripts.set('glm', { deltas: ['好了'] });
  chain.health.cooldownUntil = 0;
  await chain.run({ id: 'c10', ...base });
  assert.deepEqual(cs.calls.slice(-1), ['glm']);
  assert.equal(chain.health.consecPrimaryFail, 0);
  assert.equal(chain.health.cooldownUntil, 0);
});

// ---------- 真实 chatStream(stub fetch) ----------

const realFetch = globalThis.fetch;

test('chatStream:SSE 增量解析 + extraBody 透传', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  const encoder = new TextEncoder();
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    const sse = new ReadableStream({
      start(c) {
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'));
        c.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"呀"}}]}\n\n'));
        c.enqueue(encoder.encode('data: [DONE]\n\n'));
        c.close();
      },
    });
    return new Response(sse, { status: 200 });
  };

  const chunks = [];
  const { promise } = chatStream({
    apiBase: 'https://x', apiKey: 'k', model: 'm', messages: [],
    onDelta: (d) => chunks.push(d),
    extraBody: { thinking: { type: 'disabled' } },
  });
  const { content } = await promise;

  assert.equal(content, '你好呀');
  assert.deepEqual(chunks, ['你好', '呀']);
  assert.equal(captured.body.thinking.type, 'disabled');
  assert.equal(captured.body.stream, true);
  assert.ok(captured.url.endsWith('/chat/completions'));
});

test('chatStream:首包超时 → 拒绝并带 firstTokenTimeout 标记', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  // 模拟真实 fetch 语义:abort 信号会令 body 流出错(手工 Response 不会自动传导,须手动挂)
  globalThis.fetch = async (_url, init) => new Response(new ReadableStream({
    start(c) {
      init.signal?.addEventListener('abort', () => {
        try { c.error(new Error('This operation was aborted')); } catch {}
      });
    },
  }), { status: 200 });

  const { promise } = chatStream({
    apiBase: 'https://x', apiKey: 'k', model: 'm', messages: [],
    firstTokenTimeoutMs: 40,
  });
  await assert.rejects(promise, (e) => e.firstTokenTimeout === true && /FIRST_TOKEN_TIMEOUT/.test(e.message));
});

test('chatStream:HTTP 错误(无首包标记)原样抛出', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => new Response('{"error":"boom"}', { status: 500 });

  const { promise } = chatStream({
    apiBase: 'https://x', apiKey: 'k', model: 'm', messages: [],
    firstTokenTimeoutMs: 1000,
  });
  await assert.rejects(promise, (e) => {
    assert.equal(e.firstTokenTimeout, undefined);
    return /500/.test(e.message);
  });
});

test('resolveIntentLLM:解析 tool_calls 并透传 extraBody', async (t) => {
  t.after(() => { globalThis.fetch = realFetch; });
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      choices: [{ message: { tool_calls: [{ function: { name: 'open_app', arguments: '{"target":"微信"}' } }] } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const r = await resolveIntentLLM({
    apiBase: 'https://x', apiKey: 'k', model: 'm', text: '打开微信',
    extraBody: { thinking: { type: 'disabled' } },
  });
  assert.equal(r.name, 'open_app');
  assert.deepEqual(r.args, { target: '微信' });
  assert.equal(captured.body.thinking.type, 'disabled');
});
