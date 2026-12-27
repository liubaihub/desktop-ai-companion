/**
 * intents.js —— 中文口语意图解析(本地正则,零 API 依赖)
 *
 * 从用户一句话里识别本地可执行的任务指令,剥离"帮我/请/一下/吧"等口语填充词,
 * 返回意图对象或 null(交给大脑闲聊 / AI 指令兜底)。
 *
 * 支持类型:
 *   open / trash              打开软件·网址 / 删除文件进回收站
 *   volume_up/down/mute/set/query   音量调节与查询(大小声、静音、调到百分之N、现在多少)
 *   brightness_up/down/set/query    屏幕亮度(调节与查询)
 *   screenshot / lock         截屏 / 锁屏
 *   look_screen               看屏幕(截图 + 视觉模型简报,渲染层执行)
 *   minimize_all / close_window / switch_window   桌面与窗口管理
 *   media_playpause/next/prev 媒体控制
 *   search_web / time / weather   联网查询(搜索 / 报时 / 天气)
 *   reminder / reminder_list  定时提醒(延时/绝对时刻)与待办列表
 * 电源操作单独走 powerIntent():关机/重启是「可撤销」操作,需渲染层二次确认 +
 * shutdown 延迟排程;真正不可逆的(格式化/清空/删系统等)由 dangerousIntent() 显式拒绝。
 */

import { equivClass, equivSeq, MEASURE_GUARD } from './pinyin-equiv.js';

const FILLER_RE = /^(请|帮我|麻烦|帮忙|可以|给我|给我一下|你|小硕|去|先|来|进行|执行|麻烦你)+/
const TAIL_RE = /(一下|一下下|呗|吧|呀|啊|哦|呢|好不好|可以吗|谢谢|thank you)+$/

/**
 * 不可逆危险操作黑名单:格式化/重置/刷机/清空/删系统/卸载系统等一律显式拒绝,
 * 不进入闲聊也不进 LLM 兜底(LLM 工具集里本来也没有这些工具)。
 * 注:关机/重启是「可撤销的电源操作」,不在此列 —— 它们走 powerIntent + 二次确认,
 * 且真正执行时带 30 秒延迟(shutdown /t 30),期间可喊「取消关机」用 shutdown /a 撤销。
 */
const DANGER_RE =
  /(格式化|重置(系统|电脑)|刷机|清空(全部|所有)?(文件|硬盘|磁盘|回收站)|删(除|掉)(系统|全部|所有文件|C盘|windows)|卸载(系统|全部软件)|关闭防火墙|清除(所有|全部)?(历史记录|缓存|cookie))/i

// 电源类指令的关键词改用「近音等价类」匹配:ASR 听错**个别字**时仍能命中。
// 实测背景:说「取消关机」被识别成「取消公机」-> 旧实现 powerIntent() 返回 null
// -> 撤销关机彻底失效(不可逆后果)。取舍与变体表见 pinyin-equiv.js 注释。
const GUANJI = equivSeq('关机') + MEASURE_GUARD; // 严格 + 量词护栏(防「关几个窗口」)
const CHONGQI = equivSeq('重启');
const QUXIAO = equivSeq('取消', { broad: true }); // 撤销方向用加宽变体(误判无害)
const GUANJI_B = equivSeq('关机', { broad: true });
const CHONGQI_B = equivSeq('重启', { broad: true });
const GUAN = equivClass('关');
const CHONG = equivClass('重');

/** 关机:措辞要求明确,避免"关心/关闭"等误伤 */
const SHUTDOWN_RE = new RegExp(
  `(${GUANJI}|${GUAN}电脑|${GUAN}闭电脑|把电脑${GUAN}了|电脑${GUAN}了|${GUAN}掉电脑)`,
);
/** 重启 */
const RESTART_RE = new RegExp(
  `(${CHONGQI}|${CHONG}新启动|${CHONG}开机|${CHONGQI}电脑|把电脑${CHONGQI})`,
);
/** 取消已排程的关机/重启(撤销方向:召回优先,误判代价只是"没有待取消的关机") */
const CANCEL_POWER_RE = new RegExp(
  `(${QUXIAO}(${GUANJI_B}|${CHONGQI_B}|计划)`
  + `|别(${GUANJI_B}|${CHONGQI_B})`
  + `|不(要|用)?(${GUANJI_B}|${CHONGQI_B})了?`
  + `|先别(${GUAN}|${CHONGQI_B})`
  + `|算了.{0,3}不(${GUAN}|${CHONGQI_B}))`,
);

