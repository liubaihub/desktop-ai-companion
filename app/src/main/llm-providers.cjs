'use strict';
/**
 * llm-providers.cjs —— 文字模型端点解析(纯逻辑,不 require electron,可被 node --test 直接测)
 *
 * 目标:大脑端点不再写死智谱。设置界面 / 配置文件里可随时切换三种服务商:
 *   · glm     智谱 BigModel(默认,复用 bigmodel.apiKey/apiBase,免费档 glm-4.7-flash)
 *   · deepseek DeepSeek 官方(OpenAI 兼容)
 *   · openai   任意 OpenAI 兼容端点 —— 官方 OpenAI、本地 Ollama/LM Studio、
 *              以及各种 API 中转站(填它给的「接口地址 + Key + 模型名」即可)
 *
 * 关键差异:GLM-4.7 / DeepSeek-Flash 是混合思考模型,语音链路必须显式关闭 thinking,
 * 否则先吐一段 reasoning 再开口、首包被拖到秒级;而 OpenAI 官方与多数中转不认 `thinking`
 * 字段,强塞会直接 400。因此只有 glm/deepseek 注入 extraBody,自定义(openai)一律不注入。
 *
 * 接口地址兼容用户在设置框里粘贴两种写法:
 *   https://host/v1/chat/completions  ->  https://host/v1
 *   https://host/v1                  ->  https://host/v1(原样)
 */

const { MODEL_POLICY } = require('./memory-policy.cjs');

const DEFAULTS = Object.freeze({
  glm: {
    apiBase: 'https://open.bigmodel.cn/api/paas/v4',
    model: MODEL_POLICY.chatModel,
  },
  deepseek: {
    apiBase: 'https://api.deepseek.com',
    model: 'deepseek-flash',
  },
});

/** 支持的服务商白名单(其余一律按 openai 自定义处理,保证第三方中转填得进) */
const KNOWN = new Set(['glm', 'deepseek', 'openai']);

function normProvider(p) {
  const s = String(p || 'glm').trim().toLowerCase();
  return KNOWN.has(s) ? s : 'openai';
}

/**
 * 归一化接口地址:去掉结尾斜杠与误粘的 `/chat/completions`(甚至裸 `/completions`)后缀,
 * 保留到 base(通常含 /v1)。不强行补 /v1 —— 各中转版本路径不一,原样最稳。
 */
function normalizeBaseUrl(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (/\/chat\/completions$/i.test(u)) u = u.replace(/\/chat\/completions$/i, '');
  return u.replace(/\/+$/, '');
}

function cleanStr(v) {
  const s = String(v ?? '').trim();
  return s || '';
}

/**
 * 把一组端点配置解析成可直接喂给 chatStream / resolveIntentLLM 的对象。
 * @param {object} spec { provider, apiKey, baseUrl, model }  单个端点(主或备)
 * @param {object} cfg  全局 config(用于 glm 复用 bigmodel.* 与默认模型)
 * @returns {{provider:string, apiBase:string, apiKey:string, model:string, extraBody?:object}|null}
 *          任一端点要素缺失(尤其自定义未填地址/模型)时返回 null,调用方据此跳过。
 */
