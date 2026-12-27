'use strict';
/**
 * task-runner.cjs —— 本地任务执行器(语音指令的"手")
 *
 * 安全边界:
 * · 打开:仅在 桌面(用户+公共) 与 开始菜单程序目录 里搜索 .lnk/.url 匹配,
 *   或直接打开绝对路径/网址;绝不执行任意 shell 命令;
 * · 删除:一律 shell.trashItem 移入回收站(可恢复),绝不永久删除;
 *   只允许在 用户目录白名单(桌面/下载/文档/图片/视频/音乐)内匹配,
 *   拒绝整目录名(如"删除桌面")与系统关键字;
 * · 系统控制(音量/亮度/媒体键等)只调 Windows 公开 API,不改任何系统设置文件;
 * · 关闭窗口/锁屏等有影响的操作,要求措辞明确(见 intents.js 的正则约束);
 * · 所有结果以 {ok, spoken, detail} 返回给渲染层做字幕/播报。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
// Electron 仅在桌面运行时可用；纯逻辑测试/CI 无 Electron 二进制时容错加载。
let app, shell, desktopCapturer, screen;
try { ({ app, shell, desktopCapturer, screen } = require('electron')); } catch { app = shell = desktopCapturer = screen = undefined; }
const sysctl = require('./system-ctl.cjs');
const { createScanCache } = require('./scan-cache.cjs');
const { pruneDir } = require('./retention.cjs');
const { createTrashConfirm } = require('./trash-confirm.cjs');
const { isUncPath } = require('./security.cjs');

const trashConfirm = createTrashConfirm();

const SKIP_DIR = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git']);
const SYSTEM_KEYWORDS = ['windows', 'system32', 'program files', 'programdata', 'pagefile'];

// 扫描结果 TTL 缓存:打开(桌面/开始菜单)复用较久;删除对文件增删更敏感,用短 TTL + access 复检。
const scanCache = createScanCache({ ttlMs: 30_000 });
const OPEN_SCAN_TTL = 30_000;
const TRASH_SCAN_TTL = 8_000;

const normalize = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[\s.。,，!！?？'’"“”·、]/g, '');

function userDirs() {
  const out = [];
  for (const key of ['desktop', 'downloads', 'documents', 'pictures', 'videos', 'music']) {
    try {
      const p = app.getPath(key);
      if (p && !out.includes(p)) out.push(p);
    } catch {}
  }
  return out;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 递归收集目录条目(限深/限量,跳过隐藏与系统目录) */
async function walk(dir, { deep = false, maxDepth = 4, maxEntries = 4000 } = {}) {
  const out = [];
  const queue = [[dir, 0]];
  while (queue.length && out.length < maxEntries) {
    const [cur, depth] = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (out.length >= maxEntries) break;
      if (e.name.startsWith('$') || SKIP_DIR.has(e.name.toLowerCase())) continue;
      const full = path.join(cur, e.name);
      out.push({ name: e.name, path: full, isDir: e.isDirectory() });
      if (deep && e.isDirectory() && depth + 1 < maxDepth) queue.push([full, depth + 1]);
    }
  }
  return out;
}

/** 匹配打分:名称包含目标 > 目标包含名称;分差越小越优 */
function bestMatch(entries, norm) {
  let best = null;
  let bestScore = 0;
  for (const e of entries) {
    const n = normalize(path.basename(e.name, path.extname(e.name)));
    if (!n) continue;
    let score = 0;
    if (n === norm) score = 1000;
    else if (n.includes(norm)) score = 800 - (n.length - norm.length) * 2;
    else if (norm.includes(n) && n.length >= 2) score = 500 - (norm.length - n.length) * 2;
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }
  return best ? { ...best, score: bestScore } : null;
}

/** 快捷方式搜索根:桌面(用户+公共)+ 开始菜单程序 */
function shortcutRoots() {
  const roots = [];
  try {
    roots.push({ dir: app.getPath('desktop'), deep: false });
  } catch {}
  roots.push({ dir: 'C:\\Users\\Public\\Desktop', deep: false });
  try {
    roots.push({ dir: path.join(app.getPath('appData'), 'Microsoft\\Windows\\Start Menu\\Programs'), deep: true });
  } catch {}
  roots.push({
    dir: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs',
    deep: true,
  });
  return roots;
}

const URL_RE = /^(https?:\/\/|www\.)|(^|[\s@])([a-z0-9-]+\.)+(com|cn|net|org|io|ai|dev|vip|top|me|cc)(\/|$)/i;

