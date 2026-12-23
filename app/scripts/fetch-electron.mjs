// 手动下载并解压 Electron 运行时到 node_modules/electron/dist(国内镜像)
import { createWriteStream, existsSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { execSync } from 'node:child_process';

const pkg = JSON.parse((await import('node:fs')).readFileSync('./node_modules/electron/package.json', 'utf8'));
const ver = pkg.version;
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const url = `https://npmmirror.com/mirrors/electron/v${ver}/electron-v${ver}-win32-${arch}.zip`;
const out = `.cache/electron-v${ver}-win32-${arch}.zip`;

console.log('[get-electron]', ver, url);
if (!existsSync('.cache')) (await import('node:fs')).mkdirSync('.cache');

let lastPct = -10;
const res = await fetch(url);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const total = Number(res.headers.get('content-length') || 0);

const stream = Readable.fromWeb(res.body);
let received = 0;
stream.on('data', (c) => {
  const pct = total ? Math.floor((received += c.length) / total * 100) : 0;
  if (pct >= lastPct + 10 && pct < 100) {
    lastPct = pct;
    console.log(`  ${pct}%`);
  }
});
await pipeline(stream, createWriteStream(out));
console.log('下载完成:', out);

// 解包(node:zip 在 Node24 无内置,退回 PowerShell Expand-Archive)
execSync(`powershell -NoProfile -Command "Expand-Archive -Force '${out}' 'node_modules\\electron\\dist'"`, { stdio: 'inherit' });
(await import('node:fs')).writeFileSync('node_modules/electron/path.txt', 'electron.exe');
console.log('解压完成,path.txt 已写入');
