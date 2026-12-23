/** AIRI-inspired morph ownership and smooth reset; see docs/3D角色来源与许可.md. */
import { clamp, EMOTIONS } from './behavior-controller.js';
const VISEMES = new Set(['aa', 'ee', 'ih', 'oh', 'ou']);

export class ExpressionController {
  constructor(manager) {
    this.manager = manager;
    this.names = Object.keys(manager?.expressionMap || {});
    this.byName = new Map(this.names.map((name) => [name.toLowerCase(), name]));
    this.values = new Map();
    this.targets = new Map();
    this.emotion = 'neutral';
    this.strength = 0;
    this.available = EMOTIONS.filter((name) => name === 'neutral' || this.byName.has(name));
  }
  setEmotion(name, strength = 0.65) {
    const intensity = clamp(strength);
    if (name === this.emotion && intensity === this.strength) return;
    this.emotion = name;
    this.strength = intensity;
    for (const key of this.targets.keys()) this.targets.set(key, 0);
    const actual = this.byName.get(name);
    if (actual && name !== 'neutral') this.targets.set(actual, intensity);
  }
  update(delta, { mouth = 0, blink = 0 } = {}) {
    const rate = 1 - Math.exp(-Math.max(0, delta) * 9);
    for (const [name, target] of this.targets) {
      if (VISEMES.has(name.toLowerCase()) || /^blink/i.test(name)) continue;
      const value = (this.values.get(name) || 0) + (target - (this.values.get(name) || 0)) * rate;
      const settled = Math.abs(value - target) < 0.002 ? target : value;
      this.values.set(name, settled);
      this.manager?.setValue(name, settled);
    }
    // Mouth and eyelids never belong to the emotion controller.
    const aa = this.byName.get('aa');
    if (aa) this.manager?.setValue(aa, clamp(mouth));
    const eyelid = this.byName.get('blink');
    if (eyelid) this.manager?.setValue(eyelid, clamp(blink));
    else for (const side of ['blinkleft', 'blinkright']) {
      const actual = this.byName.get(side);
      if (actual) this.manager?.setValue(actual, clamp(blink));
    }
  }
  reset() {
    for (const name of this.values.keys()) this.manager?.setValue(name, 0);
    for (const name of ['aa', 'blink', 'blinkleft', 'blinkright']) {
      const actual = this.byName.get(name);
      if (actual) this.manager?.setValue(actual, 0);
    }
    this.targets.clear(); this.values.clear(); this.emotion = 'neutral'; this.strength = 0;
  }
}