// ---------- 快捷指令直达表(「打开X」先于快捷方式扫描兜底命中) ----------
// 常用网站:口语名(经 normalize 小写去标点) -> 网址
const SITE_MAP = {
  b站: 'https://www.bilibili.com',
  bilibili: 'https://www.bilibili.com',
  哔哩哔哩: 'https://www.bilibili.com',
  哔站: 'https://www.bilibili.com',
  知乎: 'https://www.zhihu.com',
  淘宝: 'https://www.taobao.com',
  京东: 'https://www.jd.com',
  微博: 'https://weibo.com',
  抖音: 'https://www.douyin.com',
  百度: 'https://www.baidu.com',
  github: 'https://github.com',
  网易云: 'https://music.163.com',
  网易云音乐: 'https://music.163.com',
  qq音乐: 'https://y.qq.com',
  qq邮箱: 'https://mail.qq.com',
  网易邮箱: 'https://mail.163.com',
  豆瓣: 'https://www.douban.com',
  喜马拉雅: 'https://www.ximalaya.com',
  小红书: 'https://www.xiaohongshu.com',
};

// 系统应用别名:开始菜单扫描未命中时的兜底(只含系统自带,绝不指向用户目录可执行文件)
const APP_ALIAS = {
  计算器: 'C:\\Windows\\System32\\calc.exe',
  记事本: 'C:\\Windows\\System32\\notepad.exe',
  画图: 'C:\\Windows\\System32\\mspaint.exe',
  画图板: 'C:\\Windows\\System32\\mspaint.exe',
  任务管理器: 'C:\\Windows\\System32\\taskmgr.exe',
  命令提示符: 'C:\\Windows\\System32\\cmd.exe',
  控制面板: 'C:\\Windows\\System32\\control.exe',
  资源管理器: 'C:\\Windows\\explorer.exe',
  文件资源管理器: 'C:\\Windows\\explorer.exe',
  此电脑: 'C:\\Windows\\explorer.exe',
  我的电脑: 'C:\\Windows\\explorer.exe',
  设置: 'ms-settings:',
  系统设置: 'ms-settings:',
  回收站: 'shell:RecycleBinFolder',
};

/** 用户目录中文名映射(「打开下载文件夹」),供 resolveOpenTarget 查表 */
function folderMap() {
  const m = {};
  const pairs = [
    ['下载', 'downloads'],
    ['文档', 'documents'],
    ['图片', 'pictures'],
    ['视频', 'videos'],
    ['音乐', 'music'],
    ['桌面', 'desktop'],
  ];
  for (const [zh, key] of pairs) {
    try {
      const p = app.getPath(key);
      if (p) {
        m[zh] = p;
        m[`${zh}文件夹`] = p;
      }
    } catch {}
  }
  return m;
}

/**
 * 按名称在「开始菜单全量应用」(Get-StartApps,UWP+传统)里模糊匹配并打开。
 * 返回 { name, appid } 或 null(未命中/打开失败)。供 open 兜底层使用。
 */
async function openViaStartApps(name) {
  const apps = await sysctl.startAppsList();
  if (!apps.length) return null;
  const hit = bestMatch(apps, normalize(name));
  if (!hit || hit.score < 300) return null;
  const r = await sysctl.openStartApp(hit.appid);
  return r?.ok ? { name: hit.name, appid: hit.appid } : null;
}

/** 意图类别(音量/亮度/媒体/打开):供主进程做"云端迟到 function_call"的类别级抑制 */
function intentCategory(type) {
  const t = String(type || '');
  if (t.startsWith('volume')) return 'volume';
  if (t.startsWith('brightness')) return 'brightness';
  if (t.startsWith('media')) return 'media';
  if (t === 'open') return 'open';
  return null;
}

/**
 * 解析「打开 X」的直达目标(纯函数,便于单测)。
 * 返回 { kind:'url'|'protocol'|'exe'|'dir', value } 或 null(走原有快捷方式扫描流程)。
 */
function resolveOpenTarget(target, { folders = {} } = {}) {
  const key = normalize(target);
  if (!key) return null;
  if (SITE_MAP[key]) return { kind: 'url', value: SITE_MAP[key] };
  const folder = folders[key];
  if (folder) return { kind: 'dir', value: folder };
  const alias = APP_ALIAS[key];
  if (!alias) return null;
  return /^(https?:|ms-settings:|shell:)/.test(alias)
    ? { kind: 'protocol', value: alias }
    : { kind: 'exe', value: alias };
}

// ---------- 系统控制类任务的口语化包装 ----------

