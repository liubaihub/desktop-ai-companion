import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizePatch } from '../src/main/config-store.cjs';

const defaults = {
  mode: 'auto',
  voice: { silenceMs: 600, vadThreshold: 0.5 },
  ui: { petSkin: '', petScale: 1 },
  localPipeline: { tts: { engine: 'auto' } },
};

test('配置补丁:丢掉未知字段，并把超出范围的数字收回来', () => {
  const clean = sanitizePatch({
    mode: 'local',
    hack: true,
    voice: { silenceMs: 50, audioProc: { echoCancellation: false, noiseSuppression: true, autoGainControl: true } },
    ui: { petScale: 9, orbPos: { x: 12, y: 34 } },
    localPipeline: { tts: { model: 'vits-zh', engine: 'vits' } },
  }, defaults);
  assert.equal(clean.mode, 'local');
  assert.equal(clean.hack, undefined);
  assert.equal(clean.voice.silenceMs, 200);
  assert.equal(clean.voice.audioProc.echoCancellation, false);
  assert.equal(clean.ui.petScale, 2.5);
  assert.deepEqual(clean.ui.orbPos, { x: 12, y: 34 });
  assert.equal(clean.localPipeline.tts.model, 'vits-zh');
});
