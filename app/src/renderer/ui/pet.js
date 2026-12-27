/**
 * pet.js —— 桌宠形态:把悬浮球换成会动的 Live2D 形象。
 *
 * 渲染:离线 vendor 三件套(Cubism Core / pixi 7 / pixi-live2d-display cubism4)按需注入,
 *       模型文件经 petfile:// 协议从皮肤库读取(主进程做目录白名单校验)。
 * 联动:bus 的 app:state 驱动表情/变暗,voice:level(TTS 播放音量)驱动嘴型开合;
 *       待机时每 15-30 秒随机播一个动作,无动作的皮肤自动降级为眨眼+表情。
 * 降级:任何加载失败都抛错,由 orb 回落经典悬浮球并提示。
 *
 * 皮肤适配(2026-10-05 体检结论):BongoCat 皮肤 LipSync 组全空 —— 嘴型直接写
 * ParamMouthOpenY 参数,不依赖 model3.json 声明;模型无该参数时静默无效。
 */
import { bus } from '../bus.js';

const VENDOR = [
  './vendor/live2d/live2dcubismcore.min.js',
  './vendor/live2d/pixi.min.js',
  './vendor/live2d/pixi-live2d-cubism4.min.js',
];

let _vendorPromise = null;

/** 按需注入三件套 classic script(只注入一次;全部就绪才算成功) */
function loadVendor() {
  if (window.PIXI?.live2d?.Live2DModel) return Promise.resolve();
  if (_vendorPromise) return _vendorPromise;
  _vendorPromise = (async () => {
    for (const src of VENDOR) {
      if (document.querySelector(`script[src="${src}"]`)) continue;
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error(`脚本加载失败:${src.split('/').pop()}`));
        document.head.appendChild(s);
      });
    }
    if (!window.PIXI?.live2d?.Live2DModel) throw new Error('Live2D 内核初始化失败');
  })().catch((err) => {
    _vendorPromise = null; // 失败允许重试
    throw err;
  });
  return _vendorPromise;
}

/**
 * 皮肤文件 URL。
 * 打包态走 app:// 同源路由(pet/<root>/<dir>/<file>,无跨源问题);
 * dev(vite http)走 petfile://(主进程已注册,带 ACAO)。
 */
export function skinUrl(root, dir, file) {
  const enc = (s) => encodeURIComponent(String(s || ''));
  if (location.protocol === 'app:') {
    return `pet/${root}/${enc(dir)}/${enc(file)}`;
  }
  return `petfile://${root}/${enc(dir)}/${enc(file)}`;
}

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

export class Pet {
  /** @param {HTMLElement} container 撑满窗口的画布容器 */
  constructor(container) {
    this.el = container;
    this.app = null;
    this.model = null;
    this.state = 'idle';
    this.mouth = 0; // 平滑后的嘴型开合 0..1
    this._targetMouth = 0;
    this._baseFit = 0;
    this._scale = 1;
    this._motionGroup = '';
    this._motionCount = 0;
    this._expressionCount = 0;
    this._idleTimer = null;
    this._lastW = 0;
    this._lastH = 0;
    this._activeUntil = 0; // 动态帧率:此时刻之前跑满 30fps,静态待机降到 10fps
    this._destroyed = false;
  }

