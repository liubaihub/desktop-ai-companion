/**
 * pet-skins 纯函数单测:model3 解析(CRLF)/引用完整性校验/皮肤库扫描/路径穿越防护。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseModel3,
  validateSkinDir,
  listSkins,
  resolveSkinFile,
  skinUrl,
  parseSkinUrl,
  checkImportDir,
} from '../src/main/pet-skins.cjs';

function makeFixture(t, { crlf = false, missingTexture = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'petskin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const skin = path.join(dir, '测试皮肤');
  fs.mkdirSync(path.join(skin, 'tex'), { recursive: true });
  fs.writeFileSync(path.join(skin, 'tex', 'texture_00.png'), 'png');
  const refs = {
    Version: 3,
    FileReferences: {
      Moc: 'model.moc3',
      Textures: [missingTexture ? 'tex/missing.png' : 'tex/texture_00.png'],
      Expressions: [{ Name: 'e1', File: 'e1.exp3.json' }],
    },
  };
  let json = JSON.stringify(refs, null, '\t');
  if (crlf) json = json.replace(/\n/g, '\r\n');
  fs.writeFileSync(path.join(skin, 'cat.model3.json'), json);
  fs.writeFileSync(path.join(skin, 'model.moc3'), 'MOC3\x03xxxx');
  fs.writeFileSync(path.join(skin, 'e1.exp3.json'), '{}');
  return { root: dir, skin };
}

test('parseModel3:容忍 CRLF 行尾(BongoCat 皮肤全是 CRLF)', (t) => {
  const { skin } = makeFixture(t, { crlf: true });
  const json = parseModel3(fs.readFileSync(path.join(skin, 'cat.model3.json'), 'utf8'));
  assert.equal(json.FileReferences.Moc, 'model.moc3');
});

test('validateSkinDir:引用齐全返回空数组,缺贴图能报出来', (t) => {
  const ok = makeFixture(t);
  assert.deepEqual(validateSkinDir(path.join(ok.skin), parseModel3(fs.readFileSync(path.join(ok.skin, 'cat.model3.json'), 'utf8'))), []);
  const bad = makeFixture(t, { missingTexture: true });
  const missing = validateSkinDir(path.join(bad.skin), parseModel3(fs.readFileSync(path.join(bad.skin, 'cat.model3.json'), 'utf8')));
  assert.deepEqual(missing, ['tex/missing.png']);
});

test('listSkins:导入库+外部目录合并扫描,残缺皮肤带 missing 标记', (t) => {
  const ok = makeFixture(t);
  const bad = makeFixture(t, { missingTexture: true });
  const skins = listSkins({ importedRoot: ok.root, externalRoot: bad.root });
  assert.equal(skins.length, 2);
  const imported = skins.find((s) => s.source === 'imported');
  const external = skins.find((s) => s.source === 'external');
  assert.equal(imported.dir, '测试皮肤');
  assert.deepEqual(imported.missing, []);
  assert.equal(external.missing.length, 1);
});

test('resolveSkinFile:根内文件可解析,穿越/未知 root/不存在一律 null', (t) => {
  const ok = makeFixture(t);
  const roots = { importedRoot: ok.root, externalRoot: path.join(ok.root, '不存在') };
  const hit = resolveSkinFile(roots, 'imported', '测试皮肤', 'model.moc3');
  assert.ok(hit && hit.endsWith('model.moc3'));
  assert.equal(resolveSkinFile(roots, 'imported', '..', 'etcPasswd'), null);
  assert.equal(resolveSkinFile(roots, 'imported', '测试皮肤', '../../x'), null);
  assert.equal(resolveSkinFile(roots, 'unknown', '测试皮肤', 'model.moc3'), null);
  assert.equal(resolveSkinFile(roots, 'imported', '测试皮肤', '没有.moc3'), null);
});

test('skinUrl:逐段编码中文与空格', () => {
  assert.equal(
    skinUrl('imported', '魈二代 · 标准模式', 'cat.model3.json'),
    'petfile://imported/%E9%AD%88%E4%BA%8C%E4%BB%A3%20%C2%B7%20%E6%A0%87%E5%87%86%E6%A8%A1%E5%BC%8F/cat.model3.json',
  );
});

test('开发协议保留首段角色目录，解码嵌套文件名和井号', () => {
  const url = skinUrl('imported', '中文 角色', 'tex/纹理 #1.png');
  assert.deepEqual(parseSkinUrl(url), { root: 'imported', dir: '中文 角色', rel: 'tex/纹理 #1.png' });
  assert.throws(() => parseSkinUrl('https://example.com/model.vrm'), /protocol/);
});

test('checkImportDir:合格收、缺 model3.json 拒、缺引用拒', (t) => {
  const ok = makeFixture(t);
  const good = checkImportDir(path.join(ok.skin));
  assert.equal(good.ok, true);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(checkImportDir(empty).ok, false);
  const bad = makeFixture(t, { missingTexture: true });
  assert.equal(checkImportDir(path.join(bad.skin)).ok, false);
});
