import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectVrmBuffer, importVrmFile } from '../src/main/vrm-assets.cjs';
import { listSkins, resolveSkinFile } from '../src/main/pet-skins.cjs';
const samplePath = path.resolve('src/renderer/public/pets/vrm-sample/character.vrm');
const sample = fs.existsSync(samplePath) ? fs.readFileSync(samplePath) : null;
const skipNoSample = sample ? false : 'character.vrm 未入仓（二进制素材），跳过';
function changeJson(edit) {
  const length = sample.readUInt32LE(12);
  const json = JSON.parse(sample.subarray(20, 20 + length).toString()); edit(json);
  const encoded = Buffer.from(JSON.stringify(json)); const padded = Buffer.alloc(Math.ceil(encoded.length / 4) * 4, 32); encoded.copy(padded);
  const rest = sample.subarray(20 + length); const result = Buffer.alloc(20 + padded.length + rest.length);
  sample.copy(result, 0, 0, 20); result.writeUInt32LE(result.length, 8); result.writeUInt32LE(padded.length, 12);
  padded.copy(result, 20); rest.copy(result, 20 + padded.length); return result;
}
test('真实官方 VRM 回读人形骨骼、嘴型、六情绪及模型分发元数据', { skip: skipNoSample }, () => {
  const info = inspectVrmBuffer(sample);
  assert.equal(info.version, '1.0'); assert.ok(info.triangles > 1000);
  assert.ok(info.expressions.includes('aa')); assert.ok(info.expressions.includes('happy'));
  assert.equal(info.license.redistribution, true); assert.deepEqual(info.warnings, []);
});
test('拒收改名静态 GLB、损坏长度、丢失骨骼与外部资源', { skip: skipNoSample }, () => {
  assert.throws(() => inspectVrmBuffer(changeJson((json) => delete json.extensions.VRMC_vrm)), /没有 VRM/);
  assert.throws(() => inspectVrmBuffer(sample.subarray(0, sample.length - 4)), /长度不匹配/);
  assert.throws(() => inspectVrmBuffer(changeJson((json) => delete json.extensions.VRMC_vrm.humanoid.humanBones.head)), /骨骼不完整/);
  assert.throws(() => inspectVrmBuffer(changeJson((json) => json.images[0].uri = 'https://example.com/texture.png')), /外部资源/);
});
test('VRM 0.x 人形与旧表情名转换；不谎报缺失嘴型', { skip: skipNoSample }, () => {
  const legacy = changeJson((json) => {
    const source = json.extensions.VRMC_vrm;
    json.extensions.VRM = { humanoid: { humanBones: Object.entries(source.humanoid.humanBones).map(([bone, value]) => ({ bone, ...value })) }, blendShapeMaster: { blendShapeGroups: [{ presetName: 'joy' }] } };
    delete json.extensions.VRMC_vrm;
  });
  const info = inspectVrmBuffer(legacy); assert.equal(info.version, '0.x'); assert.deepEqual(info.expressions, ['happy']); assert.ok(info.warnings.some((message) => message.includes('嘴型')));
});
test('重复导入建立新目录，第一份不覆盖；内置和导入可同时扫描', { skip: skipNoSample }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrm-import-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = importVrmFile(samplePath, root), second = importVrmFile(samplePath, root);
  assert.notEqual(first.id, second.id);
  const skins = listSkins({ importedRoot: root, bundledRoot: path.resolve('src/renderer/public/pets') });
  assert.equal(skins.length, 3); assert.ok(skins.every((skin) => skin.format === 'vrm' && skin.missing.length === 0));
  assert.ok(fs.readFileSync(path.join(root, 'character', 'character.vrm')).equals(sample));
});
test('协议路径只能读同一角色目录；兄弟目录、目录入口和路径穿越被拒', { skip: skipNoSample }, () => {
  const roots = { bundledRoot: path.resolve('src/renderer/public/pets') };
  assert.ok(resolveSkinFile(roots, 'bundled', 'vrm-sample', 'character.vrm'));
  assert.equal(resolveSkinFile(roots, 'bundled', 'vrm-sample', '../vrm-sample/../outside.txt'), null);
  assert.equal(resolveSkinFile(roots, 'bundled', '../pets', 'vrm-sample/character.vrm'), null);
  assert.equal(resolveSkinFile(roots, 'bundled', 'vrm-sample', '.'), null);
});
