'use strict';
/**
 * llm-fallback.cjs —— 文字大脑双模型链式执行器(纯逻辑,不依赖 Electron,便于单测)。
 *
 * 切换规则:
 * · 首 delta 到达前 失败/首包超时 → 静默切下一个 provider(用户无感);
 * · 已有 delta 后失败 → 不切换(字幕/TTS 已播半句,重放会重复播报),直接 chat:error;
 * · 用户打断(entry.aborted)永远优先:不切换、不报错,以 chat:done(aborted) 收尾;
 * · 主模型(链首)连续失败 ≥2 次 → 冷却 10 分钟,期间直接从备模型开始;
 *   冷却解除只由"主模型成功"触发 —— 备模型成功不清零,否则 GLM 长时间挂掉时
 *   每轮都要先白吃一次首包超时。
 *
 * 依赖注入 chatStream / send(渲染层事件) / log(level,msg),便于 stub 单测。
 */

function createLlmChain({
  chatStream,
  send,
  log = () => {},
  consecThreshold = 2,
  cooldownMs = 10 * 60 * 1000,
}) {
  const health = { consecPrimaryFail: 0, cooldownUntil: 0 };

  function notePrimaryFailure(reason) {
    health.consecPrimaryFail += 1;
    if (health.consecPrimaryFail >= consecThreshold) {
      health.cooldownUntil = Date.now() + cooldownMs;
      log('warn', `主模型连续失败 ${health.consecPrimaryFail} 次(${reason}),进入 ${Math.round(cooldownMs / 60000)} 分钟冷却,期间直接走备模型`);
    }
  }

  function notePrimarySuccess() {
    if (health.consecPrimaryFail > 0 || health.cooldownUntil > 0) {
      log('info', '主模型恢复:重置兜底计数与冷却');
    }
    health.consecPrimaryFail = 0;
    health.cooldownUntil = 0;
  }

  /**
   * 执行一次链式对话流。
   * @param {string} opts.id requestId
   * @param {{aborted:boolean, abort:Function|null}} opts.entry 调用方持有并注册进 activeChats
   * @param {Array<{provider:string,model:string,apiBase:string,apiKey:string,extraBody?:object,temperature?:number,maxTokens?:number}>} opts.chain
   * @param {Array} opts.messages
   * @param {number} [opts.firstTokenTimeoutMs] 首包看门狗毫秒数(0 = 关闭)
   * @returns {Promise<boolean>} true=以 done 收尾(成功或被打断);false=以 error 收尾
   */
  async function run({ id, entry, chain, messages, firstTokenTimeoutMs = 0 }) {
    const inCooldown = health.cooldownUntil > Date.now();
    const start = inCooldown && chain.length > 1 ? 1 : 0;
    if (start === 1) log('info', '主模型冷却期内,跳过并直接使用备模型');

    for (let i = start; i < chain.length; i++) {
      if (entry.aborted) {
        // 两次尝试之间被用户打断:不再发起新请求
        send('chat:done', { requestId: id, content: '', aborted: true });
        return true;
      }
      const p = chain[i];
      const t0 = Date.now();
      let gotDelta = false;
      try {
        const { promise, abort } = chatStream({
          apiBase: p.apiBase,
          apiKey: p.apiKey,
          model: p.model,
          messages,
          // 采样参数由 llm-providers.samplingOf 从 config.localPipeline.llm 解析并挂在端点上;
          // 缺省时沿用 0.8(历史行为),maxTokens 为 0/缺省则不下发 max_tokens(不设上限)。
          temperature: Number.isFinite(p.temperature) ? p.temperature : 0.8,
          maxTokens: p.maxTokens,
          firstTokenTimeoutMs,
          extraBody: p.extraBody,
          onDelta: (piece) => {
            if (!gotDelta) {
              gotDelta = true;
              if (i === 0) notePrimarySuccess();
              log('info', `provider=${p.provider} model=${p.model} 首包 ${Date.now() - t0}ms`);
            }
            send('chat:delta', { requestId: id, text: piece });
          },
        });
        entry.abort = abort; // 关键:切换后替换打断句柄,barge-in 始终掐当前在跑的流
        const { content } = await promise;
        send('chat:done', { requestId: id, content: (content || '').trim() });
        return true;
      } catch (err) {
        // 用户打断优先:不切换、不报错
        if (entry.aborted) {
          send('chat:done', { requestId: id, content: '', aborted: true });
          return true;
        }
        const msg = String((err && err.message) || err || '对话请求失败');
        log('warn', `provider=${p.provider} model=${p.model} 失败(耗时 ${Date.now() - t0}ms, 已出首包=${gotDelta}): ${msg}`);
        if (i === 0 && !gotDelta) notePrimaryFailure(msg);
        if (gotDelta || i >= chain.length - 1) {
          send('chat:error', { requestId: id, message: msg });
          return false;
        }
        // 首 delta 前失败且还有备选:静默切换,继续循环
      }
    }
    return false;
  }

  return { run, health, notePrimarySuccess, notePrimaryFailure };
}

module.exports = { createLlmChain };
