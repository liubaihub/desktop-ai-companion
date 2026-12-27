/**
 * realtime-client 纯函数单测:错误归一化。
 * (0.7 的"空闲踢线懒重连"已回退 —— 唤醒语音全靠这条连接,10s 空窗会让唤醒词整句丢失)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeClose, isAuthFailure, RETRY_BASE_MS, RETRY_MAX_MS } from '../src/main/realtime-client.cjs';

test('describeClose:鉴权失败给出人话提示', () => {
  assert.match(describeClose(401, ''), /鉴权失败/);
  assert.match(describeClose(403, ''), /API Key/);
});

test('describeClose:1006 网络失败 / 其它码回显 reason', () => {
  assert.match(describeClose(1006, ''), /网络连接失败/);
  assert.equal(describeClose(1000, 'bye'), 'bye');
  assert.equal(describeClose(4321, ''), '连接关闭(code=4321)');
});

test('鉴权失败会停住重连,普通断线不会', () => {
  assert.equal(isAuthFailure(401, '', ''), true);
  assert.equal(isAuthFailure(0, '', 'Unexpected server response: 403'), true);
  assert.equal(isAuthFailure(1006, '', 'network'), false);
  assert.equal(RETRY_BASE_MS, 1000);
  assert.equal(RETRY_MAX_MS, 60000);
});
