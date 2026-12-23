import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectGlb, checkSkin } from '../scripts/skin-check.mjs';
import { inside, checkCharacter, ROOT, readJson } from '../scripts/common.mjs';

// 只在临时目录中构造最小测试 GLB；它们不是角色成果，不用于视觉验收。
function fixture(t, mutate = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skin-studio-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const j = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ name: 'Triangle', primitives: [{ attributes: { POSITION: 0 } }] }], buffers: [{ byteLength: 36 }], bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }] };
  mutate(j);
  const json = Buffer.from(JSON.stringify(j));
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20); json.copy(padded);
  const bin = Buffer.alloc(36); [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bin.writeFloatLE(v, i * 4));
  const b = Buffer.alloc(12 + 8 + padded.length + 8 + bin.length);
  b.writeUInt32LE(0x46546c67); b.writeUInt32LE(2, 4); b.writeUInt32LE(b.length, 8);
  b.writeUInt32LE(padded.length, 12); b.writeUInt32LE(0x4e4f534a, 16); padded.copy(b, 20);
  const offset = 20 + padded.length;
  b.writeUInt32LE(bin.length, offset); b.writeUInt32LE(0x004e4942, offset + 4); bin.copy(b, offset + 8);
  const file = path.join(dir, 'test.glb'); fs.writeFileSync(file, b);
  return { dir, file, b };
}

test('真实三角网格结构可读，但静态模型不被计为绑定模型', (t) => {
  const { file } = fixture(t); const result = inspectGlb(file);
  assert.equal(result.meshCount, 1); assert.equal(result.boundMeshNodes, 0); assert.deepEqual(result.animations, []);
});
test('损坏 GLB 声明长度被拒绝', (t) => {
  const { file, b } = fixture(t); b.writeUInt32LE(999999, 8); fs.writeFileSync(file, b);
  assert.throws(() => inspectGlb(file), /文件头或长度/);
});
test('没有关键帧通道的命名动画被拒绝', (t) => {
  const { file } = fixture(t, (j) => { j.animations = [{ name: 'idle', channels: [], samplers: [] }]; });
  assert.throws(() => inspectGlb(file), /动画缺少/);
});
test('名字没有对应 morph targets 时，不会当成实际形变', (t) => {
  const { file } = fixture(t, (j) => { j.meshes[0].extras = { targetNames: ['Happy'] }; });
  assert.deepEqual(inspectGlb(file).morphs, []);
});
test('外部贴图引用被拒绝，避免遗漏或越界资源', (t) => {
  const { file } = fixture(t, (j) => { j.images = [{ uri: '../secret.png' }]; });
  assert.throws(() => inspectGlb(file), /外部 image/);
});
test('实际 bufferView 越界被检测', (t) => {
  const { file } = fixture(t, (j) => { j.bufferViews[0].byteLength = 4000; });
  assert.throws(() => inspectGlb(file), /bufferView 越界/);
});
test('真实骨骼声明但无网格权重数据时被拒绝', (t) => {
  const { file } = fixture(t, (j) => { j.skins = [{ joints: [0] }]; j.nodes[0].skin = 0; });
  assert.throws(() => inspectGlb(file), /JOINTS_0/);
});
test('路径穿越及 Windows 绝对路径拒绝', (t) => {
  const { dir } = fixture(t);
  assert.throws(() => inside(dir, '../elsewhere'), /越界/);
  assert.throws(() => inside(dir, 'C:/secret'), /非法/);
  assert.equal(inside(dir, 'reports/result.json'), path.join(dir, 'reports/result.json'));
});
test('空色板及细节编号重复拒绝', () => {
  const c = readJson(path.join(ROOT, 'templates/character.template.json'));
  c.palette = []; assert.throws(() => checkCharacter(c), /palette/);
  c.palette = ['#ffffff']; c.details.push({ ...c.details[0] }); assert.throws(() => checkCharacter(c), /重复/);
});
test('静态模型加 manifest 中的伪动画名仍无法通过导出验收', (t) => {
  const { dir, file } = fixture(t); fs.mkdirSync(path.join(dir, 'export')); fs.copyFileSync(file, path.join(dir, 'export/character.glb'));
  const manifest = readJson(path.join(ROOT, 'templates/skin-manifest.template.json'));
  manifest.animations.idle = 'idle';
  const c = { id: manifest.id, version: manifest.version, name: manifest.name };
  const r = checkSkin(dir, manifest, {}, c);
  assert.equal(r.status, 'incomplete'); assert.ok(r.errors.some((e) => e.includes('实际动画映射：idle'))); assert.ok(r.errors.some((e) => e.includes('验收尚未记录')));
});