// wttr.in 的 weatherDesc 只有英文,且部分查询(lang_zh 缺失)拿不到中文。
// 英文一旦进入 TTS,基座 VITS(中文模型)会逐字母"拼读",非常难听 —— 这里统一转中文,
// 认不出来的描述干脆不报,绝不放英文过去。
const WEATHER_ZH = {
  sunny: '晴', clear: '晴', 'partly cloudy': '多云', cloudy: '多云', overcast: '阴',
  mist: '薄雾', fog: '雾', 'freezing fog': '冻雾', haze: '霾',
  'light rain': '小雨', 'light rain shower': '小阵雨', 'moderate rain': '中雨',
  'heavy rain': '大雨', 'moderate rain at times': '有时中雨', rain: '雨',
  'patchy rain nearby': '局部有雨', 'patchy rain possible': '可能有雨',
  'light drizzle': '毛毛雨', drizzle: '毛毛雨', 'heavy drizzle': '浓毛毛雨',
  'light snow': '小雪', snow: '雪', 'heavy snow': '大雪', sleet: '雨夹雪',
  'light sleet': '小冰雨', 'moderate or heavy sleet': '中度或大雨夹雪',
  thunderstorm: '雷阵雨', 'thundery outbreaks in nearby': '附近有雷雨',
  blizzard: '暴雪', 'blowing snow': '吹雪', 'ice pellets': '冰粒',
  'light freezing rain': '小冻雨', 'freezing rain': '冻雨',
};

/** 天气描述统一成中文;拿不到中文就按英文关键词兜底;都认不出返回 ''(不报描述)。 */
function weatherZh(descEn, descZh) {
  const zhRaw = String(descZh || '').trim();
  // lang_zh 字段偶尔返回英文原文 —— 念出来会被 TTS 逐字母拼,含字母的一律当没拿到
  const zh = /[A-Za-z]/.test(zhRaw) ? '' : zhRaw;
  if (zh) return zh;
  const key = String(descEn || '').trim().toLowerCase();
  if (!key) return '';
  if (WEATHER_ZH[key]) return WEATHER_ZH[key];
  if (key.includes('thunder')) return '雷阵雨';
  if (key.includes('blizzard') || key.includes('snow')) return '雪';
  if (key.includes('sleet')) return '雨夹雪';
  if (key.includes('freezing') && key.includes('rain')) return '冻雨';
  if (key.includes('drizzle')) return '毛毛雨';
  if (key.includes('heavy') && key.includes('rain')) return '大雨';
  if (key.includes('rain')) return '雨';
  if (key.includes('fog') || key.includes('mist')) return '雾';
  if (key.includes('haze')) return '霾';
  if (key.includes('cloud') || key.includes('overcast')) return '多云';
  if (key.includes('sunny') || key.includes('clear')) return '晴';
  return '';
}

async function doWeatherWttr(city, fetchImpl = fetch) {
  const where = city || '';
  const url = `https://wttr.in/${encodeURIComponent(where)}?format=j1&lang=zh`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(9000) });
  if (!res.ok) throw new Error(`wttr.in ${res.status}`);
  const data = await res.json();
  const cur = data?.current_condition?.[0];
  if (!cur) throw new Error('天气数据为空');
  const desc = weatherZh(cur.weatherDesc?.[0]?.value, cur.lang_zh?.[0]?.value);
  const today = data?.weather?.[0] || {};
  const place = city ? `${city}` : '本地';
  const head = desc ? `今天${place}${desc}` : `今天${place}的天气`;
  return `${head},气温${cur.temp_C}度,体感${cur.FeelsLikeC}度,今天${today.mintempC}到${today.maxtempC}度,湿度百分之${cur.humidity}。`;
}

/** Open-Meteo WMO 天气代码转中文;认不出返回空串,避免 TTS 念数字。 */
function weatherCodeZh(code) {
  const n = Number(code);
  if (!Number.isFinite(n)) return '';
  if (n === 0) return '晴';
  if (n === 1) return '大部晴朗';
  if (n === 2) return '多云';
  if (n === 3) return '阴';
  if (n === 45 || n === 48) return '雾';
  if (n >= 51 && n <= 57) return '毛毛雨';
  if (n === 61 || n === 66 || n === 80) return '小雨';
  if (n === 63 || n === 81) return '中雨';
  if (n === 65 || n === 67 || n === 82) return '大雨';
  if (n >= 71 && n <= 77) return '雪';
  if (n === 85 || n === 86) return '阵雪';
  if (n >= 95 && n <= 99) return '雷阵雨';
  return '';
}

