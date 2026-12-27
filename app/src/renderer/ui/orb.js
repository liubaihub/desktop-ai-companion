/**
 * orb.js —— 悬浮球 UI:状态光环球体 + 控制面板 + 设置。
 *
 * 窗口尺寸随状态切换(经 IPC 调整窗口本体,窗口透明):
 *   球          84×84   常驻桌面,状态光环 + 音量律动
 *   面板        340×470 控制按钮 / 文字输入 / 设置
 * 收起状态的字幕气泡显示在「独立字幕窗」(subtitle.js + 主进程 subWin),
 * 不再把主窗撑大 —— 避免闪烁与球位跳动。
 * 单击球:睡眠中先唤醒;已唤醒则展开/收回面板。按住拖动:移动位置(持久化)。
 */
import { bus } from '../bus.js';
import { pickExpandAnchor } from './anchor.js';
import { createPet } from '../pet/create-pet.js';
import { shouldIgnoreMouse } from './click-through.js';
import { SETTINGS_HTML, settingsMethods } from './settings-panel.js';

const ORB = { width: 84, height: 84 };
const PANEL = { width: 340, height: 470 };
const PET = { width: 240, height: 320 };

/** 只有换皮肤或角色还没挂上时才重新加载模型。大小和清晰度走现成实例。 */
export function shouldReloadPet({ petReady, petMode, currentSkin, nextSkin }) {
  if (!petMode) return false;
  if (!petReady) return true;
  return String(currentSkin || '') !== String(nextSkin || '');
}

const STATE_LABELS = {
  idle: '待机',
  sleeping: '😴 睡眠中',
  listening: '聆听中',
  thinking: '思考中',
  speaking: '说话中',
  stopped: '已停止',
};

/**
 * 拖动手柄里「不该触发拖动」的元素标签。
 *
 * 为什么必须有这个判断(实测踩过的坑):
 *  拖动手柄在 pointerdown 时会 `setPointerCapture`,把后续**所有**指针事件(含 pointerup)
 *  抢到手柄自己身上。浏览器据此把 `click` 派发给"按下与抬起的公共祖先"(即手柄),
 *  于是手柄里的**子按钮永远收不到 click** —— 表现就是点「—」收回按钮毫无反应。
 *  参考:orb 自己的点击正常,是因为它的 onClick 在 pointerup 里直接调用,不依赖 DOM click。
 *
 * 想给某个元素加"不参与拖动"的逃生口:给它加 class `no-drag`。
 */
const NO_DRAG_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'LABEL', 'OPTION']);

/**
 * 判断指针按下的目标是否属于"可交互元素"(从它沿祖先链向上找)。
 * 纯逻辑,不依赖 DOM 运行时,便于单测。
 * @param {any} target 事件目标(或 null)
 * @returns {boolean} true = 不要开始拖动
 */
export function isNoDragTarget(target) {
  let el = target;
  while (el) {
    if (el.classList?.contains?.('no-drag')) return true;
    if (NO_DRAG_TAGS.has(String(el.tagName || '').toUpperCase())) return true;
    el = el.parentElement;
  }
  return false;
}

