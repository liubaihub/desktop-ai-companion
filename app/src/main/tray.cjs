'use strict';
/**
 * 托盘菜单。图标优先 assets/tray-icon.png(桌面助手,与 exe/桌面一致),缺失时回退 icon.png、内嵌圆点。
 * 可选 deps:getConfig / patchConfig / applyAlwaysOnTop
 * 提供时额外支持「悬浮球置顶」开关。
 */
const path = require('path');
const fs = require('fs');
const { Tray, Menu, nativeImage, app, shell } = require('electron');

// 兜底:16x16 蓝紫色圆点图标(手写 PNG base64)
const ICON_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAgklEQVR4nGNkYGD4z8DAwMgABXAGvG1DCBMWFhb/GbE1IwMDAwMDw38GBgYGRlZmhik2NjYWaSgKMTAwMLAxMDDCxcTE9JaBgYHBh4mJiQlOTk6OmJiYGLUxMDAwcTHUNzExMYnU19f3hZGRkVn///+/gYGBgQEAVrkMcZKLVxIAAAAASUVORK5CYII=';

// 开发态在 <root>/assets,打包后 app.asar 内不存在,回退到 extraResources 落地的 resources/assets。
// tray-icon.png(桌面助手图案)与 exe/桌面快捷方式同源,icon.png 是旧素材仅作兜底。
function iconPngPath() {
  for (const name of ['tray-icon.png', 'icon.png']) {
    for (const p of [
      path.join(__dirname, '..', '..', 'assets', name),
      path.join(__dirname, '..', '..', '..', 'assets', name),
    ]) {
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function trayIcon() {
  const p = iconPngPath();
  if (p) {
    const img = nativeImage.createFromPath(p).resize({ width: 16, height: 16 });
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createFromBuffer(Buffer.from(ICON_PNG_BASE64, 'base64'));
}

function createTray({ win, store, deps = {} }) {
  const tray = new Tray(trayIcon());
  tray.setToolTip('AI 语音助手');

  const toggleVisible = (w) => {
    if (w.isVisible()) w.hide();
    else w.show();
  };

  const rebuild = () => {
    const login = app.getLoginItemSettings();
    const cfg = deps.getConfig?.() || {};
    const wantTop = cfg.ui?.alwaysOnTop !== false;

    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示 / 隐藏悬浮球', click: () => toggleVisible(win) },
        {
          label: '悬浮球置顶(压在其他程序上方)',
          type: 'checkbox',
          checked: wantTop,
          click: (item) => {
            deps.patchConfig?.({ ui: { alwaysOnTop: item.checked } });
            deps.applyAlwaysOnTop?.();
            store.appendLog(`悬浮球置顶 -> ${item.checked}`);
          },
        },
        {
          label: '打开设置面板',
          click: () => {
            if (win && !win.isDestroyed() && !win.isVisible()) win.show();
            deps.openSettings?.();
          },
        },
        { type: 'separator' },
        {
          label: '开机自启',
          type: 'checkbox',
          checked: login.openAtLogin,
          click: (item) => {
            app.setLoginItemSettings({ openAtLogin: item.checked });
            store.appendLog(`开机自启 -> ${item.checked}`);
          },
        },
        { label: '打开数据目录(记忆/配置)', click: () => shell.openPath(app.getPath('userData')) },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ])
    );
  };

  rebuild();
  tray.on('click', () => toggleVisible(win));

  /**
   * 托盘气泡通知(Windows balloon / modern toast)。
   * 用于「最小化到托盘」时明确告诉用户:程序没退出,点这里能唤回。
   */
  function displayBalloon({ title = 'AI 语音助手', content = '', silent = true } = {}) {
    try {
      if (typeof tray.displayBalloon === 'function') {
        const icon = iconPngPath();
        tray.displayBalloon({
          ...(icon ? { icon } : {}),
          title,
          content,
        });
        return true;
      }
    } catch {}
    return false;
  }

  return { tray, displayBalloon };
}

module.exports = { createTray };
