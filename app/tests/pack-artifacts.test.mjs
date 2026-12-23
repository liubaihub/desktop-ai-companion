import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStamp, validateBuild, publishBuild } from '../scripts/pack-artifacts.mjs';

test('打包日期使用上海时区，并拒绝可改变路径的日期', () => {
  assert.equal(buildStamp('', new Date('2026-10-11T17:00:00Z')), '20261012');
  assert.throws(() => buildStamp('../old'), /YYYYMMDD/);
});

test('发布遇到文件锁时恢复旧程序和安装包，保留本次构建诊断', (t) => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-publish-test-'));
  t.after(() => fs.rmSync(output, { recursive: true, force: true }));
  const staging = fs.mkdtempSync(path.join(output, '.pack-'));
  for (const [base, content] of [[output, 'old'], [staging, 'new']]) {
    fs.mkdirSync(path.join(base, 'win-unpacked')); fs.writeFileSync(path.join(base, 'win-unpacked', 'app'), content);
    fs.writeFileSync(path.join(base, 'Setup.exe'), content);
  }
  const rename = (from, to) => { if (from === path.join(staging, 'Setup.exe')) throw new Error('locked'); fs.renameSync(from, to); };
  assert.throws(() => publishBuild(staging, output, 'Setup.exe', rename), /locked/);
  assert.equal(fs.readFileSync(path.join(output, 'win-unpacked', 'app'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(output, 'Setup.exe'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(staging, 'Setup.exe'), 'utf8'), 'new');
});

test('旧安装包不能替代本次构建，截断文件与错版应用也不能发布', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-pack-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage'); fs.mkdirSync(stage);
  const name = 'Setup.exe';
  fs.writeFileSync(path.join(root, name), 'old installer');
  assert.throws(() => validateBuild(stage, name, '0.11.1', () => ({})), /未生成完整/);
  fs.writeFileSync(path.join(stage, name), 'MZ');
  assert.throws(() => validateBuild(stage, name, '0.11.1', () => ({})), /未生成完整/);
  const pe = Buffer.alloc(1024 * 1024); pe.write('MZ'); pe.writeUInt32LE(128, 60); pe.write('PE\0\0', 128);
  fs.writeFileSync(path.join(stage, name), pe);
  const resources = path.join(stage, 'win-unpacked', 'resources'); fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'app.asar'), 'placeholder for injected reader');
  assert.throws(() => validateBuild(stage, name, '0.11.1', () => ({ version: '0.10.0' })), /版本不匹配/);
  assert.equal(validateBuild(stage, name, '0.11.1', () => ({ version: '0.11.1' })), path.join(stage, name));
  pe.write('BAD!', 128); fs.writeFileSync(path.join(stage, name), pe);
  assert.throws(() => validateBuild(stage, name, '0.11.1', () => ({ version: '0.11.1' })), /PE/);
});
