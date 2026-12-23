/**
 * asr-correct.js —— 语音转文字(ASR)后处理:去歧义 / 同音字·近音纠错 / 规范化
 *
 * 为什么需要:
 *  SenseVoice 对中文近音、同音字、弱读字容易给出"听起来一样、写出来不通"的结果,
 *  典型如唤醒词「小硕」被识别成「小朔/小烁」、指令「静音」成「静音」以外的近音词。
 *  这些错误会让后续的唤醒判定 / 指令正则 / LLM 理解全部偏掉。
 *
 * 设计原则(避免误伤正常聊天):
 *  1. 只做**词组级**替换(替换项长度 >= 2),绝不做孤立单字替换;
 *  2. 唤醒词近音表用动态唤醒词,其它为通用指令/常用词混淆表;
 *  3. 标点规范化、空白折叠始终安全;
 *  4. 语气词填充**仅在显式要求时**清理(指令语境),默认保留口语原貌。
 */

import { toConfusionMap, mergeUserHotwords } from './hotwords.js';

/**
 * 通用中文 ASR 混淆表(键 = 常见误识词组,值 = 正确词组)。
 * 数据来源:hotwords.js 的 HOTWORDS —— 全项目唯一热词表,这里只是摊平成替换表。
 * 想加词请改 hotwords.js(或走 config.voice.hotwords),不要在这里再手写一份。
 */
const GENERIC_CONFUSIONS = toConfusionMap();

/** 表长降序,优先替换更长的词组,避免短词先命中破坏长词 */
function sortedKeys(obj) {
  return Object.keys(obj).sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * 构造本次会话的混淆表。
 *  1) 先并入用户自定义热词(config.voice.hotwords)—— 用户比我们更懂自己的口音与术语,故可覆盖内置;
 *  2) 再把所有「指向唤醒词」的近音键重定向到**真实唤醒词**:
 *     例:唤醒词是「小七」时,「小朔」应纠正为「小七」而非「小硕」。
 */
function buildTable(wakeWord, userHotwords) {
  const ww = String(wakeWord || '').trim();
  const table = mergeUserHotwords(GENERIC_CONFUSIONS, userHotwords);
  if (!ww || ww === '小硕') return table;
  for (const k of Object.keys(table)) {
    if (table[k] === '小硕') table[k] = ww;
  }
  return table;
}

/** 折叠连续空白 + 去首尾;统一中英文标点的常见误写 */
function normalizePunct(text) {
  let t = String(text || '');
  t = t.replace(/[ \t　]+/g, ' ').trim();
  t = t.replace(/[,]/g, '，').replace(/[!]/g, '！').replace(/[?]/g, '？').replace(/[;]/g, '；');
  // 重复标点合并
  t = t.replace(/([。，！？；])\1+/g, '$1');
  return t.trim();
}

/**
 * 应用词组级混淆替换。所有键按长度降序,逐个全局替换。
 * 安全点:键本身 >=2 字,且为具体词组,不会把正常用字整片改错。
 */
function applyConfusions(text, table) {
  let out = text;
  for (const wrong of sortedKeys(table)) {
    const right = table[wrong];
    if (wrong === right) continue;
    // String.split/join 做字面全局替换,避免正则元字符问题
    if (out.includes(wrong)) out = out.split(wrong).join(right);
  }
  return out;
}

/** 句尾口语填充词(仅指令语境调用;与 intents.js 的 TAIL_RE 保持相近) */
const TAIL_FILLER = /(一下下|一下|好不好|可以吗|谢谢|thank you|呗|吧|呀|啊|哦|呢)+$/;

/**
 * ASR 文本纠错主入口。
 * @param {string} text 原始识别文本
 * @param {object} [opts]
 * @param {string} [opts.wakeWord] 真实唤醒词(用于唤醒词近音重定向)
 * @param {unknown[]} [opts.hotwords] 用户自定义热词(config.voice.hotwords),支持字符串或 {term, aliases}
 * @param {boolean} [opts.stripFiller=false] 是否清理句尾口语填充词(指令语境)
 * @returns {string} 纠正后的文本
 */
export function correctAsr(text, { wakeWord = '', stripFiller = false, hotwords = [] } = {}) {
  let t = normalizePunct(text);
  if (!t) return '';
  t = applyConfusions(t, buildTable(wakeWord, hotwords));
  if (stripFiller) {
    let prev;
    do {
      prev = t;
      t = t.replace(TAIL_FILLER, '').trim();
    } while (t !== prev && t);
  }
  return t.trim();
}

/**
 * 仅用于"睡眠期唤醒"的近音表 —— 与全局表分开存放。
 * 这里收的是**本身就是正常用词**的同音词,最典型是「小说」:
 *   · 睡眠时孤立喊一声"小说"(实为"小硕")应能唤醒;
 *   · 但清醒聊天"帮我找本小说/我想听小说"绝不能被改成"小硕"。
 * 因此这些词绝不进热词表(hotwords.js),只在唤醒判定里、且要求**位于句首**才认,
 * 避免"我想听小说"这类句子误唤醒。
 * 注意:这些同音关系只对唤醒词「小硕」成立(发音 xiao+shuo/shu)。
 *
 * 「小树」这一族是**真机实测**补的:两个字的唤醒词天生容易听混,
 * shuo(硕) 与 shu(树/书/叔…) 只差一个 o,ASR 极易混淆,不补就唤不醒。
 */
