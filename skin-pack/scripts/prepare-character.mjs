import fs from 'node:fs';
import path from 'node:path';
import { ROOT, characterContext, MODEL_VIEWS, EXPRESSIONS, LABELS, assertViewPlan, readJson, writeJson, run } from './common.mjs';

run(() => {
  const { dir, character: c } = characterContext();
  const jobFile = path.join(dir, 'generation/image-jobs.json');
  const prior = fs.existsSync(jobFile) ? readJson(jobFile) : null;
  if (prior && JSON.stringify(prior.characterSnapshot) !== JSON.stringify(c)) throw new Error('角色规格已改变；请创建新版本再准备任务，以保留旧版本的制作记录');
  const viewOutputs = MODEL_VIEWS.map((view) => `assets/views/${view}.png`);
  assertViewPlan(prior);
  const promptDir = path.join(dir, 'prompts');
  fs.mkdirSync(promptDir, { recursive: true });
  const spec = `角色：${c.name}\n原始描述：${c.description}\n风格：${c.style}\n规格：${JSON.stringify(c.features)}\n色板：${c.palette.join('、')}\n禁止项：${(c.exclusions || []).join('、')}\n`;
  const identity = fs.readFileSync(path.join(ROOT, 'prompts/identity.md'), 'utf8');
  const base = spec + '\n' + identity;
  const jobs = [];
  function task(id, instruction, outputs, template) {
    const file = `${id}.md`;
    fs.writeFileSync(path.join(promptDir, file), `${base}\n${template ? fs.readFileSync(path.join(ROOT, 'prompts', template), 'utf8') : ''}\n任务：${instruction}\n预期文件：${outputs.join('、')}\n`);
    jobs.push({ id, status: 'planned', prompt: `prompts/${file}`, outputs, provider: null, taskId: null });
  }
  task('design', '确定同一角色的中性主设计，完整全身；此任务先于派生视图。', ['assets/design.png']);
  task('views', '以已确认主设计为依据，制作一致姿态和比例的正面、左侧、右侧、背面四张独立源图；四张图均无文字和边框，左/右分别生成，不能通过镜像代替。', viewOutputs, 'turnaround.md');
  task('neutral', '以主设计的同一张脸制作中性表情参考。', ['assets/expressions/neutral.png'], 'expressions.md');
  for (const e of EXPRESSIONS) task(`expression-${e}`, `制作同一角色的${LABELS[e]}表情头像，仅变化表情。`, [`assets/expressions/${e}.png`], 'expressions.md');
  for (const d of c.details) task(`detail-${d.id}`, `制作${d.label}细节：${d.description}`, [`assets/details/${d.id}.png`], 'details.md');
  if (!prior) writeJson(jobFile, { schemaVersion: 1, id: c.id, version: c.version, stage: 'specified', viewSet: MODEL_VIEWS, characterSnapshot: c, jobs });
  console.log(`已展开 ${jobs.length} 个图片任务：${promptDir}\n未调用出图服务；存在的任务记录保持不变。`);
});
