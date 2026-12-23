import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctAsr, containsWakeFuzzy, isNoiseTranscript, leadingWakeRemainder } from '../src/renderer/sense/asr-correct.js';

test('唤醒词近音纠正为真实唤醒词(默认 小硕)', () => {
  assert.equal(correctAsr('小朔'), '小硕');
  assert.equal(correctAsr('小烁中午好'), '小硕中午好');
});

test('唤醒词随 wakeWord 重定向(小七)', () => {
  assert.equal(correctAsr('小朔在吗', { wakeWord: '小七' }), '小七在吗');
});

test('指令同音字纠错:静音/音量/亮度', () => {
  assert.equal(correctAsr('帮我开尽音'), '帮我开静音');
  assert.equal(correctAsr('音亮大点'), '音量大点');
  assert.equal(correctAsr('亮渡调高'), '亮度调高');
});

test('屏幕/系统/媒体纠错', () => {
  assert.equal(correctAsr('看一下平幕'), '看一下屏幕');
  assert.equal(correctAsr('关几'), '关机');
  assert.equal(correctAsr('切哥'), '切歌');
  assert.equal(correctAsr('赞停播放'), '暂停播放');
});

test('软件名纠错:微信/QQ/浏览器', () => {
  assert.equal(correctAsr('打开微心'), '打开微信');
  assert.equal(correctAsr('打开扣扣'), '打开QQ');
  assert.equal(correctAsr('打开游览器'), '打开浏览器');
});

test('正常闲聊不被误伤', () => {
  assert.equal(correctAsr('今天天气真不错，我们出去走走吧'), '今天天气真不错，我们出去走走吧');
  // "小数"虽在表中,但此处是数学语境 —— 保守设计仍会纠正为唤醒词近音,验证行为可预期
  assert.equal(correctAsr('我数学考了满分'), '我数学考了满分');
});

test('标点规范化:折叠空白、重复标点', () => {
  assert.equal(correctAsr('  你好   世界 '), '你好 世界');
  assert.equal(correctAsr('好的！！！'), '好的！');
});

test('stripFiller 清理句尾口语词(指令语境)', () => {
  assert.equal(correctAsr('打开微信一下吧', { stripFiller: true }), '打开微信');
});

test('containsWakeFuzzy:容忍近音唤醒', () => {
  assert.equal(containsWakeFuzzy('小朔在吗', '小硕'), true);
  assert.equal(containsWakeFuzzy('今天天气不错', '小硕'), false);
  assert.equal(containsWakeFuzzy('小硕', '小硕'), true);
});

test('containsWakeFuzzy:「小说」等同音正常用词只在句首认作唤醒', () => {
  // 睡眠时孤立喊一声,ASR 解成「小说」也要能醒(实测根因)
  assert.equal(containsWakeFuzzy('小说', '小硕'), true);
  assert.equal(containsWakeFuzzy('小说。', '小硕'), true);
  assert.equal(containsWakeFuzzy('小索', '小硕'), true);
  // 但句中出现 = 正常聊天,不能误唤醒
  assert.equal(containsWakeFuzzy('我想听小说', '小硕'), false);
  assert.equal(containsWakeFuzzy('帮我找本小说', '小硕'), false);
  assert.equal(containsWakeFuzzy('这本小说很好看', '小硕'), false);
});

test('correctAsr:清醒聊天中的「小说」不被改成唤醒词', () => {
  // 全局纠错不能动正常用词
  assert.equal(correctAsr('帮我找本小说'), '帮我找本小说');
  assert.equal(correctAsr('我想听小说'), '我想听小说');
});

test('空文本安全返回空串', () => {
  assert.equal(correctAsr('   '), '');
});

// ---------- 噪声幻觉判定(实测日志里出现过 「。」「Yeah.」) ----------
test('isNoiseTranscript:纯标点/空白视为噪声', () => {
  assert.equal(isNoiseTranscript('。'), true);
  assert.equal(isNoiseTranscript('，。！？'), true);
  assert.equal(isNoiseTranscript('   '), true);
  assert.equal(isNoiseTranscript(''), true);
  assert.equal(isNoiseTranscript('...'), true);
});

test('isNoiseTranscript:孤立短英文词视为噪声(Yeah./OK.)', () => {
  assert.equal(isNoiseTranscript('Yeah.'), true);
  assert.equal(isNoiseTranscript('OK'), true);
  assert.equal(isNoiseTranscript('Hmm'), true);
});

test('isNoiseTranscript:正常中文/中英混排不误伤', () => {
  assert.equal(isNoiseTranscript('你好呀'), false);
  assert.equal(isNoiseTranscript('打开微信'), false);
  assert.equal(isNoiseTranscript('播放音乐'), false);
  assert.equal(isNoiseTranscript('hello world'), false, '多词英文不判噪声');
  assert.equal(isNoiseTranscript('帮我看下天气'), false);
});

test('isNoiseTranscript:纯语气词视为噪声(锁 zh 后噪声幻觉变成「嗯。」「哦。」)', () => {
  assert.equal(isNoiseTranscript('嗯。'), true);
  assert.equal(isNoiseTranscript('哦'), true);
  assert.equal(isNoiseTranscript('嗯嗯'), true);
  assert.equal(isNoiseTranscript('啊？'), true);
});