async function doWeatherOpenMeteo(city, fetchImpl = fetch) {
  const name = String(city || '').trim();
  if (!name) throw new Error('没有城市,无法用备用天气源');
  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=zh`;
  const geoRes = await fetchImpl(geoUrl, { signal: AbortSignal.timeout(8000) });
  if (!geoRes.ok) throw new Error(`open-meteo geocode ${geoRes.status}`);
  const geo = await geoRes.json();
  const hit = geo?.results?.[0];
  if (!hit || !Number.isFinite(Number(hit.latitude)) || !Number.isFinite(Number(hit.longitude))) {
    throw new Error('备用天气源找不到这个城市');
  }
  const fcUrl = `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`;
  const fcRes = await fetchImpl(fcUrl, { signal: AbortSignal.timeout(12000) });
  if (!fcRes.ok) throw new Error(`open-meteo forecast ${fcRes.status}`);
  const data = await fcRes.json();
  const cur = data?.current;
  if (!cur) throw new Error('备用天气数据为空');
  const desc = weatherCodeZh(cur.weather_code);
  const place = name;
  const head = desc ? `今天${place}${desc}` : `今天${place}的天气`;
  const min = data?.daily?.temperature_2m_min?.[0];
  const max = data?.daily?.temperature_2m_max?.[0];
  return `${head},气温${Math.round(cur.temperature_2m)}度,体感${Math.round(cur.apparent_temperature)}度,今天${Math.round(min)}到${Math.round(max)}度,湿度百分之${Math.round(cur.relative_humidity_2m)}。`;
}

/** 本机实测 wttr 更快,作主源;失败再走 Open-Meteo。 */
async function lookupWeather(city, { fetchImpl = fetch } = {}) {
  const errors = [];
  try {
    return await doWeatherWttr(city, fetchImpl);
  } catch (err) {
    errors.push(err.message || String(err));
  }
  try {
    return await doWeatherOpenMeteo(city, fetchImpl);
  } catch (err) {
    errors.push(err.message || String(err));
  }
  throw new Error(errors.join('; '));
}

async function runWeatherTask(city, { fetchImpl = fetch } = {}) {
  try {
    const spoken = await lookupWeather(city, { fetchImpl });
    return { ok: true, spoken };
  } catch (err) {
    return { ok: false, spoken: '天气服务暂时没响应,稍后再试试。', detail: err.message };
  }
}

async function doScreenshot() {
  const primary = screen.getPrimaryDisplay();
  const { width, height } = primary.size;
  const sf = primary.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(width * sf), height: Math.round(height * sf) },
  });
  const src =
    sources.find((s) => s.display_id && String(s.display_id) === String(primary.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('没有可用的屏幕源');
  const dir = path.join(app.getPath('pictures'), '悬浮球截图');
  await fsp.mkdir(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `截图-${stamp}.png`);
  await fsp.writeFile(file, src.thumbnail.toPNG());
  // 截图留存:最多 100 张 / 14 天(单张 2~5MB,避免无限堆积);新写入的这张 mtime 最新,必被保留
  pruneDir(dir, { maxAgeMs: 14 * 24 * 3600 * 1000, maxCount: 100, filter: (n) => /\.png$/i.test(n) }).catch(() => {});
  return file;
}

function timeSpoken() {
  const d = new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  const h = d.getHours();
  const ampm = h < 6 ? '凌晨' : h < 12 ? '上午' : h < 13 ? '中午' : h < 18 ? '下午' : '晚上';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `现在是${ampm}${h12}点${d.getMinutes()}分,星期${week},${d.getMonth() + 1}月${d.getDate()}日。`;
}

/** 解析并执行任务。ctx: { weatherCity, reminders } 由主进程注入 */
async function runTask({ type, target, value, note, delayMinutes, at, repeat, all, token } = {}, ctx = {}) {
  target = String(target || '').trim();

  if (!type) return { ok: false, spoken: '没听清要操作什么。' };

  // ---- 打开 ----
  if (type === 'open') {
    if (!target) return { ok: false, spoken: '没听清要打开什么。' };
    // 网址
    if (URL_RE.test(target)) {
      const url = /^https?:\/\//i.test(target) ? target : `https://${target}`;
      try {
        await shell.openExternal(url);
        return { ok: true, spoken: `好的,已打开网页。`, detail: url };
      } catch (err) {
        return { ok: false, spoken: '网页打开失败了。', detail: err.message };
      }
    }
    // 快捷方式匹配(TTL 缓存:同一根目录 30s 内复用,连续"打开微信"直接内存命中)
    for (const { dir, deep } of shortcutRoots()) {
      if (!(await exists(dir))) continue;
      const entries = await scanCache.get(
        `open:${dir}`,
        () => walk(dir, { deep, maxDepth: deep ? 5 : 1 }),
        { ttl: OPEN_SCAN_TTL },
      );
      const files = entries.filter((e) => /\.(lnk|url)$/i.test(e.name));
      const hit = bestMatch(files, normalize(target));
      if (hit && hit.score >= 300) {
        const r = await shell.openPath(hit.path);
        if (!r) {
          return {
            ok: true,
            spoken: `好的,已经帮你打开${path.basename(hit.name, path.extname(hit.name))}啦。`,
            detail: hit.path,
          };
        }
      }
    }
    // 绝对路径兜底(挡掉系统目录,避免误开系统程序;白名单行为与删除一致)
    if (isUncPath(target)) {
      return { ok: false, spoken: '网络路径我就不打开了,换一个本机文件吧。' };
    }
    if (/[\\/]/.test(target) && (await exists(target))) {
      const low = target.toLowerCase().replace(/\s/g, '');
      if (SYSTEM_KEYWORDS.some((k) => low.includes(k.replace(/\s/g, '')))) {
        return { ok: false, spoken: '系统目录我就不碰了,换个别的吧。' };
      }
      const r = await shell.openPath(target);
      if (!r) return { ok: true, spoken: '好的,已打开。', detail: target };
    }
    // 快捷指令直达表兜底:常用网站 / 系统应用别名 / 用户文件夹
    const resolved = resolveOpenTarget(target, { folders: folderMap() });
    if (resolved) {
      try {
        if (resolved.kind === 'url' || resolved.kind === 'protocol') await shell.openExternal(resolved.value);
        else await shell.openPath(resolved.value);
        return { ok: true, spoken: `好的,已经打开${target}了。`, detail: resolved.value };
      } catch (err) {
        return { ok: false, spoken: '打开失败了。', detail: err.message };
      }
    }

    // ---- 万能兜底层:全量应用直配(不依赖 LLM) → LLM 三分类 → 百度搜索,只走一遍、绝不递归 ----
    // 先拿原始词直接匹配开始菜单全量应用:智谱限流/离线时,本机应用照开不误
    const directApp = await openViaStartApps(target);
    if (directApp) return { ok: true, spoken: `好的,已经打开${directApp.name}了。`, detail: directApp.appid };

    let llmHit = null;
    if (typeof ctx.resolveOpenLLM === 'function') {
      try {
        llmHit = await ctx.resolveOpenLLM(target);
      } catch {}
    }
    if (llmHit?.kind === 'url') {
      const url = /^https?:\/\//i.test(llmHit.value) ? llmHit.value : `https://${llmHit.value}`;
      try {
        await shell.openExternal(url);
        return { ok: true, spoken: `好的,打开「${target.slice(0, 16)}」了。`, detail: url };
      } catch {}
    }
    if (llmHit?.kind === 'app') {
      // LLM 给的正式名称再匹配一轮全量应用,未果回落 lnk 扫描(缓存已热,代价小)
      const appHit = await openViaStartApps(llmHit.name);
      if (appHit) return { ok: true, spoken: `好的,已经打开${appHit.name}了。`, detail: appHit.appid };
      for (const { dir, deep } of shortcutRoots()) {
        if (!(await exists(dir))) continue;
        const entries = await scanCache.get(
          `open:${dir}`,
          () => walk(dir, { deep, maxDepth: deep ? 5 : 1 }),
          { ttl: OPEN_SCAN_TTL },
        );
        const files = entries.filter((e) => /\.(lnk|url)$/i.test(e.name));
        const hit2 = bestMatch(files, normalize(llmHit.name));
        if (hit2 && hit2.score >= 300) {
          const r = await shell.openPath(hit2.path);
          if (!r) {
            return { ok: true, spoken: `好的,已经打开${path.basename(hit2.name, path.extname(hit2.name))}了。`, detail: hit2.path };
          }
        }
      }
    }
    // 最终兜底:任何没接住的情况都转百度搜索,绝不空手而归
    try {
      await shell.openExternal(`https://www.baidu.com/s?wd=${encodeURIComponent(target)}`);
      return {
        ok: true,
        spoken: `没找到叫「${target.slice(0, 12)}」的,先帮你搜了一下。`,
        detail: target,
      };
    } catch {
      return {
        ok: false,
        spoken: `我在桌面和开始菜单没找到「${target.slice(0, 12)}」,试试说完整名字?`,
      };
    }
  }

  // ---- 删除(移入回收站) ----
  if (type === 'trash') {
    const norm = normalize(target);
    if (!norm || SYSTEM_KEYWORDS.some((k) => norm.includes(k.replace(/\s/g, '')))) {
      return { ok: false, spoken: '这个可不能删哦,换个别的东西吧。' };
    }
    if (['桌面', 'desktop', '下载', 'downloads', '文档', 'documents', '此电脑'].includes(norm)) {
      return { ok: false, spoken: '整个目录我可不敢删,告诉我具体文件名吧。' };
    }
    const roots = userDirs();
    // 只缓存 walk 结果(短 TTL);命中后仍要 access 复检,避免缓存陈旧导致删错/删空
    const scanAll = async () => {
      const entries = [];
      for (const root of roots) {
        entries.push(
          ...(await scanCache.get(
            `trash:${root}`,
            () => walk(root, { deep: true, maxDepth: 5 }),
            { ttl: TRASH_SCAN_TTL },
          )),
        );
      }
      // 设计规范:绝不删除整个目录;这里即使模糊匹配也只能命中文件/快捷方式
      return entries.filter((e) => !e.isDir);
    };
    let files = await scanAll();
    let hit = bestMatch(files, norm);
    // 命中的文件若已不在(缓存过期/用户刚移走),失效缓存重扫一次再判定
    if (hit && hit.score >= 400 && !(await exists(hit.path))) {
      scanCache.invalidate();
      files = await scanAll();
      hit = bestMatch(files, norm);
    }
    if (!hit || hit.score < 400) {
      return { ok: false, spoken: `没找到「${target.slice(0, 12)}」相关的文件。` };
    }
    if (isUncPath(hit.path)) {
      return { ok: false, spoken: '网络路径上的文件我就不删了。' };
    }
    const folder = path.basename(path.dirname(hit.path)) || '那个文件夹';
    const token = trashConfirm.issue({ path: hit.path, name: hit.name, folder });
    return {
      ok: false,
      needConfirm: true,
      token,
      spoken: `要把「${hit.name}」（在${folder}）移进回收站吗？说「确认」我就移，说「取消」或不理我就当没这回事。`,
    };
  }

  if (type === 'trash_confirm') {
    const hit = trashConfirm.take(token);
    if (!hit) return { ok: false, spoken: '这次删除已经过期了,要删的话请再说一次文件名。' };
    if (isUncPath(hit.path)) return { ok: false, spoken: '网络路径上的文件我就不删了。' };
    try {
      await shell.trashItem(hit.path);
      scanCache.invalidate();
      return {
        ok: true,
        spoken: `已把「${hit.name}」移进回收站了,反悔的话可以去恢复。`,
      };
    } catch (err) {
      return { ok: false, spoken: '删除失败了,它可能正被占用。', detail: err.message };
    }
  }

  // ---- 电源:关机 / 重启 / 取消(均带延迟排程,可撤销) ----
  // 二次确认与确认窗口由渲染层状态机负责;走到这里说明用户已明确确认。
  if (type === 'power_shutdown' || type === 'power_restart') {
    const delaySec = Math.max(0, Math.min(300, Number(value) || 30));
    const fn = type === 'power_shutdown' ? sysctl.powerShutdown : sysctl.powerRestart;
    const verb = type === 'power_shutdown' ? '关机' : '重启';
    const r = await fn(delaySec);
    if (!r.ok) {
      return { ok: false, spoken: `${verb}没能安排上,${String(r.error || '').slice(0, 40)}`, detail: r.error };
    }
    return delaySec > 0
      ? { ok: true, spoken: `好的,${delaySec} 秒后${verb},反悔就说「取消${verb}」。`, detail: `${verb} in ${delaySec}s` }
      : { ok: true, spoken: `好的,马上${verb}。`, detail: `${verb} now` };
  }
  if (type === 'power_cancel') {
    const r = await sysctl.powerCancel();
    if (r.ok) return { ok: true, spoken: '好的,已取消关机或重启。', detail: 'shutdown /a' };
    // 没有待执行计划时 /a 会失败,语义上等于"本来就没安排"
    return { ok: true, spoken: '现在没有待执行的关机或重启。', detail: r.error };
  }

  // ---- 音量(虚拟键方案:up/down 相对调节,set 为绝对值) ----
  if (type === 'volume_up') {
    const r = await sysctl.volumeUp();
    return r.ok ? { ok: true, spoken: '好的,音量调大一点了。', detail: 'volume +10%' } : { ok: false, spoken: '音量调节失败了。', detail: r.error };
  }
  if (type === 'volume_down') {
    const r = await sysctl.volumeDown();
    return r.ok ? { ok: true, spoken: '好的,音量调小一点了。', detail: 'volume -10%' } : { ok: false, spoken: '音量调节失败了。', detail: r.error };
  }
  if (type === 'volume_mute') {
    const r = await sysctl.volumeMuteToggle();
    return r.ok
      ? { ok: true, spoken: '好的,静音状态切换了。' }
      : { ok: false, spoken: '静音操作失败了。', detail: r.error };
  }
  if (type === 'volume_unmute') {
    const r = await sysctl.volumeUnmute();
    return r.ok ? { ok: true, spoken: '好的,声音恢复啦。' } : { ok: false, spoken: '恢复声音失败了。', detail: r.error };
  }
  if (type === 'volume_set') {
    const r = await sysctl.volumeSet(value);
    // 播报用 Core Audio 回读的实际值:说多少就是多少,不和系统实际状态脱节
    return r.ok ? { ok: true, spoken: `好的,音量调到 ${r.value}% 了。`, detail: `volume=${r.value}%` } : { ok: false, spoken: '音量调节失败了。', detail: r.error };
  }
  if (type === 'volume_query') {
    const r = await sysctl.volumeGet();
    return r.ok
      ? { ok: true, spoken: `现在的音量是百分之${r.value}。`, detail: `volume=${r.value}%` }
      : { ok: false, spoken: '音量查询失败了。', detail: r.error };
  }

  // ---- 亮度 ----
  if (type === 'brightness_up') {
    const r = await sysctl.brightnessUp();
    return r.ok ? { ok: true, spoken: `好的,亮度调到 ${r.value}% 了。`, detail: `brightness=${r.value}%` } : { ok: false, spoken: '这台设备好像不支持亮度调节。', detail: r.error };
  }
  if (type === 'brightness_down') {
    const r = await sysctl.brightnessDown();
    return r.ok ? { ok: true, spoken: `好的,亮度调到 ${r.value}% 了。`, detail: `brightness=${r.value}%` } : { ok: false, spoken: '这台设备好像不支持亮度调节。', detail: r.error };
  }
  if (type === 'brightness_set') {
    const r = await sysctl.brightnessSet(value);
    return r.ok ? { ok: true, spoken: `好的,亮度调到 ${value}% 了。`, detail: `brightness=${value}%` } : { ok: false, spoken: '这台设备好像不支持亮度调节。', detail: r.error };
  }
  if (type === 'brightness_query') {
    const r = await sysctl.brightnessGet();
    return r.ok
      ? { ok: true, spoken: `现在的亮度是百分之${r.value}。`, detail: `brightness=${r.value}%` }
      : { ok: false, spoken: '这台设备好像不支持亮度调节。', detail: r.error };
  }

  // ---- 截屏 / 锁屏 ----
  if (type === 'screenshot') {
    try {
      const file = await doScreenshot();
      return { ok: true, spoken: `截好了,已保存到「图片」文件夹。`, detail: file };
    } catch (err) {
      return { ok: false, spoken: '截屏失败了。', detail: err.message };
    }
  }
  if (type === 'lock') {
    const r = await sysctl.lockScreen();
    return r.ok ? { ok: true, spoken: '好的,回头见~' } : { ok: false, spoken: '锁屏失败了。', detail: r.error };
  }

  // ---- 窗口管理 ----
  if (type === 'minimize_all') {
    const r = await sysctl.minimizeAll();
    return r.ok ? { ok: true, spoken: '好的,桌面清出来啦。' } : { ok: false, spoken: '没办成,你再试试手动最小化?', detail: r.error };
  }
  if (type === 'close_window') {
    const r = await sysctl.closeForegroundWindow();
    if (r.error === 'SELF') return { ok: false, spoken: '当前窗口是桌面伴侣自己,我不会关掉它。' };
    return r.ok ? { ok: true, spoken: '好的,已关闭当前窗口。' } : { ok: false, spoken: '关闭窗口没成功。', detail: r.error };
  }
  if (type === 'switch_window') {
    const r = await sysctl.switchWindow();
    return r.ok ? { ok: true, spoken: '已切换窗口。' } : { ok: false, spoken: '切换没成功。', detail: r.error };
  }

  // ---- 媒体 ----
  if (type === 'media_playpause') {
    const r = await sysctl.mediaPlayPause();
    return r.ok ? { ok: true, spoken: '好的。' } : { ok: false, spoken: '媒体控制没成功。', detail: r.error };
  }
  if (type === 'media_next') {
    const r = await sysctl.mediaNext();
    return r.ok ? { ok: true, spoken: '切到下一首啦。' } : { ok: false, spoken: '切歌没成功。', detail: r.error };
  }
  if (type === 'media_prev') {
    const r = await sysctl.mediaPrev();
    return r.ok ? { ok: true, spoken: '回到上一首了。' } : { ok: false, spoken: '切歌没成功。', detail: r.error };
  }

  // ---- 联网查询 ----
  if (type === 'search_web') {
    if (!target) return { ok: false, spoken: '要搜什么呀,告诉我关键词。' };
    try {
      await shell.openExternal(`https://www.baidu.com/s?wd=${encodeURIComponent(target)}`);
      return { ok: true, spoken: `好的,已为你搜索「${target.slice(0, 16)}」。`, detail: target };
    } catch (err) {
      return { ok: false, spoken: '搜索打开失败了。', detail: err.message };
    }
  }
  if (type === 'time') {
    return { ok: true, spoken: timeSpoken() };
  }
  if (type === 'weather') {
    const city = target || ctx.weatherCity || '';
    return runWeatherTask(city);
  }

  // ---- 定时提醒 / 待办 ----
  if (type === 'reminder') {
    const R = ctx.reminders;
    if (!R) return { ok: false, spoken: '提醒功能暂不可用。' };
    const r = R.add({
      note,
      ...(typeof delayMinutes === 'number' ? { minutes: delayMinutes } : {}),
      ...(at ? { at } : {}),
      ...(repeat ? { repeat } : {}),
    });
    return r.ok ? { ok: true, spoken: r.spoken } : { ok: false, spoken: r.spoken || '提醒设置失败。' };
  }
  if (type === 'reminder_cancel') {
    const R = ctx.reminders;
    if (!R?.cancel) return { ok: false, spoken: '提醒功能暂不可用。' };
    return R.cancel({ all: all === true });
  }
  if (type === 'reminder_list') {
    const R = ctx.reminders;
    const items = R ? R.list() : [];
    if (!items.length) return { ok: true, spoken: '目前没有待办提醒。' };
    return {
      ok: true,
      spoken: `接下来有:${items.map((i) => `${i.whenSpoken}「${i.note}」`).join(';')}`,
    };
  }

  // ---- 速记(写入长期记忆;LLM 兜底 remember_note 也走这里) ----
  if (type === 'note') {
    const ok = typeof ctx.addFact === 'function' ? ctx.addFact(target || note) : false;
    return ok
      ? { ok: true, spoken: `好的,我记住了:${String(target || note).slice(0, 40)}` }
      : { ok: false, spoken: '这条没记住,内容可能为空或重复。' };
  }

  return { ok: false, spoken: '这个任务我还不太会做。' };
}

