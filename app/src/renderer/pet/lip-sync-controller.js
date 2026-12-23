import { clamp } from './behavior-controller.js';
/** Time-based smoothing, fresh audio only, and an explicit stop boundary. */
export class LipSyncController {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.target = 0;
    this.value = 0;
    this.lastLevelAt = -Infinity;
    this.speaking = false;
  }
  setSpeaking(speaking) {
    this.speaking = Boolean(speaking);
    if (!this.speaking) this.reset();
  }
  setLevel(level) {
    if (!this.speaking) return;
    this.target = clamp((Math.max(0, Number(level) || 0) - 0.009) * 7.5, 0, 0.85);
    this.lastLevelAt = this.now();
  }
  update(delta) {
    if (!this.speaking || this.now() - this.lastLevelAt > 140) this.target = 0;
    this.value += (this.target - this.value) * (1 - Math.exp(-Math.max(0, delta) * (this.target > this.value ? 24 : 16)));
    if (this.value < 0.001) this.value = 0;
    return this.value;
  }
  reset() { this.target = 0; this.value = 0; this.lastLevelAt = -Infinity; }
}