  /** 挂载一套皮肤。skin: { root, dir, model3 };scale: 显示倍率 0.6~1.6 */
  async mount(skin, scale = 1) {
    const generation = this._generation = (this._generation || 0) + 1;
    this._scale = Math.min(1.6, Math.max(0.6, Number(scale) || 1));
    await loadVendor();
    if (this._destroyed || generation !== this._generation) return false;

    if (!this.app) {
      this.app = new window.PIXI.Application({
        backgroundAlpha: 0,
        antialias: true,
        autoStart: true,
        resizeTo: this.el,
      });
      this.app.view.style.width = '100%';
      this.app.view.style.height = '100%';
      this.el.appendChild(this.app.view);
    }

    // 皮肤对象来源字段是 source('imported'|'external');兼容 root 别名
    const url = skinUrl(skin.root || skin.source, skin.dir, skin.model3);
    const model = await window.PIXI.live2d.Live2DModel.from(url, {
      autoUpdate: false, // 自己在 ticker 里 update,保证嘴型参数在渲染前写入
      autoInteract: false, // 交互统一走窗口层拖拽/点击
    });
    if (this._destroyed || generation !== this._generation) {
      model.destroy();
      return false;
    }
    this.model = model;
    this.setPaused(false); // unmount 时停了渲染循环,重挂后恢复

    const settings = model.internalModel.settings;
    const motionGroups = settings?.motions || {};
    this._motionGroup = Object.keys(motionGroups)[0] || '';
    this._motionCount = (motionGroups[this._motionGroup] || []).length;
    this._expressionCount = (settings?.expressions || []).length;

    this._fit();
    this.app.stage.addChild(model);

    // 主循环:手动 update(眨眼/物理/动作都在里面) -> 写嘴型 -> 交给 pixi 渲染
    this.app.ticker.add(() => {
      if (!this.model || this._destroyed) return;
      try {
        // 容器尺寸变化(球↔桌宠↔面板切换、隐藏↔显示)时重适配:
        // 挂载时容器若不可见,clientWidth/Height 是 0,会把模型缩成"隐形人"(实测踩坑)
        const cw = this.el.clientWidth;
        const ch = this.el.clientHeight;
        if (cw !== this._lastW || ch !== this._lastH) {
          this._lastW = cw;
          this._lastH = ch;
          if (cw > 0 && ch > 0) this._fit();
        }
        this.model.update(this.app.ticker.deltaMS);
        // 嘴型:目标值随时间衰减(无语音时闭嘴),平滑逼近后写入;参数不存在时无害
        this._targetMouth *= 0.9;
        this.mouth += (this._targetMouth - this.mouth) * 0.4;
        this.model.internalModel.coreModel.setParameterValueById?.('ParamMouthOpenY', this.mouth);
        // 动态帧率:有动作/说话/交互时 30fps,静态待机 10fps(BongoCat 式按需渲染;
        // 30fps 常跑实测吃满两个进程各 ~40% CPU)
        const active = Date.now() < this._activeUntil || this._targetMouth > 0.02 || this.mouth > 0.02;
        const want = active ? 30 : 10;
        if (this.app.ticker.maxFPS !== want) this.app.ticker.maxFPS = want;
      } catch {}
    });

    // 说话嘴型:TTS 播放音量(RMS) -> 嘴型目标
    this._offLevel = bus.on('voice:level', (v) => {
      if (this.state !== 'speaking' || this._paused) return;
      const rms = Number(v) || 0;
      if (rms > 0.02) this._markActive(1500);
      this._targetMouth = Math.min(1, rms * 9);
    });
    // 睡眠期听到人声(能量 VAD) → 桌宠短暂提亮,给用户「它在听」的反馈
    this._offHeard = bus.on('pet:heard', () => {
      this._markActive(2000);
      this.el.classList.add('pet-heard');
      clearTimeout(this._heardTimer);
      this._heardTimer = setTimeout(() => this.el.classList.remove('pet-heard'), 2000);
    });

    this._scheduleIdleMotion();
    this.setState(this.state);
  }

  /** 适配容器:等比缩放 + 水平居中 + 底边贴合,再乘用户倍率 */
  _fit() {
    if (!this.model || !this.app) return;
    const w = Math.max(1, this.el.clientWidth || this.app.renderer.width);
    const h = Math.max(1, this.el.clientHeight || this.app.renderer.height);
    this.model.scale.set(1);
    const fit = Math.min(w / this.model.width, h / this.model.height) * 0.96 * this._scale;
    this._baseFit = fit;
    this.model.scale.set(fit);
    this.model.position.set((w - this.model.width) / 2, h - this.model.height);
  }

  /** 显示倍率变化(设置滑杆)实时应用 */
  setScale(scale) {
    this._scale = Math.min(1.6, Math.max(0.6, Number(scale) || 1));
    this._fit();
  }

