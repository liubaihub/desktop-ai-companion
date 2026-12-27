// Verify the actual unpacked application, including app.asar paths, in a fresh demo profile.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import os from 'node:os';
const require = createRequire(import.meta.url);
const asar = require('@electron/asar'), { WebSocket } = require('ws');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const expectedVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
const output = path.join(root, 'docs', `validation-package-${expectedVersion}`);
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, 'packaged-acceptance.json'), JSON.stringify({ passed: false, status: 'running', startedAt: new Date().toISOString() }));
async function main() {
const unpacked = path.resolve(process.argv[2] || path.join(root, 'release', 'win-unpacked'));
const archive = path.join(unpacked, 'resources', 'app.asar');
const entries = asar.listPackage(archive).map((entry) => entry.replaceAll('\\', '/').replace(/^\//, ''));
const checks = [];
function check(name, condition) { checks.push({ name, passed: Boolean(condition) }); assert.ok(condition, name); }
const sha = (data) => createHash('sha256').update(data).digest('hex');
const files = [];
function compare(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) compare(relative);
    else {
      const source = fs.readFileSync(path.join(root, relative));
      const packed = asar.extractFile(archive, relative.replaceAll('/', path.sep));
      assert.equal(sha(packed), sha(source), '随包文件不同: ' + relative);
      files.push({ file: relative, bytes: source.length, sha256: sha(source) });
    }
  }
}
compare('dist'); compare('src/main'); compare('src/preload');
check('应用版本与当前源码一致', JSON.parse(asar.extractFile(archive, 'package.json')).version === expectedVersion);
check('构建、主进程和 preload 字节完整一致', files.length > 20);
check('未包含用户配置、Python 环境和开发渲染源码', !entries.some((name) => name === 'config.json' || name.startsWith('backend/') || name.startsWith('src/renderer/')));
check('托盘与窗口图标随包存在', ['icon.ico', 'assets/tray-icon.png'].every((name) => fs.existsSync(path.join(unpacked, 'resources', name))));
fs.writeFileSync(path.join(output, 'package-content.json'), JSON.stringify({ version: expectedVersion, archiveSha256: sha(fs.readFileSync(archive)), checks, files }, null, 2));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-packaged-profile-'));
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ mode: 'demo', localPipeline: { autoStart: false }, ui: { petMode: true, petSkin: 'bundled/vrm-sample', petSkinsDir: profile, alwaysOnTop: false, startMinimized: false } }));
const server = net.createServer(); await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port; await new Promise((resolve) => server.close(resolve));
const env = { ...process.env, COMPANION_TEST_PROFILE: profile, COMPANION_DEBUG: '1' };
delete env.ELECTRON_RUN_AS_NODE; delete env.VITE_DEV_SERVER_URL;
const child = spawn(path.join(unpacked, 'AI 桌面伴侣.exe'), [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'], { cwd: unpacked, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const logs = fs.createWriteStream(path.join(output, 'packaged-runtime.log'));
child.stdout.pipe(logs, { end: false }); child.stderr.pipe(logs, { end: false });
const closed = new Promise((resolve) => child.once('close', resolve));
let exited = false, spawnError; child.once('exit', () => { exited = true; });
child.once('error', (error) => { spawnError = error; exited = true; });
let ws, id = 0; const pending = new Map(), errors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(get, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (exited) throw spawnError || new Error('应用提前退出: ' + label); try { const result = await get(); if (result) return result; } catch (error) { if (exited) throw error; } await sleep(200); }
  throw new Error('等待超时: ' + label);
}
function command(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(new Error('CDP timeout: ' + method)); }, 10000);
    pending.set(key, { resolve, reject, timer }); ws.send(JSON.stringify({ id: key, method, params }));
  });
}
async function evaluate(expression) {
  const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + ': ' + result.exceptionDetails.exception?.description);
  return result.result.value;
}
try {
  const target = await until(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json());
    return list.find((page) => page.type === 'page' && page.url === 'app://host/index.html');
  }, '包内主窗口');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('CDP connection timeout')); }, 5000);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  ws.on('message', (data) => {
    const message = JSON.parse(data);
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id); pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
  });
  await command('Runtime.enable');
  await until(() => evaluate("Boolean(document.querySelector('#pet-root canvas')?.width > 0 && document.querySelector('#orb.hidden'))"), '3D 桌宠完成加载');
  const config = await evaluate('window.companion.getConfig()');
  check('真实打包进程使用隔离演示配置', config.resolvedMode === 'demo' && path.resolve(config.paths.userData) === profile && path.resolve(config.paths.configStore) === path.join(profile, 'config.json'));
  const skins = await evaluate('window.companion.petSkinsList()');
  check('asar 内 VRM 可被主进程扫描并读取', skins.some((skin) => skin.id === 'bundled/vrm-sample' && skin.format === 'vrm' && !skin.missing.length));
  const screenshot = await command('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(output, 'packaged-desktop.png'), Buffer.from(screenshot.data, 'base64'));
  await evaluate("document.querySelector('#pet-settings').click(); document.querySelector('[data-tab=ui]').click()");
  await until(() => evaluate("document.querySelector('[name=petSkinSel]')?.value === 'bundled/vrm-sample'"), '设置角色清单');
  await evaluate("document.querySelector('#pet-preview-button').click()");
  await until(() => evaluate("Boolean(document.querySelector('#pet-preview canvas')?.width > 0 && !document.querySelector('#pet-preview-controls').classList.contains('hidden'))"), '包内 3D 预览');
  check('设置预览表情与嘴型按钮可用', await evaluate("!document.querySelector('[data-pet-emotion=happy]').disabled && !document.querySelector('[data-pet-state=speaking]').disabled"));
  await evaluate("document.querySelector('[data-pet-focus=face]').click(); document.querySelector('[data-pet-emotion=happy]').click(); document.querySelector('#pet-preview').scrollIntoView({block:'center'})"); await sleep(600);
  const preview = await command('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(output, 'packaged-preview.png'), Buffer.from(preview.data, 'base64'));
  await evaluate("document.querySelector('#settings-close').click()");
  check('关闭预览释放画布', await evaluate("document.querySelectorAll('#pet-preview canvas').length === 0"));
  check('实际窗口无未处理 JavaScript 异常', errors.length === 0);
  await evaluate('setTimeout(() => window.companion.quitApp(), 50); true');
  const deadline = Date.now() + 10000;
  while (!exited && Date.now() < deadline) await sleep(100);
  check('包内程序正常退出', exited && child.exitCode === 0);
  fs.writeFileSync(path.join(output, 'packaged-acceptance.json'), JSON.stringify({ passed: true, version: expectedVersion, checks, errors }, null, 2));
  console.log('Packaged application acceptance passed:', checks.length, 'checks');
} catch (error) {
  fs.writeFileSync(path.join(output, 'packaged-acceptance.json'), JSON.stringify({ passed: false, version: expectedVersion, checks, errors, error: error.message }, null, 2));
  console.error(error); process.exitCode = 1;
} finally {
  ws?.close(); for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error('verification ended')); }
  if (!exited) child.kill();
  await Promise.race([closed, sleep(3000)]);
  child.stdout.unpipe(logs); child.stderr.unpipe(logs);
  logs.end();
  fs.rmSync(profile, { recursive: true, force: true });
}
}
await main().catch((error) => {
  fs.writeFileSync(path.join(output, 'packaged-acceptance.json'), JSON.stringify({ passed: false, error: error.message }, null, 2));
  console.error(error); process.exitCode = 1;
});
