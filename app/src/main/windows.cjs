'use strict';
/**
 * 悬浮球主窗、字幕窗、全屏隐藏和显示器拔出后的位置回收。
 * 从 main.cjs 原样搬出,窗口状态由本模块持有。
 */
const path = require('node:path');
const { app, BrowserWindow, screen, shell } = require('electron');
const { isAllowedAppUrl } = require('./security.cjs');
const sysctl = require('./system-ctl.cjs');

const ORB_SIZE = { width: 84, height: 84 };
const SUBTITLE_SIZE = { width: 400, height: 110 };

let deps = {
  getConfig: () => ({}),
  getLogger: () => null,
  getTray: () => null,
  IS_DEV: false,
  APP_SCHEME: 'app',
};

let win = null;
let subWin = null;
let hiddenByUser = false;
let hiddenByFullscreen = false;
let fullscreenTimer = null;
let lastSubHtml = '';
function initWindows(next) { deps = { ...deps, ...next }; }
function getWin() { return win; }
function getSubWin() { return subWin; }
function getLastSubHtml() { return lastSubHtml; }
function setLastSubHtml(html) { lastSubHtml = String(html || ''); }
function stopFullscreenWatch() { clearInterval(fullscreenTimer); fullscreenTimer = null; }

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// ---------- 窗口位置工具:夹取到"最近显示器"工作区内(支持多屏拖动) ----------
function clampToBounds({ x, y, width, height, display } = {}) {
  const disp =
    display || screen.getDisplayNearestPoint({ x: Math.round(x || 0), y: Math.round(y || 0) });
  const { workArea } = disp;
  const w = Math.min(width, workArea.width);
  const h = Math.min(height, workArea.height);
  return {
    x: Math.min(Math.max(workArea.x, x), workArea.x + workArea.width - w),
    y: Math.min(Math.max(workArea.y, y), workArea.y + workArea.height - h),
    width: w,
    height: h,
  };
}