  /** 清晰度变化直接改渲染分辨率,不重载模型。 */
  setQuality(quality = {}) {
    const ratio = Math.min(2, Math.max(1, Number(quality.pixelRatio) || 1.5));
    if (!this.app?.renderer) return;
    this.app.renderer.resolution = Math.min(window.devicePixelRatio || 1, ratio);
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    if (w > 0 && h > 0) this.app.renderer.resize(w, h);
    this._fit();
  }

  /** 动态帧率的"活跃"标记:此后一段时间跑 30fps */
  _markActive(ms = 3000) {
    this._activeUntil = Date.now() + ms;
  }

  /** 会话状态 -> 表情/外观:idle/listening/thinking 用第 0 个表情,sleeping 用最后一个+变暗 */
  setState(s) {
    this.state = s || 'idle';
    this._markActive(2500);
    this.el.classList.toggle('pet-sleeping', this.state === 'sleeping');
    if (this.state !== 'speaking') { this._targetMouth = 0; this.mouth = 0; }
    if (!this.model) return;
    try {
      if (this._expressionCount) {
        if (this.state === 'sleeping') this.model.expression(this._expressionCount - 1);
        else this.model.expression(0);
      }
    } catch {}
    if (this.state === 'listening' || this.state === 'speaking') {
      this._playRandomMotion(); // 开口/被打断时来个小动作,更有"活物感"
    }
  }

  _playRandomMotion() {
    if (!this.model || !this._motionGroup || !this._motionCount) return;
    const idx = Math.floor(Math.random() * this._motionCount);
    this._markActive(5000); // 动作播放期间跑满 30fps
    try {
      this.model.motion(this._motionGroup, idx, 2); // 2 = NORMAL,播完自动回待机
    } catch {}
  }

  _scheduleIdleMotion() {
    clearTimeout(this._idleTimer);
    const loop = () => {
      if (this._destroyed) return;
      if (this.state === 'idle' && !this._paused) this._playRandomMotion();
      this._idleTimer = setTimeout(loop, 15000 + Math.floor(Math.random() * 15000));
    };
    this._idleTimer = setTimeout(loop, 6000);
  }

  /** 点在模型包围盒内才算点到角色,透明边距留给桌面。 */
  hit(x, y) {
    if (!this.model || !this.el) return null;
    const view = this.app?.view || this.el;
    const rect = view.getBoundingClientRect();
    let box;
    try { box = this.model.getBounds(); } catch { return null; }
    if (!box) return null;
    const left = rect.left + box.x;
    const top = rect.top + box.y;
    if (x >= left && x <= left + box.width && y >= top && y <= top + box.height) return 'body';
    return null;
  }

  /** 渲染暂停/恢复:面板展开(桌宠隐藏)或窗口隐藏时停掉 30fps 循环省 CPU/GPU */
  setPaused(p) {
    this._paused = Boolean(p);
    if (!this.app) return;
    try {
      if (p) this.app.ticker.stop();
      else if (!this.app.ticker.started) this.app.ticker.start();
    } catch {}
  }

  /** 卸载模型(保留 PIXI 应用便于换肤复用) */
  unmount() {
    this._generation = (this._generation || 0) + 1;
    this.setPaused(true);
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    clearTimeout(this._heardTimer);
    this.el.classList.remove('pet-heard');
    if (this._offLevel) {
      try { this._offLevel(); } catch {}
      this._offLevel = null;
    }
    if (this._offHeard) {
      try { this._offHeard(); } catch {}
      this._offHeard = null;
    }
    if (this.model) {
      try {
        this.app.stage.removeChild(this.model);
        this.model.destroy();
      } catch {}
      this.model = null;
    }
    this.mouth = 0;
    this._targetMouth = 0;
  }

  destroy() {
    this._destroyed = true;
    this.unmount();
    if (this.app) {
      try { this.app.destroy(true, { children: true }); } catch {}
      this.app = null;
    }
  }
}
