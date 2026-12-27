'use strict';
/**
 * backend-supervisor.cjs —— 本地语音管线(WS 8797)自动拉起与守护。
 *
 * 设计要点:
 * 1. 只管一个进程:backend/.venv 的 python -m app.server_v2(耳+嘴)。
 *    RVC 变声(5050)由该 Python 服务在需要时自行拉起,这里不重复管理。
 * 2. 启动前先 TCP 探活 8797:已在监听(用户手动 run.bat / 上次残留)就不重复拉起。
 * 3. 就绪判定双保险:stdout 出现 LOCAL_PIPELINE_READY,或端口轮询可连
 *    (WS 在模型懒加载之前就 bind,故端口通常秒开,模型随后端 'start' 再加载)。
 * 4. 异常退出按指数退避自动重启(限频),应用退出时 taskkill /T /F 收掉整棵进程树
 *    (含 Python 自行拉起的 RVC 孙子进程),不留孤儿占端口。
 *
 * 纯逻辑函数(候选目录 / 解析 backend / 退避)单独导出,便于单测,不依赖 Electron。
 */

const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn, execFile, spawnSync } = require('node:child_process');
const { WebSocket } = require('ws');

const DEFAULT_PORT = 8797;
const DEFAULT_HOST = '127.0.0.1';
const READY_MARKER = 'LOCAL_PIPELINE_READY';
const MODULE_ENTRY = ['-m', 'app.server_v2'];

/**
 * 生成 backend 目录候选(去重保序)。安装版与开发版目录布局不同,且本机 backend 体积
 * 巨大(venv+模型 7GB+)不随安装包分发,故显式配置 localPipeline.backendDir 优先级最高。
 * @param {object} ctx
 * @param {string} [ctx.explicitDir] 用户配置 localPipeline.backendDir
 * @param {boolean} ctx.isPackaged app.isPackaged
 * @param {string} [ctx.resourcesPath] process.resourcesPath(安装版)
 * @param {string} [ctx.userDataPath] app.getPath('userData')
 * @param {string} [ctx.appPath] app.getAppPath()(开发版项目根或 asar)
 */
/** 端口开着不等于就是本应用的语音后端。连上后必须收到 protocol 2 的 hello。 */
function probeBackendIdentity({ host = DEFAULT_HOST, port = DEFAULT_PORT, token = '', timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const query = token ? `?token=${encodeURIComponent(token)}` : '';
    let sock;
    try {
      sock = new WebSocket(`ws://${host}:${port}/${query}`);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data));
        if (msg?.type === 'hello' && msg.protocol === 2) finish(true);
      } catch {}
    });
    sock.on('error', () => finish(false));
    sock.on('close', () => finish(false));
  });
}

function backendCandidates(ctx = {}) {
  const out = [];
  const push = (p) => {
    if (!p || typeof p !== 'string') return;
    const norm = path.normalize(p).replace(/[\\/]+$/, '');
    if (!out.includes(norm)) out.push(norm);
  };

  if (ctx.explicitDir) push(ctx.explicitDir);
  if (ctx.isPackaged) {
    if (ctx.resourcesPath) push(path.join(ctx.resourcesPath, 'backend'));
    if (ctx.userDataPath) push(path.join(ctx.userDataPath, 'backend'));
  } else if (ctx.appPath) {
    // 开发版:appPath 通常是项目根;兼容从 src/ 内启动的情况
    push(path.join(ctx.appPath, 'backend'));
    push(path.resolve(ctx.appPath, '..', 'backend'));
  }
  return out;
}

/**
 * 判断并解析一个可用的 backend 目录。
 * @returns {{ok:true, backendDir:string, python:string}|{ok:false, reason:string}}
 */
function resolveBackend(dir, existsSync = fs.existsSync) {
  if (!dir) return { ok: false, reason: 'empty-dir' };
  const backendDir = path.normalize(String(dir)).replace(/[\\/]+$/, '');
  const py = path.join(backendDir, '.venv', 'Scripts', 'python.exe');
  const entry = path.join(backendDir, 'app', 'server_v2.py');
  if (!existsSync(backendDir)) return { ok: false, reason: 'no-dir', backendDir };
  if (!existsSync(py)) return { ok: false, reason: 'no-venv-python', backendDir, python: py };
  if (!existsSync(entry)) return { ok: false, reason: 'no-entry', backendDir, entry };
  return { ok: true, backendDir, python: py };
}