function buildProvider(spec = {}, cfg = {}) {
  const provider = normProvider(spec.provider);
  const bm = cfg.bigmodel || {};

  let apiBase = '';
  let apiKey = '';
  let model = '';

  if (provider === 'glm') {
    apiBase = normalizeBaseUrl(spec.baseUrl) || normalizeBaseUrl(bm.apiBase) || DEFAULTS.glm.apiBase;
    apiKey = cleanStr(spec.apiKey) || cleanStr(bm.apiKey);
    model = cleanStr(spec.model) || cleanStr(bm.chatModel) || DEFAULTS.glm.model;
    // 混合思考模型:语音链路必须关思考,首包才够快
    return { provider, apiBase, apiKey, model, extraBody: { thinking: { type: 'disabled' } } };
  }

  if (provider === 'deepseek') {
    apiBase = normalizeBaseUrl(spec.baseUrl) || DEFAULTS.deepseek.apiBase;
    apiKey = cleanStr(spec.apiKey);
    model = cleanStr(spec.model) || DEFAULTS.deepseek.model;
    return { provider, apiBase, apiKey, model, extraBody: { thinking: { type: 'disabled' } } };
  }

  // openai(任意 OpenAI 兼容端点 / 中转站):不注入任何厂商私有字段。
  // 安全要求:三项必须显式填写,绝不回落 bigmodel 的智谱 Key —— 否则会把智谱密钥
  // 意外发往第三方中转地址。
  apiBase = normalizeBaseUrl(spec.baseUrl);
  apiKey = cleanStr(spec.apiKey);
  model = cleanStr(spec.model);
  if (!apiBase || !apiKey || !model) return null;
  return { provider, apiBase, apiKey, model };
}

/** 端点是否可发起请求(三要素齐全) */
function isUsable(p) {
  return !!p && !!p.apiBase && !!p.apiKey && !!p.model;
}

/**
 * 采样参数(挂在端点上随链传递)。
 *  · temperature:语音闲聊 0.7 较平衡(过高爱跑题/加戏,过低显呆);
 *  · maxTokens:回复硬上限,0/缺省 = 不限(提示词已要求简短,硬截断反而会念半句)。
 * 非法值一律忽略,回落到 chatStream 的默认,避免手改配置写错就把请求打崩。
 */
function samplingOf(llm = {}) {
  const out = {};
  const t = Number(llm.temperature);
  if (Number.isFinite(t) && t >= 0 && t <= 2) out.temperature = t;
  const mt = Number(llm.maxTokens);
  if (Number.isFinite(mt) && mt > 0) out.maxTokens = Math.floor(mt);
  return out;
}

/**
 * 解析主 + 备模型链(主在前、可用的备在后)。
 * 备模型与主模型「完全同端点且同模型」时视为重复,跳过。
 * @returns {Array<object>} 可用端点数组(可能为空)
 */
function buildChain(cfg = {}) {
  const llm = (cfg.localPipeline && cfg.localPipeline.llm) || {};
  const chain = [];

  const primary = buildProvider(
    { provider: llm.provider, apiKey: llm.apiKey, baseUrl: llm.baseUrl, model: llm.model },
    cfg
  );
  if (isUsable(primary)) chain.push(primary);

  const fb = llm.fallback;
  if (fb && typeof fb === 'object' && (fb.provider || fb.apiKey || fb.baseUrl || fb.model)) {
    const backup = buildProvider(
      { provider: fb.provider, apiKey: fb.apiKey, baseUrl: fb.baseUrl, model: fb.model },
      cfg
    );
    if (isUsable(backup)) {
      const same =
        backup.provider === primary?.provider &&
        backup.apiBase === primary?.apiBase &&
        backup.model === primary?.model;
      if (!same) chain.push(backup);
    }
  }
  // 采样参数不区分主备:配置一份,链上每个端点都带上
  const sampling = samplingOf(llm);
  return Object.keys(sampling).length ? chain.map((p) => ({ ...p, ...sampling })) : chain;
}

/**
 * 视觉(看屏幕)端点:仍默认走智谱 glm-4.6v-flash。
 * 用户没配智谱 Key 时返回 null,上层优雅降级(提示未配置,不影响聊天与本地指令)。
 */
function buildVisionProvider(cfg = {}) {
  const bm = cfg.bigmodel || {};
  const apiKey = cleanStr(bm.apiKey);
  if (!apiKey) return null;
  return {
    apiBase: normalizeBaseUrl(bm.apiBase) || DEFAULTS.glm.apiBase,
    apiKey,
    model: cleanStr(bm.visionModel) || MODEL_POLICY.visionModel,
  };
}

module.exports = {
  DEFAULTS,
  normProvider,
  normalizeBaseUrl,
  buildProvider,
  isUsable,
  samplingOf,
  buildChain,
  buildVisionProvider,
};
