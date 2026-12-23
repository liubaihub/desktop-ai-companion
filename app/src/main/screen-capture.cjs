'use strict';
/**
 * 屏幕捕捉:对主显示器截图,返回 JPEG DataURL(base64)。
 * 使用 desktopCapturer 缩略图机制,限制宽度以控制传输体积。
 */
const { desktopCapturer, screen } = require('electron');

async function capturePrimaryScreen({ maxWidth = 1280, quality = 70 } = {}) {
  const display = screen.getPrimaryDisplay();
  const scale = Math.min(1, maxWidth / display.size.width);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: Math.round(display.size.width * display.scaleFactor * scale),
      height: Math.round(display.size.height * display.scaleFactor * scale),
    },
  });
  if (!sources.length) throw new Error('未找到可用的屏幕源');
  const source =
    sources.find((s) => s.display_id && String(s.display_id) === String(display.id)) || sources[0];
  const image = source.thumbnail;
  return {
    dataUrl: `data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`,
    width: image.getSize().width,
    height: image.getSize().height,
    capturedAt: Date.now(),
  };
}

module.exports = { capturePrimaryScreen };
