/**
 * system-ctl 纯函数单测:Get-StartApps 输出解析(万能打开的全量应用枚举)。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStartApps } from '../src/main/system-ctl.cjs';

test('parseStartApps:Name\tAppID 行解析', () => {
  const text = [
    '微信\tMicrosoft.WindowsStore_8wekyb3d8bbwe!App',
    '计算器\tMicrosoft.WindowsCalculator_8wekyb3d8bbwe!App',
  ].join('\n');
  assert.deepEqual(parseStartApps(text), [
    { name: '微信', appid: 'Microsoft.WindowsStore_8wekyb3d8bbwe!App' },
    { name: '计算器', appid: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
  ]);
});

test('parseStartApps:容忍 CRLF 与空行/坏行,AppID 内部制表符只切第一个', () => {
  const text = '记事本\tC:\\Windows\\System32\\notepad.lnk\r\n\n坏行没有制表符\n\t开头空的也不算';
  assert.deepEqual(parseStartApps(text), [
    { name: '记事本', appid: 'C:\\Windows\\System32\\notepad.lnk' },
  ]);
});

test('parseStartApps:空输入返回空数组', () => {
  assert.deepEqual(parseStartApps(''), []);
  assert.deepEqual(parseStartApps(null), []);
});

// ---------- base64 回传解码(修多行列表被协议按换行拆碎的 bug) ----------
import { decodeStartAppsPayload } from '../src/main/system-ctl.cjs';

test('decodeStartAppsPayload:base64 往返解码多行中文应用列表', () => {
  const lnk = String.raw`C:\Win\notepad.lnk`;
  const plain = ['微信\tMicrosoft.WinStore!App', '计算器\tMicrosoft.Calc!App', `记事本\t${lnk}`].join('\n');
  const b64 = Buffer.from(plain, 'utf8').toString('base64');
  assert.deepEqual(decodeStartAppsPayload(b64), [
    { name: '微信', appid: 'Microsoft.WinStore!App' },
    { name: '计算器', appid: 'Microsoft.Calc!App' },
    { name: '记事本', appid: lnk },
  ]);
});

test('decodeStartAppsPayload:空/坏输入返回空数组', () => {
  assert.deepEqual(decodeStartAppsPayload(''), []);
  assert.deepEqual(decodeStartAppsPayload(null), []);
  assert.deepEqual(decodeStartAppsPayload('!!!not-base64!!!'), []);
});
