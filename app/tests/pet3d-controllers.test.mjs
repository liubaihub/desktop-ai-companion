import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BehaviorController } from '../src/renderer/pet/behavior-controller.js';
import { ExpressionController } from '../src/renderer/pet/expression-controller.js';
import { LipSyncController } from '../src/renderer/pet/lip-sync-controller.js';
import { AnimationController } from '../src/renderer/pet/animation-controller.js';
import { isClickGesture } from '../src/renderer/pet/interaction-controller.js';
import { Object3D } from 'three';
import { Pet } from '../src/renderer/ui/pet.js';

test('表情 TTL 回中性；睡眠清除动作且拒绝新表情', () => {
  let time = 0; const behavior = new BehaviorController({ now: () => time });
  behavior.interact('head'); assert.equal(behavior.snapshot().emotion, 'happy');
  time = 3000; assert.equal(behavior.snapshot().emotion, 'neutral');
  behavior.interact('hand'); behavior.setState('sleeping');
  assert.equal(behavior.snapshot().gesture, ''); assert.equal(behavior.setEmotion('happy'), false);
  behavior.setState('listening'); assert.equal(behavior.interact('hand'), true);
});
test('拖拽取消恢复；用户生气映射平静回应而不是复制愤怒', () => {
  const behavior = new BehaviorController();
  behavior.interact('drag-start'); assert.equal(behavior.snapshot().dragging, true);
  behavior.interact('cancel'); assert.equal(behavior.snapshot().dragging, false);
  behavior.noteUserEmotion('angry'); assert.equal(behavior.snapshot().emotion, 'relaxed');
  assert.equal(behavior.setEmotion('nonexistent'), false);
});
test('表情交叉淡化不抢占嘴型和眼皮；明确复位所有自有通道', () => {
  const values = {};
  const controller = new ExpressionController({ expressionMap: { happy: {}, sad: {}, aa: {}, blink: {} }, setValue(name, value) { values[name] = value; } });
  controller.setEmotion('happy', 0.8); controller.update(1, { mouth: 0.3, blink: 0.4 });
  assert.ok(values.happy > 0.7); assert.equal(values.aa, 0.3); assert.equal(values.blink, 0.4);
  controller.setEmotion('sad', 0.7); controller.update(0.05, { mouth: 0.6, blink: 0 });
  assert.ok(values.happy < 0.8 && values.happy > 0); assert.ok(values.sad > 0);
  assert.equal(values.aa, 0.6); controller.reset(); assert.ok(Object.values(values).every((value) => value === 0));
});
test('缺失表情不伪装支持；分眼眨眼正确回读', () => {
  const values = {}; const controller = new ExpressionController({ expressionMap: { blinkLeft: {}, blinkRight: {} }, setValue(name, value) { values[name] = value; } });
  assert.deepEqual(controller.available, ['neutral']);
  controller.setEmotion('happy'); controller.update(0.1, { blink: 0.5 });
  assert.deepEqual(values, { blinkLeft: 0.5, blinkRight: 0.5 });
});
test('嘴型只接收说话期的新音量；超时、打断和再开始不会复活旧电平', () => {
  let time = 0; const lip = new LipSyncController({ now: () => time });
  lip.setLevel(1); assert.equal(lip.update(1), 0);
  lip.setSpeaking(true); lip.setLevel(0.1); assert.ok(lip.update(0.05) > 0.1);
  time = 200; assert.ok(lip.update(1) < 0.001);
  lip.setLevel(0.5); lip.update(0.1); lip.setSpeaking(false); assert.equal(lip.value, 0);
  lip.setLevel(1); lip.setSpeaking(true); assert.equal(lip.update(0.1), 0);
});
test('骨骼动作每帧基于静止姿态，不逐帧累积；复位还原旋转', () => {
  const head = new Object3D(); const arm = new Object3D();
  const rest = head.quaternion.clone();
  const animation = new AnimationController({ humanoid: { getNormalizedBoneNode(name) { return name === 'head' ? head : name === 'leftUpperArm' ? arm : null; } } }, { random: () => 0.5 });
  for (let i = 0; i < 300; i++) animation.update(1 / 30, { state: 'idle', gesture: '', dragging: false });
  assert.ok(arm.quaternion.angleTo(rest) < 1.5); assert.ok(head.quaternion.angleTo(rest) < 0.01);
  assert.equal(animation.update(0.05, { state: 'sleeping' }), 0.94);
  animation.reset(); assert.ok(head.quaternion.equals(rest)); assert.ok(arm.quaternion.equals(rest));
});
test('点击距离阈值与拖动边界一致', () => {
  assert.equal(isClickGesture({ x: 0, y: 0 }, { x: 5, y: 0 }), true);
  assert.equal(isClickGesture({ x: 0, y: 0 }, { x: 6, y: 0 }), false);
});
test('Live2D 无表情仍可播动作，倍率允许 1.6', () => {
  const pet = new Pet({ classList: { toggle() {} } }); let motions = 0;
  pet.model = {}; pet._playRandomMotion = () => motions++;
  pet.setState('listening'); assert.equal(motions, 1);
  pet._fit = () => {}; pet.setScale(1.6); assert.equal(pet._scale, 1.6);
});