/**
 * 电源操作识别:返回 'shutdown' | 'restart' | 'cancel' | null。
 * 取消优先于关机/重启(「取消关机」不能又被当成「关机」)。
 */
export function powerIntent(text) {
  const s = String(text || '');
  if (CANCEL_POWER_RE.test(s)) return 'cancel';
  if (RESTART_RE.test(s)) return 'restart';
  if (SHUTDOWN_RE.test(s)) return 'shutdown';
  return null;
}

/**
 * 二次确认语境下,识别用户这句是「确认」还是「否认」。
 * 仅在有待确认的电源操作时调用,避免把日常闲聊误判成确认。
 * @returns {'yes'|'no'|null}
 */
export function readConfirm(text) {
  const s = String(text || '').trim().replace(/[。,，!！?？~～\s]/g, '');
  if (!s) return null;
  if (/(取消|算了|不用|不要|别|先不|不关机|不重启|否|cancel|no)/.test(s)) return 'no';
  if (/^(确认|确定|是|对|嗯|好|好的|行|可以|来吧|没问题|确认关机|确认重启|关机吧|重启吧|yes|ok|y)$/.test(s) ||
      /^(确认|确定|是的|对的|嗯|好|好的|行|可以|没问题)/.test(s)) {
    return 'yes';
  }
  return null;
}


/** 中文数字 -> 阿拉伯数字(支持 一~九十九,足够百分比场景) */
function cnNumber(s) {
  if (/^\d{1,3}$/.test(s)) return parseInt(s, 10);
  const digit = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!s) return null;
  if (s === '十') return 10;
  if (s === '一百' || s === '百') return 100;
  let n = null;
  // 十一~十九
  const m11 = s.match(/^十([一二三四五六七八九])$/);
  if (m11) return 10 + digit[m11[1]];
  const m10 = s.match(/^([一二两三四五六七八九]?)十$/);
  if (m10) return (m10[1] ? digit[m10[1]] : 1) * 10;
  const m = s.match(/^([一二两三四五六七八九])十([一二三四五六七八九]?)$/);
  if (m) return digit[m[1]] * 10 + (m[2] ? digit[m[2]] : 0);
  if (s.length === 1 && digit[s] !== undefined) n = digit[s];
  return n;
}

/** 提取动作宾语:"打开桌面的微信" -> "微信","删除桌面上的旧照片.png" -> "旧照片.png" */
function extractTarget(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/[。,，!！?？~～]/g, '');
  t = t.replace(FILLER_RE, '');
  // 先剥离"桌面上/桌面上的/的桌面/桌面",避免残留"的/上"前缀
  t = t.replace(/(在)?(桌面上|桌面上的|的桌面|桌面)/g, '');
  t = t.replace(/^(那个|这个|然后|帮我|整个|全部|所有)/, '');
  t = t.replace(/^[的上中里个]/, '');
  t = t.replace(TAIL_RE, '');
  t = t.replace(/[「」『』"“”'']/g, '');
  return t.trim();
}

/** 从句首剥离指令引导词,得到查询词:"搜一下上海的美食" -> "上海的美食" */
function extractQuery(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/[。,，!！?？~～]/g, '');
  t = t.replace(FILLER_RE, '');
  t = t.replace(TAIL_RE, '');
  return t.trim();
}

/** 提醒备注清理:"去喝口水吧" -> "喝口水" */
function stripReminderNote(s) {
  let t = String(s || '').trim();
  t = t.replace(/[。,，!！?？~～]/g, '');
  t = t.replace(/^(去|要|做|一下|的|你|我|请|帮我|记得|别忘了)/, '');
  t = t.replace(/(吧|啊|呀|哦|呢|啦|呗|哈|好不好|好吗)+$/, '');
  return t.trim();
}

