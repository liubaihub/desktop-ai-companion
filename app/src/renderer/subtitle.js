/**
 * subtitle.js —— 独立字幕气泡窗口渲染器。
 * 由主进程以 `?view=subtitle` 加载到第二个透明置顶小窗:
 * 只负责展示字幕气泡,不拦截鼠标(主进程已 setIgnoreMouseEvents)。
 * 内容经 preload 白名单通道 sub:content / sub:show / sub:hide 推送。
 */
import './styles.css';

/**
 * 标签白名单:字幕只需要少量行内标记(asr=识别中、flash=提示条)。
 * 其余标签一律剥壳只留文本;script/style/iframe 等危险标签连内容一起丢掉。
 */
const ALLOWED_TAGS = new Set(['SPAN', 'B', 'I', 'EM', 'STRONG', 'BR', 'CODE']);
const ALLOWED_CLASS = new Set(['asr', 'flash']);
const DROP_ENTIRELY = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META']);

/** 净化主进程推送的字幕 HTML,避免走 innerHTML 时被执行任意脚本 */
function sanitizeSubtitleHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const walk = (parent) => {
    for (const el of Array.from(parent.children)) {
      if (DROP_ENTIRELY.has(el.tagName)) {
        el.remove();
        continue;
      }
      walk(el); // 先下沉,再决定当前节点命运
      if (!ALLOWED_TAGS.has(el.tagName)) {
        el.replaceWith(...el.childNodes); // 剥壳留文本
        continue;
      }
      const cls = (el.getAttribute('class') || '')
        .split(/\s+/)
        .filter((c) => ALLOWED_CLASS.has(c))
        .join(' ');
      for (const attr of Array.from(el.attributes)) el.removeAttribute(attr.name);
      if (cls) el.setAttribute('class', cls);
    }
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

export function bootSubtitle() {
  document.body.classList.add('sub-view');
  const el = document.getElementById('subtitle');
  if (!el) return;
  el.classList.remove('hidden');

  window.companion.on('sub:content', (html) => {
    el.innerHTML = sanitizeSubtitleHtml(html);
    el.classList.remove('hidden');
  });
  window.companion.on('sub:show', () => el.classList.remove('hidden'));
  window.companion.on('sub:hide', () => el.classList.add('hidden'));
}
