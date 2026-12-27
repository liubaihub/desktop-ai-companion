import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookupWeather, runWeatherTask, weatherCodeZh } from '../src/main/task-runner.cjs';
import { hwndToKey, isOwnForegroundWindow, coversDisplay } from '../src/main/system-ctl.cjs';
import { shouldIgnoreMouse } from '../src/renderer/ui/click-through.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('天气:wttr 失败时改走 Open-Meteo', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('wttr.in')) return jsonResponse({}, 503);
    if (String(url).includes('geocoding-api.open-meteo.com')) {
      return jsonResponse({ results: [{ name: '北京', latitude: 39.9, longitude: 116.4 }] });
    }
    if (String(url).includes('api.open-meteo.com')) {
      return jsonResponse({
        current: { temperature_2m: 3, apparent_temperature: 1, relative_humidity_2m: 40, weather_code: 0 },
        daily: { temperature_2m_min: [-2], temperature_2m_max: [6] },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const spoken = await lookupWeather('北京', { fetchImpl });
  assert.match(spoken, /北京/);
  assert.match(spoken, /晴/);
  assert.match(spoken, /3度/);
  assert.equal(calls.some((u) => u.includes('wttr.in')), true);
  assert.equal(calls.some((u) => u.includes('open-meteo.com')), true);
});

test('天气:两个来源都失败时只说明,不打开百度', async () => {
  const opened = [];
  const result = await runWeatherTask('上海', {
    fetchImpl: async () => jsonResponse({}, 500),
    openExternal: async (url) => { opened.push(url); },
  });
  assert.equal(result.ok, false);
  assert.match(result.spoken, /天气服务暂时没响应/);
  assert.deepEqual(opened, []);
});

test('weatherCodeZh:Open-Meteo 天气代码转中文', () => {
  assert.equal(weatherCodeZh(0), '晴');
  assert.equal(weatherCodeZh(3), '阴');
  assert.equal(weatherCodeZh(61), '小雨');
  assert.equal(weatherCodeZh(95), '雷阵雨');
  assert.equal(weatherCodeZh(999), '');
});

test('关闭窗口:前台是自己时判定为桌面伴侣', () => {
  const own = Buffer.alloc(8);
  own.writeBigUInt64LE(0x1234n);
  assert.equal(hwndToKey(own), '4660');
  assert.equal(isOwnForegroundWindow('4660', [own]), true);
  assert.equal(isOwnForegroundWindow('9999', [own]), false);
});

test('全屏判定:窗口铺满显示器才算全屏', () => {
  const display = { x: 0, y: 0, width: 1920, height: 1080 };
  assert.equal(coversDisplay({ x: 0, y: 0, width: 1920, height: 1080 }, display), true);
  assert.equal(coversDisplay({ x: 100, y: 100, width: 800, height: 600 }, display), false);
});

test('点击穿透:面板打开时不穿透,透明区域穿透', () => {
  assert.equal(shouldIgnoreMouse({ panelOpen: true, onInteractive: false, onPet: false }), false);
  assert.equal(shouldIgnoreMouse({ panelOpen: false, onInteractive: true, onPet: false }), false);
  assert.equal(shouldIgnoreMouse({ panelOpen: false, onInteractive: false, onPet: true }), false);
  assert.equal(shouldIgnoreMouse({ panelOpen: false, onInteractive: false, onPet: false }), true);
});

test('启动时只显示悬浮球:窗口仍然显示,不再整窗隐藏', () => {
  const src = read('src/main/windows.cjs');
  assert.equal(src.includes('show: !config.ui?.startMinimized'), false);
  assert.match(src, /show:\s*true/);
});

test('设置页提示写到底部状态栏,不覆盖大脑页说明', () => {
  const src = read('src/renderer/ui/settings-panel.js');
  assert.match(src, /id="settings-status"/);
  assert.match(src, /querySelector\('#settings-status'\)/);
  assert.equal(src.includes("f.querySelector('.hint')"), false);
});

test('标题和通知统一为 AI 桌面伴侣', () => {
  const files = [
    'src/renderer/ui/orb.js',
    'src/renderer/index.html',
    'src/main/tray.cjs',
    'src/main/main.cjs',
    'src/main/windows.cjs',
  ];
  for (const file of files) {
    assert.equal(read(file).includes('AI 语音助手'), false, file);
    assert.equal(read(file).includes('AI 桌面伴侣'), true, file);
  }
});

test('天气失败路径不再打开百度搜索', () => {
  const src = read('src/main/task-runner.cjs');
  assert.equal(src.includes("encodeURIComponent((city || '') + '天气')"), false);
});

test('拔掉显示器后会把窗口夹回可见区域', () => {
  const src = read('src/main/main.cjs');
  assert.match(src, /display-removed/);
  assert.match(src, /display-metrics-changed/);
});
