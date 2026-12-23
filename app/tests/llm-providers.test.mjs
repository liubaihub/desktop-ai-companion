import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normProvider,
  normalizeBaseUrl,
  buildProvider,
  isUsable,
  samplingOf,
  buildChain,
  buildVisionProvider,
} from '../src/main/llm-providers.cjs';

test('normalizeBaseUrl: 剥离误粘的 /chat/completions 与结尾斜杠', () => {
  assert.equal(
    normalizeBaseUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1'
  );
  assert.equal(normalizeBaseUrl('https://api.example.com/v1///'), 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('https://api.example.com/v1'), 'https://api.example.com/v1');
  assert.equal(normalizeBaseUrl('  '), '');
});

test('normProvider: 未知厂商一律收敛为 openai 自定义', () => {
  assert.equal(normProvider('glm'), 'glm');
  assert.equal(normProvider('DeepSeek'), 'deepseek');
  assert.equal(normProvider('openai-compatible'), 'openai');
  assert.equal(normProvider(undefined), 'glm');
});

test('glm: 留空时复用 bigmodel 的地址/Key/模型, 并注入 thinking 关闭', () => {
  const p = buildProvider(
    { provider: 'glm' },
    { bigmodel: { apiKey: 'k', apiBase: 'https://open.bigmodel.cn/api/paas/v4', chatModel: 'glm-4.7-flash' } }
  );
  assert.equal(p.provider, 'glm');
  assert.equal(p.apiKey, 'k');
  assert.equal(p.model, 'glm-4.7-flash');
  assert.deepEqual(p.extraBody, { thinking: { type: 'disabled' } });
  assert.ok(isUsable(p));
});

test('glm: 自定义地址粘完整 chat/completions 也能归一化', () => {
  const p = buildProvider(
    {
      provider: 'glm',
      apiKey: 'k',
      baseUrl: 'https://relay.example.com/glm/v1/chat/completions',
      model: 'GLM-5.3-flash',
    },
    {}
  );
  assert.equal(p.apiBase, 'https://relay.example.com/glm/v1');
  assert.equal(p.model, 'GLM-5.3-flash');
});

test('deepseek: 独立 Key 与默认端点, 同样关闭 thinking', () => {
  const p = buildProvider({ provider: 'deepseek', apiKey: 'dk' }, {});
  assert.equal(p.apiBase, 'https://api.deepseek.com');
  assert.equal(p.model, 'deepseek-flash');
  assert.equal(p.apiKey, 'dk');
  assert.deepEqual(p.extraBody, { thinking: { type: 'disabled' } });
});

test('openai 自定义: 三要素齐全才可用, 且不注入 thinking', () => {
  const partial = buildProvider(
    { provider: 'openai', baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o-mini' },
    { bigmodel: { apiKey: 'SHOULD-NOT-LEAK', apiBase: 'https://open.bigmodel.cn' } }
  );
  assert.equal(partial, null, '缺 Key 必须为 null');

  const p = buildProvider(
    {
      provider: 'openai',
      baseUrl: 'https://relay.example.com/v1/chat/completions',
      apiKey: 'rk',
      model: 'openai/gpt-4o',
    },
    { bigmodel: { apiKey: 'SHOULD-NOT-LEAK' } }
  );
  assert.equal(p.apiBase, 'https://relay.example.com/v1');
  assert.equal(p.apiKey, 'rk');
  assert.equal(p.model, 'openai/gpt-4o');
  assert.equal(p.extraBody, undefined, '第三方中转不允许注入厂商私有 thinking 字段');
  assert.notEqual(p.apiKey, 'SHOULD-NOT-LEAK', '不得把智谱密钥回落泄露给第三方地址');
});

test('buildChain: 主可用 + 去重; 主不可用时只要备可用也能成链', () => {
  const cfg = {
    bigmodel: { apiKey: 'k', apiBase: 'https://open.bigmodel.cn/api/paas/v4', chatModel: 'glm-4.7-flash' },
    localPipeline: {
      llm: {
        provider: 'glm',
        fallback: { provider: 'glm', model: 'glm-4-flash-250414' },
      },
    },
  };
  const chain = buildChain(cfg);
  assert.equal(chain.length, 2);
  assert.equal(chain[0].model, 'glm-4.7-flash');
  assert.equal(chain[1].model, 'glm-4-flash-250414');

  // 主备完全相同 -> 去重
  const dup = buildChain({
    bigmodel: { apiKey: 'k' },
    localPipeline: { llm: { provider: 'glm', fallback: { provider: 'glm' } } },
  });
  assert.equal(dup.length, 1);
});

test('buildChain: 大脑走第三方中转 + 智谱仅作视觉时, 主链是中转端点', () => {
  const chain = buildChain({
    bigmodel: { apiKey: 'zhipu-key' },
    localPipeline: {
      llm: {
        provider: 'openai',
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'relay-key',
        model: 'GLM-5.3-flash',
      },
    },
  });
  assert.equal(chain.length, 1);
  assert.equal(chain[0].provider, 'openai');
  assert.equal(chain[0].apiBase, 'https://relay.example.com/v1');
  assert.equal(chain[0].apiKey, 'relay-key');
});

test('buildVisionProvider: 没配智谱 Key 返回 null(优雅降级)', () => {
  assert.equal(buildVisionProvider({ bigmodel: {} }), null);
  const v = buildVisionProvider({ bigmodel: { apiKey: 'k' } });
  assert.equal(v.model, 'glm-4.6v-flash');
  assert.equal(v.apiKey, 'k');
});

// ---------- 采样参数(语音闲聊质量旋钮) ----------
test('samplingOf:合法 temperature / maxTokens 被采纳', () => {
  assert.deepEqual(samplingOf({ temperature: 0.7, maxTokens: 256 }), { temperature: 0.7, maxTokens: 256 });
  assert.deepEqual(samplingOf({ temperature: 0 }), { temperature: 0 });
});

test('samplingOf:非法值一律忽略(手改配置写错不该打崩请求)', () => {
  assert.deepEqual(samplingOf({ temperature: 'abc', maxTokens: -1 }), {});
  assert.deepEqual(samplingOf({ temperature: 9, maxTokens: 0 }), {});   // 0 = 不限,不下发
  assert.deepEqual(samplingOf({ maxTokens: 1.9 }), { maxTokens: 1 });   // 取整
  assert.deepEqual(samplingOf({}), {});
  assert.deepEqual(samplingOf(), {});
});

test('buildChain:采样参数会挂到链上每个端点(主备共用同一套)', () => {
  const cfg = {
    bigmodel: { apiKey: 'k', apiBase: 'https://x/v4', chatModel: 'm' },
    localPipeline: {
      llm: {
        provider: 'glm', model: 'm', temperature: 0.6,
        fallback: { provider: 'openai', apiKey: 'k2', baseUrl: 'https://y/v1', model: 'm2' },
      },
    },
  };
  const chain = buildChain(cfg);
  assert.equal(chain.length, 2);
  for (const p of chain) {
    assert.equal(p.temperature, 0.6, `${p.provider} 未带上 temperature`);
  }
});

test('buildChain:未配置采样参数时不注入(沿用 chatStream 默认)', () => {
  const cfg = {
    bigmodel: { apiKey: 'k', apiBase: 'https://x/v4', chatModel: 'm' },
    localPipeline: { llm: { provider: 'glm', model: 'm' } },
  };
  const [p] = buildChain(cfg);
  assert.equal('temperature' in p, false);
  assert.equal('maxTokens' in p, false);
});
