import { Quaternion, Euler, Vector3 } from 'three';
import { clamp } from './behavior-controller.js';

/** Small additive poses on the normalized skeleton, always based on captured rest poses. */
export class AnimationController {
  constructor(vrm, { random = Math.random } = {}) {
    this.vrm = vrm;
    this.random = random;
    this.time = 0;
    this.nextBlink = 1.8 + random() * 3;
    this.blinkAge = Infinity;
    this.pointer = { x: 0, y: 0 };
    this.gaze = { x: 0, y: 0 };
    this.nodes = new Map();
    this.rest = new Map();
    for (const name of ['hips', 'spine', 'chest', 'neck', 'head', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm']) {
      const node = vrm.humanoid?.getNormalizedBoneNode(name);
      if (node) { this.nodes.set(name, node); this.rest.set(name, node.quaternion.clone()); }
    }
    this.offset = new Quaternion(); this.euler = new Euler(); this.lookTarget = new Vector3();
  }
  point(x, y) { this.pointer = { x: clamp(x, -1, 1), y: clamp(y, -1, 1) }; }
  pose(name, x = 0, y = 0, z = 0) {
    const node = this.nodes.get(name);
    if (!node) return;
    this.euler.set(x, y, z, 'XYZ');
    this.offset.setFromEuler(this.euler);
    node.quaternion.copy(this.rest.get(name)).multiply(this.offset);
  }
  update(delta, behavior) {
    this.time += delta;
    const t = this.time;
    const sleep = behavior.state === 'sleeping';
    const thinking = behavior.state === 'thinking';
    const speaking = behavior.state === 'speaking';
    const listening = behavior.state === 'listening';
    const dragging = behavior.dragging;
    const smoothing = 1 - Math.exp(-delta * 5);
    this.gaze.x += ((sleep ? 0 : this.pointer.x) - this.gaze.x) * smoothing;
    this.gaze.y += ((sleep ? 0 : this.pointer.y) - this.gaze.y) * smoothing;
    const breath = Math.sin(t * (sleep ? 1.2 : 1.7)) * 0.013;
    this.pose('hips', 0, 0, dragging ? Math.sin(t * 5) * 0.08 : Math.sin(t * 0.9) * 0.008);
    this.pose('spine', breath + (thinking ? 0.04 : 0), 0, thinking ? -0.035 : 0);
    this.pose('chest', breath * 0.5, 0, 0);
    this.pose('neck', sleep ? 0.18 : listening ? -0.025 : 0, 0, thinking ? 0.08 : 0);
    const nod = behavior.gesture === 'nod' ? Math.sin(t * 9) * 0.065 : speaking ? Math.sin(t * 3) * 0.018 : 0;
    this.pose('head', (sleep ? 0.12 : -this.gaze.y * 0.09) + nod, this.gaze.x * 0.16, thinking ? -0.06 : 0);
    // VRM normalized skeleton starts in T-pose; relax arms into a natural desktop pose.
    const wave = behavior.gesture === 'wave';
    this.pose('leftUpperArm', -0.06, 0, -1.22 - breath);
    this.pose('rightUpperArm', wave ? 0 : -0.06, 0, wave ? -0.35 : 1.22 + breath);
    this.pose('leftLowerArm', 0, 0.04, 0.09);
    this.pose('rightLowerArm', 0, wave ? 0 : -0.04, wave ? -1.65 + Math.sin(t * 8) * 0.18 : -0.09);
    if (this.vrm.lookAt) {
      const head = this.nodes.get('head');
      if (head) {
        head.getWorldPosition(this.lookTarget);
        this.lookTarget.x += this.gaze.x * 0.5;
        this.lookTarget.y += this.gaze.y * 0.35;
        this.lookTarget.z += 2;
        this.vrm.lookAt.lookAt(this.lookTarget);
      }
    }
    if (sleep) return 0.94;
    if (t >= this.nextBlink) { this.blinkAge = 0; this.nextBlink = t + 2.5 + this.random() * 4; }
    this.blinkAge += delta;
    return this.blinkAge < 0.2 ? Math.sin(Math.PI * this.blinkAge / 0.2) : 0;
  }
  reset() { for (const [name, node] of this.nodes) node.quaternion.copy(this.rest.get(name)); }
}
