'use strict';
/**
 * 智谱开放平台 REST 访问:对话补全(支持 SSE 流式)、视觉理解、指令函数调用兜底。
 * 协议兼容 OpenAI Chat Completions 格式,鉴权 Bearer API Key。
 */

const DEFAULT_TIMEOUT_MS = 120000;

/**
 * 流式对话。messages: [{role, content}],onDelta(text) 回调增量。
 * 返回 { content } 完整文本。返回 Aborter:调用方可通过 abort() 中断。
 */
function chatStream({ apiBase, apiKey, model, messages, temperature = 0.8, maxTokens = 0, onDelta, firstTokenTimeoutMs = 0, extraBody }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('请求超时')), DEFAULT_TIMEOUT_MS);

  // 首包看门狗:N ms 内没有第一个增量则中止,供上层"无响应切兜底"判定;0/缺省 = 关闭
  let firstTokenTimedOut = false;
  let firstTokenTimer = null;
  if (Number(firstTokenTimeoutMs) > 0) {
    firstTokenTimer = setTimeout(() => {
      firstTokenTimedOut = true;
      try { controller.abort(new Error(`首包超时(${firstTokenTimeoutMs}ms)`)); } catch {}
    }, Number(firstTokenTimeoutMs));
  }
  const clearFirstTokenTimer = () => {
    if (firstTokenTimer) {
      clearTimeout(firstTokenTimer);
      firstTokenTimer = null;
    }
  };

  const run = (async () => {
    try {
      const res = await fetch(`${apiBase}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature,
          stream: true,
          // maxTokens > 0 时才下发:既保留"不设上限"的历史行为,又给语音场景留一个防啰嗦的闸
          ...(Number(maxTokens) > 0 ? { max_tokens: Math.floor(Number(maxTokens)) } : {}),
          ...(extraBody || {}),
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`上游 API ${res.status}: ${body.slice(0, 300)}`);
      }

      let full = '';
      const decoder = new TextDecoder('utf-8');
      let buf = '';

      const consumeLine = (line) => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const data = t.slice(5).trim();
        if (!data || data === '[DONE]') return;
        try {
          const json = JSON.parse(data);
          const delta = json?.choices?.[0]?.delta?.content || '';
          if (delta) {
            clearFirstTokenTimer(); // 第一个增量到达,首包看门狗使命完成
            full += delta;
            if (onDelta) onDelta(delta);
          }
        } catch {
          // 忽略无法解析的行
        }
      };

      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) consumeLine(line);
      }
      // 服务端最后一行缺少换行时,循环内不会处理到
      if (buf) consumeLine(buf);
      return { content: full };
    } catch (err) {
      // 首包超时打显式标记,供双模型兜底链与用户打断、普通错误区分
      if (firstTokenTimedOut) {
        const e = new Error(`FIRST_TOKEN_TIMEOUT: ${firstTokenTimeoutMs}ms 内未收到首包`);
        e.firstTokenTimeout = true;
        throw e;
      }
      throw err;
    } finally {
      clearFirstTokenTimer();
    }
  })();

  return {
    promise: run.finally(() => clearTimeout(timer)),
    abort: (reason = 'aborted') => controller.abort(reason),
  };
}

/**
 * 视觉理解:发送一张图片(DataURL 或 base64)+ 问题,返回文本描述。
 * 默认 glm-4v-flash(免费额度友好)。
 */
async function visionAsk({ apiBase, apiKey, model, imageDataUrl, question }) {
  const res = await fetch(`${apiBase}/chat/completions`, {
    method: 'POST',
    // 视觉模型偶发挂起,30s 超时避免 IPC 永久 pending
    signal: AbortSignal.timeout(30000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: imageDataUrl } },
            { type: 'text', text: question },
          ],
        },
      ],
      max_tokens: 512,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`视觉模型 ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  return json?.choices?.[0]?.message?.content || '(没有识别结果)';
}

/**
 * AI 指令兜底:本地正则没听懂的"像指令"的话,交给 LLM 做函数调用理解。
 * 工具集与 task-runner 的意图类型一一对应;闲聊/提问时不调用工具,返回 null。
 * 返回 { name, args } 或 null。
 */
const INTENT_TOOLS = [
  { type: 'function', function: { name: 'open_app', description: '打开本机软件(微信、网易云、记事本等)', parameters: { type: 'object', properties: { target: { type: 'string', description: '软件名称' } }, required: ['target'] } } },
  { type: 'function', function: { name: 'open_url', description: '打开指定网址', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } } },
  { type: 'function', function: { name: 'trash_file', description: '把文件移入回收站(仅用户目录白名单内)', parameters: { type: 'object', properties: { target: { type: 'string', description: '文件名' } }, required: ['target'] } } },
  { type: 'function', function: { name: 'volume', description: '调节或查询系统音量', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['up', 'down', 'mute', 'unmute', 'set', 'query'], description: 'set 表示设为 percent 指定的绝对值,query 表示查询当前音量' }, percent: { type: 'number', description: 'action 为 set 时的目标百分比 0-100' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'brightness', description: '调节或查询屏幕亮度', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['up', 'down', 'set', 'query'], description: 'query 表示查询当前亮度' }, percent: { type: 'number' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'screenshot', description: '全屏截图并保存到图片文件夹', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'lock_screen', description: '锁定电脑', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'minimize_all', description: '最小化所有窗口,显示桌面', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'close_window', description: '关闭当前前台窗口(Alt+F4)', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'switch_window', description: '切换到下一个窗口(Alt+Tab)', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'media', description: '控制音乐/视频播放(暂停、继续、切歌)', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['playpause', 'next', 'prev'] } }, required: ['action'] } } },
  { type: 'function', function: { name: 'web_search', description: '用浏览器搜索关键词', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
  { type: 'function', function: { name: 'weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string', description: '城市名,不知道可不填' } } } } },
  { type: 'function', function: { name: 'set_reminder', description: '设置本地定时提醒(如"十五分钟后提醒我喝水""明天下午三点开会")。相对时间填 minutes;绝对时刻换算为 hour/minute(24小时制)与 dayOffset。', parameters: { type: 'object', properties: { note: { type: 'string', description: '提醒内容' }, minutes: { type: 'number', description: '多少分钟后提醒(相对时间时填)' }, hour: { type: 'number', description: '几点(24小时制,绝对时刻时填)' }, minute: { type: 'number', description: '几分,默认0' }, dayOffset: { type: 'number', description: '0今天 1明天 2后天,默认0' } }, required: ['note'] } } },
  { type: 'function', function: { name: 'remember_note', description: '把用户要求记住的内容写入长期记忆(用户说"记一下…")', parameters: { type: 'object', properties: { text: { type: 'string', description: '要记住的内容' } }, required: ['text'] } } },
];

