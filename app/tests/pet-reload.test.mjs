import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldReloadPet } from '../src/renderer/ui/orb.js';

test('只有换皮肤或角色尚未挂上时才重新加载模型', () => {
  assert.equal(shouldReloadPet({ petReady: true, petMode: true, currentSkin: 'bundled/vrm-sample', nextSkin: 'bundled/vrm-sample' }), false);
  assert.equal(shouldReloadPet({ petReady: true, petMode: true, currentSkin: 'bundled/vrm-sample', nextSkin: 'imported/other' }), true);
  assert.equal(shouldReloadPet({ petReady: false, petMode: true, currentSkin: '', nextSkin: 'bundled/vrm-sample' }), true);
  assert.equal(shouldReloadPet({ petReady: true, petMode: false, currentSkin: 'bundled/vrm-sample', nextSkin: 'bundled/vrm-sample' }), false);
});
