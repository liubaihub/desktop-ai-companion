import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isUncPath, isAllowedAppUrl, redactSecrets, localDayStamp, isTrustedSender } from '../src/main/security.cjs';
import { createLogger } from '../src/main/logger.cjs';

test('网络路径不能当成本机文件', () => {
  assert.equal(isUncPath('\\\\server\\share\\a.txt'), true);
  assert.equal(isUncPath('//server/share/a.txt'), true);
  assert.equal(isUncPath('C:\\Users\\me\\Desktop\\a.txt'), false);
});

test('页面只能停在应用自己的地址', () => {
  assert.equal(isAllowedAppUrl('app://host/index.html'), true);
  assert.equal(isAllowedAppUrl('https://example.com'), false);
  assert.equal(isAllowedAppUrl('http://localhost:5173/index.html', { dev: true }), true);
  assert.equal(isAllowedAppUrl('http://localhost:5173/index.html'), false);
});

test('日志去掉密钥和令牌，文件名用本地日期', () => {
  const redacted = redactSecrets('Authorization: Bearer abc.def apiKey=super-secret sk-abcdefghijk');
  assert.equal(redacted.includes('abc.def'), false);
  assert.equal(redacted.includes('super-secret'), false);
  assert.equal(redacted.includes('sk-abcdefghijk'), false);
  const stamp = localDayStamp(new Date(2026, 11, 26, 1, 0, 0));
  assert.equal(stamp, '20261226');
});

test('日志写入前脱敏', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-log-'));
  const logger = createLogger(dir);
  logger.info('token=plain-secret-value');
  const text = fs.readFileSync(logger.file, 'utf8');
  assert.equal(text.includes('plain-secret-value'), false);
  assert.match(path.basename(logger.file), /^companion-\d{8}\.log$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('IPC 只接受自己窗口发来的调用', () => {
  const win = { isDestroyed: () => false, webContents: { id: 7 } };
  assert.equal(isTrustedSender({ sender: { id: 7 } }, [win]), true);
  assert.equal(isTrustedSender({ sender: { id: 8 } }, [win]), false);
  assert.equal(isTrustedSender({ sender: { id: 7 } }, []), false);
});