const WAKE_ONLY_NEAR = {
  小硕: [
    // shuo 族(同音)
    '小说', '小索', '小所', '小锁', '小朔', '小烁',
    // shu 族(只有一个 o 之差,实测最容易听混)
    '小树', '小舒', '小书', '小叔', '小述', '小术', '小疏', '小淑', '小曙', '小属', '小署',
    // 其它常见近音
    '小数', '小爽', '小槊',
  ],
};

// 句首允许残留的标点/空白/语气前缀
const LEAD_NOISE_RE = /^[\s，。！？、,.!?~～呃嗯那个这个]+/;

/**
 * 句首近音判定:文本去掉前导语后,是否以"仅唤醒近音词"开头。
 * 只在睡眠态调用;要求句首,防止"我想听小说"误触发。
 */
function wakeOnlyLeadMatch(text, wakeWord) {
  const list = WAKE_ONLY_NEAR[wakeWord];
  if (!list || !list.length) return false;
  let t = String(text || '');
  // 最多剥两轮前导噪声(标点 + 偶尔的口头语)
  t = t.replace(LEAD_NOISE_RE, '').replace(LEAD_NOISE_RE, '');
  if (!t) return false;
  return list.some((near) => t.startsWith(near));
}

/**
 * 宽松唤醒检测:判断文本是否"在叫唤醒词",容忍 ASR 近音误识。
 * 仅用于**睡眠期唤醒**,不参与清醒时的文本纠错,避免污染正常聊天。
 * 判定顺序:直接包含 -> 全局近音纠错后包含 -> 句首"仅唤醒近音词"。
 */
export function containsWakeFuzzy(text, wakeWord, hotwords = []) {
  const ww = String(wakeWord || '').trim();
  if (!ww) return false;
  const raw = String(text || '');
  if (raw.includes(ww)) return true;
  // 纠错后再看(纠错会把唤醒词近音重定向为真实唤醒词;用户自定义热词同样生效)
  const corrected = correctAsr(raw, { wakeWord: ww, hotwords });
  if (corrected.includes(ww)) return true;
  // 「小说」这类正常用词的同音:只认句首,清醒聊天不误伤
  return wakeOnlyLeadMatch(corrected, ww);
}

/**
 * 剥掉句首的「唤醒词」(含近音写法),返回剩余内容。
 *
 * 为什么需要:唤醒那一句本身**不该被当成问题**丢给大脑 ——
 *   · 只叫一声"小硕"时,送去问大脑只会白回一句("我在呢"),毫无意义;
 *   · 更糟的是这一轮会被算作"已处理",配合「说完一句就回睡」会**立刻回睡**,
 *     用户根本来不及说真正要说的话(真机踩过:唤醒成功却马上休眠)。
 * 同时也支持"唤醒 + 指令一口气说"(「小硕打开微信」):把唤醒词剥掉,
 * 只把后面的内容当指令。
 *
 * @param {string} text 识别文本
 * @param {string} wakeWord 真实唤醒词
 * @returns {string} 剩余内容(只叫了唤醒词时返回空串)
 */
export function leadingWakeRemainder(text, wakeWord) {
  const ww = String(wakeWord || '').trim();
  const raw = String(text || '');
  if (!ww) return raw;
  // 先把已收录的近音(小朔/小烁/小树…)统一成正名,再统一按"句首"剥离
  const t = correctAsr(raw, { wakeWord: ww })
    .replace(LEAD_NOISE_RE, '')
    .replace(LEAD_NOISE_RE, '');
  const heads = [ww, ...(WAKE_ONLY_NEAR[ww] || [])].sort((a, b) => b.length - a.length);
  for (const h of heads) {
    if (t.startsWith(h)) return t.slice(h.length).replace(LEAD_NOISE_RE, '').trim();
  }
  return t.trim();
}

/**
 * 噪声幻觉判定:ASR 在**非语音**输入上会吐出纯标点或极短的孤立英文词
 * (实测日志里出现「。」「Yeah.」),这类结果送进大脑只会换来莫名其妙的回复。
 * 命中即视为"没听清",由调用方丢弃(不送 LLM、不播报),也避免打断正常回答。
 *
 * 判定保守,不误伤正常说话:
 *   · 去空白后为空,或整串只剩标点/符号;
 *   · 完全不含中文,且只有一个 ≤4 字母的英文词(Yeah / OK / Hmm …)。
 */
const PUNCT_ONLY_RE = /^[\s\u3000。、，,．.!！?？…~～\-—_·:：;；'"“”‘’()（）[\]【】]*$/;
const PUNCT_STRIP_RE = /[\s\u3000。、，,．.!！?？…~～\-—_·:：;；'"“”‘’()（）[\]【】]/g;
// 纯语气词集合。锁 zh 后噪声幻觉从英文("Yeah.")变成中文语气词("嗯。"/"哦。"),
// 仍属"没听清"。**刻意不含 好/是/对/行/可以/确认** —— 那些是二次确认流程的关键词,绝不能丢。
const FILLER_CHARS = new Set(['嗯', '哦', '啊', '呃', '唔', '诶', '噢', '唉', '哎', '咦']);

function isFillerOnly(s) {
  const core = s.replace(PUNCT_STRIP_RE, '');
  if (!core || core.length > 2) return false;
  return [...core].every((ch) => FILLER_CHARS.has(ch));
}

export function isNoiseTranscript(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (PUNCT_ONLY_RE.test(s)) return true;
  if (isFillerOnly(s)) return true;
  if (!/[\u4e00-\u9fa5]/.test(s)) {
    const words = s.replace(/[^\w'\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
    if (words.length === 1 && words[0].length <= 4) return true;
  }
  return false;
}
