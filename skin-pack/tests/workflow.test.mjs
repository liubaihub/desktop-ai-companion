import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, readJson, writeJson } from '../scripts/common.mjs';

test('单角色准备、重跑保留状态、规格改变拒绝覆盖、缺资产拒绝打包', (t) => {
  // 隔离复制工具到临时工程，避免创建多余角色或触碰用户样板。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skin-workflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const sub of ['scripts', 'templates', 'prompts']) fs.cpSync(path.join(ROOT, sub), path.join(root, sub), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const cli = (name) => spawnSync(process.execPath, [path.join(root, 'scripts', name), '--character', 'fixture', '--version', 'v1'], { cwd: os.tmpdir(), encoding: 'utf8' });
  assert.equal(cli('init-character.mjs').status, 0);
  assert.equal(cli('init-character.mjs').status, 1, '已有版本不能被覆盖');
  assert.equal(cli('prepare-character.mjs').status, 0);
  const dir = path.join(root, 'characters/fixture/v1');
  const record = path.join(dir, 'generation/image-jobs.json');
  assert.deepEqual(readJson(record).jobs.find((job) => job.id === 'views').outputs, ['front', 'left', 'right', 'back'].map((view) => `assets/views/${view}.png`));
  const jobs = readJson(record); jobs.jobs[0].status = 'succeeded'; jobs.jobs[0].taskId = 'recorded-task'; writeJson(record, jobs);
  assert.equal(cli('prepare-character.mjs').status, 0);
  assert.equal(readJson(record).jobs[0].taskId, 'recorded-task');
  const prompt = path.join(dir, 'prompts/design.md'); const previous = fs.readFileSync(prompt, 'utf8');
  const c = readJson(path.join(dir, 'character.json')); c.description = 'changed description'; writeJson(path.join(dir, 'character.json'), c);
  assert.equal(cli('prepare-character.mjs').status, 1);
  assert.equal(fs.readFileSync(prompt, 'utf8'), previous, '规格改变不能先改写旧提示词');
  assert.equal(cli('compose-sheets.mjs').status, 0);
  assert.ok(fs.readFileSync(path.join(dir, 'sheets/details.preview.html'), 'utf8').includes('待生成素材'));
  for (const kind of ['expressions', 'details']) {
    const html = fs.readFileSync(path.join(dir, `sheets/${kind}.preview.html`), 'utf8');
    assert.ok(html.includes('角色四视图'));
    assert.ok(html.includes('grid-template-columns:repeat(4,1fr)'));
    assert.ok(html.includes('左侧') && html.includes('右侧'));
  }
  assert.equal(cli('generate-model.mjs').status, 1);
  assert.equal(fs.existsSync(path.join(dir, 'generation/model-request.json')), false);
  assert.equal(cli('package-skin.mjs').status, 1);
  assert.equal(fs.existsSync(path.join(root, 'artifacts/fixture/v1')), false, '缺资产不创建交付目录');
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skin-four-view-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const sub of ['scripts', 'templates', 'prompts']) fs.cpSync(path.join(ROOT, sub), path.join(root, sub), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  const cli = (name) => spawnSync(process.execPath, [path.join(root, 'scripts', name), '--character', 'fixture', '--version', 'v1'], { encoding: 'utf8' });
  assert.equal(cli('init-character.mjs').status, 0);
  assert.equal(cli('prepare-character.mjs').status, 0);
  return { dir: path.join(root, 'characters/fixture/v1'), root, cli };
}

test('四张独立源图缺右侧拒绝请求；完整输入记录四图与哈希且拒绝覆盖', (t) => {
  const { dir, root, cli } = fixture(t);
  // 真实 1x1 PNG，仅用于检查输入契约，不代表角色图像或一致性验收。
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64');
  for (const view of ['front', 'left', 'back']) fs.writeFileSync(path.join(dir, `assets/views/${view}.png`), png);
  const request = path.join(dir, 'generation/model-request.json');
  const missing = cli('generate-model.mjs');
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes('assets/views/right.png'));
  assert.equal(fs.existsSync(request), false);
  fs.writeFileSync(path.join(dir, 'assets/views/right.png'), png);
  assert.equal(cli('generate-model.mjs').status, 0);
  const record = readJson(request);
  const views = ['front', 'left', 'right', 'back'];
  assert.deepEqual(record.inputs.map((input) => input.view), views);
  assert.deepEqual(record.viewSet, views);
  for (const input of record.inputs) {
    assert.equal(input.width, 1); assert.equal(input.height, 1);
    assert.match(input.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(record.provider, null); assert.equal(record.taskId, null);
  assert.equal(fs.existsSync(path.join(dir, record.expectedOutput)), false, '请求准备不能生成占位模型');
  const before = fs.readFileSync(request);
  assert.equal(cli('generate-model.mjs').status, 1);
  assert.deepEqual(fs.readFileSync(request), before);
  assert.deepEqual(readJson(path.join(root, 'templates/model-views.spec.json')).views, views);
  for (const kind of ['expressions', 'details']) assert.deepEqual(readJson(path.join(root, `templates/sheet-${kind}.layout.json`)).sharedViews, views.map((view) => `assets/views/${view}.png`));
});

test('历史三视图任务拒绝重新展开、排版或请求；旧提示词和记录保持原样', (t) => {
  const { dir, cli } = fixture(t);
  const file = path.join(dir, 'generation/image-jobs.json');
  const record = readJson(file);
  record.jobs.find((job) => job.id === 'views').outputs = ['assets/views/front.png', 'assets/views/side.png', 'assets/views/back.png'];
  writeJson(file, record);
  const before = fs.readFileSync(file);
  const prompt = path.join(dir, 'prompts/views.md');
  fs.writeFileSync(prompt, 'historical three-view prompt');
  for (const script of ['prepare-character.mjs', 'compose-sheets.mjs', 'generate-model.mjs']) {
    const result = cli(script);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes('四视图规范不同'));
  }
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.readFileSync(prompt, 'utf8'), 'historical three-view prompt');
  assert.equal(fs.existsSync(path.join(dir, 'generation/model-request.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'sheets/expressions.preview.html')), false);
});
