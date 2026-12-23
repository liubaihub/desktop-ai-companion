#!/usr/bin/env node
/**
 * 开发脚本:先启动 Vite Dev Server,就绪后再拉起 Electron。
 * 渲染层通过 VITE_DEV_SERVER_URL 环境变量感知开发服务器地址。
 *
 * 为什么不用 npx:
 *   Node 在 Windows 上 `spawn('npx.cmd', …)`(非 shell 模式)会直接抛 `EINVAL`——
 *   .cmd/.bat 必须经 cmd.exe 才能执行。改用本地二进制最稳:
 *     · vite    -> node_modules/vite/bin/vite.js(用当前 node 跑)
 *     · electron-> require('electron') 导出的 electron.exe 绝对路径
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VITE_BIN = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const ELECTRON_EXE = require('electron'); // 该包默认导出 electron.exe 的绝对路径

const PORT = 5188;
const URL_DEV = `http://localhost:${PORT}`;

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(url, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          res.resume();
          resolve();
        });
        req.on('error', reject);
        req.setTimeout(2000, () => req.destroy(new Error('timeout')));
      });
      return true;
    } catch {
      await wait(400);
    }
  }
  return false;
}

const vite = spawn(process.execPath, [VITE_BIN, '--port', String(PORT), '--strictPort'], {
  stdio: 'inherit',
  cwd: ROOT,
  env: process.env,
});
vite.on('error', (e) => console.error('[dev] Vite 启动失败:', e?.message));

try {
  const ok = await waitForServer(URL_DEV);
  if (!ok) throw new Error('Vite dev server 启动超时');

  const electron = spawn(ELECTRON_EXE, ['.'], {
    stdio: 'inherit',
    cwd: ROOT,
    env: { ...process.env, VITE_DEV_SERVER_URL: URL_DEV },
  });
  electron.on('error', (e) => console.error('[dev] Electron 启动失败:', e?.message));

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    electron.kill();
    vite.kill();
    process.exit(0);
  };
  electron.on('exit', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (err) {
  console.error(err.message);
  vite.kill();
  process.exit(1);
}