/** "十五"/"半" + 分钟/小时 -> 分钟数 */
function reminderDelayMinutes(word, unit) {
  let n;
  if (word === '半') n = 0.5;
  else n = cnNumber(word);
  if (n === null || n <= 0) return null;
  return unit === '小时' ? Math.round(n * 60) : Math.max(1, Math.round(n));
}

const DAY_OFFSET = { 今天: 0, 今晚: 0, 明天: 1, 明晚: 1, 后天: 2 };

/** 把口语时段换成 24 小时制。没有时段时返回原小时,交给调用方决定上午还是下午。 */
function hourWithPeriod(hour, period) {
  if (!period) return hour;
  if (period === '凌晨') return hour === 12 ? 0 : hour;
  if (period === '早上' || period === '上午') return hour === 12 ? 12 : hour;
  if (period === '中午') {
    if (hour === 12 || hour === 0) return 12;
    if (hour >= 1 && hour <= 4) return hour + 12;
    return hour;
  }
  if (period === '下午' || period === '晚上' || period === '夜里') {
    if (hour === 12) return period === '下午' ? 12 : 0;
    if (hour < 12) return hour + 12;
    return hour;
  }
  return hour;
}

/**
 * 没说上午下午时:
 * - 今天取还没到的那一个三点(上午已过就用下午);
 * - 明天、后天的 1 到 6 点按下午算,避免「明天下午三点」以外的「明天三点」落到凌晨。
 */
function resolveBareHour(hour, minute, dayOffset, now) {
  if (hour > 12 || hour === 0) return { hour, dayOffset };
  if (dayOffset >= 1) {
    if (hour >= 1 && hour <= 6) return { hour: hour + 12, dayOffset };
    return { hour, dayOffset };
  }
  const clock = now instanceof Date ? now : new Date(now);
  for (const candidate of [hour, hour + 12]) {
    if (candidate > 23) continue;
    const at = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate(), candidate, minute, 0, 0);
    if (at.getTime() > clock.getTime()) return { hour: candidate, dayOffset: 0 };
  }
  return { hour, dayOffset: 1 };
}

function parseMinuteToken(token) {
  if (!token) return 0;
  if (token === '半') return 30;
  if (token === '一刻') return 15;
  const n = cnNumber(String(token).replace(/分$/, ''));
  return n === null ? null : n;
}

/** 危险操作检测:命中返回 { type:'danger', word },否则 null */
export function dangerousIntent(text) {
  const s = String(text || '');
  const m = s.match(DANGER_RE);
  return m ? { type: 'danger', word: m[0] } : null;
}

/** 口语前缀残留:说/查/看/知道/一下/今天… 逐个从头部剥掉 */
const WEATHER_STRIP = /^(说|讲|播报|播|报|来|查|看|问|找|告诉|查询|查查|看看|知道|想|要|了解|一下|下|今天|明天|后天|现在|当前|外面|本地|这儿|这里|我|你|帮|给|麻烦|请问|请|个|的)/;

/**
 * 从"说一下北京的天气"这类口语里抽城市名。
 *
 * 旧实现的坑:只删了时间词,再用"从左往右第一个能匹配上的 2~4 字"当城市 ——
 * 「说**一下北京**的天气」会把「一下北京」整段当成城市(实测 wttr.in 因此查错),
 * 变成"今天一下北京天气…"。
 *
 * 新做法:先定位"天气/气温/多少度"关键字,取它**紧邻前面的连续中文**,再剥掉口语前缀,
 * 最后取尾部 2~4 字(城市名不超过 4 字)。取不到就返回 null(交由配置的默认城市兜底)。
 */
export function extractWeatherCity(text) {
  const s = String(text || '').trim();
  const kw = s.match(/(?:市)?(?:天气|气温|多少度)/);
  if (!kw) return null;
  const before = s.slice(0, kw.index);
  let tail = (before.match(/[\u4e00-\u9fa5]+$/) || [''])[0];
  // 「北京的天气」这类:尾部的"的"不在剥离表(那张表只剥句首),先整体去掉"的"
  tail = tail.replace(/的/g, '');
  for (let i = 0; i < 6; i++) {
    const m = tail.match(WEATHER_STRIP);
    if (!m) break;
    tail = tail.slice(m[1].length);
  }
  tail = tail.replace(/市$/, ''); // 「北京市天气」-> 北京
  const city = tail.slice(-4);
  return city.length >= 2 ? city : null;
}