// ---------- 窗口 ----------
function createWindow() {
  const orbPos = deps.getConfig().ui?.orbPos;
  const { workArea } = screenSafe();
  const w = ORB_SIZE.width;
  const h = ORB_SIZE.height;
  const fallback = {
    x: workArea.x + workArea.width - w - (deps.getConfig().ui?.marginRight ?? 24),
    y: workArea.y + workArea.height - h - (deps.getConfig().ui?.marginBottom ?? 20),
  };
  const pos = orbPos ? clampToBounds({ ...orbPos, width: w, height: h }) : fallback;
  const wantTop = deps.getConfig().ui?.alwaysOnTop !== false; // 悬浮球默认置顶

  win = new BrowserWindow({
    width: w,
    height: h,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    alwaysOnTop: wantTop,
    skipTaskbar: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    show: true,
    backgroundColor: '#00000000',
    icon: app.isPackaged ? path.join(process.resourcesPath, 'icon.ico')
      : path.join(__dirname, '..', '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 只用 contextBridge/ipcRenderer,沙箱内可用 —— 开启以缩小攻击面
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (wantTop) win.setAlwaysOnTop(true, 'screen-saver');
  lockWindowContents(win.webContents);
  win.on('show', () => {
    hiddenByUser = false;
    sendToRenderer('win:visibility', true);
  });
  win.on('hide', () => {
    if (!hiddenByFullscreen) hiddenByUser = true;
    sendToRenderer('win:visibility', false);
  });
  win.webContents.on('did-finish-load', () => sendToRenderer('win:visibility', win.isVisible()));
  const rendererReloads = [];
  win.webContents.on('render-process-gone', (_e, details) => {
    if (globalThis.__quitting || details?.reason === 'clean-exit') return;
    const now = Date.now();
    while (rendererReloads.length && now - rendererReloads[0] > 10 * 60 * 1000) rendererReloads.shift();
    if (rendererReloads.length >= 3) {
      deps.getLogger()?.error('[renderer] 10 分钟内界面崩溃超过 3 次,停止自动重载', details?.reason);
      return;
    }
    rendererReloads.push(now);
    deps.getLogger()?.warn('[renderer] 界面进程退出,自动重载', details?.reason);
    if (!win.isDestroyed()) win.webContents.reload();
  });
  // 渲染层 console 落文件日志:warn/error 常驻(打包版没有 devtools,报错必须可查);
  // COMPANION_DEBUG=1 时全量转发到 stdout
  win.webContents.on('console-message', (details) => {
    const levelName = details?.level;
    const message = details?.message;
    const line = details?.lineNumber;
    const sourceId = details?.sourceId;
    const level = levelName === 'error' ? 3 : levelName === 'warning' ? 2 : 0;
    const loc = sourceId ? ` (${path.basename(String(sourceId))}:${line})` : '';
    if (process.env.COMPANION_DEBUG === '1') {
      console.log(`[renderer:${levelName}] ${message}${loc}`);
    }
    if (level >= 2) {
      try {
        const fn = level >= 3 ? deps.getLogger()?.error : deps.getLogger()?.warn;
        fn?.('[renderer]', String(message).slice(0, 300), loc);
      } catch {}
    }
  });
  win.on('close', (e) => {
    // 关闭窗口=隐藏到托盘,退出走托盘菜单
    if (!(globalThis.__quitting)) {
      e.preventDefault();
      win.hide();
    }
  });
  if (deps.IS_DEV) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadURL(`${deps.APP_SCHEME}://host/index.html`);
  }
}

function screenSafe() {
  return { workArea: screen.getPrimaryDisplay().workArea };
}

function recoverWindowToVisibleDisplay() {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const next = clampToBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
  if (next.x !== b.x || next.y !== b.y || next.width !== b.width || next.height !== b.height) {
    win.setBounds(next);
    positionSubtitle();
  }
}

async function syncFullscreenHide() {
  if (!win || win.isDestroyed() || globalThis.__quitting) return;
  try {
    const info = await sysctl.getForegroundWindowInfo();
    if (!info) return;
    const own = [];
    for (const w of [win, subWin]) {
      if (w && !w.isDestroyed()) own.push(w.getNativeWindowHandle());
    }
    if (sysctl.isOwnForegroundWindow(info.hwnd, own)) {
      if (hiddenByFullscreen && !hiddenByUser) {
        hiddenByFullscreen = false;
        win.show();
      }
      return;
    }
    const display = screen.getDisplayMatching(info.rect).bounds;
    const fullscreen = sysctl.coversDisplay(info.rect, display);
    if (fullscreen) {
      if (win.isVisible()) {
        hiddenByFullscreen = true;
        win.hide();
        if (subWin && !subWin.isDestroyed()) subWin.hide();
      }
      return;
    }
    if (hiddenByFullscreen && !hiddenByUser) {
      hiddenByFullscreen = false;
      win.show();
    }
  } catch {}
}

function startFullscreenWatch() {
  clearInterval(fullscreenTimer);
  fullscreenTimer = setInterval(() => { syncFullscreenHide().catch(() => {}); }, 2000);
}

/**
 * 最小化到托盘（替代无边框窗口缺失的系统"最小化"）。
 * 点 ✕ 时:先用字幕气泡 + 托盘气泡明确告知"程序没退出",短暂停留后再隐藏,
 * 避免窗口瞬间全消失被误认为程序已关闭。
 */
let __minimizeBusy = false;
async function minimizeToTray({ notify = true } = {}) {
  if (!win || win.isDestroyed() || __minimizeBusy) return false;
  __minimizeBusy = true;
  try {
    if (notify) {
      // 1) 字幕气泡:借独立字幕窗先显示一句提示(窗口尚未隐藏,可正常定位)
      try {
        lastSubHtml = '🗕 已最小化到托盘,点托盘图标就能唤回';
        if (subWin && !subWin.isDestroyed()) {
          subWin.webContents.send('sub:content', lastSubHtml);
          positionSubtitle();
          subWin.showInactive();
        }
      } catch {}
      // 2) 托盘气泡:隐藏后仍持续提醒,这是"进程还在"的关键信号
      try {
        deps.getTray()?.displayBalloon?.({
          title: 'AI 桌面伴侣仍在运行',
          content: '已最小化到托盘,点托盘图标唤回;右键选「退出」才会结束程序。',
        });
      } catch {}
      // 停留片刻让用户读到字幕,再隐藏(太短像没提示,太长像卡顿)
      await new Promise((r) => setTimeout(r, 1300));
    }
    win.hide();
    if (subWin && !subWin.isDestroyed()) subWin.hide();
  } finally {
    __minimizeBusy = false;
  }
  return true;
}

// ---------- 独立字幕气泡窗 ----------
// 收起状态的字幕不再把主窗撑大到 420px(避免闪烁/球位跳动),而是显示在
// 单独一个透明置顶小窗里:球旁右侧(右缘不够放左侧),跟随球移动,不拦鼠标。
function createSubtitleWindow() {
  subWin = new BrowserWindow({
    width: SUBTITLE_SIZE.width,
    height: SUBTITLE_SIZE.height,
    x: 0,
    y: 0,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false, // 绝不抢焦点
    alwaysOnTop: deps.getConfig().ui?.alwaysOnTop !== false,
    skipTaskbar: true,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  if (deps.getConfig().ui?.alwaysOnTop !== false) subWin.setAlwaysOnTop(true, 'screen-saver');
  lockWindowContents(subWin.webContents);
  // 字幕只是显示层,鼠标全部穿透(不挡用户点屏幕上的东西)
  subWin.setIgnoreMouseEvents(true, { forward: true });
  // 首帧可能错过内容推送,加载完成后若仍可见则重发一次
  subWin.webContents.on('did-finish-load', () => {
    if (lastSubHtml && subWin && !subWin.isDestroyed()) {
      subWin.webContents.send('sub:content', lastSubHtml);
    }
  });
  subWin.on('close', (e) => {
    if (!globalThis.__quitting) {
      e.preventDefault();
      subWin.hide();
    }
  });
  if (deps.IS_DEV) {
    subWin.loadURL(`${process.env.VITE_DEV_SERVER_URL}?view=subtitle`);
  } else {
    subWin.loadURL(`${deps.APP_SCHEME}://host/index.html?view=subtitle`);
  }
}

/** 把字幕窗摆到悬浮球旁边:默认球右侧,右侧放不下则左侧;垂直与球居中 */
function positionSubtitle() {
  if (!subWin || subWin.isDestroyed() || !win || win.isDestroyed() || !win.isVisible()) return;
  const [ow, oh] = win.getSize();
  const [ox, oy] = win.getPosition();
  const sw = SUBTITLE_SIZE.width;
  const sh = SUBTITLE_SIZE.height;
  const gap = 8;
  const wa = screen.getDisplayNearestPoint({ x: ox, y: oy }).workArea;
  let sx = ox + ow + gap;
  if (sx + sw > wa.x + wa.width) sx = ox - gap - sw;
  let sy = Math.round(oy + oh / 2 - sh / 2);
  sy = Math.min(Math.max(wa.y, sy), wa.y + wa.height - sh);
  subWin.setPosition(Math.max(wa.x, Math.round(sx)), sy);
}


function lockWindowContents(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:') shell.openExternal(parsed.href);
    } catch {}
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedAppUrl(url, { dev: deps.IS_DEV })) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAllowedAppUrl(url, { dev: deps.IS_DEV })) event.preventDefault();
  });
}


module.exports = {
  initWindows,
  getWin,
  getSubWin,
  getLastSubHtml,
  setLastSubHtml,
  sendToRenderer,
  clampToBounds,
  createWindow,
  createSubtitleWindow,
  positionSubtitle,
  recoverWindowToVisibleDisplay,
  startFullscreenWatch,
  stopFullscreenWatch,
  minimizeToTray,
  lockWindowContents,
};
