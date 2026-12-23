import path from 'node:path';
import { characterContext, readJson, writeJson, run } from './common.mjs';
import { inspectGlb, checkSkin } from './skin-check.mjs';

run(() => {
  const { dir, character, opts } = characterContext();
  let result;
  if (opts.profile === 'draft') {
    try { result = { id: character.id, version: character.version, status: 'mesh-structure-checked', model: inspectGlb(path.join(dir, 'generation/model-draft.glb')), note: '初稿结构检查不代表绑定、表情或视觉验收完成。' }; }
    catch (e) { result = { status: 'incomplete', errors: [e.message] }; }
  } else {
    if (opts.profile && opts.profile !== 'export') throw new Error('profile 只支持 draft 或 export');
    result = checkSkin(dir, readJson(path.join(dir, 'export/skin.manifest.json')), readJson(path.join(dir, 'reports/review.json')), character);
  }
  writeJson(path.join(dir, `reports/${opts.profile === 'draft' ? 'draft' : 'export'}-validation.json`), result);
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'incomplete') process.exitCode = 1;
});
