/**
 * orb 拖动手柄的回归测试。
 *
 * 背景(实测 bug):面板右上角「—」收回按钮点了没反应。
 * 根因:`.panel-head` 是拖动手柄,pointerdown 时调 `setPointerCapture`,
 * 把后续所有指针事件(含 pointerup)抢到自己身上,浏览器于是把 `click` 派发给
 * "按下与抬起的公共祖先"(手柄),**子按钮永远收不到 click**。
 * (球自己的点击正常,是因为它的 onClick 在 pointerup 里直接调用,不依赖 DOM click。)
 *
 * 这里不实例化 Orb(需要 DOM),而是直接调用原型上的 _attachDrag 配假元素 ——
 * 足以复现"按下子按钮是否会被吞掉"这一机制。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Orb, isNoDragTarget } from '../src/renderer/ui/orb.js';

const realWindow = globalThis.window;

/** 最小假元素 */
function fakeEl(tagName, parent = null, cls = []) {
  return {
    tagName,
    parentElement: parent,
    classList: { contains: (c) => cls.includes(c) },
    handlers: {},
    addEventListener(type, fn) {
      (this.handlers[type] ||= []).push(fn);
    },
    setPointerCapture() {
      this._captured = (this._captured || 0) + 1;
    },
  };
}

function withWindowStub(fn) {
  const calls = { bounds: 0 };
  globalThis.window = {
    companion: {
      getWindowBounds: async () => {
        calls.bounds += 1;
        return { x: 10, y: 20 };
      },
      setWindowPosition: async () => {},
      saveConfig: async () => {},
    },
  };
  try {
    return fn(calls);
  } finally {
    if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
  }
}

// ---------- isNoDragTarget:纯逻辑 ----------
test('isNoDragTarget:按钮/输入框及其子元素都不参与拖动', () => {
  assert.equal(isNoDragTarget(null), false);
  assert.equal(isNoDragTarget(fakeEl('BUTTON')), true);
  assert.equal(isNoDragTarget(fakeEl('INPUT')), true);
  assert.equal(isNoDragTarget(fakeEl('SELECT')), true);
  assert.equal(isNoDragTarget(fakeEl('TEXTAREA')), true);
  assert.equal(isNoDragTarget(fakeEl('A')), true);
  // 按钮里的图标(span)也要沿祖先链识别出来
  const btn = fakeEl('BUTTON');
  assert.equal(isNoDragTarget(fakeEl('SPAN', btn)), true);
});

test('isNoDragTarget:手柄本体与普通内容仍可拖动', () => {
  const head = fakeEl('DIV', null, ['panel-head']);
  assert.equal(isNoDragTarget(head), false);
  assert.equal(isNoDragTarget(fakeEl('SPAN', head)), false, '标题/握把等非交互元素不挡拖动');
  assert.equal(isNoDragTarget(fakeEl('DIV')), false);
});

test('isNoDragTarget:支持 no-drag 逃生口(class 声明)', () => {
  const head = fakeEl('DIV', null, ['panel-head']);
  const custom = fakeEl('DIV', head, ['no-drag']);
  const inner = fakeEl('SPAN', custom);
  assert.equal(isNoDragTarget(custom), true);
  assert.equal(isNoDragTarget(inner), true, '逃生口内的子元素同样生效');
});

// ---------- _attachDrag:复现并锁住这次的 bug ----------
test('拖动手柄:按下子按钮**不得**进入拖动流程(否则子按钮 click 永远不触发)', async () => {
  await withWindowStub(async (calls) => {
    const head = fakeEl('DIV', null, ['panel-head']);
    const btn = fakeEl('BUTTON', head);
    Orb.prototype._attachDrag.call({ _persistPosition() {} }, head, {});

    const down = head.handlers.pointerdown[0];
    await down({ button: 0, target: btn, pointerId: 1, screenX: 0, screenY: 0 });

    assert.equal(calls.bounds, 0, '按下按钮不该查询窗口位置(说明进入了拖动流程)');
    assert.equal(btn._captured || 0, 0, '不该对按钮设 pointer capture');
    assert.equal(head._captured || 0, 0, '也不该抢手柄的 capture —— 抢了 click 就派给手柄了');

    // 按钮抬起:拖动状态未被激活,不应触发位置持久化
    head.handlers.pointerup[0]();
  });
});

test('拖动手柄:按在握把/空白处仍能正常开始拖动', async () => {
  await withWindowStub(async (calls) => {
    const head = fakeEl('DIV', null, ['panel-head']);
    Orb.prototype._attachDrag.call({ _persistPosition() {} }, head, {});

    const down = head.handlers.pointerdown[0];
    await down({ button: 0, target: head, pointerId: 1, screenX: 0, screenY: 0 });

    assert.equal(calls.bounds, 1, '空白处应正常进入拖动流程');
    assert.equal(head._captured, 1, '应设置 pointer capture 以便跟手拖动');
    head.handlers.pointerup[0]();
  });
});

test('拖动手柄:非左键(右键/中键)不开始拖动', async () => {
  await withWindowStub(async (calls) => {
    const head = fakeEl('DIV', null, ['panel-head']);
    Orb.prototype._attachDrag.call({ _persistPosition() {} }, head, {});
    await head.handlers.pointerdown[0]({ button: 2, target: head, pointerId: 1, screenX: 0, screenY: 0 });
    assert.equal(calls.bounds, 0);
  });
});

test('位置 IPC 未返回时取消，不复活手势或误触点击', async () => {
  const previous = globalThis.window;
  let resolveBounds, clicks = 0;
  globalThis.window = { companion: { getWindowBounds: () => new Promise((resolve) => { resolveBounds = resolve; }) } };
  try {
    const element = fakeEl('DIV');
    Orb.prototype._attachDrag.call({ _persistPosition() { throw new Error('不得持久化'); } }, element, { onClick() { clicks++; } });
    const pending = element.handlers.pointerdown[0]({ button: 0, target: element, pointerId: 1, screenX: 0, screenY: 0 });
    element.handlers.pointercancel[0]({ pointerId: 1 });
    resolveBounds({ x: 10, y: 20 }); await pending;
    element.handlers.pointerup[0]({ pointerId: 1 }); assert.equal(clicks, 0);
  } finally { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; }
});

test('真正拖动只移动和持久化；取消结束不触发点击', async () => {
  const previous = { window: globalThis.window, raf: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  let clicks = 0, persisted = 0, started = 0, finished = 0; const positions = [];
  globalThis.window = { companion: { getWindowBounds: async () => ({ x: 10, y: 20 }), setWindowPosition: async (position) => positions.push(position) } };
  globalThis.requestAnimationFrame = () => 123; globalThis.cancelAnimationFrame = () => {};
  try {
    const element = fakeEl('DIV');
    Orb.prototype._attachDrag.call({ _persistPosition() { persisted++; } }, element, { onClick() { clicks++; }, onDragStart() { started++; }, onDragEnd() { finished++; } });
    await element.handlers.pointerdown[0]({ button: 0, target: element, pointerId: 1, screenX: 0, screenY: 0 });
    element.handlers.pointermove[0]({ pointerId: 1, screenX: 10, screenY: 15 });
    element.handlers.pointerup[0]({ pointerId: 1 });
    assert.deepEqual(positions, [{ x: 20, y: 35 }]); assert.equal(clicks, 0); assert.equal(persisted, 1); assert.equal(started, 1); assert.equal(finished, 1);
  } finally { globalThis.window = previous.window; globalThis.requestAnimationFrame = previous.raf; globalThis.cancelAnimationFrame = previous.cancel; }
});
