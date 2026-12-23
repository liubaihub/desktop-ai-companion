/**
 * pipeline-token.test.mjs —— 本地管线鉴权令牌管理单测(纯逻辑 + mock 文件系统)
 * 运行:node --test tests/pipeline-token.test.mjs(或 npm test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  generateToken,
  normalizeToken,
  resolveToken,
  ensureFileToken,
  resolveEffectiveToken,
} from '../src/main/pipeline-token.cjs';

test('generateToken:32 字节 -> 64 个十六进制字符', () => {
  const t = generateToken();
  assert.match(t, /^[0-9a-f]{64}$/);
});

test('generateToken:两次结果不同(随机)', () => {
  assert.notEqual(generateToken(), generateToken());
});

test('normalizeToken:合法/非法/空', () => {
  assert.equal(normalizeToken('  abcdef123456  '), 'abcdef123456');
  assert.equal(normalizeToken(''), '');
  assert.equal(normalizeToken('short'), ''); // 太短
  assert.equal(normalizeToken('has space 123456'), ''); // 含空格
  assert.equal(normalizeToken('a'.repeat(129)), ''); // 超长
});

test('normalizeToken:none 开关原样保留', () => {
  assert.equal(normalizeToken('none'), 'none');
});

test('resolveToken:环境变量优先级最高', () => {
  const r = resolveToken({
    envToken: 'envtoken123456',
    wsToken: 'cfgtoken123456',
    fileToken: 'filetoken123456',
  });
  assert.equal(r.token, 'envtoken123456');
  assert.equal(r.authEnabled, true);
  assert.equal(r.source, 'env');
});

test('resolveToken:env=none 强制关闭鉴权', () => {
  const r = resolveToken({ envToken: 'none', wsToken: 'cfgtoken123456' });
  assert.equal(r.authEnabled, false);
  assert.equal(r.token, '');
  assert.equal(r.source, 'env-none');
});

test('resolveToken:config 次之', () => {
  const r = resolveToken({ wsToken: 'cfgtoken123456', fileToken: 'filetoken123456' });
  assert.equal(r.token, 'cfgtoken123456');
  assert.equal(r.source, 'config');
});

test('resolveToken:config=none 关闭', () => {
  const r = resolveToken({ wsToken: 'none', fileToken: 'filetoken123456' });
  assert.equal(r.authEnabled, false);
});

test('resolveToken:文件兜底', () => {
  const r = resolveToken({ fileToken: 'filetoken123456' });
  assert.equal(r.token, 'filetoken123456');
  assert.equal(r.source, 'file');
});

test('resolveToken:全空 = 不鉴权', () => {
  const r = resolveToken({});
  assert.deepEqual(r, { token: '', authEnabled: false, source: 'none' });
});

// ---- mock 文件系统测 ensureFileToken ----
function memFs() {
  const files = new Map();
  return {
    files,
    existsSync: (f) => files.has(f),
    readFileSync: (f) => (files.has(f) ? files.get(f) : ''),
    writeFileSync: (f, content) => files.set(f, String(content)),
    randomBytes: (n) => Buffer.alloc(n, 0xab), // 确定性:hex 后为 'ab' 重复
  };
}

const TOKEN_FILE = (ud) => path.join(ud, 'pipeline.token');

test('ensureFileToken:文件不存在 -> 生成并落盘', () => {
  const fs = memFs();
  const t = ensureFileToken('/ud', fs);
  assert.match(t, /^(ab){32}$/); // 32 字节 0xab -> 十六进制 'ab'×32 = 64 字符
  assert.ok(fs.existsSync(TOKEN_FILE('/ud')));
});

test('ensureFileToken:文件已存在且合法 -> 直接复用,不重写', () => {
  const fs = memFs();
  let writes = 0;
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = (f, c) => { writes += 1; origWrite(f, c); };
  fs.writeFileSync(TOKEN_FILE('/ud'), 'persistedtoken123');
  const t = ensureFileToken('/ud', fs);
  assert.equal(t, 'persistedtoken123');
  assert.equal(writes, 1); // 只有预置那一次写入,ensure 未重写
});

test('resolveEffectiveToken:显式 env 不碰文件系统', () => {
  let touched = false;
  const r = resolveEffectiveToken({
    userDataDir: '/ud',
    envToken: 'envtoken123456',
    deps: {
      existsSync: () => { touched = true; return true; },
      readFileSync: () => 'filetoken123456',
      writeFileSync: () => { touched = true; },
    },
  });
  assert.equal(r.token, 'envtoken123456');
  assert.equal(touched, false);
});

test('resolveEffectiveToken:无显式来源 -> 生成文件令牌并启用', () => {
  const fs = memFs();
  const r = resolveEffectiveToken({ userDataDir: '/ud', deps: fs });
  assert.equal(r.authEnabled, true);
  assert.match(r.token, /^(ab){32}$/);
  assert.equal(r.source, 'file');
});
