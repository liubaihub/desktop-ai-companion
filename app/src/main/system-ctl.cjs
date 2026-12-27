'use strict';
/**
 * system-ctl.cjs —— Windows 系统控制(音量/亮度/媒体键/锁屏/窗口管理)
 *
 * v2:常驻 PowerShell 子进程。
 *  - 进程启动时一次性编译 keybd_event + Core Audio(IAudioEndpointVolume)类型,
 *    之后每条指令只是往 stdin 写一行 base64 脚本,免去反复 Add-Type / 起进程的开销,
 *    音量/媒体键等指令从 ~500ms 级降到几十毫秒。
 *  - 音量绝对设置 / 静音 / 查询走 Core Audio(精确到 1%,可读状态);
 *    COM 不可用时自动回退虚拟键方案。亮度走 WMI,其余走虚拟键 / Shell COM。
 *  - 关机、重启走独立的 powerShutdown/powerRestart/powerCancel:统一 shutdown.exe
 *    延迟排程(默认 30s)+ 可撤销(/a),二次确认由上层渲染层把关,绝不立即关机。
 *  - 全部脚本由本文件拼接,不执行任意 shell 命令。
 *
 * 统一返回 { ok, ... };调用方负责转成口语化反馈。
 */

const { execFile, spawn } = require('node:child_process');

const PERSISTENT_TIMEOUT_MS = 15000;
// 部分机器上 Add-Type 编译 >8s(杀软/磁盘冷启动放大):看门狗误杀会让常驻进程永远起不来,
// 每条指令都退化成"一次性进程+重新编译"的慢路径(实测 9-10s/条)。放宽到 30s 并配合启动预热。
const INIT_TIMEOUT_MS = 30000;

// 日志钩子(main.cjs 注入 logger),初始化/命令耗时落文件日志
let _log = () => {};
function setSysctlLog(fn) {
  _log = typeof fn === 'function' ? fn : () => {};
}

// ---------- 一次性编译的 C# 类型(虚拟键 + Core Audio) ----------
const KEY_ADD_TYPE =
  "Add-Type -Namespace W -Name K -MemberDefinition '[DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);'";

const FG_CS = `
using System;
using System.Text;
using System.Runtime.InteropServices;
public class CompanionFg {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
`;

const CORE_AUDIO_CS = `
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
  int RegisterControlChangeNotify(IntPtr Notify);
  int UnregisterControlChangeNotify(IntPtr Notify);
  int GetChannelCount(out int ChannelCount);
  int SetMasterVolumeLevel(float fLevelDB, Guid EventContext);
  int SetMasterVolumeLevelScalar(float fLevel, Guid EventContext);
  int GetMasterVolumeLevel(out float pfLevelDB);
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int SetChannelVolumeLevel(uint nChannel, float fLevelDB, Guid EventContext);
  int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, Guid EventContext);
  int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
  int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
  int SetMute(int bMute, Guid EventContext);
  int GetMute(out int pbMute);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
  int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
  int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
  int GetState(out int pdwState);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDevice ppDevice);
  int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject { }
`;