/**
 * 双路去重执行器:同一意图签名在 ttl 内只真执行一次,第二次直接复用首次结果。
 * 背景:云端模式同一句话可能同时走「本地正则秒执行」与「云端 function_call」两条路
 * (转写先到、工具调用晚 ~1s),不去重会开两个微信/音量加两次。
 */
function createDeduper(runFn, { ttlMs = 4000, maxEntries = 64, now = () => Date.now() } = {}) {
  const recent = new Map(); // 签名 -> { at, res }
  return async function runDeduped(intent, ctx) {
    const t = now();
    const sig = [
      String(intent?.type || ''),
      String(intent?.target || '').trim().toLowerCase(),
      String(intent?.value ?? ''),
      String(intent?.note || ''),
      intent?.at ? JSON.stringify(intent.at) : '',
      String(intent?.delayMinutes ?? ''),
    ].join('|');
    const source = String(ctx?.source || 'local');
    const hit = recent.get(sig);
    if (hit && t - hit.at < ttlMs && hit.source !== source) {
      const res = hit.promise ? await hit.promise : hit.res;
      return { ...res, deduped: true };
    }
    const promise = Promise.resolve().then(() => runFn(intent || {}, ctx || {}));
    recent.set(sig, { at: t, source, promise });
    const res = await promise;
    recent.set(sig, { at: now(), source, res });
    if (recent.size > maxEntries) {
      for (const [k, v] of recent) {
        if (t - v.at >= ttlMs) recent.delete(k);
      }
      if (recent.size > maxEntries) {
        recent.delete(recent.keys().next().value); // 兜底:极端高频时丢最旧
      }
    }
    return res;
  };
}

// 纯函数一并导出,便于单测(不依赖 Electron 运行时)
module.exports = {
  runTask,
  createDeduper,
  intentCategory,
  resolveOpenTarget,
  folderMap,
  SITE_MAP,
  APP_ALIAS,
  normalize,
  bestMatch,
  walk,
  shortcutRoots,
  userDirs,
  SYSTEM_KEYWORDS,
  weatherZh,
  weatherCodeZh,
  lookupWeather,
  runWeatherTask,
  isUncPath,
};