export class Orb {
  constructor() {
    this.el = document.getElementById('hud');
    this.panelOpen = false;
    this.subVisible = false;
    this.showAsrSubtitle = false; // 用户语音转写字幕开关(main.js 按 config.ui.showAsrSubtitle 赋值,默认关)
    this._anchor = 'left-top'; // 展开面板时实际使用的锚点,收回时复用保证球回到原位
    this._subTimer = null;
    this._lastSubHtml = '';
    this._level = 0;
    this._onOrbClick = null;
    this.pet = null;
    this.petReady = false;
    this.petSkinPref = '';
    this.petScale = 1;
    this._petGeneration = 0;
    this._previewGeneration = 0;
    this._appState = 'idle';
    this._windowVisible = true;
    this.petQuality = { fps: 30, pixelRatio: 1.5, gaze: true };
    this._build();
    this._attachDrag(this.orbEl, { onClick: () => this._onOrbClick?.() });
    this._attachDrag(this.petRoot, {
      onClick: (event) => {
        if (this._appState === 'sleeping' || this.pet?.format !== 'vrm') this._onOrbClick?.();
        else { const region = this.pet?.hit(event?.clientX, event?.clientY); if (region) this.pet.interact(region); }
      },
      onDragStart: () => this.pet?.interact?.('drag-start'),
      onDragEnd: (canceled) => this.pet?.interact?.(canceled ? 'cancel' : 'drag-end'),
    });
    this.petRoot.addEventListener('pointermove', (event) => {
      const rect = this.petRoot.getBoundingClientRect();
      this.pet?.point?.((event.clientX - rect.left) / rect.width * 2 - 1, 1 - (event.clientY - rect.top) / rect.height * 2);
    });
    this.petRoot.addEventListener('pointerleave', () => this.pet?.point?.(0, 0));
    this._offVisibility = window.companion.on('win:visibility', (visible) => {
      this._windowVisible = visible !== false;
      this.pet?.setPaused(this.panelOpen || !this._windowVisible);
      this.preview?.setPaused(!this._windowVisible);
    });
    window.addEventListener('beforeunload', () => { this._offVisibility?.(); this._stopPreview(); this.pet?.destroy(); });
    this._attachDrag(this.panelEl.querySelector('.panel-head'), {});
    this._wireBus();
    this._installClickThrough();
    this._applySize();
  }

  _installClickThrough() {
    let ignoring = null;
    const apply = (ignore) => {
      if (ignoring === ignore) return;
      ignoring = ignore;
      window.companion.setIgnoreMouse?.(ignore);
    };
    const update = (event) => {
      const settingsOpen = !this.el.querySelector('#settings')?.classList.contains('hidden');
      const x = event.clientX;
      const y = event.clientY;
      const el = document.elementFromPoint(x, y);
      const onInteractive = !!(el && el.closest('#orb, #panel, #settings, .pet-actions, #toasts'));
      const onPet = !!(this.petReady && !this.panelOpen && this.pet?.hit?.(x, y));
      apply(shouldIgnoreMouse({
        panelOpen: this.panelOpen || settingsOpen,
        onInteractive,
        onPet,
      }));
    };
    window.addEventListener('mousemove', update);
    window.addEventListener('mousedown', update);
    window.addEventListener('mouseleave', () => apply(true));
  }

