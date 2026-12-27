import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import {
  backendCandidates,
  resolveBackend,
  findBackend,
  backoffMs,
  isPortOpen,
  BackendSupervisor,
} from '../src/main/backend-supervisor.cjs';

const fakeExists = (present) => (p) => present.has(p.replace(/\//g, '\\'));

test('候选目录:开发版含 appPath/backend 且去重', () => {
  const c = backendCandidates({
    isPackaged: false,
    appPath: 'C:/proj',
    explicitDir: 'C:/proj', // 与 appPath/backend 不同,不重复
  });
  assert.ok(c.some((d) => d.endsWith('proj\\backend')));
  assert.equal(new Set(c).size, c.length);
});

test('候选目录:安装版优先 explicitDir,再 resources/backend,再 userData/backend', () => {
  const c = backendCandidates({
    isPackaged: true,
    explicitDir: 'D:/voice/backend',
    resourcesPath: 'C:/Program Files/app/resources',
    userDataPath: 'C:/Users/x/AppData/Roaming/ai-desktop-companion',
  });
  assert.equal(c[0], 'D:\\voice\\backend');
  assert.ok(c[1].endsWith('resources\\backend'));
  assert.ok(c[2].endsWith('ai-desktop-companion\\backend'));
  // 安装版不应再用 appPath 相对路径
  assert.equal(c.length, 3);
});

test('resolveBackend:齐全 → ok 并给出 venv python', () => {
  const dir = 'C:/p/backend';
  const win = (p) => p.replace(/\//g, '\\');
  const present = new Set([
    win(dir),
    win(dir + '/.venv/Scripts/python.exe'),
    win(dir + '/app/server_v2.py'),
  ]);
  const r = resolveBackend(dir, fakeExists(present));
  assert.equal(r.ok, true);
  assert.ok(r.python.endsWith('python.exe'));
});

test('resolveBackend:缺 venv python → no-venv-python', () => {
  const dir = 'C:/p/backend';
  const win = (p) => p.replace(/\//g, '\\');
  const present = new Set([win(dir), win(dir + '/app/server_v2.py')]);
  const r = resolveBackend(dir, fakeExists(present));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-venv-python');
});

test('resolveBackend:目录不存在 → no-dir', () => {
  assert.equal(resolveBackend('Z:/nope', () => false).reason, 'no-dir');
  assert.equal(resolveBackend('').reason, 'empty-dir');
});

test('findBackend:跳过坏候选,选中第一个可用目录', () => {
  const good = 'C:/good/backend';
  const win = (p) => p.replace(/\//g, '\\');
  const present = new Set([
    win(good), win(good + '/.venv/Scripts/python.exe'), win(good + '/app/server_v2.py'),
  ]);
  const r = findBackend(['C:/bad1', 'C:/bad2', good], fakeExists(present));
  assert.equal(r.ok, true);
  assert.equal(r.backendDir, win(good));
});

test('findBackend:全不可用 → no-usable-backend', () => {
  assert.equal(findBackend(['C:/a', 'C:/b'], () => false).reason, 'no-usable-backend');
});

test('backoffMs:指数退避 1,2,4,8,封顶15s', () => {
  assert.equal(backoffMs(0, 15000), 1000);
  assert.equal(backoffMs(1, 15000), 2000);
  assert.equal(backoffMs(2, 15000), 4000);
  assert.equal(backoffMs(3, 15000), 8000);
  assert.equal(backoffMs(4, 15000), 15000);
  assert.equal(backoffMs(99, 15000), 15000);
});

test('isPortOpen:真实监听端口为 true,空闲端口为 false', async () => {
  const srv = net.createServer(() => {});
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  try {
    assert.equal(await isPortOpen(port, '127.0.0.1', 500), true);
    assert.equal(await isPortOpen(59999, '127.0.0.1', 300), false);
  } finally {
    await new Promise((res) => srv.close(res));
  }
});

// ---------- 死区修复回归 ----------
// 旧实现:_watchReady 超时只打日志就 return,status 永久停在 'starting',
// 而 start() 见到 'starting' 一律忽略 → 永久失去重试出口。以下用例锁死新行为。

const fastTimers = { pollMs: 10, slowPollMs: 15, pollInitMs: 5 };

test('死区修复:等就绪超时置 error(ready-timeout),不再卡 starting', async () => {
  const seen = [];
  const sup = new BackendSupervisor({
    readyTimeoutMs: 20,
    isPortOpen: async () => false,
    onStatus: (s, i) => seen.push({ s, i }),
    log: () => {},
    ...fastTimers,
  });
  sup.status = 'starting';
  sup._watchReady();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(sup.status, 'error');
  const errEvt = seen.find((e) => e.s === 'error');
  assert.ok(errEvt, '应推送 error 状态');
  assert.equal(errEvt.i.reason, 'ready-timeout');
  sup.intentionalStop = true;
  sup._clearWatchers();
});

test('死区修复:超时后端口最终监听,仍能翻回 ready', async () => {
  let open = false;
  const sup = new BackendSupervisor({
    readyTimeoutMs: 20,
    isPortOpen: async () => open,
    log: () => {},
    ...fastTimers,
  });
  sup.status = 'starting';
  sup._watchReady();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sup.status, 'error');
  open = true;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sup.status, 'ready');
  sup.intentionalStop = true;
  sup._clearWatchers();
});

test('start():status=error 且进程仍活 → 不重复拉起,只重新武装监听', async () => {
  const sup = new BackendSupervisor({ isPortOpen: async () => false, log: () => {}, ...fastTimers });
  sup.status = 'error';
  sup.proc = { pid: 4242, exitCode: null };
  let spawnCalled = false;
  sup._spawn = () => { spawnCalled = true; };
  const r = await sup.start({});
  assert.equal(spawnCalled, false, '不得重复 spawn 抢端口');
  assert.equal(r.ok, false);
  assert.equal(sup.status, 'starting');
  sup.intentionalStop = true;
  sup._clearWatchers();
});

test('start():status=starting 时仍忽略(保持原语义,避免并发重复拉起)', async () => {
  const sup = new BackendSupervisor({ isPortOpen: async () => false, log: () => {}, ...fastTimers });
  sup.status = 'starting';
  const r = await sup.start({});
  assert.equal(r.status, 'starting');
});

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

for (const stopMethod of ['stop', 'stopSync']) {
  test(`${stopMethod}():取消等待中的探活,返回后不得 spawn 或改回 ready`, async () => {
    for (const portOpen of [false, true]) {
      const probe = deferred();
      const sup = new BackendSupervisor({ isPortOpen: () => probe.promise });
      let spawns = 0;
      sup.locate = () => ({ ok: true, backendDir: 'fake', python: 'fake' });
      sup._spawn = () => { spawns += 1; };
      const starting = sup.start({});
      await sup[stopMethod]();
      probe.resolve(portOpen);
      const result = await starting;
      assert.equal(spawns, 0);
      assert.equal(sup.status, 'stopped');
      assert.equal(result.reason, 'start-cancelled');
    }
  });
}

test('stop 后重启:旧探活返回不能干扰新 start', async () => {
  const oldProbe = deferred();
  let probes = 0;
  const sup = new BackendSupervisor({
    isPortOpen: () => ++probes === 1 ? oldProbe.promise : Promise.resolve(true),
    probeIdentity: async () => true,
  });
  let spawns = 0;
  sup._spawn = () => { spawns += 1; };
  const oldStart = sup.start({});
  sup.stopSync();
  const fresh = await sup.start({});
  oldProbe.resolve(false);
  const stale = await oldStart;
  assert.equal(fresh.external, true);
  assert.equal(stale.reason, 'start-cancelled');
  assert.equal(spawns, 0);
  assert.equal(sup.status, 'ready');
  sup.stopSync();
});

test('stop():轮询在 await 期间停止,迟到探活不能恢复 ready', async () => {
  const probe = deferred();
  const entered = deferred();
  const sup = new BackendSupervisor({
    pollInitMs: 1,
    isPortOpen: () => { entered.resolve(); return probe.promise; },
  });
  sup.status = 'starting';
  sup._watchReady();
  await entered.promise;
  await sup.stop();
  probe.resolve(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(sup.status, 'stopped');
  assert.equal(sup._pollTimer, null);
});

test('重新武装轮询:旧探活不能结束新一轮的监听', async () => {
  const oldProbe = deferred();
  const entered = deferred();
  let probes = 0;
  const sup = new BackendSupervisor({
    pollInitMs: 1,
    pollMs: 1000,
    isPortOpen: () => {
      probes += 1;
      if (probes === 1) { entered.resolve(); return oldProbe.promise; }
      return Promise.resolve(false);
    },
  });
  sup.status = 'starting';
  sup._watchReady();
  await entered.promise;
  sup._clearWatchers();
  sup._watchReady();
  oldProbe.resolve(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(sup.status, 'starting');
  sup.stopSync();
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  return child;
}

test('spawn error 无 PID/exit:清理进程并重启,error+close 只计一次失败', () => {
  const child = fakeChild();
  const sup = new BackendSupervisor({ spawnProcess: () => child });
  sup._last = { backendDir: 'fake', python: 'fake' };
  sup._spawn();
  child.emit('error', new Error('ENOENT synthetic spawn failure'));
  child.emit('close', -4058, null);
  assert.equal(sup.proc, null);
  assert.equal(sup.status, 'error');
  assert.equal(sup.restarts.length, 1);
  assert.notEqual(sup._restartTimer, null);
  assert.equal(sup._pollTimer, null);
  sup.stopSync();
});

test('旧进程的迟到 stdout/exit/close 不能修改新进程状态或追加重启', () => {
  const oldChild = fakeChild();
  const newChild = fakeChild();
  let calls = 0;
  const sup = new BackendSupervisor({ spawnProcess: () => ++calls === 1 ? oldChild : newChild });
  sup._last = { backendDir: 'fake', python: 'fake' };
  sup._spawn();
  oldChild.emit('exit', 1, null);
  clearTimeout(sup._restartTimer);
  sup._restartTimer = null;
  sup._spawn();
  const restarts = sup.restarts.length;
  oldChild.stdout.emit('data', 'LOCAL_PIPELINE_READY');
  oldChild.emit('exit', 1, null);
  oldChild.emit('close', 1, null);
  assert.equal(sup.proc, newChild);
  assert.equal(sup.status, 'starting');
  assert.equal(sup.restarts.length, restarts);
  assert.notEqual(sup._pollTimer, null);
  sup.stopSync();
});

test('端口被占用但 hello 对不上时不复用,也不再拉起第二个后端', async () => {
  let spawns = 0;
  const sup = new BackendSupervisor({
    isPortOpen: async () => true,
    probeIdentity: async () => false,
    log: () => {},
  });
  sup._spawn = () => { spawns += 1; };
  const result = await sup.start({});
  assert.equal(result.reason, 'identity-mismatch');
  assert.equal(sup.status, 'error');
  assert.equal(spawns, 0);
});

test('短暂 ready 后再次崩溃:仍受十分钟滑动窗的最大重启次数限制', () => {
  const sup = new BackendSupervisor({ maxRestarts: 2 });
  sup._scheduleRestart();
  sup._markReady();
  sup._scheduleRestart();
  sup._markReady();
  sup._scheduleRestart();
  assert.equal(sup.status, 'error');
  assert.equal(sup.restarts.length, 2);
  sup.stopSync();
});
