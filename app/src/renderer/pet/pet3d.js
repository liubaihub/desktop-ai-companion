import { Scene, PerspectiveCamera, WebGLRenderer, HemisphereLight, DirectionalLight, Box3, Vector3, SRGBColorSpace, LoadingManager } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { skinUrl } from '../ui/pet.js';
import { bus } from '../bus.js';
import { BehaviorController, clamp } from './behavior-controller.js';
import { ExpressionController } from './expression-controller.js';
import { LipSyncController } from './lip-sync-controller.js';
import { AnimationController } from './animation-controller.js';
import { InteractionController } from './interaction-controller.js';

/** One renderer per visible companion. Late model loads cannot revive a destroyed pet. */
export class Pet3D {
  constructor(container, { subscribe = true, fps = 30, pixelRatio = 1.5, gaze = true } = {}) {
    this.el = container; this.format = 'vrm'; this.subscribe = subscribe;
    this.behavior = new BehaviorController(); this.lip = new LipSyncController();
    this.quality = { fps, pixelRatio, gaze }; this.paused = true; this.destroyed = false;
    this.generation = 0; this.offs = []; this.raf = null; this.frames = 0;
    this._frame = this._frame.bind(this);
  }
  async mount(skin, scale = 1) {
    this.unmount();
    const generation = ++this.generation;
    this._scale = clamp(scale, 0.6, 1.6);
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(30, 1, 0.01, 100);
    this.renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
    this.renderer.setClearColor(0x000000, 0); this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.domElement.className = 'pet-canvas';
    this.el.appendChild(this.renderer.domElement);
    this.scene.add(new HemisphereLight(0xffffff, 0x8396bb, 2.1));
    const light = new DirectionalLight(0xffffff, 2.4); light.position.set(1, 2, 3); this.scene.add(light);
    const resourceErrors = [];
    const manager = new LoadingManager(); manager.onError = () => resourceErrors.push('贴图或模型数据无法读取');
    const loader = new GLTFLoader(manager); loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.loadAsync(skinUrl(skin.source || skin.root, skin.dir, skin.model));
    const vrm = gltf.userData.vrm;
    if (generation !== this.generation || this.destroyed) {
      VRMUtils.deepDispose(gltf.scene); return false;
    }
    if (!vrm) { VRMUtils.deepDispose(gltf.scene); throw new Error('模型不含可用的 VRM 人形角色'); }
    if (resourceErrors.length) { VRMUtils.deepDispose(gltf.scene); throw new Error(resourceErrors[0]); }
    this.vrm = vrm;
    VRMUtils.rotateVRM0(vrm);
    VRMUtils.removeUnnecessaryVertices(vrm.scene);
    // Bounds from the actual model; center it without changing its humanoid scale.
    this.scene.add(vrm.scene); vrm.scene.updateMatrixWorld(true);
    const bounds = new Box3().setFromObject(vrm.scene);
    const size = bounds.getSize(new Vector3()); const center = bounds.getCenter(new Vector3());
    if (!Number.isFinite(size.y) || size.y <= 0 || size.y > 20) throw new Error('角色尺寸异常');
    this.bounds = { width: size.x, height: size.y, depth: size.z, center };
    this.expressions = new ExpressionController(vrm.expressionManager);
    this.animation = new AnimationController(vrm);
    this.interaction = new InteractionController(vrm, this.camera);
    this.resizeObserver = new ResizeObserver(() => this._resize()); this.resizeObserver.observe(this.el);
    this._resize();
    if (this.subscribe) {
      this.offs.push(bus.on('voice:level', (level) => this.lip.setLevel(level)));
      this.offs.push(bus.on('pet:emotion', (event) => this.setEmotion(event?.emotion || event, event?.intensity)));
      this.offs.push(bus.on('voice:emotion', (event) => this.behavior.noteUserEmotion(event?.emotion || event)));
      this.offs.push(bus.on('pet:heard', () => this.behavior.interact('head')));
    }
    this.setPaused(false); return true;
  }
  _resize() {
    if (!this.renderer || !this.bounds) return;
    const w = Math.max(1, this.el.clientWidth), h = Math.max(1, this.el.clientHeight);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, clamp(this.quality.pixelRatio, 1, 2)));
    this.renderer.setSize(w, h, false); this.camera.aspect = w / h;
    const { width, height, depth, center } = this.bounds;
    // Rest T-pose is wider than the relaxed pose; frame primarily by height.
    const vertical = height / 2 / Math.tan(Math.PI / 12);
    const horizontal = Math.min(width, height * 0.6) / 2 / Math.tan(Math.PI / 12) / this.camera.aspect;
    this.camera.position.set(center.x, center.y, center.z + Math.max(vertical, horizontal) * 1.18 + depth / 2);
    this.camera.lookAt(center); this.camera.updateProjectionMatrix();
    if (this.focus === 'face') {
      const head = this.vrm?.humanoid.getNormalizedBoneNode('head');
      if (head) {
        this.vrm.scene.updateMatrixWorld(true);
        const target = head.getWorldPosition(new Vector3()); target.y += height * 0.055;
        this.camera.position.set(target.x, target.y, target.z + height * 0.7);
        this.camera.lookAt(target); this.camera.updateProjectionMatrix();
      }
    }
  }
  _frame(now) {
    this.raf = null;
    if (this.paused || this.destroyed || !this.vrm) return;
    const fps = this.behavior.state === 'idle' ? Math.min(20, this.quality.fps) : this.quality.fps;
    if (now - this.lastFrame >= 1000 / fps - 0.5) {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrame) / 1000)); this.lastFrame = now;
      const behavior = this.behavior.snapshot();
      const blink = this.animation.update(dt, behavior);
      this.expressions.setEmotion(behavior.emotion, behavior.intensity);
      this.expressions.update(dt, { mouth: this.lip.update(dt), blink });
      this.vrm.update(dt); this.renderer.render(this.scene, this.camera); this.frames++;
    }
    this.raf = requestAnimationFrame(this._frame);
  }
  setState(state) {
    this.behavior.setState(state); this.lip.setSpeaking(state === 'speaking');
    this.el.classList.toggle('pet-sleeping', state === 'sleeping');
  }
  setEmotion(name, intensity, durationMs) { return this.behavior.setEmotion(name, intensity, durationMs); }
  setFocus(focus) { this.focus = focus === 'face' ? 'face' : 'body'; this._resize(); }
  setScale(scale) { this._scale = clamp(scale, 0.6, 1.6); this._resize(); }
  setQuality(quality = {}) {
    this.quality = { fps: [15, 30, 60].includes(Number(quality.fps)) ? Number(quality.fps) : 30,
      pixelRatio: clamp(quality.pixelRatio || 1.5, 1, 2), gaze: quality.gaze !== false };
    if (!this.quality.gaze) this.animation?.point(0, 0); this._resize();
  }
  point(x, y) { if (this.quality.gaze) this.animation?.point(x, y); }
  hit(x, y) { return this.interaction?.hit(x, y, this.el.getBoundingClientRect()) || null; }
  interact(kind) { return this.behavior.interact(kind); }
  setLevel(level) { this.lip.setLevel(level); }
  getCapabilities() { return { format: 'vrm', emotions: this.expressions?.available || [], mouth: this.expressions?.byName.has('aa') || false }; }
  setPaused(paused) {
    this.paused = Boolean(paused); cancelAnimationFrame(this.raf); this.raf = null;
    if (this.paused) { this.lip.reset(); this.behavior.interact('cancel'); }
    else if (this.vrm && !this.destroyed) { this.lastFrame = performance.now() - 40; this.raf = requestAnimationFrame(this._frame); }
  }
  unmount() {
    this.generation++; this.setPaused(true);
    for (const off of this.offs.splice(0)) off();
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    this.interaction?.dispose(); this.interaction = null;
    this.expressions?.reset(); this.animation?.reset();
    if (this.vrm) VRMUtils.deepDispose(this.vrm.scene);
    this.vrm = null; this.expressions = null; this.animation = null;
    this.renderer?.dispose(); this.renderer?.forceContextLoss(); this.renderer?.domElement.remove();
    this.renderer = null; this.scene = null; this.bounds = null; this.behavior.reset();
  }
  destroy() { this.destroyed = true; this.unmount(); }
}
