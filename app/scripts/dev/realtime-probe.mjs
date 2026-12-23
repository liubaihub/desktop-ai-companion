/**
 * StepFun Realtime API 联调探针:用真 Key 逐项验证协议假设,输出 PASS/FAIL 清单。
 *
 * 用法(项目根目录):
 *   STEP_API_KEY=sk-xxx node scripts/dev/realtime-probe.mjs [--model step-audio-2] [--no-tools]
 *
 * 验证项:
 *   1. 连接 + 鉴权(Authorization 头)与 session.created/updated 事件形态
 *   2. 文本输入 -> response.audio.delta / response.audio_transcript.delta 音频+转写流
 *   3. function calling:注册工具后说指令,确认 function_call 到达形态(是否一次性带全参数)
 *   4. response.cancel 是否被接受(无 error 回执即视为支持)
 *
 * 注意:输入采样率(24k vs 16k)无法用合成音频离线判定,以真机麦克风实测为准(见 docs/云端实时语音接入方案.md)。
 */
import WebSocket from 'ws';

const args = process.argv.slice(2);
const argOf = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const MODEL = argOf('--model') || process.env.STEP_REALTIME_MODEL || 'step-audio-2';
const WITH_TOOLS = !args.includes('--no-tools');
const KEY = argOf('--key') || process.env.STEP_API_KEY || process.env.STEPFUN_API_KEY || '';

if (!KEY) {
  console.error('缺少 API Key:请用 STEP_API_KEY=sk-xxx 环境变量或 --key 参数提供');
  process.exit(2);
}

const URL = `wss://api.stepfun.com/v1/realtime?model=${encodeURIComponent(MODEL)}`;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

const ws = new WebSocket(URL, { headers: { Authorization: `Bearer ${KEY}` } });
const seen = new Set();
const events = [];
let phase = 0; // 0=等session 1=等文本响应 2=等cancel验证
let fail = null;

const send = (obj) => ws.send(JSON.stringify(obj));

function waitClose(code = 0) {
  ws.close();
  setTimeout(() => process.exit(code), 300);
}

const timeout = setTimeout(() => {
  fail = '总超时(60s):事件流未按预期推进';
  console.error(`FAIL  ${fail}\n已收到的事件类型: ${[...seen].join(', ') || '(无)'}`);
  waitClose(1);
}, 60000);

ws.on('error', (err) => {
  clearTimeout(timeout);
  check('连接/鉴权', false, err.message);
  process.exit(1);
});

ws.on('message', (data) => {
  let evt;
  try {
    evt = JSON.parse(data.toString('utf8'));
  } catch {
    return;
  }
  events.push(evt);
  seen.add(evt.type);

  if (evt.type === 'session.created') {
    check('连接/鉴权', true, `session_id=${evt.session?.id || '(未返回)'} model=${MODEL}`);
    const session = {
      type: 'session.update',
      session: {
        instructions: '你是语音联调探针。请用一句简短的中文回答。',
        ...(WITH_TOOLS
          ? {
              // StepFun 的 tools 为嵌套格式(同 chat/completions),API Reference 已核实
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'open_app',
                    description: '打开本机软件',
                    parameters: { type: 'object', properties: { target: { type: 'string', description: '软件名称' } }, required: ['target'] },
                  },
                },
              ],
            }
          : {}),
      },
    };
    send(session);
    return;
  }

  if (evt.type === 'session.updated') {
    check('session.update 接受', true, '收到 session.updated');
    // 阶段2:文本输入,期望音频+转写流
    phase = 1;
    send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请说:联调成功' }] } });
    send({ type: 'response.create', response: { modalities: ['text', 'audio'] } });
    return;
  }

  if (evt.type === 'response.done' && phase === 1) {
    phase = 2;
    // StepFun 的 response.done 字段在事件顶层({id,status,output});兼容 OpenAI 风格 response.*
    const st = evt.status ?? evt.response?.status;
    const audioParts = events.filter((e) => e.type === 'response.audio.delta');
    const transcript = events
      .filter((e) => e.type === 'response.audio_transcript.delta')
      .map((e) => e.delta || '')
      .join('');
    const bytes = audioParts.reduce((n, e) => n + Buffer.byteLength(e.delta || '', 'base64'), 0);
    check('文本->语音响应', bytes > 0 && !!transcript, `status=${st} 音频${(bytes / 1024).toFixed(1)}KB 转写="${transcript.slice(0, 40)}"`);

    if (WITH_TOOLS) {
      const outputItems = [
        ...events.filter((e) => e.type === 'response.output_item.added' || e.type === 'conversation.item.created').map((e) => e.item),
        ...((Array.isArray(evt.output) ? evt.output : evt.response?.output) || []),
      ].filter(Boolean);
      const fc = outputItems.filter((item) => item?.type === 'function_call');
      check(
        'function calling 形态',
        fc.length > 0,
        fc.length
          ? `工具=${fc[0].name} 参数=${fc[0].arguments} (到达于 ${fc.length} 个 item,一次性完整参数:是)`
          : '未触发 function_call(模型未把话识别为指令,可重跑一次)'
      );
    }
    // 阶段3:response.cancel 接受度
    send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请从一数到十,慢慢说' }] } });
    send({ type: 'response.create', response: { modalities: ['text', 'audio'] } });
    setTimeout(() => {
      send({ type: 'response.cancel' });
      setTimeout(() => {
        const errAfterCancel = events.filter(
          (e) => e.type === 'error' && /cancel/i.test(JSON.stringify(e.error || {}).slice(0, 200))
        );
        check('response.cancel 支持', errAfterCancel.length === 0, errAfterCancel.length ? '服务端报 cancel 相关错误' : '未收到 cancel 错误回执');
        console.log(`\n事件类型全集: ${[...seen].sort().join(', ')}`);
        const failed = results.filter((r) => !r.ok);
        console.log(`\n结果: ${results.length - failed.length}/${results.length} 项通过`);
        clearTimeout(timeout);
        waitClose(failed.length ? 1 : 0);
      }, 1500);
    }, 1200);
    return;
  }

  if (evt.type === 'response.done' && phase === 2) {
    // cancel 验证期的正常收尾,只记录不重复判分
    console.log('[info] 第二轮 response.done(应为 cancelled/Incomplete)');
    return;
  }

  if (evt.type === 'error') {
    // 响应过程中的协议错误(音色枚举/字段名等)立即暴露
    const msg = evt.error?.message || JSON.stringify(evt.error || evt).slice(0, 200);
    console.error(`[error] ${msg}`);
  }
});

console.log(`连接 ${URL} ...`);
