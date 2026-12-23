import fs from 'node:fs';
import path from 'node:path';
import { characterContext, MODEL_VIEWS, VIEW_LABELS, EXPRESSIONS, LABELS, assertViewPlan, readJson, run } from './common.mjs';

const esc = (s) => String(s).replace(/[&<>"']/g, (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]));
run(() => {
  const { dir, character: c } = characterContext();
  const jobFile = path.join(dir, 'generation/image-jobs.json');
  assertViewPlan(fs.existsSync(jobFile) ? readJson(jobFile) : null);
  const views = MODEL_VIEWS.map((view) => [view, VIEW_LABELS[view]]);
  function card(file, label) {
    return `<figure>${fs.existsSync(path.join(dir, file)) ? `<img src="../${esc(file)}" alt="${esc(label)}">` : '<div class="missing">待生成素材</div>'}<figcaption>${esc(label)}</figcaption></figure>`;
  }
  function sheet(kind, items) {
    const title = kind === 'expressions' ? '表情参考' : '细节参考';
    const body = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${esc(c.name)} · ${title}</title><style>body{margin:0;background:#eef1f8;font:16px sans-serif;color:#26355b}.sheet{max-width:1400px;margin:24px auto;background:white;border:4px double #a6acc8;padding:24px}h1,h2{text-align:center}.views{display:grid;grid-template-columns:repeat(4,1fr)}.parts{display:grid;grid-template-columns:repeat(${kind === 'expressions' ? 8 : 7},1fr);gap:12px}figure{margin:8px;border:1px solid #c7ccdc;border-radius:8px;text-align:center;overflow:hidden}img{width:100%;height:170px;object-fit:contain}.views img,.views .missing{height:510px}.missing{height:170px;display:grid;place-items:center;color:#888}figcaption{padding:8px}.palette{display:flex;justify-content:center;gap:20px}.color{display:inline-block;width:20px;height:20px;border-radius:50%;border:1px solid #ddd}footer{text-align:center;color:#666;margin:18px}@media print{body{background:white}.sheet{margin:0}}</style><main class="sheet"><h1>${esc(c.name)} · 角色四视图</h1><div class="views">${views.map(([x, l]) => card(`assets/views/${x}.png`, l)).join('')}</div><div class="palette">${c.palette.map((x) => `<span><i class="color" style="background:${x}"></i> ${x}</span>`).join('')}</div><h2>${title}</h2><div class="parts">${items.map(([f, l]) => card(f, l)).join('')}</div><footer>${esc(c.id)} / ${esc(c.version)} · 布局预览；缺失素材不代表已完成出图</footer></main></html>`;
    fs.mkdirSync(path.join(dir, 'sheets'), { recursive: true });
    fs.writeFileSync(path.join(dir, `sheets/${kind}.preview.html`), body);
  }
  sheet('expressions', EXPRESSIONS.map((e) => [`assets/expressions/${e}.png`, LABELS[e]]));
  sheet('details', c.details.map((d) => [`assets/details/${d.id}.png`, d.label]));
  console.log('已生成两类 HTML 布局预览。两版共用 assets/views；本脚本不生成角色图像，也不输出最终 PNG。');
});