/** 在候选列表里找第一个可用 backend。 */
function findBackend(candidates, existsSync = fs.existsSync) {
  for (const dir of candidates || []) {
    const r = resolveBackend(dir, existsSync);
    if (r.ok) return r;
  }
  return { ok: false, reason: 'no-usable-backend' };
}

/** TCP 探活:端口可连即视为已在监听。 */
function isPortOpen(port = DEFAULT_PORT, host = DEFAULT_HOST, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { sock.destroy(); } catch {} resolve(v); } };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/** 重启退避序列(毫秒):1s,2s,4s,8s,15s 封顶。纯函数便于测试。 */
function backoffMs(attempt, capMs = 15000) {
  const base = Math.min(2 ** attempt, 16) * 1000; // 1,2,4,8,16s
  return Math.min(base, capMs);
}

class BackendSupervisor {
  /**
   * @param {object} opts
   * @param {Function} [opts.log]  (level, ...args) 日志
   * @param {Function} [opts.onStatus] (status, info) 状态变化回调
   * @param {number} [opts.port] / @param {string} [opts.host]
   * @param {number} [opts.readyTimeoutMs] 等就绪最长时间
   * @param {number} [opts.maxRestarts] 时间窗内最多自动重启次数
   */
  constructor(opts = {}) {
    this.log = opts.log || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.port = opts.port || DEFAULT_PORT;
    this.host = opts.host || DEFAULT_HOST;
    this.readyTimeoutMs = opts.readyTimeoutMs || 90_000;
    this.maxRestarts = opts.maxRestarts ?? 6;
    // 端口探活可注入(默认用真实实现),便于单测模拟"迟迟不监听"的死区场景
    this._isPortOpen = opts.isPortOpen || isPortOpen;
    this._probeIdentity = opts.probeIdentity || probeBackendIdentity;
    this._spawnProcess = opts.spawnProcess || spawn;
    // 就绪轮询节奏(可注入便于单测):常规 / 超时后降频 / 首探
    this.pollMs = opts.pollMs ?? 500;
    this.slowPollMs = opts.slowPollMs ?? 3000;
    this.pollInitMs = opts.pollInitMs ?? 800;

    this.status = 'idle'; // idle | starting | ready | stopped | error
    this.proc = null;
    this.intentionalStop = false;
    this.restarts = []; // 最近重启时间戳
    this.restartAttempt = 0;
    this._readyTimer = null;
    this._pollTimer = null;
    this._restartTimer = null;
    this._last = null; // 解析出的 {backendDir,python}
    this._lifecycleVersion = 0;
    this._watchVersion = 0;
  }

  _setStatus(status, info) {
    this.status = status;
    try { this.onStatus(status, info); } catch (e) { this.log('warn', '[backend] onStatus 回调异常', e?.message); }
  }

  /** 解析 backend 位置(供 UI/诊断调用)。 */
  locate(ctx) {
    const cands = backendCandidates(ctx || {});
    const found = findBackend(cands);
    return { candidates: cands, ...found };
  }

  /**
   * 启动(幂等)。ctx 见 backendCandidates。
   */
  async start(ctx) {
    if (this.status === 'ready' || this.status === 'starting') {
      this.log('info', '[backend] start 被忽略,当前状态=', this.status);
      return { ok: this.status === 'ready', status: this.status };
    }
    this.intentionalStop = false;
    const lifecycleVersion = ++this._lifecycleVersion;
    clearTimeout(this._restartTimer); this._restartTimer = null;

    // 超时置 error、但后端进程其实还活着(模型仍在慢加载)时不重复拉起,
    // 只重新武装就绪监听 —— 否则会起第二个后端抢同一个 8797 端口。
    if (this.proc && this.proc.exitCode == null) {
      this.log('info', '[backend] 后端进程仍在运行,重新武装就绪监听(不重复拉起)');
      this._clearWatchers();
      this._setStatus('starting', { phase: 're-watch', pid: this.proc.pid });
      this._watchReady();
      return { ok: false, status: 'starting' };
    }

    // 1) 端口已在监听 → 直接认定就绪(可能是外部 run.bat 或上次残留)
    this._setStatus('starting', { phase: 'probe' });
    const portOpen = await this._isPortOpen(this.port, this.host);
    // stop() / stopSync() 或新一轮 start() 会废弃旧探活结果,避免退出后重新拉起。
    if (this.intentionalStop || lifecycleVersion !== this._lifecycleVersion) {
      return { ok: false, status: this.status, reason: 'start-cancelled' };
    }
    if (portOpen) {
      const identified = await this._probeIdentity({
        host: this.host,
        port: this.port,
        token: ctx?.token || '',
      });
      if (this.intentionalStop || lifecycleVersion !== this._lifecycleVersion) {
        return { ok: false, status: this.status, reason: 'start-cancelled' };
      }
      if (!identified) {
        this.log('error', `[backend] :${this.port} 已被占用,但不是本应用的语音后端`);
        this._setStatus('error', { reason: 'identity-mismatch' });
        return { ok: false, status: 'error', reason: 'identity-mismatch' };
      }
      this.log('info', `[backend] :${this.port} 已在监听,复用现有服务`);
      this._setStatus('ready', { external: true });
      return { ok: true, status: 'ready', external: true };
    }

    // 2) 找可用 backend
    const found = this.locate(ctx);
    if (!found.ok) {
      this._setStatus('error', { reason: found.reason, candidates: found.candidates });
      this.log('error', '[backend] 找不到可用后端:', found.reason, found.candidates);
      return { ok: false, status: 'error', reason: found.reason, candidates: found.candidates };
    }
    this._last = { backendDir: found.backendDir, python: found.python };
    this._spawn();
    return { ok: true, status: this.status };
  }