async function resolveIntentLLM({ apiBase, apiKey, model, text, extraBody }) {
  const res = await fetch(`${apiBase}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      ...(extraBody || {}),
      messages: [
        {
          role: 'system',
          content:
            '你是 Windows 电脑语音助手的指令解析器。用户的话可能是让电脑执行操作的指令。把它映射到最匹配的工具调用;如果只是闲聊、提问、或者需要知识回答,不要调用任何工具。涉及关机、重启、格式化等危险操作的请求一律不要调用工具。注意:用户的话是本地语音识别结果,常带同音字/近音字错误(如「小硕」可能被识别成「小朔」「小说」),请按最可能的真实意图理解,不要因个别错字就拒绝执行或答非所问。',
        },
        { role: 'user', content: String(text || '') },
      ],
      tools: INTENT_TOOLS,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`智谱 API ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const call = json?.choices?.[0]?.message?.tool_calls?.[0];
  if (!call?.function?.name) return null;
  let args = {};
  try {
    args = JSON.parse(call.function.arguments || '{}');
  } catch {}
  return { name: call.function.name, args };
}

/**
 * 「打开 X」万能解析的 LLM 三分类裁决(本地网站表/别名/快捷方式扫描全部未命中后调用):
 *   open_url    X 是网站/网页服务/品牌官网 -> args.url = 官方网址
 *   open_app    X 是本机软件的别名/简称    -> args.target = 软件正式名称
 *   web_search  都不确定                   -> args.query = 适合拿去搜索的关键词
 * 返回 { name, args } 或 null(未调用任何工具)。
 */
async function resolveOpenLLM({ apiBase, apiKey, model, target, extraBody }) {
  const res = await fetch(`${apiBase}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      ...(extraBody || {}),
      messages: [
        {
          role: 'system',
          content:
            '你是 Windows 电脑助手的「打开目标」解析器,只做分类裁决,不要试图执行。用户想打开一个东西:' +
            '① 若它是网站、网页服务、或某产品/品牌的官网(如「腾讯网」「京剧网」「豆瓣电影」),调用 open_url,url 给最广为人知的官方网址(带 https);' +
            '② 若它是装在电脑里的软件/应用/游戏的别名或简称(如「PS」「王者」「网易云」),调用 open_app,target 填该软件的正式名称;' +
            '③ 两者都不是、或你不确定,调用 web_search,query 填适合拿去搜索的关键词。' +
            '用户的话来自语音识别,可能有同音字错误,按最可能的意图理解,不要因个别错字拒绝。',
        },
        { role: 'user', content: String(target || '') },
      ],
      tools: INTENT_TOOLS.filter((t) => ['open_url', 'open_app', 'web_search'].includes(t.function?.name)),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LLM ${res.status}: ${body.slice(0, 300)}`);
  }
  const json = await res.json();
  const call = json?.choices?.[0]?.message?.tool_calls?.[0];
  if (!call?.function?.name) return null;
  let args = {};
  try {
    args = JSON.parse(call.function.arguments || '{}');
  } catch {}
  return { name: call.function.name, args };
}

module.exports = { chatStream, visionAsk, resolveIntentLLM, resolveOpenLLM, INTENT_TOOLS };
