import fs from 'node:fs';
import path from 'node:path';
import { ROOT, options, slug, inside, readJson, writeJson, checkCharacter, run } from './common.mjs';

run(() => {
  const opts = options();
  const id = slug(opts.character || 'new-character');
  const version = slug(opts.version || 'v1');
  const dir = inside(ROOT, `characters/${id}/${version}`);
  if (fs.existsSync(dir)) throw new Error('角色版本目录已存在；请使用新版本，不覆盖已有素材');
  const c = readJson(path.join(ROOT, 'templates/character.template.json'));
  c.id = id; c.version = version;
  if (opts.description) c.description = fs.readFileSync(path.resolve(opts.description), 'utf8');
  checkCharacter(c);
  for (const sub of ['references', 'prompts', 'sheets', 'assets/views', 'assets/expressions', 'assets/details', 'generation', 'source', 'export', 'reports']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  writeJson(path.join(dir, 'character.json'), c);
  fs.writeFileSync(path.join(dir, 'description.md'), c.description + '\n\n请区分用户明确要求与尚待确定的细节。\n');
  writeJson(path.join(dir, 'export/skin.manifest.json'), { ...readJson(path.join(ROOT, 'templates/skin-manifest.template.json')), id, version, name: c.name });
  writeJson(path.join(dir, 'reports/review.json'), readJson(path.join(ROOT, 'templates/review.template.json')));
  console.log(`已创建：${dir}\n请先填写 character.json，再运行 prepare。`);
});