  // ---------- DOM ----------
  _build() {
    this.el.innerHTML = `
      <div id="orb" class="interactive" title="AI 桌面伴侣(点我展开)">
        <div class="orb-ring"></div>
        <div class="orb-core"></div>
        <div class="orb-zzz">💤</div>
      </div>

      <!-- 桌宠形态容器(petMode 开启时替代悬浮球视觉,画布由 pet.js 填充) -->
      <div id="pet-root" class="hidden" title="点头部摸头，点手部挥手；按住拖动">
        <div class="pet-actions no-drag"><button id="pet-panel" title="打开面板">☰</button><button id="pet-settings" title="角色设置">⚙</button></div>
      </div>

      <div id="panel" class="hidden">
        <div class="panel-head interactive">
          <span class="grip">⠿</span>
          <span class="title" id="panel-title">AI 桌面伴侣</span>
          <span class="mode-badge" id="panel-mode" title="当前运行模式与连接状态">
            <span class="dot"></span><span class="mode-text">—</span>
          </span>
          <span class="state" id="panel-state">待机</span>
          <button id="btn-collapse" class="mini" title="收回悬浮球">—</button>
        </div>

        <div id="panel-subtitle" class="panel-subtitle hidden"></div>

        <form id="text-box">
          <input type="text" placeholder="打字也行,回车发送…" autocomplete="off" />
          <button type="submit">➤</button>
        </form>

        <div class="controls">
          <button id="btn-mute" class="ctl primary" title="麦克风开关">🔊 麦克风</button>
          <button id="btn-sleep" class="ctl" title="立即入睡(停止聆听,需重新唤醒)">😴 入睡</button>
          <button id="btn-settings" class="ctl" title="设置">⚙️</button>
          <button id="btn-hide" class="ctl" title="最小化到托盘(程序继续后台运行,点托盘图标唤回)">🗕</button>
        </div>

        ${SETTINGS_HTML}

        <div id="toasts"></div>
      </div>
    `;

    this.orbEl = this.el.querySelector('#orb');
    this.panelEl = this.el.querySelector('#panel');
    this.panelSubEl = this.el.querySelector('#panel-subtitle');
    this.petRoot = this.el.querySelector('#pet-root');
    this.el.querySelector('#pet-panel').onclick = () => this.expand();
    this.el.querySelector('#pet-settings').onclick = () => { this.expand(); this.openSettings().then(() => this._showSettingsTab('ui')); };
    this.el.querySelector('#pet-import-vrm').onclick = async () => {
      const result = await window.companion.petVrmImport();
      if (result.ok) { await this._fillPetSkins({ ui: { petSkin: result.id } }); this.toast({ kind: 'ok', text: '3D 角色已导入，预览后保存即可使用。' }); }
      else if (!result.canceled) this.toast({ kind: 'error', text: result.reason });
    };
    this.el.querySelector('#pet-preview-button').onclick = () => this._startPreview();
    this.el.querySelector('[name=petSkinSel]').addEventListener('change', () => this._stopPreview());
    this.el.querySelector('#pet-preview-controls').addEventListener('click', (event) => {
      const target = event.target.closest('button'); if (!target || !this.preview) return;
      if (target.dataset.petFocus) { this.preview.setFocus?.(target.dataset.petFocus); return; }
      clearInterval(this._previewSpeechTimer);
      clearTimeout(this._previewSpeechEnd);
      if (target.dataset.petEmotion) { this.preview.setState('idle'); this.preview.setEmotion?.(target.dataset.petEmotion, 0.65, 15000); }
      if (target.dataset.petInteraction) { this.preview.setState('idle'); this.preview.interact?.(target.dataset.petInteraction); }
      if (target.dataset.petState) {
        this.preview.setState(target.dataset.petState);
        if (target.dataset.petState === 'speaking') {
          this._previewSpeechTimer = setInterval(() => this.preview?.setLevel?.(0.04 + Math.abs(Math.sin(performance.now() / 150)) * 0.08), 33);
          clearTimeout(this._previewSpeechEnd);
          this._previewSpeechEnd = setTimeout(() => { clearInterval(this._previewSpeechTimer); this.preview?.setState('idle'); }, 2500);
        }
      }
    });

    // —— 面板控件事件 ——
    this.el.querySelector('#btn-collapse').onclick = () => this.collapse();
    this.el.querySelector('#btn-hide').onclick = () => window.companion.hideWindow();
    this.el.querySelector('#app-quit').onclick = () => window.companion.quitApp();
    this.el.querySelector('#btn-settings').onclick = () => this.openSettings();
    this.el.querySelector('#settings-close').onclick = () => this.toggleSettings(false);
    this.el.querySelector('#settings-save').onclick = () => this.saveSettings();
    this.el.querySelector('#mem-view').onclick = () => this.viewMemory();
    this.el.querySelector('#mem-view-history').onclick = () => this.toggleHistory();
    this.el.querySelector('#mem-clear-all').onclick = () => this.clearAllMemory();
    this.el.querySelector('#engine-retry').onclick = () => this.retryBackend();
    this.el.querySelector('#gpu-restore').onclick = () => this.restoreGpu();
    this.el.querySelector('#apps-view').onclick = () => this.toggleAppList();
    this.el.querySelector('#apps-refresh').onclick = async () => {
      const el = this.el.querySelector('#apps-stats');
      if (el) el.textContent = '刷新中…';
      try {
        await window.companion.appsList({ refresh: true });
        await this._refreshAppsStats();
        this.toast({ kind: 'ok', text: '应用列表已刷新。' });
        const box = this.el.querySelector('#apps-history');
        if (box && !box.classList.contains('hidden')) await this.toggleAppList(true);
      } catch (err) {
        this.toast({ kind: 'error', text: `刷新失败:${err.message}` });
      }
    };
    this.el.querySelector('#pet-import').onclick = async () => {
      const r = await window.companion.petSkinsImport().catch(() => null);
      if (!r) return;
      if (r.ok) {
        this.toast({ kind: 'ok', text: '皮肤已导入,在下拉里选它并保存。' });
        const { config } = await window.companion.getConfig();
        await this._fillPetSkins(config);
      } else if (!r.canceled) {
        this.toast({ kind: 'error', text: `导入失败:${r.reason || '未知原因'}` });
      }
    };
    this.el.querySelector('#pet-open-folder').onclick = () => window.companion.petSkinsOpenFolder();

    // —— 设置页页签 ——
    this.el.querySelector('#settings-tabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tab]');
      if (btn) this._showSettingsTab(btn.dataset.tab);
    });
    this._showSettingsTab('voice');

    this.el.querySelector('#btn-sleep').onclick = () => this._onSleepNow?.();

    // —— 云端音色切换:模型变化 -> 重建已验证音色下拉;选「自定义」 -> 露出复刻 ID 输入 ——
    const rtModelEl = this.el.querySelector('[name=rtModel]');
    const rtVoiceSelEl = this.el.querySelector('[name=rtVoiceSel]');
    rtModelEl?.addEventListener('change', () => {
      const customVal = rtVoiceSelEl?.value === '__custom__' ? this.el.querySelector('[name=rtVoice]')?.value.trim() : '';
      this._fillVoiceOptions(rtModelEl.value.trim(), customVal || rtVoiceSelEl?.value || '');
    });
    rtVoiceSelEl?.addEventListener('change', () => {
      const row = this.el.querySelector('#rtVoiceCustomRow');
      if (row) row.classList.toggle('hidden', rtVoiceSelEl.value !== '__custom__');
    });

    this._onTextSubmit = null;
    this._onSavedConfig = null;
    this._onSleepNow = null;
    this.el.querySelector('#text-box').onsubmit = (e) => {
      e.preventDefault();
      const input = e.target.querySelector('input');
      const v = input.value.trim();
      if (!v) return;
      input.value = '';
      this._onTextSubmit?.(v);
    };

    // 滑块 -> 实时数值标签联动
    this.el.querySelectorAll('input[type=range]').forEach((r) => {
      const out = this.el.querySelector(`.range-val[data-for=${r.name}]`);
      const sync = () => {
        if (out) {
          const n = Number(r.value);
          out.textContent = r.name === 'rvcF0' ? String(n) : n.toFixed(2);
        }
      };
      r.addEventListener('input', sync);
      sync();
    });
  }

  // ---------- 窗口尺寸 ----------
  async _applySize(anchorOverride) {
    // 字幕不再参与主窗尺寸(独立字幕窗),主窗在 球 / 桌宠 / 面板 三态间切换。
    // 展开面板时按"哪边空间大"决定锚点:贴右缘则向左展开,避免球被挤跳。
    const petSize = this.pet?.format === 'vrm' ? { width: Math.round(PET.width * this.petScale), height: Math.round(PET.height * this.petScale) } : PET;
    const size = this.panelOpen ? PANEL : this.petReady ? petSize : ORB;
    try {
      let keep = anchorOverride || 'left-top';
      if (this.panelOpen && !anchorOverride) {
        const b = await window.companion.getWindowBounds();
        const wa = await window.companion.getWorkArea({ x: b?.x ?? 0, y: b?.y ?? 0 });
        if (b && wa) keep = pickExpandAnchor(b, wa, size);
      }
      this._anchor = keep; // 记下实际锚点,收回时复用
      await window.companion.setWindowSize({ ...size, keep });
    } catch {}
  }

  // ---------- 面板开合 ----------
  expand() {
    this.panelOpen = true;
    this.orbEl.classList.add('hidden');
    if (this.petReady) {
      this.petRoot.classList.add('hidden'); // 面板铺满窗口,桌宠暂时让位
      this.pet?.setPaused(true); // 不可见就不渲染,省 GPU/CPU
    }
    this.panelEl.classList.remove('hidden');
    // 面板内有自己的字幕区,收起独立字幕窗避免两处同时显示
    window.companion.subHide().catch(() => {});
    this._applySize();
  }

  collapse() {
    this.panelOpen = false;
    this.panelEl.classList.add('hidden');
    if (this.petReady) {
      // 桌宠形态:收起面板恢复桌宠,不露悬浮球
      this.orbEl.classList.add('hidden');
      this.petRoot.classList.remove('hidden');
      this.pet?.setPaused(false);
      this.pet?.setState(this._appState);
      this.pet?.setPaused(!this._windowVisible);
    } else {
      this.orbEl.classList.remove('hidden');
    }
    this.toggleSettings(false);
    // 面板收起:若字幕还"活着",把最新内容挪回独立字幕窗继续显示
    if (this.subVisible && this._lastSubHtml) {
      window.companion
        .subRender(this._lastSubHtml)
        .then(() => window.companion.subShow())
        .catch(() => {});
    }
    // 复用展开时的锚点(如右缘展开则右缘收回),保证球回到展开前位置,不发生漂移
    this._applySize(this._anchor);
  }

  togglePanel() {
    this.panelOpen ? this.collapse() : this.expand();
  }

  // ---------- 拖动 + 点击(拖动经 rAF 节流,避免每帧一次 IPC) ----------
  _attachDrag(el, { onClick, onDragStart, onDragEnd } = {}) {
    if (!el) return;
    let gesture = null, pendingPos = null, rafId = null, sequence = 0;
    const flush = () => {
      rafId = null;
      if (pendingPos) { window.companion.setWindowPosition(pendingPos).catch(() => {}); pendingPos = null; }
    };
    el.addEventListener('pointerdown', async (event) => {
      if (event.button !== 0 || isNoDragTarget(event.target) || gesture) return;
      const current = { id: ++sequence, pointerId: event.pointerId, sx: event.screenX, sy: event.screenY, moved: false, bounds: null };
      gesture = current;
      // Capture before IPC: pointerup/cancel can arrive while bounds are still loading.
      try { el.setPointerCapture(event.pointerId); } catch {}
      try {
        const bounds = await window.companion.getWindowBounds();
        if (gesture === current) current.bounds = bounds;
      } catch { if (gesture === current) gesture = null; }
    });
    el.addEventListener('pointermove', (event) => {
      if (!gesture || (event.pointerId != null && event.pointerId !== gesture.pointerId)) return;
      const dx = event.screenX - gesture.sx, dy = event.screenY - gesture.sy;
      if (!gesture.moved && Math.hypot(dx, dy) < 6) return;
      if (!gesture.moved) { gesture.moved = true; onDragStart?.(); }
      if (!gesture.bounds) return;
      pendingPos = { x: gesture.bounds.x + dx, y: gesture.bounds.y + dy };
      if (rafId === null) rafId = requestAnimationFrame(flush);
    });
    const end = (event, canceled = false) => {
      if (!gesture || (event?.pointerId != null && event.pointerId !== gesture.pointerId)) return;
      const finished = gesture; gesture = null;
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      if (!canceled) flush(); else pendingPos = null;
      try { el.releasePointerCapture?.(finished.pointerId); } catch {}
      if (!canceled && !finished.moved) onClick?.(event);
      if (finished.moved) { onDragEnd?.(canceled); if (!canceled) this._persistPosition(); }
    };
    el.addEventListener('pointerup', (event) => end(event));
    el.addEventListener('pointercancel', (event) => end(event, true));
    el.addEventListener('lostpointercapture', (event) => end(event, true));
  }

  async _persistPosition() {
    const b = await window.companion.getWindowBounds();
    if (!b) return;
    window.companion.saveConfig({ ui: { orbPos: { x: b.x, y: b.y } } }).catch(() => {});
  }

  // ---------- 字幕 ----------
  _showSub(html, { sticky = false, ms = 8000 } = {}) {
    clearTimeout(this._subTimer);
    this._lastSubHtml = html;
    this.subVisible = true;
    if (this.panelOpen) {
      this.panelSubEl.innerHTML = html;
      this.panelSubEl.classList.remove('hidden');
      if (!sticky) this._subTimer = setTimeout(() => this.panelSubEl.classList.add('hidden'), ms);
    } else {
      // 收起状态:渲染到独立字幕窗(不 resize 主窗)
      window.companion
        .subRender(html)
        .then(() => window.companion.subShow())
        .catch(() => {});
      if (!sticky) this._subTimer = setTimeout(() => this._hideSub(), ms);
    }
  }

  _hideSub() {
    clearTimeout(this._subTimer);
    this.subVisible = false;
    this.panelSubEl.classList.add('hidden');
    if (!this.panelOpen) window.companion.subHide().catch(() => {});
  }

  /** 字幕滚动保持:流式输出期间常显,落定后延时收回 */
  _scheduleHide(ms = 6000) {
    clearTimeout(this._subTimer);
    this._subTimer = setTimeout(() => this._hideSub(), ms);
  }

  escape(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- Toast ----------
  toast({ kind = 'ok', text }) {
    if (!this.panelOpen) {
      // 收起状态:借字幕气泡提示,避免小窗里看不见
      const cls = kind === 'error' ? 'flash err' : kind === 'warn' ? 'flash warn' : 'flash';
      this._showSub(`<span class="${cls}">${this.escape(text)}</span>`, { ms: kind === 'error' ? 9000 : 4500 });
      return;
    }
    const div = document.createElement('div');
    div.className = `toast ${kind}`;
    div.textContent = text;
    div.addEventListener('click', () => div.remove());
    this.el.querySelector('#toasts').appendChild(div);
    setTimeout(() => div.remove(), kind === 'error' ? 9000 : 4500);
  }

  // ---------- 桌宠形态 ----------
  /** 按 config.ui 应用桌宠配置(启动与设置保存后都走这里);失败回落悬浮球 */
  async applyUiConfig(config) {
    const nextSkin = String(config?.ui?.petSkin || '');
    const petMode = config?.ui?.petMode === true;
    const reload = shouldReloadPet({
      petReady: this.petReady,
      petMode,
      currentSkin: this.pet?._currentSkinId || this.petSkinPref,
      nextSkin,
    });
    this.petSkinPref = nextSkin;
    this.petScale = Number(config?.ui?.petScale) || 1;
    this.petScale = Math.min(1.6, Math.max(0.6, this.petScale));
    this.petQuality = { fps: [15, 30, 60].includes(Number(config?.ui?.petFps)) ? Number(config.ui.petFps) : 30,
      pixelRatio: Math.min(2, Math.max(1, Number(config?.ui?.petPixelRatio) || 1.5)), gaze: config?.ui?.petGaze !== false };
    if (!petMode) {
      this._disablePet();
      return;
    }
    if (!reload && this.pet) {
      this.pet.setScale?.(this.petScale);
      this.pet.setQuality?.(this.petQuality);
      await this._applySize();
      return;
    }
    await this._enablePet();
  }

  async _enablePet() {
    const generation = ++this._petGeneration;
    this.pet?.destroy(); this.pet = null; this.petReady = false;
    this.petRoot.classList.toggle('hidden', this.panelOpen);
    try {
      const skins = await window.companion.petSkinsList();
      if (generation !== this._petGeneration) return;
      const usable = skins.filter((skin) => !skin.missing?.length);
      const selected = usable.find((skin) => skin.id === this.petSkinPref) || usable[0];
      if (!selected) throw new Error('没有可用角色，请在界面设置中导入');
      const candidate = await createPet(this.petRoot, selected, this.petQuality);
      if (generation !== this._petGeneration) { candidate.destroy(); return; }
      this.pet = candidate;
      const mounted = await candidate.mount(selected, this.petScale);
      if (generation !== this._petGeneration || mounted === false) { candidate.destroy(); return; }
      candidate._currentSkinId = selected.id; this.petReady = true;
      candidate.setState(this._appState); candidate.setPaused(this.panelOpen || !this._windowVisible);
      this.petRoot.classList.toggle('hidden', this.panelOpen);
      this.orbEl.classList.add('hidden');
      await this._applySize();
      window.companion.diagNote?.({ ev: 'pet_ok', str: selected.format });
    } catch (err) {
      if (generation !== this._petGeneration) return;
      this._disablePet(true);
      bus.emit('ui:toast', { kind: 'error', text: '角色加载失败，已回落悬浮球：' + (err?.message || err) });
    }
  }

  _disablePet(silent = false) {
    this._petGeneration++; const was = this.petReady;
    this.petReady = false; this.pet?.destroy(); this.pet = null;
    this.petRoot?.classList.add('hidden');
    this.orbEl?.classList.toggle('hidden', this.panelOpen);
    this._applySize();
    if (was && !silent) bus.emit('ui:subtitle-flash', '回到悬浮球形态。');
  }

  async switchPetSkin(skinId) { this.petSkinPref = String(skinId || ''); await this._enablePet(); }

  _stopPreview() {
    this._previewGeneration++;
    clearInterval(this._previewSpeechTimer); clearTimeout(this._previewSpeechEnd);
    this.preview?.destroy(); this.preview = null;
    this.el.querySelector('#pet-preview')?.classList.add('hidden');
    this.el.querySelector('#pet-preview-controls')?.classList.add('hidden');
    const info = this.el.querySelector('#pet-capabilities'); if (info) info.textContent = '';
  }

  async _startPreview() {
    this._stopPreview(); const generation = this._previewGeneration;
    const info = this.el.querySelector('#pet-capabilities'); info.textContent = '加载中…';
    try {
      const skins = await window.companion.petSkinsList();
      if (generation !== this._previewGeneration) return;
      const skin = skins.find((item) => item.id === this.el.querySelector('[name=petSkinSel]').value);
      if (!skin || skin.missing?.length) throw new Error('请选择可用角色');
      const container = this.el.querySelector('#pet-preview'); container.classList.remove('hidden');
      const preview = await createPet(container, skin, { subscribe: false,
        fps: Number(this.el.querySelector('[name=petFps]').value),
        pixelRatio: Number(this.el.querySelector('[name=petPixelRatio]').value),
        gaze: this.el.querySelector('[name=petGaze]').checked });
      if (generation !== this._previewGeneration) { preview.destroy(); return; }
      this.preview = preview;
      const mounted = await preview.mount(skin, 1);
      if (generation !== this._previewGeneration || mounted === false) { preview.destroy(); return; }
      preview.setState('idle'); preview.setPaused(!this._windowVisible);
      const capabilities = preview.getCapabilities?.();
      info.textContent = skin.format === 'vrm' ? '3D · ' + (skin.info?.title || skin.dir) + ' · ' + (skin.info?.triangles || 0).toLocaleString() + ' 面。' + (skin.info?.warnings || []).join('；') : 'Live2D 角色预览';
      this.el.querySelector('#pet-preview-controls').classList.toggle('hidden', !capabilities);
      for (const button of this.el.querySelectorAll('[data-pet-emotion]')) button.disabled = !capabilities?.emotions.includes(button.dataset.petEmotion);
      const mouth = this.el.querySelector('[data-pet-state=speaking]'); if (mouth) mouth.disabled = !capabilities?.mouth;
    } catch (err) {
      if (generation !== this._previewGeneration) return;
      this._stopPreview(); info.textContent = '预览失败：' + err.message;
    }
  }

  // ---------- 面板模式徽标(模式文字 + 连接状态点) ----------
  /** cloud/local/demo -> 云端/本地/演示;未知值隐藏徽标 */
  setModeBadge(mode) {
    const el = this.el.querySelector('#panel-mode');
    if (!el) return;
    const map = { cloud: '云端', local: '本地', demo: '演示' };
    const text = el.querySelector('.mode-text');
    if (text) text.textContent = map[mode] || '';
    el.classList.toggle('hidden', !map[mode]);
    if (mode !== 'cloud') el.classList.toggle('link-ok', false);
  }

  /** 连接状态点:cloud=rt 连接,local=会话已启动 */
  setBadgeLink(ok) {
    this.el.querySelector('#panel-mode')?.classList.toggle('link-ok', ok === true);
  }

  /** 注册"配置已保存"回调:main.js 用来调 session.reloadConfig,返回是否仍需重启 */
  onSavedConfig(fn) {
    this._onSavedConfig = fn;
  }

  /** 注册"立即入睡"回调:main.js 用来调 session.sleepNow() */
  onSleepNow(fn) {
    this._onSleepNow = fn;
  }

  // ---------- 事件总线 ----------
  _wireBus() {
    bus.on('app:state', (s) => {
      this._appState = s;
      this.orbEl.dataset.state = s;
      const st = this.el.querySelector('#panel-state');
      if (st) st.textContent = STATE_LABELS[s] || s;
      if (this.petReady) this.pet?.setState(s); // 桌宠跟状态换表情/动作
    });

    bus.on('subtitle:partial', (t) => this._showSub(this.escape(t), { sticky: true }));
    // 用户语音转写(🎤):默认不显示——监听时只出回答与结果字幕;要恢复设 config.ui.showAsrSubtitle=true
    bus.on('subtitle:asr', (t) => {
      if (!this.showAsrSubtitle) return;
      this._showSub(`<span class="asr">🎤 ${this.escape(t)}</span>`, { sticky: true });
    });
    bus.on('ui:subtitle-flash', (t) => this._showSub(`<span class="flash">${this.escape(t)}</span>`, { ms: 8000 }));
    bus.on('chat:assistant-final', () => this._scheduleHide(6000));
    // 会话现在随程序启动自动开始,面板上不再有「开始/停止」——只反映麦克风状态
    bus.on('session:started', () => this.setMicMutedUI(false));
    bus.on('session:stopped', () => {
      this.setMicMutedUI(true);
      this._hideSub();
    });
    bus.on('ui:toast', ({ kind, text }) => this.toast({ kind, text }));

    // 说话音量 -> 光环律动
    bus.on('voice:level', (v) => {
      this._level = Math.max(this._level, Math.min(1, Number(v) || 0));
      this._ensureLevelTick();
    });
  }

  /** 只在有音量时跑动画;衰减到静止后停掉 rAF。 */
  _ensureLevelTick() {
    if (this._levelRaf) return;
    const loop = () => {
      this._levelRaf = 0;
      if (!this.panelOpen) {
        this._level *= 0.86;
        if (this._level < 0.01) this._level = 0;
        this.orbEl.style.setProperty('--lv', this._level.toFixed(3));
      }
      if (this._level > 0) this._levelRaf = requestAnimationFrame(loop);
    };
    this._levelRaf = requestAnimationFrame(loop);
  }

  // ---------- 供主流程注入的回调 ----------
  onTextSubmit(fn) {
    this._onTextSubmit = fn;
  }

  onMuteButton(fn) {
    this.el.querySelector('#btn-mute').onclick = () => fn();
  }

  /** 单击悬浮球(非拖动) */
  onOrbClick(fn) {
    this._onOrbClick = fn;
  }

  setMicMutedUI(muted) {
    const b = this.el.querySelector('#btn-mute');
    if (!b) return;
    b.textContent = muted ? '🔇 麦克风' : '🔊 麦克风';
    b.title = muted ? '麦克风已关闭,点一下打开' : '麦克风开启,点一下关闭';
  }
}
Object.assign(Orb.prototype, settingsMethods);
