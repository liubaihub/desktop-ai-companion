/**
 * anchor 单测 —— 面板展开/收回锚点选择。
 * 运行:npm test
 *
 * 重点回归:右缘空间不足时必须 right-top,且收回复用同一锚点,
 * 否则悬浮球收回后会水平漂移(原 bug)。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickExpandAnchor } from '../src/renderer/ui/anchor.js';

const PANEL = { width: 340 };
const WA = { x: 0, width: 1920 };

test('锚点:右侧空间充足时左缘展开', () => {
  assert.equal(
    pickExpandAnchor({ x: 100, y: 0, width: 84 }, WA, PANEL),
    'left-top',
  );
});

test('锚点:贴右缘、展开会溢出工作区时右缘展开', () => {
  // 1000 + 84 + 340 = 1424,不溢出 -> left;换成更靠右
  assert.equal(
    pickExpandAnchor({ x: 1500, y: 0, width: 84 }, WA, PANEL),
    'right-top',
  );
});

test('锚点:临界值(恰好贴齐右缘)不算溢出,左缘展开', () => {
  // x + 84 + 340 == 1920 时恰好放得下
  assert.equal(
    pickExpandAnchor({ x: 1920 - 84 - 340, y: 0, width: 84 }, WA, PANEL),
    'left-top',
  );
});

test('锚点:工作区 x 非 0(副屏偏移)时按其右缘判定', () => {
  // 副屏工作区 1920..3840,球贴该屏右缘
  assert.equal(
    pickExpandAnchor({ x: 3500, y: 0, width: 84 }, { x: 1920, width: 1920 }, PANEL),
    'right-top',
  );
  // 副屏左侧空间充足 -> left
  assert.equal(
    pickExpandAnchor({ x: 2000, y: 0, width: 84 }, { x: 1920, width: 1920 }, PANEL),
    'left-top',
  );
});

test('锚点:缺参安全回退 left-top', () => {
  assert.equal(pickExpandAnchor(null, WA, PANEL), 'left-top');
  assert.equal(pickExpandAnchor({ x: 0 }, null, PANEL), 'left-top');
});

test('收回对称性:right-top 展开后同锚收回,球位置不变(几何验证)', () => {
  // 模拟主进程 setBounds:右锚 -> nx = x + (oldW - w)
  const step = (bounds, w, keep) => {
    const nx = keep.includes('right') ? bounds.x + (bounds.width - w) : bounds.x;
    return { x: nx, y: bounds.y, width: w, height: bounds.height };
  };
  const start = { x: 1500, y: 200, width: 84, height: 84 };
  const keep = pickExpandAnchor(start, WA, PANEL);
  const expanded = step(start, 340, keep);
  const back = step(expanded, 84, keep); // 收回复用同一锚点
  assert.equal(back.x, start.x);
  assert.equal(back.y, start.y);
});
