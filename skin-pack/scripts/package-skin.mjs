import fs from 'node:fs';
import path from 'node:path';
import { ROOT, characterContext, inside, readJson, writeJson, hash, run } from './common.mjs';
import { checkSkin } from './skin-check.mjs';

run(() => {
  const { dir, character } = characterContext();
  const manifest = readJson(path.join(dir, 'export/skin.manifest.json'));
  const review = readJson(path.join(dir, 'reports/review.json'));
  const report = checkSkin(dir, manifest, review, character);
  writeJson(path.join(dir, 'reports/export-validation.json'), report);
  if (report.status !== 'export-verified') throw new Error(`未通过导出验收，拒绝打包：${report.errors.join('；')}`);
  const output = inside(ROOT, `artifacts/${character.id}/${character.version}`);
  if (fs.existsSync(output)) throw new Error('交付目录已存在；请使用新角色版本，避免覆盖');
  fs.mkdirSync(output, { recursive: true });
  const files = [manifest.model, manifest.preview];
  for (const rel of files) {
    const from = inside(path.join(dir, 'export'), rel);
    const to = inside(output, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  writeJson(path.join(output, 'skin.manifest.json'), manifest);
  writeJson(path.join(output, 'validation-report.json'), report);
  writeJson(path.join(output, 'review.json'), review);
  const names = [...files, 'skin.manifest.json', 'validation-report.json', 'review.json'];
  fs.writeFileSync(path.join(output, 'checksums.sha256'), names.map((f) => `${hash(inside(output, f))}  ${f}`).join('\n') + '\n');
  console.log(`皮肤包目录：${output}\n源工程、参考图和验收证据保留在角色目录；本工具不打 ZIP、不接入原应用。`);
});