  _spawn() {
    if (this.intentionalStop) return;
    const { backendDir, python } = this._last;
    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      // 让 Python 后端监控宿主 PID:Electron 被强杀/崩溃/注销时后端自行 taskkill /T 收树
      COMPANION_PARENT_PID: String(process.pid),
    };
    // Electron 宿主可能注入 ELECTRON_RUN_AS_NODE,绝不能让它进 Python 子进程
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;

    const flags = 0x08000000; // CREATE_NO_WINDOW
    this.log('info', '[backend] 拉起:', python, MODULE_ENTRY.join(' '), 'cwd=', backendDir);
    let proc;
    try {
      proc = this._spawnProcess(python, MODULE_ENTRY, {
        cwd: backendDir,
        env,
        windowsHide: true,
        creationflags: flags,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      this._setStatus('error', { reason: 'spawn-failed', error: String(e?.message || e) });
      this._scheduleRestart();
      return;
    }
    this.proc = proc;
    this._setStatus('starting', { phase: 'boot', pid: proc.pid });

    const onLine = (buf) => {
      if (this.proc !== proc || this.intentionalStop) return;
      const s = String(buf);
      // 原样写日志(行内可能含中文)
      s.split(/\r?\n/).forEach((ln) => { if (ln.trim()) this.log('info', '[py]', ln.trim()); });
      if (s.includes(READY_MARKER)) this._markReady();
    };
    proc.stdout?.on('data', onLine);
    proc.stderr?.on('data', onLine);
    let finished = false;
    const onFinished = (code, signal, err) => {
      // error 后通常还有 close,exit 后也有 close;一次失败只能安排一次重启。
      // 旧进程的迟到事件不能清掉新进程的监听器或重新武装重启。
      if (finished || this.proc !== proc) return;
      finished = true;
      this._clearWatchers();
      this.proc = null;
      this.log('warn', `[backend] 退出 code=${code} signal=${signal}`);
      if (this.intentionalStop) { this._setStatus('stopped'); return; }
      if (err) this._setStatus('error', { reason: 'spawn-failed', error: String(err?.message || err) });
      else this._setStatus('starting', { phase: 'restart' });
      this._scheduleRestart();
    };
    proc.on('error', (err) => {
      this.log('error', '[backend] 进程 error:', err?.message);
      // spawn 失败没有 PID,且不会发 exit;不能只等待 exit 才清理/重启。
      // 已有 PID 的 error 不一定是退出(例如 kill 失败),继续等 exit/close。
      if (proc.pid == null) onFinished(null, null, err);
    });
    proc.on('exit', (code, signal) => onFinished(code, signal));
    proc.on('close', (code, signal) => onFinished(code, signal));

    this._watchReady();
  }

  /** 端口轮询等就绪(READY 标记之外的硬保险)。 */
  _watchReady() {
    const watchVersion = ++this._watchVersion;
    const deadline = Date.now() + this.readyTimeoutMs;
    const tick = async () => {
      if (this.intentionalStop || watchVersion !== this._watchVersion) return;
      const portOpen = await this._isPortOpen(this.port, this.host);
      if (this.intentionalStop || watchVersion !== this._watchVersion) return;
      if (portOpen) { this._markReady(); return; }
      if (Date.now() >= deadline) {
        // 死区修复:超时后**不能只打日志就 return**——那样状态会永久停在 starting,
        // 而 start() 见到 starting 一律忽略,等于彻底失去重试出口。
        // 置 error 让 UI 停止"正在启动"并给出重试入口;同时降到慢频继续探测:
        // 慢机器/首次下载模型最终 bind 成功时照样能翻回 ready,不误杀仍在加载的进程。
        if (this.status !== 'error') {
          this._setStatus('error', { reason: 'ready-timeout', timeoutMs: this.readyTimeoutMs });
          this.log('error', `[backend] 等就绪超时(${this.readyTimeoutMs}ms),转慢频探测`);
        }
        this._pollTimer = setTimeout(tick, this.slowPollMs);
        return;
      }
      this._pollTimer = setTimeout(tick, this.pollMs);
    };
    this._pollTimer = setTimeout(tick, this.pollInitMs);
  }

  _markReady() {
    if (this.intentionalStop || this.status === 'ready') return;
    this._clearWatchers();
    this.restartAttempt = 0;
    this._setStatus('ready', { pid: this.proc?.pid });
    this.log('info', `[backend] 就绪 ws://${this.host}:${this.port}`);
  }

  _scheduleRestart() {
    if (this.intentionalStop) return;
    const now = Date.now();
    // 10 分钟滑动窗
    this.restarts = this.restarts.filter((t) => now - t < 10 * 60 * 1000);
    if (this.restarts.length >= this.maxRestarts) {
      this._setStatus('error', { reason: 'too-many-restarts' });
      this.log('error', '[backend] 自动重启次数超限,停止重试');
      return;
    }
    this.restarts.push(now);
    const delay = backoffMs(this.restartAttempt);
    this.restartAttempt += 1;
    this.log('info', `[backend] ${delay}ms 后第 ${this.restarts.length} 次自动重启`);
    clearTimeout(this._restartTimer);
    const lifecycleVersion = this._lifecycleVersion;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this.intentionalStop || lifecycleVersion !== this._lifecycleVersion) return;
      if (this._last) this._spawn();
    }, delay);
  }

  _clearWatchers() {
    this._watchVersion += 1;
    clearTimeout(this._pollTimer); this._pollTimer = null;
    clearTimeout(this._readyTimer); this._readyTimer = null;
  }

  /** 停止并收掉整棵进程树(含 RVC 孙子进程)。 */
  async stop() {
    this.intentionalStop = true;
    const lifecycleVersion = ++this._lifecycleVersion;
    clearTimeout(this._restartTimer); this._restartTimer = null;
    this._clearWatchers();
    const proc = this.proc;
    this.proc = null;
    if (!proc || proc.pid == null || proc.exitCode != null) {
      this._setStatus('stopped');
      return;
    }
    await new Promise((resolve) => {
      // taskkill /T 收整棵树;/F 强制(守护进程不弹确认)
      execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {
        try { proc.kill(); } catch {}
        resolve();
      });
      // 兜底:taskkill 异常时不要挂死退出流程
      setTimeout(resolve, 3000).unref?.();
    });
    if (lifecycleVersion === this._lifecycleVersion) this._setStatus('stopped');
    this.log('info', '[backend] 已停止并回收进程树');
  }

  /**
   * 同步停止:仅供 app before-quit 收尾。Electron 退出时异步 await 可能不被执行完,
   * 用 spawnSync 阻塞式 taskkill /T /F 确保整棵树(含 RVC 孙子进程)被收走,不留孤儿。
   */
  stopSync() {
    this.intentionalStop = true;
    this._lifecycleVersion += 1;
    clearTimeout(this._restartTimer); this._restartTimer = null;
    this._clearWatchers();
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.pid != null && proc.exitCode == null) {
      try {
        spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true });
      } catch (e) {
        this.log('warn', '[backend] stopSync taskkill 失败', e?.message);
        try { proc.kill(); } catch {}
      }
    }
    this._setStatus('stopped');
  }
}

module.exports = {
  BackendSupervisor,
  backendCandidates,
  resolveBackend,
  findBackend,
  isPortOpen,
  probeBackendIdentity,
  backoffMs,
  DEFAULT_PORT,
  READY_MARKER,
};
