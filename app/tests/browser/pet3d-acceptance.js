import { Pet3D } from '../../src/renderer/pet/pet3d.js';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const skin = { source: 'bundled', dir: 'vrm-sample', model: 'character.vrm', format: 'vrm' };
const element = document.getElementById('pet'), label = document.getElementById('label');
const checks = [], snapshots = {};
function check(name, condition) { checks.push({ name, passed: Boolean(condition) }); if (!condition) throw new Error(name); }
let pet;
async function capture(name) { label.textContent = name; await sleep(140); await window.acceptance.capture(name); }
try {
  pet = new Pet3D(element, { subscribe: false });
  await pet.mount(skin); await sleep(400);
  check('真实网格与贴图进入 WebGL', pet.renderer.info.render.triangles > 1000 && pet.renderer.info.memory.textures > 0);
  check('六种基础情绪能力存在', ['neutral', 'happy', 'sad', 'angry', 'surprised', 'relaxed'].every((name) => pet.getCapabilities().emotions.includes(name)));
  for (const emotion of ['neutral', 'happy', 'sad', 'angry', 'surprised', 'relaxed']) {
    pet.setState('idle'); pet.setFocus('face'); pet.setEmotion(emotion, 0.7, 15000); await sleep(650);
    const value = emotion === 'neutral' ? 0 : pet.vrm.expressionManager.getValue(emotion);
    check('实际 morph 权重 ' + emotion, emotion === 'neutral' || value > 0.65);
    snapshots[emotion] = { value }; await capture('expression-' + emotion);
  }
  pet.setEmotion('neutral'); pet.setFocus('body');
  for (const state of ['idle', 'listening', 'thinking', 'speaking', 'sleeping']) {
    pet.setState(state);
    let timer;
    if (state === 'speaking') timer = setInterval(() => pet.setLevel(0.085), 30);
    await sleep(500);
    snapshots[state] = { mouth: pet.vrm.expressionManager.getValue('aa'), blink: pet.vrm.expressionManager.getValue('blink'), head: pet.vrm.humanoid.getNormalizedBoneNode('head').quaternion.toArray() };
    if (state === 'speaking') check('音量驱动真实 aa 嘴型', snapshots[state].mouth > 0.1);
    if (state === 'sleeping') check('睡眠闭嘴与眼皮', snapshots[state].mouth === 0 && snapshots[state].blink > 0.9);
    await capture('state-' + state); clearInterval(timer);
  }
  pet.setState('listening'); pet.setLevel(1); await sleep(200);
  check('旧音量不能使聆听角色开口', pet.vrm.expressionManager.getValue('aa') === 0);
  pet.setState('idle'); pet.interact('hand'); await sleep(300); await capture('interaction-wave');
  pet.interact('drag-start'); await sleep(120); pet.interact('cancel');
  check('取消拖拽清除状态', !pet.behavior.snapshot().dragging);
  pet.setPaused(true); const pausedFrames = pet.frames; await sleep(300);
  check('暂停后帧数不再增长', pet.frames === pausedFrames);
  pet.setPaused(false); await sleep(250); check('恢复后继续渲染', pet.frames > pausedFrames);
  const renderer = pet.renderer; pet.destroy();
  check('销毁模型、画布与订阅', pet.vrm === null && pet.renderer === null && element.querySelectorAll('canvas').length === 0 && pet.offs.length === 0);
  for (let i = 0; i < 3; i++) {
    pet = new Pet3D(element, { subscribe: false }); await pet.mount(skin); await sleep(160); pet.destroy();
    check('重复挂载释放 ' + i, element.querySelectorAll('canvas').length === 0 && pet.raf === null);
  }
  pet = new Pet3D(element, { subscribe: false }); const pending = pet.mount(skin); pet.destroy();
  check('未完成加载销毁后不会复活模型', await pending === false && !pet.vrm && element.querySelectorAll('canvas').length === 0);
  await window.acceptance.finish({ passed: true, checks, snapshots, renderer: renderer.capabilities.isWebGL2 ? 'WebGL2' : 'WebGL' });
} catch (error) {
  pet?.destroy(); await window.acceptance.finish({ passed: false, checks, snapshots, error: error.message });
}
