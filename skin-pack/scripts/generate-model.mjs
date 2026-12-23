import fs from 'node:fs';
import path from 'node:path';
import { characterContext, MODEL_VIEWS, VIEW_LABELS, VIEW_CONVENTION, assertViewPlan, readJson, hash, writeJson, run } from './common.mjs';

run(() => {
  const { dir, character: c } = characterContext();
  const jobFile = path.join(dir, 'generation/image-jobs.json');
  assertViewPlan(fs.existsSync(jobFile) ? readJson(jobFile) : null);
  const inputs = MODEL_VIEWS.map((view) => {
    const file = `assets/views/${view}.png`;
    const abs = path.join(dir, file);
    if (!fs.existsSync(abs)) throw new Error(`请先完成独立视图：${file}`);
    const bytes = fs.readFileSync(abs);
    if (bytes.length < 24 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || bytes.toString('ascii', 12, 16) !== 'IHDR') throw new Error(`不是有效 PNG 头：${file}`);
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    if (!width || !height) throw new Error(`无效图片尺寸：${file}`);
    return { view, label: VIEW_LABELS[view], file, width, height, sha256: hash(abs) };
  });
  const file = path.join(dir, 'generation/model-request.json');
  if (fs.existsSync(file)) throw new Error('模型请求记录已存在；更换输入时请使用新角色版本，避免覆盖记录');
  writeJson(file, { schemaVersion: 1, id: c.id, version: c.version, status: 'request-prepared', provider: null, taskId: null, viewSet: MODEL_VIEWS, viewConvention: VIEW_CONVENTION, providerInputMapping: null, inputs, referenceSheets: ['sheets/expressions.png', 'sheets/details.png'], targetFormat: 'glb', note: '仅准备正/左/右/背四张独立视图的请求清单；没有上传图片、调用在线接口或生成模型。服务槽位映射与最终展示图须另行完成。', expectedOutput: 'generation/model-draft.glb' });
  console.log(`请求清单已准备：${file}\n需选定生成工具后执行或回填真实模型；未发起在线任务。`);
});
