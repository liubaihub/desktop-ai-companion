import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalize, bestMatch, walk, SYSTEM_KEYWORDS, weatherZh } from '../src/main/task-runner.cjs';

test('normalize:去空白与常见中英标点,大小写归一', () => {
  assert.equal(normalize(' 微信 '), '微信');
  assert.equal(normalize('WeChat!'), 'wechat');
  assert.equal(normalize('QQ,音乐。'), 'qq音乐');
  assert.equal(normalize('小 硕'), '小硕');
});

test('bestMatch:精确命中得分最高', () => {
  const entries = [
    { name: '微信.lnk', path: 'a' },
    { name: '企业微信.lnk', path: 'b' },
  ];
  const hit = bestMatch(entries, normalize('微信'));
  assert.equal(hit.path, 'a');
  assert.ok(hit.score >= 900);
});

test('bestMatch:目标包含条目名时次优(短名更贴近)', () => {
  const entries = [
    { name: '微信.lnk', path: 'a' },
    { name: 'QQ.lnk', path: 'b' },
  ];
  const hit = bestMatch(entries, normalize('打开微信'));
  assert.equal(hit.path, 'a');
  assert.ok(hit.score > 0 && hit.score < 1000);
});

test('bestMatch:无任何匹配返回 null', () => {
  assert.equal(bestMatch([{ name: '记事本.lnk', path: 'a' }], normalize('微信')), null);
});

test('bestMatch:去掉扩展名再比较(音乐.mp3 命中 音乐)', () => {
  const hit = bestMatch([{ name: '音乐.mp3', path: 'a' }], normalize('音乐'));
  assert.equal(hit.path, 'a');
  assert.equal(hit.score, 1000);
});

