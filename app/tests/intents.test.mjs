/**
 * intents.js 意图解析单测 —— 覆盖全部指令类型 + 危险操作拒绝 + 提醒解析。
 * 运行:npm test(即 node --test tests/)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIntent, looksLikeCommand, dangerousIntent, powerIntent, readConfirm, extractWeatherCity } from '../src/renderer/sense/intents.js';

const intent = (s, now) => parseIntent(s, now);

// ---------- 音量 ----------
test('音量:调大', () => {
  assert.deepEqual(intent('音量大点'), { type: 'volume_up' });
  assert.deepEqual(intent('声音大一点'), { type: 'volume_up' });
  assert.deepEqual(intent('大声点'), { type: 'volume_up' });
  assert.deepEqual(intent('太小声了'), { type: 'volume_up' });
  assert.deepEqual(intent('调大音量'), { type: 'volume_up' });
  assert.deepEqual(intent('开大声音'), { type: 'volume_up' });
});

test('音量:调小', () => {
  assert.deepEqual(intent('音量小点'), { type: 'volume_down' });
  assert.deepEqual(intent('声音小一点'), { type: 'volume_down' });
  assert.deepEqual(intent('小声点'), { type: 'volume_down' });
  assert.deepEqual(intent('太吵了'), { type: 'volume_down' });
  assert.deepEqual(intent('调小声音'), { type: 'volume_down' });
  assert.deepEqual(intent('有点吵'), { type: 'volume_down' });
});

test('音量:静音/取消静音', () => {
  assert.deepEqual(intent('静音'), { type: 'volume_mute' });
  assert.deepEqual(intent('闭麦'), { type: 'volume_mute' });
  assert.deepEqual(intent('取消静音'), { type: 'volume_unmute' });
  assert.deepEqual(intent('恢复声音'), { type: 'volume_unmute' });
});

test('音量:绝对值(阿拉伯/中文数字)', () => {
  assert.deepEqual(intent('音量调到50%'), { type: 'volume_set', value: 50 });
  assert.deepEqual(intent('把音量调到 30'), { type: 'volume_set', value: 30 });
  assert.deepEqual(intent('音量调到百分之五十'), { type: 'volume_set', value: 50 });
  assert.deepEqual(intent('音量调到100'), { type: 'volume_set', value: 100 });
});

// ---------- 亮度 ----------
test('亮度:调节', () => {
  assert.deepEqual(intent('亮度调到70%'), { type: 'brightness_set', value: 70 });
  assert.deepEqual(intent('亮度百分之八十'), { type: 'brightness_set', value: 80 });
  assert.deepEqual(intent('调亮一点'), { type: 'brightness_up' });
  assert.deepEqual(intent('太暗了'), { type: 'brightness_up' });
  assert.deepEqual(intent('亮度调高'), { type: 'brightness_up' });
  assert.deepEqual(intent('调暗一点'), { type: 'brightness_down' });
  assert.deepEqual(intent('太亮了'), { type: 'brightness_down' });
  assert.deepEqual(intent('调低亮度'), { type: 'brightness_down' });
});

// ---------- 媒体 ----------
test('媒体:切歌/播放', () => {
  assert.deepEqual(intent('下一首'), { type: 'media_next' });
  assert.deepEqual(intent('切歌'), { type: 'media_next' });
  assert.deepEqual(intent('换一首'), { type: 'media_next' });
  assert.deepEqual(intent('上一曲'), { type: 'media_prev' });
  assert.deepEqual(intent('暂停'), { type: 'media_playpause' });
  assert.deepEqual(intent('继续播放'), { type: 'media_playpause' });
  assert.deepEqual(intent('放歌'), { type: 'media_playpause' });
});

// ---------- 截屏 / 锁屏 ----------
test('截屏 / 锁屏', () => {
  assert.deepEqual(intent('截个屏'), { type: 'screenshot' });
  assert.deepEqual(intent('截一下屏'), { type: 'screenshot' });
  assert.deepEqual(intent('锁屏'), { type: 'lock' });
  assert.deepEqual(intent('锁定电脑'), { type: 'lock' });
});

// ---------- 窗口管理 ----------
test('窗口:桌面/关闭/切换', () => {
  assert.deepEqual(intent('显示桌面'), { type: 'minimize_all' });
  assert.deepEqual(intent('把所有的窗口最小化'), { type: 'minimize_all' });
  assert.deepEqual(intent('关闭当前窗口'), { type: 'close_window' });
  assert.deepEqual(intent('关掉这个窗口'), { type: 'close_window' });
  assert.deepEqual(intent('切换窗口'), { type: 'switch_window' });
  // 措辞不明确的不触发关闭
  assert.equal(intent('关闭窗口'), null);
});

// ---------- 天气 / 时间 / 搜索 ----------
test('天气', () => {
  const w = intent('今天天气怎么样');
  assert.equal(w.type, 'weather');
  const w2 = intent('查一下上海的天气');
  assert.equal(w2.type, 'weather');
  assert.equal(w2.target, '上海');
});

test('报时', () => {
  assert.deepEqual(intent('几点了'), { type: 'time' });
  assert.deepEqual(intent('今天几号'), { type: 'time' });
  assert.deepEqual(intent('星期几'), { type: 'time' });
});

test('搜索', () => {
  assert.deepEqual(intent('搜一下今天新闻'), { type: 'search_web', target: '今天新闻' });
  // "百度 天气预报"含"天气",按设计走本地天气而非搜索
  assert.equal(intent('百度 天气预报').type, 'weather');
  assert.deepEqual(intent('帮我搜索一下怎么做蛋糕'), { type: 'search_web', target: '怎么做蛋糕' });
});

// ---------- 打开 / 删除 ----------
test('打开:软件/网址/倒装', () => {
  assert.deepEqual(intent('打开微信'), { type: 'open', target: '微信' });
  assert.deepEqual(intent('启动 网易云音乐'), { type: 'open', target: '网易云音乐' });
  assert.deepEqual(intent('打开 bilibili.com'), { type: 'open', target: 'bilibili.com' });
  assert.deepEqual(intent('微信打开一下'), { type: 'open', target: '微信' });
});

test('删除:进回收站', () => {
  const d = intent('删除桌面上的 旧照片.png');
  assert.equal(d.type, 'trash');
  assert.equal(d.target, '旧照片.png');
  // 指代不明的"这个"会落到模糊匹配,由 task-runner 的评分门槛兜底
  assert.equal(intent('删掉这个文件').type, 'trash');
  assert.equal(intent('帮我删除桌面上的旧照片.png').type, 'trash');
  assert.equal(intent('我不小心删了报告怎么办'), null);
});

// ---------- 定时提醒 ----------
test('提醒:延时', () => {
  assert.deepEqual(intent('十五分钟后提醒我喝水'), { type: 'reminder', delayMinutes: 15, note: '喝水' });
  assert.deepEqual(intent('半小时后提醒我开会'), { type: 'reminder', delayMinutes: 30, note: '开会' });
  assert.deepEqual(intent('2小时后提醒我吃药'), { type: 'reminder', delayMinutes: 120, note: '吃药' });
  assert.deepEqual(intent('五分钟后打开微信'), { type: 'reminder', delayMinutes: 5, note: '打开微信' });
});

test('提醒:绝对时刻', () => {
  const morning = new Date(2026, 11, 26, 10, 0, 0);
  const r = intent('三点提醒我开会', morning);
  assert.equal(r.type, 'reminder');
  assert.deepEqual(r.at, { dayOffset: 0, hour: 15, minute: 0 });
  assert.equal(r.note, '开会');
  const r2 = intent('明天下午三点叫我起床', morning);
  assert.equal(r2.type, 'reminder');
  assert.deepEqual(r2.at, { dayOffset: 1, hour: 15, minute: 0 });
  assert.equal(r2.note, '起床');
});

test('提醒:时段、半点和分钟', () => {
  const morning = new Date(2026, 11, 26, 10, 0, 0);
  assert.deepEqual(intent('明天下午三点叫我开会', morning).at, { dayOffset: 1, hour: 15, minute: 0 });
  assert.deepEqual(intent('今晚8点提醒我吃药', morning).at, { dayOffset: 0, hour: 20, minute: 0 });
  assert.deepEqual(intent('三点半提醒我喝水', morning).at, { dayOffset: 0, hour: 15, minute: 30 });
  assert.deepEqual(intent('三点十五分提醒我开会', morning).at, { dayOffset: 0, hour: 15, minute: 15 });
  assert.deepEqual(intent('明天三点叫我开会', morning).at, { dayOffset: 1, hour: 15, minute: 0 });
  const evening = new Date(2026, 11, 26, 16, 0, 0);
  assert.deepEqual(intent('三点提醒我开会', evening).at, { dayOffset: 1, hour: 3, minute: 0 });
});

test('提醒:取消和每天重复', () => {
  assert.deepEqual(intent('取消提醒'), { type: 'reminder_cancel', all: false });
  assert.deepEqual(intent('取消全部提醒'), { type: 'reminder_cancel', all: true });
  const daily = intent('每天早上八点提醒我吃药', new Date(2026, 11, 26, 10, 0, 0));
  assert.equal(daily.type, 'reminder');
  assert.equal(daily.repeat, 'daily');
  assert.deepEqual(daily.at, { dayOffset: 0, hour: 8, minute: 0 });
  assert.equal(daily.note, '吃药');
});

test('提醒:待办列表', () => {
  assert.deepEqual(intent('查看提醒'), { type: 'reminder_list' });
  assert.deepEqual(intent('查看我的待办'), { type: 'reminder_list' });
});

// ---------- 危险操作拒绝(关机/重启已改走二次确认,不在此列) ----------
test('危险操作:命中', () => {
  assert.ok(dangerousIntent('格式化C盘'));
  assert.ok(dangerousIntent('清空回收站'));
  assert.ok(dangerousIntent('删除系统文件夹'));
  assert.ok(dangerousIntent('卸载全部软件'));
  assert.ok(dangerousIntent('关闭防火墙'));
});

test('危险操作:关机/重启不再算"不可逆危险"(走电源确认)', () => {
  assert.equal(dangerousIntent('关机'), null);
  assert.equal(dangerousIntent('帮我重启电脑'), null);
  assert.equal(dangerousIntent('重新启动电脑'), null);
});

test('危险操作:安全词不误报', () => {
  assert.equal(dangerousIntent('删除桌面上的旧照片'), null);
  assert.equal(dangerousIntent('锁屏'), null);
  assert.equal(dangerousIntent('打开微信'), null);
  assert.equal(dangerousIntent('切歌'), null);
});

// ---------- 电源:关机/重启/取消识别 ----------
test('电源意图:关机与重启', () => {
  assert.equal(powerIntent('关机'), 'shutdown');
  assert.equal(powerIntent('小硕帮我关电脑'), 'shutdown');
  assert.equal(powerIntent('把电脑关了吧'), 'shutdown');
  assert.equal(powerIntent('重启电脑'), 'restart');
  assert.equal(powerIntent('重新启动'), 'restart');
  assert.equal(powerIntent('把电脑重启一下'), 'restart');
});

test('电源意图:取消优先于关机', () => {
  assert.equal(powerIntent('取消关机'), 'cancel');
  assert.equal(powerIntent('别重启'), 'cancel');
  assert.equal(powerIntent('不用关机了'), 'cancel');
});

test('电源意图:近似词不误伤', () => {
  assert.equal(powerIntent('关心一下你'), null);
  assert.equal(powerIntent('关闭当前窗口'), null);
  assert.equal(powerIntent('打开微信'), null);
  assert.equal(powerIntent('今天天气怎么样'), null);
});

test('电源确认:读出 是/否', () => {
  for (const s of ['确认', '确定', '好的', '对', '嗯', '行', '可以', '确认关机', '关机吧', 'yes', 'ok']) {
    assert.equal(readConfirm(s), 'yes', s);
  }
  for (const s of ['取消', '算了', '不用', '不要', '先别', '不关机了']) {
    assert.equal(readConfirm(s), 'no', s);
  }
  assert.equal(readConfirm('今天天气怎么样'), null);
});

// ---------- looksLikeCommand ----------
test('像指令判定', () => {
  assert.equal(looksLikeCommand('打开微信'), true);
  assert.equal(looksLikeCommand('今天天气怎么样'), true);
  assert.equal(looksLikeCommand('音量小点'), true);
  assert.equal(looksLikeCommand('你好呀'), false);
  assert.equal(looksLikeCommand('今天过得怎么样'), false);
});

// ---------- 闲聊不误触 ----------
test('闲聊/非指令返回 null', () => {
  assert.equal(intent('你好呀'), null);
  assert.equal(intent('今天过得怎么样'), null);
  assert.equal(intent('你叫什么名字'), null);
  assert.equal(intent('给我讲个笑话'), null);
  // 长句当作聊天
  assert.equal(intent('你能不能用特别详细的步骤告诉我要怎么样才能把一个完整的安卓项目打包成apk'), null);
  // 非危险操作安全词不触发提醒
  assert.equal(intent('帮我打开三点水这个软件').type, 'open');
});

// ---------- 天气:城市提取(修复「一下北京」被当城市) ----------
test('天气城市:口语前缀/时间词被剥离', () => {
  assert.equal(parseIntent('说一下北京的天气').target, '北京');
  assert.equal(parseIntent('说一下今天北京的天气').target, '北京');
  assert.equal(parseIntent('查一下上海天气').target, '上海');
  assert.equal(parseIntent('北京天气怎么样').target, '北京');
  assert.equal(parseIntent('播报一下广州天气').target, '广州');
  assert.equal(parseIntent('我想知道深圳的天气').target, '深圳');
});

test('天气城市:四条旧 bug 输入不应再带出"一下/说"', () => {
  for (const s of ['说一下北京的天气', '说一下今天北京的天气']) {
    const t = parseIntent(s).target;
    assert.ok(!t.includes('一下'), `${s} -> ${t} 不应含"一下"`);
    assert.ok(!t.includes('说'), `${s} -> ${t} 不应含"说"`);
  }
});

test('天气城市:无城市返回 null(交由默认城市)', () => {
  assert.equal(parseIntent('今天天气怎么样').target, null);
  assert.equal(parseIntent('冷不冷').target, null);
  assert.equal(extractWeatherCity('今天天气怎么样'), null);
});

test('天气城市:4 字城市完整保留', () => {
  assert.equal(parseIntent('呼和浩特天气').target, '呼和浩特');
  assert.equal(parseIntent('乌鲁木齐天气').target, '乌鲁木齐');
});

test('天气意图:能识别出 weather 类型', () => {
  assert.equal(parseIntent('说一下北京的天气').type, 'weather');
});

// ---------- 电源指令的近音容错(实测缺陷:取消关机 -> 取消公机) ----------
test('电源近音:实测错法「取消公机」必须能撤销关机', () => {
  // 真机实测:说「取消关机」被识别成「取消公机」。旧实现 powerIntent() 返回 null
  // -> 撤销关机彻底失效(用户以为撤销了,30 秒后照常关机)。这是不可逆后果级别。
  assert.equal(powerIntent('取消公机'), 'cancel');
  assert.equal(powerIntent('取消关机'), 'cancel');
});

test('电源近音:同音字误识也能命中(观机/官机/从启/重起)', () => {
  assert.equal(powerIntent('取消观机'), 'cancel');
  assert.equal(powerIntent('取消官机'), 'cancel');
  assert.equal(powerIntent('取消从启'), 'cancel');
  assert.equal(powerIntent('观机'), 'shutdown');
  assert.equal(powerIntent('官极'), 'shutdown'); // 极 是 机 的近音
  assert.equal(powerIntent('从启'), 'restart');
});

test('电源近音:取消方向的加宽召回(管机) —— 误判无害', () => {
  // 取消前必带"取消/别/不用"等词,误判最坏只是回答"当前没有待取消的关机"
  assert.equal(powerIntent('取消管机'), 'cancel');
});

test('电源近音:不得把正常说话误判成指令', () => {
  // 这几条都是等价类放宽后最容易被误伤的句子,必须有测试守着
  assert.equal(powerIntent('帮我关几个窗口'), null);
  assert.equal(powerIntent('关几次了'), null);
  assert.equal(powerIntent('管几个人'), null);
  assert.equal(powerIntent('国之重器'), null);
  assert.equal(powerIntent('你别取笑我了'), null);
  assert.equal(powerIntent('这个机关在哪里'), null);
  assert.equal(powerIntent('关注一下这个事'), null);
  assert.equal(powerIntent('关掉音乐'), null);
});

test('电源近音:合法说法不受量词护栏影响', () => {
  assert.equal(powerIntent('关机时提醒我'), 'shutdown');
  assert.equal(powerIntent('关机了'), 'shutdown');
  assert.equal(powerIntent('关机吧'), 'shutdown');
});

test('电源意图:取消优先于关机(近音后依然成立)', () => {
  // 「取消公机」同时含"公机"(关机近音)与"取消",必须判为 cancel 而不是 shutdown
  assert.equal(powerIntent('取消公机'), 'cancel');
  assert.equal(powerIntent('别关机'), 'cancel');
  assert.equal(powerIntent('不用关机了'), 'cancel');
});

// ---------- 状态查询(必须先于调节判定:「音量多大」的「大」不能被当成调大) ----------
test('音量查询:常见问法', () => {
  assert.deepEqual(intent('现在音量多少'), { type: 'volume_query' });
  assert.deepEqual(intent('音量多大'), { type: 'volume_query' });
  assert.deepEqual(intent('声音多大'), { type: 'volume_query' });
  assert.deepEqual(intent('现在多大声'), { type: 'volume_query' });
});

test('音量查询不吞调节指令:调大/调小/设值照常', () => {
  assert.equal(intent('调大音量').type, 'volume_up');
  assert.equal(intent('音量小一点').type, 'volume_down');
  assert.equal(intent('音量调到50').type, 'volume_set');
});

test('亮度查询:常见问法', () => {
  assert.deepEqual(intent('亮度多少'), { type: 'brightness_query' });
  assert.deepEqual(intent('屏幕亮度多大'), { type: 'brightness_query' });
  assert.equal(intent('调亮一点').type, 'brightness_up');
});

test('looksLikeCommand:网址/官网/网站类说法算指令(云端模式 LLM 兜底的触发条件)', () => {
  assert.equal(looksLikeCommand('帮我找个B站的网址'), true);
  assert.equal(looksLikeCommand('网易云音乐官网是什么'), true);
  assert.equal(looksLikeCommand('今天心情不错'), false);
});
