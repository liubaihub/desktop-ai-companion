#!/usr/bin/env node
// Every build gets an empty staging directory. Failed builds never publish installers.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { buildStamp, validateBuild, publishBuild } from './pack-artifacts.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const cli = path.join(root, 'node_modules', 'electron-builder', 'cli.js');
const output = path.join(root, 'release');
const stamp = buildStamp(process.env.BUILD_DATE);
fs.mkdirSync(output, { recursive: true });
const staging = fs.mkdtempSync(path.join(output, '.pack-'));
const artifact = `AI 桌面伴侣 Setup ${pkg.version}-${stamp}.exe`;
const args = process.argv.slice(2);
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const ebArgs = [...(args.length ? args : ['--win', '--config', 'electron-builder.yml']),
  `--config.directories.output=${staging}`,
  `--config.artifactName=${artifact}`,
  `--config.electronDist=${electronDist}`];
try {
  if (!fs.existsSync(cli)) throw new Error('找不到 electron-builder，请先安装开发依赖');
  console.log('[pack] 本次构建目录:', staging);
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...ebArgs], { cwd: root, stdio: 'inherit', env: { ...process.env, BUILD_DATE: stamp } });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  if (code !== 0) throw new Error(`electron-builder 失败，退出码 ${code}；未发布任何新安装包`);
  const asar = createRequire(import.meta.url)('@electron/asar');
  validateBuild(staging, artifact, pkg.version, (file) => JSON.parse(asar.extractFile(file, 'package.json').toString()));
  publishBuild(staging, output, artifact);
  console.log('[pack] 已发布并核对版本:', path.join(output, artifact));
} catch (error) {
  console.error('[pack]', error.message, '\n诊断文件保留在:', staging);
  process.exitCode = 1;
}