test('isNoiseTranscript:确认词不误伤(二次确认流程依赖 好/对)', () => {
  assert.equal(isNoiseTranscript('好'), false);
  assert.equal(isNoiseTranscript('好的'), false);
  assert.equal(isNoiseTranscript('对'), false);
  assert.equal(isNoiseTranscript('是'), false);
  assert.equal(isNoiseTranscript('确认'), false);
  assert.equal(isNoiseTranscript('取消'), false);
});

// ---------- 用户自定义热词(config.voice.hotwords) ----------
test('correctAsr:用户自定义热词参与纠错({term, aliases} 写法)', () => {
  const hotwords = [{ term: '深圳大学', aliases: ['深正大学', '深圳大血'] }];
  assert.equal(correctAsr('我在深正大学读书', { hotwords }), '我在深圳大学读书');
  assert.equal(correctAsr('深圳大血在哪', { hotwords }), '深圳大学在哪');
});

test('correctAsr:纯字符串热词不参与替换(没给别名,无从替换)', () => {
  // 这是刻意的:字符串只用于云端提示词注入,不猜它的错写形式,避免误改
  assert.equal(correctAsr('深圳大血在哪', { hotwords: ['深圳大学'] }), '深圳大血在哪');
});

test('correctAsr:用户热词可覆盖内置(用户更懂自己的口音)', () => {
  const hotwords = [{ term: '维信', aliases: ['微心'] }];
  assert.equal(correctAsr('打开微心', { hotwords }), '打开维信');
  // 未覆盖的内置词照常生效
  assert.equal(correctAsr('打开扣扣', { hotwords }), '打开QQ');
});

test('correctAsr:未传 hotwords 时行为与只有内置表时一致', () => {
  assert.equal(correctAsr('打开微心'), '打开微信');
  assert.equal(correctAsr('看一下平幕', {}), '看一下屏幕');
});

test('containsWakeFuzzy:用户热词也能触发唤醒纠错', () => {
  const hotwords = [{ term: '小硕', aliases: ['小索索'] }];
  assert.equal(containsWakeFuzzy('小索索在吗', '小硕', hotwords), true);
  assert.equal(containsWakeFuzzy('今天天气不错', '小硕', hotwords), false);
});

// ---------- 唤醒词的近音容错(shu 族:实测最容易被听混) ----------
test('唤醒近音:「小树/小舒/小书」等 shu 族也应能唤醒(硕 vs 树只差一个 o)', () => {
  for (const w of ['小树', '小舒', '小书', '小叔', '小述', '小术', '小疏', '小淑', '小属', '小署']) {
    assert.equal(containsWakeFuzzy(w, '小硕'), true, `「${w}」应能唤醒`);
    assert.equal(containsWakeFuzzy(`${w}。`, '小硕'), true);
  }
});

test('唤醒近音:shu 族只在句首认作唤醒,句中正常用词不误伤', () => {
  // 「小树」本身是正常词(小树苗),句中出现不能当成唤醒/不能改写
  assert.equal(containsWakeFuzzy('这棵小树真好看', '小硕'), false);
  assert.equal(containsWakeFuzzy('帮我种一棵小树', '小硕'), false);
  assert.equal(correctAsr('这棵小树真好看'), '这棵小树真好看', '全局纠错不得动正常用词');
});

// ---------- 剥掉句首唤醒词(唤醒那一句不该被当成一轮对话) ----------
test('leadingWakeRemainder:只叫唤醒词 -> 空串(不该丢给大脑问)', () => {
  assert.equal(leadingWakeRemainder('小硕', '小硕'), '');
  assert.equal(leadingWakeRemainder('小硕。', '小硕'), '');
  assert.equal(leadingWakeRemainder('小硕！', '小硕'), '');
  assert.equal(leadingWakeRemainder('嗯，小硕', '小硕'), '');
});

test('leadingWakeRemainder:近音写法同样能被剥掉', () => {
  assert.equal(leadingWakeRemainder('小树', '小硕'), '');
  assert.equal(leadingWakeRemainder('小说', '小硕'), '');
  assert.equal(leadingWakeRemainder('小朔', '小硕'), '');
  assert.equal(leadingWakeRemainder('小树。', '小硕'), '');
});

test('leadingWakeRemainder:唤醒 + 指令一口气说 -> 只留指令', () => {
  assert.equal(leadingWakeRemainder('小硕，打开微信', '小硕'), '打开微信');
  assert.equal(leadingWakeRemainder('小树打开微信', '小硕'), '打开微信');
  assert.equal(leadingWakeRemainder('小硕帮我把音量调大一点', '小硕'), '帮我把音量调大一点');
});

test('leadingWakeRemainder:不含唤醒词的句子原样返回(不误删内容)', () => {
  assert.equal(leadingWakeRemainder('今天天气怎么样', '小硕'), '今天天气怎么样');
  // 「小说」出现在句中时不该被当成句首唤醒词剥掉
  assert.equal(leadingWakeRemainder('我想听小说', '小硕'), '我想听小说');
});

test('leadingWakeRemainder:唤醒词为空时原样返回(不抛)', () => {
  assert.equal(leadingWakeRemainder('随便说点什么', ''), '随便说点什么');
  assert.equal(leadingWakeRemainder('', '小硕'), '');
});