/**
 * @param {string} text 用户完整语句
 * @returns {object|null} 意图 { type, target?, value? }
 */
export function parseIntent(text, now = new Date()) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 60) return null; // 过长的多半是聊天不是指令

  // ---------- 音量(先于"打开"类,避免"打开静音"误入 open) ----------
  if (/(取消|解除|关掉)静音|恢复(声音|音量)|开(一下|个)?(声音|音量)/.test(raw)) {
    return { type: 'volume_unmute' };
  }
  if (/静音|闭麦/.test(raw)) return { type: 'volume_mute' };
  // 状态查询必须先于调节判定:「音量多大」的「大」会被调大正则吞掉
  if (/(音量|声音)[^。]{0,4}(多少|多大|几)|现在(多大声|音量)/.test(raw)) {
    return { type: 'volume_query' };
  }
  if (/亮度[^。]{0,4}(多少|多大|几)|现在多亮/.test(raw)) {
    return { type: 'brightness_query' };
  }
  // 动宾倒装:"调大音量 / 开小声音 / 大点声音"
  if (/(?:调|开|放|加)(大|高)(?:一?点|一些|声)?(?:的)?(音量|声音)/.test(raw) ||
      /(大点|大一点|大声点)(音量|声音)/.test(raw)) {
    return { type: 'volume_up' };
  }
  if (/(?:调|开|放|减)(小|低)(?:一?点|一些|声)?(?:的)?(音量|声音)/.test(raw) ||
      /(小点|小一点|小声点)(音量|声音)/.test(raw)) {
    return { type: 'volume_down' };
  }
  if (/(音量|声音)[^。]{0,8}(调?小|小(一?点|一些|声)?|低(一?点|一些)?|轻(一?点|一些)?|调低)/.test(raw) ||
      /(^|,|，|。)(小声点|小点声|轻点声|声音小点|音量小点)/.test(raw) ||
      /(音量|声音)小[^。]{0,3}/.test(raw) ||
      /(太吵了?|好吵|有点吵|太响了?)/.test(raw)) {
    return { type: 'volume_down' };
  }
  if (/(音量|声音)[^。]{0,8}(调?大|大(一?点|一些|声)?|高(一?点|一些)?|调高|升(高)?)/.test(raw) ||
      /(^|,|，|。)(大声点|大点声|声音大点|音量大点)/.test(raw) ||
      /(音量|声音)大[^。]{0,3}/.test(raw) ||
      /太(小声|安静)了/.test(raw)) {
    return { type: 'volume_up' };
  }
  const volSet = raw.match(/(?:音量|声音)[^0-9%]{0,6}(?:调?到|设(?:置)?为|百?分之)?\s*(\d{1,3})\s*(?:%|％)?/);
  if (volSet) {
    const v = cnNumber(volSet[1]);
    if (v !== null && v <= 100) return { type: 'volume_set', value: v };
  }
  const volSetCn = raw.match(/(?:音量|声音)[^。]{0,4}百分之\s*([一二两三四五六七八九十]{1,3})/);
  if (volSetCn) {
    const v = cnNumber(volSetCn[1]);
    if (v !== null && v <= 100) return { type: 'volume_set', value: v };
  }

  // ---------- 亮度 ----------
  const briSet = raw.match(/亮度[^0-9%]{0,6}(?:调?到|设(?:置)?为|百?分之)?\s*(\d{1,3})\s*(?:%|％)?/);
  if (briSet) {
    const v = cnNumber(briSet[1]);
    if (v !== null && v <= 100) return { type: 'brightness_set', value: v };
  }
  const briSetCn = raw.match(/亮度[^。]{0,4}百分之\s*([一二两三四五六七八九十]{1,3})/);
  if (briSetCn) {
    const v = cnNumber(briSetCn[1]);
    if (v !== null && v <= 100) return { type: 'brightness_set', value: v };
  }
  if (/亮度[^。]{0,6}(高|大|亮)|调?亮(一?点|一些)|太暗了|屏幕.{0,3}暗/.test(raw) ||
      /(?:调高|调亮)(?:一?点|一些)?(?:屏幕)?亮度/.test(raw)) {
    return { type: 'brightness_up' };
  }
  if (/亮度[^。]{0,6}(低|小|暗)|调?暗(一?点|一些)|太亮了|屏幕.{0,3}亮/.test(raw) ||
      /(?:调低|调暗)(?:一?点|一些)?(?:屏幕)?亮度/.test(raw)) {
    return { type: 'brightness_down' };
  }

  // ---------- 媒体(先于"打开","播放音乐"不应当成打开软件) ----------
  if (/下一首|下一曲|切歌|换一首/.test(raw)) return { type: 'media_next' };
  if (/上一首|上一曲/.test(raw)) return { type: 'media_prev' };
  if (/^(播放|放歌|来点音乐|继续播放|接着播放|恢复播放|暂停|停止播放|别放了)/.test(raw)) {
    return { type: 'media_playpause' };
  }

  // ---------- 看屏幕(视觉理解;原面板「📷」按钮已移除,改为语音触发) ----------
  if (/(看|瞧|瞅)(一下|一眼|一看)?(我)?(的)?(屏幕|显示器)|屏幕(上|里)(有|是)什么|我屏幕上/.test(raw)) {
    return { type: 'look_screen' };
  }

  // ---------- 截屏 / 锁屏 ----------
  if (/截屏|截图|屏幕截图|拍屏|截个图|截个屏|截一下屏/.test(raw)) return { type: 'screenshot' };
  if (/锁屏|锁定(电脑|屏幕|计算机)/.test(raw)) return { type: 'lock' };

  // ---------- 窗口管理(措辞要求明确,防止误关窗口) ----------
  if (/显示桌面|回到桌面|最小化(所有|全部)(的)?(窗口)?|把(所有|全部)(的)?窗口(都)?最小化/.test(raw)) {
    return { type: 'minimize_all' };
  }
  if (/(关闭|关掉|叉掉)(当前|这个|此|现在)(的)?(活跃)?(前台)?窗口/.test(raw)) {
    return { type: 'close_window' };
  }
  if (/切换(一下)?(到)?(另一个|别的)?窗口|换个窗口|切(一下)?窗口/.test(raw)) {
    return { type: 'switch_window' };
  }

  // ---------- 天气(先于搜索:"查一下天气"直接回答更好) ----------
  if (/天气|气温|多少度|冷不冷|热不热|下雨(吗|没)/.test(raw)) {
    return { type: 'weather', target: extractWeatherCity(raw) };
  }

  // ---------- 报时 ----------
  if (/几点(了|钟|了呀|啦)?|现在时间|什么时间|今天几号|几月几号|星期几|礼拜几|什么日期|今天日期/.test(raw)) {
    return { type: 'time' };
  }

  // ---------- 定时提醒(先于搜索/打开) ----------
  if (/取消(全部|所有)?(的)?(提醒|待办)|把(全部|所有)?(提醒|待办)(都)?取消/.test(raw)) {
    return { type: 'reminder_cancel', all: /全部|所有/.test(raw) };
  }
  if (/查看(我的)?(提醒|待办|日程)|有什么(提醒|待办)|(提醒|待办)列表/.test(raw)) {
    return { type: 'reminder_list' };
  }
  // X分钟后/小时后 提醒我 Y("五分钟后打开微信"也是提醒,不是立即打开)
  const rm = raw.match(/(?:过|等)?\s*(\d{1,3}|[一二两三四五六七八九十百]+|半)\s*(?:个)?\s*(分钟|小时)(?:后)?\s*(?:提醒|叫我|喊我|告诉我|通知我|催我|到点叫)?\s*(?:去|要|做|一下|的)?\s*(.+)/);
  if (rm && !/每天|每日/.test(raw)) {
    const minutes = reminderDelayMinutes(rm[1], rm[2]);
    const note = stripReminderNote(rm[3]);
    if (minutes !== null && note) return { type: 'reminder', delayMinutes: minutes, note };
  }
  // 绝对时刻:X点Y分 提醒我 Z(必须有提醒词/今天明天等触发,防误伤"三点水"类)
  const rmAt = raw.match(/(每天|每日)?\s*(?:提醒|记住|记得|帮我)?\s*(今天|明天|后天|今晚|明晚)?\s*(凌晨|早上|上午|中午|下午|晚上|夜里)?\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*[点时:：]\s*(半|一刻|(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*分?)?\s*(?:提醒|叫我|喊我|告诉我|通知我|到点|记得)?\s*(?:去|要|做|一下|的)?\s*(.+)/);
  if (rmAt) {
    const hasReminderVerb = /(提醒|叫我|喊我|告诉我|通知我|到点|记住|记得)/.test(raw);
    const dayLead = /今天|明天|后天|今晚|明晚|每天|每日/.test(raw);
    const hasActionVerb = /打开|启动|运行|开启|删除|搜索|搜一下|播放|暂停|截屏|锁屏|调节|调/.test(raw);
    const trigger = hasReminderVerb || (dayLead && !hasActionVerb);
    let hour = cnNumber(rmAt[4]);
    const minute = parseMinuteToken(rmAt[5]);
    const note = stripReminderNote(rmAt[6]);
    const repeat = rmAt[1] ? 'daily' : undefined;
    let dayOffset = DAY_OFFSET[rmAt[2]] ?? 0;
    const period = rmAt[3] || (rmAt[2] === '今晚' || rmAt[2] === '明晚' ? '晚上' : '');
    if (trigger && hour !== null && hour <= 23 && minute !== null && minute <= 59 && note) {
      if (period) hour = hourWithPeriod(hour, period);
      else {
        const resolved = resolveBareHour(hour, minute, dayOffset, now);
        hour = resolved.hour;
        dayOffset = resolved.dayOffset;
      }
      return {
        type: 'reminder',
        at: { dayOffset, hour, minute },
        note,
        ...(repeat ? { repeat } : {}),
      };
    }
  }

  // ---------- 网页搜索 ----------
  let m = raw.match(/(?:帮我)?(?:搜一下|搜索一下|搜搜|搜索|搜个|查一下网上|上网查一下|百度一下|百度|谷歌一下|谷歌|搜索一下)\s*(.+)/);
  if (m && m[1].trim()) {
    const q = extractQuery(m[1]);
    if (q) return { type: 'search_web', target: q };
  }

  // ---------- 打开 ----------
  m = raw.match(/(?:打开|启动|运行|开一下|开启|开个|帮他开)\s*(.+)/);
  if (m) {
    const target = extractTarget(m[1]);
    if (target) return { type: 'open', target };
  }

  // ---------- 删除(回收站) ----------
  // 动词必须在句首(请/帮我除外),避免「我不小心删了报告怎么办」被当成删除指令。
  const trashLead = raw.replace(/^(请|帮我|麻烦你?|帮忙)\s*/, '');
  m = trashLead.match(/^(?:删除|删掉|删一下|移除|清掉|丢进回收站)\s*(.+)/);
  if (m) {
    const target = extractTarget(m[1]);
    if (target) return { type: 'trash', target };
  }
  // "微信打开一下" 倒装(简单支持)
  m = raw.match(/^(.{1,10}?)打开(一下|一下下)?$/) || raw.match(/^(.{1,10}?)删除(一下|一下下)?$/);
  if (m) {
    const target = extractTarget(m[1]);
    if (target) return { type: raw.endsWith('删除') || raw.endsWith('删除一下') || raw.endsWith('删除一下下') ? 'trash' : 'open', target };
  }
  return null;
}

/**
 * 粗判"这句话听起来像指令而非闲聊":决定是否启用 AI 指令兜底。
 * 只看关键词,不联网 —— 命中才发起 LLM 函数调用。
 */
export function looksLikeCommand(text) {
  return /打开|关闭|关掉|启动|运行|音量|声音|亮度|屏幕|静音|暂停|播放|下一首|上一首|切歌|截屏|截图|锁屏|最小化|桌面|窗口|切换|搜索|搜一下|百度|谷歌|查一下|查查|天气|几点|几号|星期|删除|删掉|清掉|移除|重启|吵|暗|太亮|网址|官网|网站|提醒|待办/.test(
    String(text || '')
  );
}