/** 常驻进程初始化:编译类型 + 定义 Core Audio 端点获取函数 + 命令读取循环 */
const INIT_SCRIPT = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::InputEncoding = [Text.Encoding]::UTF8`,
  `[Console]::OutputEncoding = [Text.Encoding]::UTF8`,
  KEY_ADD_TYPE,
  `Add-Type @'\n${CORE_AUDIO_CS}\n'@`,
  `Add-Type @'\n${FG_CS}\n'@`,
  `function Get-VolEndpoint {`,
  `  $en = New-Object MMDeviceEnumeratorComObject`,
  `  $dev = $null`,
  `  $null = $en.GetDefaultAudioEndpoint(0, 1, [ref]$dev)`,
  `  $iid = [Guid]::new('5CDF2C82-841E-4546-9722-0CF74078229A')`,
  `  $ep = $null`,
  `  $null = $dev.Activate([ref]$iid, 1, [IntPtr]::Zero, [ref]$ep)`,
  `  return $ep`,
  `}`,
  `Write-Output '__READY__'`,
  `while ($line = [Console]::In.ReadLine()) {`,
  `  if ([string]::IsNullOrWhiteSpace($line)) { continue }`,
  `  try {`,
  `    $parts = $line.Split(' ', 2)`,
  `    $id = $parts[0]`,
  `    $b64 = $parts[1]`,
  `    $result = $null`,
  `    $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))`,
  `    . ([scriptblock]::Create($script))`,
  `    Write-Output ('RESULT ' + $id + ' ' + ($result -join '|'))`,
  `  } catch {`,
  `    Write-Output ('FAIL ' + $_.Exception.Message)`,
  `  }`,
  `}`,
].join('\n');

// ---------- 常驻进程管理 ----------
let _ps = null;
let _psReady = false;
let _psBusy = false;
let _psResp = null; // 当前在途命令 { resolve, reject, timer }
let _psQueue = [];
let _seq = 0;
let _initTimer = null;
let _initStart = 0;
let _psDisabled = false; // 连续初始化失败熔断:本会话不再尝试常驻,全部走一次性进程
let _initFails = 0;

function _failAll(msg) {
  if (_psResp) {
    clearTimeout(_psResp.timer);
    _psResp.reject(new Error(msg));
    _psResp = null;
  }
  _psBusy = false;
  const q = _psQueue;
  _psQueue = [];
  for (const j of q) j.reject(new Error(msg));
}

function ensureProcess() {
  if (_psDisabled) return;
  if (_ps && _ps.exitCode === null) return;
  _ps = null;
  _psReady = false;
  _initStart = Date.now();
  try {
    // 用 -EncodedCommand(base64-UTF16LE)而不是 `-Command -`(stdin):
    // stdin 交互式解析会卡死在多行 here-string 上,初始化永远不 READY,
    // 看门狗每 30s 杀一次进程,每条指令都退化成"重新编译"并白烧 CPU(实测踩坑)
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(INIT_SCRIPT, 'utf16le').toString('base64'),
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    let errTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-1500);
    });
    child.on('exit', () => {
      if (!_psReady) {
        _initFails += 1;
        _log('warn', `[sysctl] 常驻进程初始化失败(第 ${_initFails} 次): ${errTail.trim().slice(-300) || '无输出'}`);
        if (_initFails >= 2) {
          _psDisabled = true;
          _log('warn', '[sysctl] 连续初始化失败,本会话禁用常驻进程,全部走一次性进程');
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(_initTimer);
      _psReady = false;
      _ps = null;
      _failAll(`powershell 启动失败: ${err.message}`);
    });
    child.on('exit', () => {
      clearTimeout(_initTimer);
      _psReady = false;
      _ps = null;
      _failAll('powershell 进程已退出');
    });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) handleLine(line);
      }
    });
    _ps = child;
    // 初始化看门狗:长时间没 READY(如 Add-Type 编译失败)则放弃常驻,走一次性回退
    clearTimeout(_initTimer);
    _initTimer = setTimeout(() => {
      if (!_psReady) {
        try {
          _ps?.kill();
        } catch {}
        _psReady = false;
        _ps = null;
        _log('warn', `[sysctl] 常驻进程初始化超时(${INIT_TIMEOUT_MS}ms),本条退一次性进程`);
        _failAll('powershell 初始化超时');
      }
    }, INIT_TIMEOUT_MS);
  } catch (err) {
    _ps = null;
    _failAll(`powershell 启动失败: ${err.message}`);
  }
}

function handleLine(line) {
  if (line === '__READY__') {
    clearTimeout(_initTimer);
    _psReady = true;
    _log('info', `[sysctl] 常驻进程就绪(编译耗时 ${Date.now() - _initStart}ms)`);
    pumpQueue();
    return;
  }
  if (line.startsWith('RESULT ') || line.startsWith('FAIL ')) {
    const job = _psResp;
    _psResp = null;
    _psBusy = false;
    if (job) {
      clearTimeout(job.timer);
      const payload = line.slice(6).trim();
      if (line.startsWith('RESULT ')) {
        _log('info', `[sysctl] 命令 ${job.id} 完成(耗时 ${Date.now() - (job.t0 || 0)}ms)`);
        job.resolve(payload);
      } else {
        _log('warn', `[sysctl] 命令 ${job.id} 脚本失败: ${payload.slice(0, 80)}`);
        job.reject(new Error(`SCRIPT:${payload}`));
      }
    }
    pumpQueue();
  }
  // 其它行(脚本意外输出)忽略
}

function pumpQueue() {
  if (_psDisabled) {
    // 熔断:不再尝试常驻,排队中的请求直接转一次性路径(run 的回退逻辑接管)
    const q = _psQueue;
    _psQueue = [];
    for (const j of q) j.reject(new Error('persistent disabled'));
    return;
  }
  while (_psQueue.length && !_psBusy) {
    ensureProcess();
    if (!_psReady) break; // READY 后再继续(handleLine 会再调 pumpQueue)
    const job = _psQueue.shift();
    job.t0 = Date.now();
    _psBusy = true;
    _psResp = job;
    const line = `${job.id} ${Buffer.from(job.script, 'utf8').toString('base64')}\n`;
    try {
      _ps.stdin.write(line);
    } catch (err) {
      _psBusy = false;
      _psResp = null;
      job.reject(new Error(`写入失败: ${err.message}`));
      continue;
    }
    job.timer = setTimeout(() => {
      _psBusy = false;
      _psResp = null;
      try {
        _ps?.kill();
      } catch {}
      _psReady = false;
      _ps = null;
      job.reject(new Error('system-ctl 执行超时'));
      pumpQueue();
    }, PERSISTENT_TIMEOUT_MS);
  }
}

function psRequest(script) {
  return new Promise((resolve, reject) => {
    _psQueue.push({ id: `c${++_seq}`, script, resolve, reject, timer: null });
    pumpQueue();
  });
}

/** 主执行路径:常驻进程优先,失败时回退一次性脚本 */
async function run(primary, fallback) {
  try {
    const out = await psRequest(primary);
    return { ok: true, out };
  } catch (err) {
    const msg = String(err.message || '');
    if (msg.startsWith('SCRIPT:')) {
      if (fallback) return psOnce(fallback);
      return { ok: false, error: msg.slice(7) };
    }
    if (fallback) return psOnce(fallback);
    return { ok: false, error: msg };
  }
}

/** 一次性 PowerShell(回退路径):每条命令独立进程 */
function psOnce(script, timeoutMs = PERSISTENT_TIMEOUT_MS) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        const out = String(stdout || '').trim();
        _log('info', `[sysctl] 一次性进程命令完成(耗时 ${Date.now() - t0}ms)`);
        if (err && !out) resolve({ ok: false, out, error: String(err.message || '').trim() });
        else resolve({ ok: !out.startsWith('ERR'), out });
      }
    );
  });
}

// ---------- 虚拟键(音量/媒体/窗口) ----------
// codes: [vk, flags] 对;0=按下 2=抬起;gapMs>0 时每个完整按键后暂停(保证计步)

const VK_VOL_MUTE = 0xad;
const VK_VOL_DOWN = 0xae;
const VK_VOL_UP = 0xaf;

const tap = (vk) => [
  [vk, 0],
  [vk, 2],
];

function volTaps(vk, n) {
  const codes = [];
  for (let i = 0; i < n; i++) codes.push(...tap(vk));
  return codes;
}

/** 常驻进程用:类型已编译,直接调 keybd_event,结果写 $result */
function keyScript(codes, { gapMs = 0 } = {}) {
  const parts = [];
  for (const [vk, f] of codes) {
    parts.push(`[W.K]::keybd_event(${vk},0,${f},[UIntPtr]::Zero)`);
    if (f === 2 && gapMs > 0) parts.push(`Start-Sleep -Milliseconds ${gapMs}`);
  }
  parts.push(`$result = 'OK'`);
  return parts.join('; ');
}

/** 一次性回退用:自带 Add-Type,结果写 stdout */
function keyScriptOneShot(codes, { gapMs = 0 } = {}) {
  const parts = [KEY_ADD_TYPE];
  for (const [vk, f] of codes) {
    parts.push(`[W.K]::keybd_event(${vk},0,${f},[UIntPtr]::Zero)`);
    if (f === 2 && gapMs > 0) parts.push(`Start-Sleep -Milliseconds ${gapMs}`);
  }
  parts.push("Write-Output 'OK'");
  return parts.join('; ');
}

const volumeUp = async () => {
  const r = await run(keyScript(volTaps(VK_VOL_UP, 5), { gapMs: 12 }), keyScriptOneShot(volTaps(VK_VOL_UP, 5), { gapMs: 12 }));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};
const volumeDown = async () => {
  const r = await run(keyScript(volTaps(VK_VOL_DOWN, 5), { gapMs: 12 }), keyScriptOneShot(volTaps(VK_VOL_DOWN, 5), { gapMs: 12 }));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};

/** 绝对音量:Core Audio 一次到位;COM 不可用回退"压到0再升"虚拟键 */
async function volumeSet(percent) {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const primary = [
    '$ep = Get-VolEndpoint',
    `$null = $ep.SetMasterVolumeLevelScalar([single]${p / 100}, [Guid]::Empty)`,
    `$result = 'VOL:' + ${p}`,
  ].join('\n');
  const fallback = keyScriptOneShot([...volTaps(VK_VOL_DOWN, 50), ...volTaps(VK_VOL_UP, Math.round(p / 2))], { gapMs: 6 });
  const r = await run(primary, fallback);
  if (!r.ok) return { ok: false, error: r.error || r.out };
  const m = String(r.out || '').match(/VOL:(\d+)/);
  return { ok: true, value: m ? parseInt(m[1], 10) : p };
}

/** 静音开关:Core Audio 读状态再翻转(虚拟键是纯切换,无法确认状态) */
async function volumeMuteToggle() {
  const primary = [
    '$ep = Get-VolEndpoint',
    '$m = 0',
    '$null = $ep.GetMute([ref]$m)',
    '$n = 1 - $m',
    '$null = $ep.SetMute($n, [Guid]::Empty)',
    "$result = 'MUTE:' + $n",
  ].join('\n');
  const r = await run(primary, keyScriptOneShot(tap(VK_VOL_MUTE)));
  if (!r.ok) return { ok: false, error: r.error || r.out };
  return { ok: true, muted: String(r.out).includes('MUTE:1') };
}

async function volumeUnmute() {
  const primary = [
    '$ep = Get-VolEndpoint',
    '$null = $ep.SetMute(0, [Guid]::Empty)',
    "$result = 'OK'",
  ].join('\n');
  const r = await run(primary, keyScriptOneShot(tap(VK_VOL_UP)));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
}

/** 查询当前音量(0-100) */
async function volumeGet() {
  const r = await run([
    '$ep = Get-VolEndpoint',
    '$lv = 0.0',
    '$null = $ep.GetMasterVolumeLevelScalar([ref]$lv)',
    "$result = 'VOL:' + [int][math]::Round($lv * 100)",
  ].join('\n'));
  const m = r.ok ? String(r.out || '').match(/VOL:(\d+)/) : null;
  return m ? { ok: true, value: parseInt(m[1], 10) } : { ok: false, error: r.error || r.out || '音量查询失败' };
}

// ---------- 媒体键 / 窗口 ----------
const mediaPlayPause = async () => {
  const r = await run(keyScript(tap(0xb3)), keyScriptOneShot(tap(0xb3)));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};
const mediaNext = async () => {
  const r = await run(keyScript(tap(0xb0)), keyScriptOneShot(tap(0xb0)));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};
const mediaPrev = async () => {
  const r = await run(keyScript(tap(0xb1)), keyScriptOneShot(tap(0xb1)));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};

/** Alt+Tab 切换窗口 */
const switchWindow = async () => {
  const codes = [[0x12, 0], ...tap(0x09), [0x12, 2]];
  const r = await run(keyScript(codes), keyScriptOneShot(codes));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};

function hwndToKey(value) {
  if (value == null || value === '') return '';
  if (Buffer.isBuffer(value)) {
    if (value.length >= 8) return value.readBigUInt64LE(0).toString();
    if (value.length >= 4) return String(value.readUInt32LE(0));
    return '';
  }
  const raw = String(value).trim().replace(/^HWND:/i, '');
  if (!raw) return '';
  try {
    return /^0x/i.test(raw) ? BigInt(raw).toString() : BigInt(raw).toString();
  } catch {
    return raw;
  }
}

function isOwnForegroundWindow(fgHwnd, ownHwnds = []) {
  const fg = hwndToKey(fgHwnd);
  if (!fg) return false;
  return (ownHwnds || []).some((hwnd) => hwndToKey(hwnd) === fg);
}

function coversDisplay(rect, display, slack = 8) {
  if (!rect || !display) return false;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.width);
  const h = Number(rect.height);
  if (![x, y, w, h, display.x, display.y, display.width, display.height].every(Number.isFinite)) return false;
  return x <= display.x + slack
    && y <= display.y + slack
    && x + w >= display.x + display.width - slack
    && y + h >= display.y + display.height - slack;
}

let _ownHwndProvider = () => [];
function setOwnHwndProvider(fn) {
  _ownHwndProvider = typeof fn === 'function' ? fn : () => [];
}

function fgQueryScript({ oneShot = false } = {}) {
  const body = [
    '$h = [CompanionFg]::GetForegroundWindow()',
    '$sb = New-Object System.Text.StringBuilder 512',
    '[void][CompanionFg]::GetWindowText($h, $sb, $sb.Capacity)',
    '$r = New-Object CompanionFg+RECT',
    '[void][CompanionFg]::GetWindowRect($h, [ref]$r)',
    "$line = ('FG:{0}|{1}|{2}|{3}|{4}|{5}' -f $h.ToInt64(), $r.Left, $r.Top, $r.Right, $r.Bottom, ($sb.ToString() -replace '[\\r\\n|]',' '))",
  ];
  if (oneShot) {
    return [`Add-Type @'\n${FG_CS}\n'@`, ...body, 'Write-Output $line'].join('\n');
  }
  return [...body, '$result = $line'].join('; ');
}

function parseForegroundInfo(out) {
  const m = String(out || '').match(/FG:(-?\d+)\|(-?\d+)\|(-?\d+)\|(-?\d+)\|(-?\d+)\|(.*)$/);
  if (!m) return null;
  const left = Number(m[2]);
  const top = Number(m[3]);
  const right = Number(m[4]);
  const bottom = Number(m[5]);
  return {
    hwnd: m[1],
    title: m[6] || '',
    rect: { x: left, y: top, width: right - left, height: bottom - top },
  };
}

async function getForegroundWindowInfo() {
  const r = await run(fgQueryScript(), fgQueryScript({ oneShot: true }));
  return parseForegroundInfo(r.ok ? r.out : '');
}

/** Alt+F4 关闭前台窗口;前台是桌面伴侣自己时拒绝 */
const closeForegroundWindow = async () => {
  try {
    const info = await getForegroundWindowInfo();
    if (info && (isOwnForegroundWindow(info.hwnd, _ownHwndProvider()) || /AI 桌面伴侣|AI 语音助手/.test(info.title))) {
      return { ok: false, error: 'SELF' };
    }
  } catch {}
  const codes = [[0x12, 0], ...tap(0x73), [0x12, 2]];
  const r = await run(keyScript(codes), keyScriptOneShot(codes));
  return r.ok ? { ok: true } : { ok: false, error: r.error || r.out };
};

// ---------- 亮度(WMI;部分台式机/外接屏不支持返回 UNSUPPORTED) ----------
function briScript(op) {
  return [
    "$ErrorActionPreference='Stop'",
    '$m = Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods',
    'if (-not $m) { $result = \'UNSUPPORTED\' } else {',
    '$cur = (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1).CurrentBrightness',
    op,
    '}',
  ].join('\n');
}

function parseBriOut(out) {
  const m = String(out || '').match(/BRI:(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

async function brightnessGet() {
  const r = await run(briScript("$result = 'BRI:' + [int]$cur"));
  const v = parseBriOut(r.ok ? r.out : '');
  return v === null ? { ok: false, error: r.error || r.out || 'UNSUPPORTED' } : { ok: true, value: v };
}

async function brightnessSet(percent) {
  const p = Math.max(0, Math.min(100, Math.round(percent)));
  const r = await run(
    briScript(
      `foreach ($i in $m) { $null = Invoke-CimMethod -InputObject $i -MethodName WmiSetBrightness -Arguments @{ Timeout = 0; Brightness = ${p} } }; $result = 'BRI:' + ${p}`
    )
  );
  const v = parseBriOut(r.ok ? r.out : '');
  return v === null ? { ok: false, error: r.error || r.out || 'UNSUPPORTED' } : { ok: true, value: v };
}

async function brightnessStep(delta) {
  const sign = delta >= 0 ? '+' : '';
  const r = await run(
    briScript(
      `$n=[Math]::Max(0,[Math]::Min(100,[int]$cur${sign}${delta})); foreach ($i in $m) { $null = Invoke-CimMethod -InputObject $i -MethodName WmiSetBrightness -Arguments @{ Timeout = 0; Brightness = $n } }; $result = 'BRI:' + $n`
    )
  );
  const v = parseBriOut(r.ok ? r.out : '');
  return v === null ? { ok: false, error: r.error || r.out || 'UNSUPPORTED' } : { ok: true, value: v };
}

const brightnessUp = () => brightnessStep(10);
const brightnessDown = () => brightnessStep(-10);

// ---------- 开始菜单全量应用(Get-StartApps:UWP + 传统,「打开X」最后一级匹配) ----------
/** 解析 Get-StartApps 的「Name\tAppID」行文本(纯函数,便于单测) */
function parseStartApps(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line) continue;
    const i = line.indexOf('\t');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    const appid = line.slice(i + 1).trim();
    if (name && appid) out.push({ name, appid });
  }
  return out;
}

// Get-StartApps 结果是数百行多行文本,而常驻进程协议按 \n 分行读取 —— 明文回传会被拆碎,
// 只有第一行能到达 JS(实测列表残缺导致"应用明明存在却说找不到")。必须 base64 单行回传。
const STARTAPPS_INNER =
  '(Get-StartApps | ForEach-Object { [string]$_.Name + [char]9 + [string]$_.AppID }) -join [char]10';
const STARTAPPS_SCRIPT = `$result = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((${STARTAPPS_INNER})))`;

/** 解码 base64 载荷并解析应用列表(纯函数,便于单测) */
function decodeStartAppsPayload(b64) {
  return parseStartApps(Buffer.from(String(b64 || ''), 'base64').toString('utf8'));
}

const APPS_CACHE_TTL_MS = 120000;
let _appsCache = { at: 0, list: [] };

/** 枚举开始菜单全部应用(含 UWP 商店应用);2 分钟缓存;空数组表示枚举不可用 */
async function startAppsList({ refresh = false } = {}) {
  if (!refresh && _appsCache.list.length && Date.now() - _appsCache.at < APPS_CACHE_TTL_MS) {
    return _appsCache.list;
  }
  const r = await run(STARTAPPS_SCRIPT, STARTAPPS_SCRIPT);
  if (!r.ok) return _appsCache.list; // 失败时退旧缓存(可能为空)
  const list = decodeStartAppsPayload(r.out);
  if (list.length) _appsCache = { at: Date.now(), list };
  return list;
}

/** 启动预热:提前完成常驻进程的 Add-Type 编译,不让第一次语音指令承担 9-10s 编译开销 */
async function warmup() {
  ensureProcess();
}

/** 按 AppID 打开:UWP 走 shell:appsFolder,传统程序的 AppID 是 .lnk 路径直接交给 explorer */
async function openStartApp(appid) {
  const id = String(appid || '');
  if (!id) return { ok: false, error: 'empty appid' };
  return new Promise((resolve) => {
    const arg = /\.lnk$/i.test(id) ? id : `shell:appsFolder\\${id}`;
    const p = spawn('explorer.exe', [arg], { windowsHide: true, detached: true });
    p.on('error', (err) => resolve({ ok: false, error: err.message }));
    p.unref();
    resolve({ ok: true });
  });
}

// ---------- 其它系统操作 ----------
async function lockScreen() {
  return new Promise((resolve) => {
    const p = spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, detached: true });
    p.on('error', (err) => resolve({ ok: false, error: err.message }));
    p.unref();
    resolve({ ok: true });
  });
}

async function minimizeAll() {
  const r = await run("(New-Object -ComObject Shell.Application).MinimizeAll(); $result = 'OK'");
  return r.ok && String(r.out).includes('OK') ? { ok: true } : { ok: false, error: r.error || r.out };
}

// ---------- 电源(关机 / 重启 / 取消) ----------
// 安全设计:绝不立即关机。统一用 shutdown.exe 排程 delaySec 秒(给用户反悔窗口),
// 期间可用 powerCancel() 执行 shutdown /a 撤销。参数全部写死,不接受外部命令拼接。
function runShutdown(args) {
  return new Promise((resolve) => {
    execFile(
      'shutdown.exe',
      args,
      { timeout: 8000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: String(err.message || '').trim() || 'shutdown 调用失败' });
          return;
        }
        resolve({ ok: true, out: String(stdout || '').trim(), errText: String(stderr || '').trim() });
      }
    );
  });
}

/** 排程关机:delaySec 秒后关机,可撤销 */
async function powerShutdown(delaySec = 30) {
  const t = Math.max(0, Math.round(delaySec));
  return runShutdown(['/s', '/t', String(t), '/c', 'AI 桌面伴侣:语音确认后排程,说"取消关机"可撤销']);
}

/** 排程重启:delaySec 秒后重启,可撤销 */
async function powerRestart(delaySec = 30) {
  const t = Math.max(0, Math.round(delaySec));
  return runShutdown(['/r', '/t', String(t), '/c', 'AI 桌面伴侣:语音确认后排程,说"取消重启"可撤销']);
}

/** 撤销已排程的关机/重启(shutdown /a);没有待执行计划时系统会报错,属正常 */
async function powerCancel() {
  return runShutdown(['/a']);
}

/** 退出时回收常驻进程,避免残留孤儿 powershell */
function dispose() {
  try {
    if (_ps && _ps.exitCode === null) _ps.kill();
  } catch {}
  _ps = null;
  _psReady = false;
  _psBusy = false;
  _psResp = null;
  _psQueue = [];
}
process.on('exit', dispose);

module.exports = {
  volumeGet,
  volumeSet,
  volumeUp,
  volumeDown,
  volumeMuteToggle,
  volumeUnmute,
  brightnessGet,
  brightnessSet,
  brightnessUp,
  brightnessDown,
  mediaPlayPause,
  mediaNext,
  mediaPrev,
  switchWindow,
  closeForegroundWindow,
  hwndToKey,
  isOwnForegroundWindow,
  coversDisplay,
  setOwnHwndProvider,
  getForegroundWindowInfo,
  lockScreen,
  minimizeAll,
  setSysctlLog,
  warmup,
  parseStartApps,
  decodeStartAppsPayload,
  startAppsList,
  openStartApp,
  powerShutdown,
  powerRestart,
  powerCancel,
  dispose,
};
