#!/usr/bin/env node
/**
 * 连续运行测量:默认 8 小时,记录内存、CPU 和重连次数。
 * 使用独立配置目录,不读真实密钥和记忆。
 *
 *   node scripts/measure-soak.mjs
 *   node scripts/measure-soak.mjs --minutes 1 --interval 10 --mode demo
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || idx + 1 >= process.argv.length) return fallback;
  return process.argv[idx + 1];
}

const electron = arg('--exe', '') || require('electron');

const hours = Number(arg('--hours', '8'));
const minutes = arg('--minutes', '');
const intervalSec = Math.max(5, Number(arg('--interval', '60')) || 60);
const mode = String(arg('--mode', 'local'));
const durationMs = minutes !== ''
  ? Math.max(0.25, Number(minutes) || 1) * 60 * 1000
  : Math.max(0.05, hours) * 60 * 60 * 1000;

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.join(root, 'docs', `validation-soak-${stamp}`);
fs.mkdirSync(outDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-soak-profile-'));
const samplesPath = path.join(outDir, 'samples.jsonl');
const summaryPath = path.join(outDir, 'summary.json');
const runtimeLog = path.join(outDir, 'runtime.log');
fs.writeFileSync(samplesPath, '');

fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify({
  mode,
  localPipeline: { autoStart: mode === 'local' },
  ui: { petMode: true, petSkin: 'bundled/vrm-sample', alwaysOnTop: false, startMinimized: false },
}, null, 2));

const env = { ...process.env, COMPANION_TEST_PROFILE: profile, COMPANION_DEBUG: '1' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.VITE_DEV_SERVER_URL;

const launchArgs = arg('--exe', '') ? [] : ['.'];
const child = spawn(electron, launchArgs, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const logs = fs.createWriteStream(runtimeLog);
child.stdout.pipe(logs, { end: false });
child.stderr.pipe(logs, { end: false });

let exited = false;
let exitCode = null;
child.once('exit', (code) => { exited = true; exitCode = code; });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function ps(command) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || 'powershell failed');
  return String(result.stdout || '').trim();
}

function processTree(rootPid) {
  const raw = ps(`
    $all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name
    $want = New-Object 'System.Collections.Generic.HashSet[int]'
    [void]$want.Add(${Number(rootPid)})
    $changed = $true
    while ($changed) {
      $changed = $false
      foreach ($p in $all) {
        if ($want.Contains([int]$p.ParentProcessId) -and -not $want.Contains([int]$p.ProcessId)) {
          [void]$want.Add([int]$p.ProcessId)
          $changed = $true
        }
      }
    }
    $ids = @($want)
    Get-Process -Id $ids -ErrorAction SilentlyContinue |
      Select-Object Id,ProcessName,CPU,WorkingSet64,PrivateMemorySize64 |
      ConvertTo-Json -Compress
  `);
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function countReconnects() {
  const texts = [];
  const logDir = path.join(profile, 'logs');
  if (fs.existsSync(logDir)) {
    for (const name of fs.readdirSync(logDir)) {
      if (/^companion-\d{8}\.log$/.test(name)) texts.push(fs.readFileSync(path.join(logDir, name), 'utf8'));
    }
  }
  if (fs.existsSync(runtimeLog)) texts.push(fs.readFileSync(runtimeLog, 'utf8'));
  const blob = texts.join('\n');
  const matches = blob.match(/重连|reconnect(?:ing|ed)?/gi) || [];
  return matches.length;
}

function summarize(samples) {
  if (!samples.length) return null;
  const cpu = samples.map((s) => s.cpuPercentOfOneCore);
  const ws = samples.map((s) => s.workingSetMB);
  const priv = samples.map((s) => s.privateMB);
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const max = (arr) => Math.max(...arr);
  return {
    samples: samples.length,
    cpuPercentOfOneCore: { avg: Number(avg(cpu).toFixed(2)), max: Number(max(cpu).toFixed(2)) },
    workingSetMB: { avg: Number(avg(ws).toFixed(1)), max: Number(max(ws).toFixed(1)) },
    privateMB: { avg: Number(avg(priv).toFixed(1)), max: Number(max(priv).toFixed(1)) },
    reconnects: samples.at(-1).reconnects,
    processes: samples.at(-1).processes,
  };
}

async function main() {
  const startedAt = Date.now();
  const samples = [];
  let prevCpu = null;
  let prevAt = null;

  const readyDeadline = Date.now() + (mode === 'local' ? 180000 : 45000);
  while (Date.now() < readyDeadline) {
    if (exited) throw new Error('应用在测量开始前退出, code=' + exitCode);
    const log = fs.existsSync(runtimeLog) ? fs.readFileSync(runtimeLog, 'utf8') : '';
    if (/app ready/.test(log) || fs.existsSync(path.join(profile, 'logs'))) break;
    await sleep(500);
  }
  await sleep(8000);

  console.log('[soak] profile', profile);
  console.log('[soak] durationMs', durationMs, 'intervalSec', intervalSec, 'mode', mode);

  while (Date.now() - startedAt < durationMs) {
    if (exited) throw new Error('应用在测量中途退出, code=' + exitCode);
    const now = Date.now();
    const procs = processTree(child.pid);
    const cpuSeconds = procs.reduce((sum, p) => sum + (Number(p.CPU) || 0), 0);
    const workingSetMB = procs.reduce((sum, p) => sum + (Number(p.WorkingSet64) || 0), 0) / (1024 * 1024);
    const privateMB = procs.reduce((sum, p) => sum + (Number(p.PrivateMemorySize64) || 0), 0) / (1024 * 1024);
    let cpuPercentOfOneCore = 0;
    if (prevCpu != null && prevAt != null) {
      const dt = (now - prevAt) / 1000;
      cpuPercentOfOneCore = dt > 0 ? ((cpuSeconds - prevCpu) / dt) * 100 : 0;
    }
    const sample = {
      at: new Date(now).toISOString(),
      elapsedSec: Math.round((now - startedAt) / 1000),
      processes: procs.length,
      cpuSeconds: Number(cpuSeconds.toFixed(2)),
      cpuPercentOfOneCore: Number(cpuPercentOfOneCore.toFixed(2)),
      cpuPercentOfMachine: Number((cpuPercentOfOneCore / os.cpus().length).toFixed(2)),
      workingSetMB: Number(workingSetMB.toFixed(1)),
      privateMB: Number(privateMB.toFixed(1)),
      reconnects: countReconnects(),
    };
    samples.push(sample);
    fs.appendFileSync(samplesPath, JSON.stringify(sample) + '\n');
    console.log('[soak]', sample.elapsedSec + 's', 'cpu', sample.cpuPercentOfOneCore + '%', 'ws', sample.workingSetMB + 'MB', 'reconnects', sample.reconnects);
    prevCpu = cpuSeconds;
    prevAt = now;
    const remain = durationMs - (Date.now() - startedAt);
    if (remain <= 0) break;
    await sleep(Math.min(intervalSec * 1000, remain));
  }

  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    mode,
    intervalSec,
    profile,
    logicalCpus: os.cpus().length,
    ...summarize(samples.filter((s) => s.elapsedSec >= 8)),
  };
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  console.log('[soak] summary', summaryPath);
}

try {
  await main();
} catch (err) {
  console.error('[soak]', err.message || err);
  process.exitCode = 1;
} finally {
  try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
  await sleep(1500);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
}