test('walk:按深度限制递归,并跳过隐藏/系统目录', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'walk-'));
  try {
    await fsp.mkdir(path.join(dir, 'sub'));
    await fsp.mkdir(path.join(dir, 'node_modules'));
    await fsp.writeFile(path.join(dir, 'a.lnk'), 'x');
    await fsp.writeFile(path.join(dir, 'sub', 'b.lnk'), 'x');
    await fsp.writeFile(path.join(dir, 'node_modules', 'c.lnk'), 'x');
    await fsp.writeFile(path.join(dir, '$sys.lnk'), 'x');

    const shallow = await walk(dir, { deep: false });
    assert.ok(shallow.some((e) => e.name === 'a.lnk'));
    assert.ok(!shallow.some((e) => e.name === 'b.lnk'), '非 deep 不下钻');
    assert.ok(!shallow.some((e) => e.name === 'c.lnk'), '跳过 node_modules');
    assert.ok(!shallow.some((e) => e.name === '$sys.lnk'), '跳过 $ 开头');

    const deep = await walk(dir, { deep: true, maxDepth: 3 });
    assert.ok(deep.some((e) => e.name === 'b.lnk'), 'deep 应下钻到子目录');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('系统关键字守卫:桌面/下载等整目录名不应被当作删除目标(白名单口径)', () => {
  assert.ok(SYSTEM_KEYWORDS.includes('windows'));
  assert.ok(SYSTEM_KEYWORDS.includes('system32'));
});
// ---------- 天气描述中文化(修复英文被逐字母拼读) ----------
test('weatherZh:优先使用官方中文', () => {
  assert.equal(weatherZh('Light rain shower', '小雨'), '小雨');
});

test('weatherZh:英文描述映射为中文', () => {
  assert.equal(weatherZh('Light rain shower', ''), '小阵雨');
  assert.equal(weatherZh('Sunny', ''), '晴');
  assert.equal(weatherZh('Patchy rain nearby', ''), '局部有雨');
  assert.equal(weatherZh('Overcast', ''), '阴');
});

test('weatherZh:未收录但含关键词时按关键词兜底', () => {
  assert.equal(weatherZh('Patchy light rain with thunder', ''), '雷阵雨');
  assert.equal(weatherZh('Moderate or heavy snow showers', ''), '雪');
  assert.equal(weatherZh('Light freezing rain', ''), '小冻雨');
});

test('weatherZh:完全认不出时返回空串(宁可不报描述,也不念英文)', () => {
  assert.equal(weatherZh('Some Unknown Condition', ''), '');
  assert.equal(weatherZh('', ''), '');
  assert.equal(weatherZh(null, null), '');
});

// ---------- 快捷指令直达表(resolveOpenTarget) ----------
import { createDeduper, resolveOpenTarget, SITE_MAP, APP_ALIAS } from '../src/main/task-runner.cjs';

test('resolveOpenTarget:常用网站口语名直达', () => {
  assert.deepEqual(resolveOpenTarget('B站'), { kind: 'url', value: 'https://www.bilibili.com' });
  assert.deepEqual(resolveOpenTarget('哔哩哔哩'), { kind: 'url', value: 'https://www.bilibili.com' });
  assert.deepEqual(resolveOpenTarget('知乎'), { kind: 'url', value: 'https://www.zhihu.com' });
  assert.deepEqual(resolveOpenTarget('GitHub'), { kind: 'url', value: 'https://github.com' });
  assert.deepEqual(resolveOpenTarget('网易云'), { kind: 'url', value: 'https://music.163.com' });
});

test('resolveOpenTarget:系统应用别名与协议', () => {
  assert.deepEqual(resolveOpenTarget('计算器'), { kind: 'exe', value: String.raw`C:\Windows\System32\calc.exe` });
  assert.deepEqual(resolveOpenTarget('任务管理器'), { kind: 'exe', value: String.raw`C:\Windows\System32\taskmgr.exe` });
  assert.deepEqual(resolveOpenTarget('设置'), { kind: 'protocol', value: 'ms-settings:' });
  assert.deepEqual(resolveOpenTarget('回收站'), { kind: 'protocol', value: 'shell:RecycleBinFolder' });
  assert.equal(resolveOpenTarget('此电脑').kind, 'exe');
});

test('resolveOpenTarget:用户文件夹(含「文件夹」后缀)', () => {
  const folders = { 下载: String.raw`D:\dl`, 下载文件夹: String.raw`D:\dl`, 图片: String.raw`C:\pics`, 图片文件夹: String.raw`C:\pics` };
  assert.deepEqual(resolveOpenTarget('下载', { folders }), { kind: 'dir', value: String.raw`D:\dl` });
  assert.deepEqual(resolveOpenTarget('下载文件夹', { folders }), { kind: 'dir', value: String.raw`D:\dl` });
  assert.deepEqual(resolveOpenTarget('图片', { folders }), { kind: 'dir', value: String.raw`C:\pics` });
});

test('resolveOpenTarget:未知目标返回 null(走原有快捷方式扫描)', () => {
  assert.equal(resolveOpenTarget('微信'), null);
  assert.equal(resolveOpenTarget(''), null);
  assert.equal(SITE_MAP.b站, 'https://www.bilibili.com');
  assert.ok(APP_ALIAS['记事本']);
});

// ---------- 双路去重(createDeduper) ----------
test('createDeduper:同签名 ttl 内只执行一次并复用结果', async () => {
  let clock = 1000;
  const calls = [];
  const run = async (intent) => {
    calls.push(intent);
    return { ok: true, spoken: `执行了 ${intent.type}` };
  };
  const runDeduped = createDeduper(run, { now: () => clock });
  const first = await runDeduped({ type: 'open', target: '微信' }, { source: 'renderer' });
  const second = await runDeduped({ type: 'open', target: '微信' }, { source: 'cloud' }); // 同句经云端工具再来
  assert.equal(calls.length, 1);
  assert.equal(first.ok, true);
  assert.equal(second.deduped, true);
  assert.equal(second.spoken, '执行了 open');
});

test('createDeduper:同一来源再说一遍会重新执行，执行中的另一来源会等待', async () => {
  let release;
  const calls = [];
  const runDeduped = createDeduper(async (intent) => {
    calls.push(intent.type);
    await new Promise((resolve) => { release = resolve; });
    return { ok: true, spoken: intent.type };
  }, { now: () => 1000 });
  const first = runDeduped({ type: 'volume_up' }, { source: 'renderer' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = runDeduped({ type: 'volume_up' }, { source: 'cloud' });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(calls.length, 1);
  assert.equal(a.ok, true);
  assert.equal(b.deduped, true);

  const again = createDeduper(async () => {
    calls.push('again');
    return { ok: true, spoken: 'again' };
  }, { now: () => 2000 });
  await again({ type: 'volume_up' }, { source: 'renderer' });
  await again({ type: 'volume_up' }, { source: 'renderer' });
  assert.equal(calls.filter((x) => x === 'again').length, 2);
});

test('createDeduper:不同签名互不影响,超时后重新执行', async () => {
  let clock = 1000;
  const calls = [];
  const runDeduped = createDeduper(async (intent) => {
    calls.push(intent.type);
    return { ok: true, spoken: intent.type };
  }, { now: () => clock });
  await runDeduped({ type: 'volume_up' }, { source: 'renderer' });
  await runDeduped({ type: 'volume_down' }, { source: 'renderer' });
  assert.equal(calls.length, 2);
  clock += 4001; // 超过 ttl
  await runDeduped({ type: 'volume_up' }, { source: 'cloud' });
  assert.equal(calls.length, 3);
});

test('createDeduper:target 大小写/空白归一后视为同一签名', async () => {
  const calls = [];
  const runDeduped = createDeduper(async (intent) => {
    calls.push(intent.target);
    return { ok: true, spoken: 'x' };
  }, { now: () => 0 });
  await runDeduped({ type: 'open', target: ' 微信 ' }, { source: 'renderer' });
  await runDeduped({ type: 'open', target: '微信' }, { source: 'cloud' });
  assert.equal(calls.length, 1);
});

// ---------- 意图类别(云端迟到 function_call 的类别级抑制依据) ----------
import { intentCategory } from '../src/main/task-runner.cjs';

test('intentCategory:音量/亮度/媒体前缀与 open 归类,其余为 null', () => {
  assert.equal(intentCategory('volume_set'), 'volume');
  assert.equal(intentCategory('volume_query'), 'volume');
  assert.equal(intentCategory('brightness_down'), 'brightness');
  assert.equal(intentCategory('media_next'), 'media');
  assert.equal(intentCategory('open'), 'open');
  assert.equal(intentCategory('screenshot'), null);
  assert.equal(intentCategory('trash'), null);
  assert.equal(intentCategory(''), null);
});

test('weatherZh:lang_zh 字段返回英文时忽略(防 TTS 逐字母拼)', () => {
  assert.equal(weatherZh('Partly cloudy', 'Partly Cloudy'), '多云');
  assert.equal(weatherZh('Light rain', 'Light rain'), '小雨');
  assert.equal(weatherZh('', 'Sunny'), '');
});
