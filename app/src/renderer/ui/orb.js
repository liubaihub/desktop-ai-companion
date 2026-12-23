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
import { voicesForModel, voiceLabel } from '../voice/realtime-voices.js';

const ORB = { width: 84, height: 84 };
const PANEL = { width: 340, height: 470 };
const PET = { width: 240, height: 320 };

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
    this._applySize();
  }

  // ---------- DOM ----------
  _build() {
    this.el.innerHTML = `
      <div id="orb" class="interactive" title="AI 语音助手(点我展开)">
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
          <span class="title" id="panel-title">AI 语音助手</span>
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

        <div id="settings" class="settings hidden">
          <div class="tab-bar" id="settings-tabs">
            <button type="button" data-tab="voice">语音</button>
            <button type="button" data-tab="brain">大脑</button>
            <button type="button" data-tab="tts">合成</button>
            <button type="button" data-tab="memory">记忆</button>
            <button type="button" data-tab="ui">界面</button>
          </div>

          <div class="tab-page" data-page="voice">
            <label>运行模式
              <select name="mode">
                <option value="auto">自动选择</option>
                <option value="cloud">云端实时语音(阶跃 StepFun)</option>
                <option value="local">本地语音管线(SenseVoice+TTS)</option>
                <option value="demo">演示模式</option>
              </select>
            </label>

            <div class="voice-box">
              <div class="voice-head">云端实时语音 · 阶跃星辰(运行模式选「云端」时使用)</div>
              <label>API Key
                <input name="rtApiKey" type="password" placeholder="输入你的阶跃 API Key" autocomplete="off" />
              </label>
              <label>实时模型(以 platform.stepfun.com 文档为准,可自由填写)
                <input name="rtModel" list="rt-model-list" placeholder="stepaudio-3-realtime-preview" autocomplete="off" spellcheck="false" />
                <datalist id="rt-model-list">
                  <option value="stepaudio-3-realtime-preview">免费预览(实测可用)</option>
                  <option value="step-audio-2-mini">mini 档(实测可用)</option>
                  <option value="step-audio-2">旗舰档(需付费额度)</option>
                  <option value="stepaudio-2.5-realtime">2.5 代(需付费额度)</option>
                  <option value="step-1o-audio">旧代</option>
                </datalist>
              </label>
              <label>音色(已按模型实测验证,切换即时生效)
                <select name="rtVoiceSel"></select>
              </label>
              <label id="rtVoiceCustomRow" class="hidden">自定义音色复刻 ID
                <input name="rtVoice" placeholder="粘贴音色复刻接口返回的 voiceid" autocomplete="off" spellcheck="false" />
              </label>
              <p class="hint" style="margin:4px 0 0">Key 只存本机并加密落盘。唤醒词/说完判定/麦克风抗噪等行为见下方与「语音」页。</p>
            </div>

            <label>唤醒词(两个字容易听混,推荐三到四个字,如「你好小硕」)
              <input name="wakeWord" placeholder="小硕" />
            </label>
            <label>持续聆听(秒,唤醒后多久内可免唤醒词;每轮对话后自动续期;0=始终聆听不入睡)
              <input name="awakeSeconds" type="number" min="0" max="86400" step="10" placeholder="300" />
            </label>
            <label class="check">
              <input type="checkbox" name="oneShot" /> 说完一句就回睡(默认关;嘈杂环境想防旁人插话再打开)
            </label>
            <label class="check">
              <input type="checkbox" name="alwaysAwake" /> 常醒模式(唤醒后永不自动入睡)
            </label>
            <label>说完判定(毫秒,越小越跟手、越容易截断慢说话)
              <input name="silenceMs" type="number" min="300" max="1200" step="50" placeholder="600" />
            </label>

            <div class="voice-box">
              <div class="voice-head">麦克风 · 抗噪</div>
              <label class="check">
                <input name="micEcho" type="checkbox" />
                回声消除(外放时防自己声音被反复触发)
              </label>
              <label class="check">
                <input name="micNoise" type="checkbox" />
                环境降噪(压制风扇/键盘/背景杂音)
              </label>
              <label class="check">
                <input name="micAgc" type="checkbox" />
                自动增益(小声说话自动放大)
              </label>
              <label>VAD 语音判定阈值(越高越不容易被杂音误唤醒)
                <div class="range-row">
                  <input name="vadThreshold" type="range" min="0.2" max="0.9" step="0.05" value="0.5" />
                  <span class="range-val" data-for="vadThreshold">0.50</span>
                </div>
              </label>
            </div>

            <div class="voice-box">
              <div class="voice-head">语音引擎</div>
              <div id="engine-status" class="memory-stats">读取中…</div>
              <div class="row">
                <button type="button" id="engine-retry">重试连接</button>
              </div>
            </div>

            <div class="voice-box">
              <div class="voice-head">本机应用(「打开X」的检索范围)</div>
              <div id="apps-stats" class="memory-stats">读取中…</div>
              <div class="row">
                <button type="button" id="apps-view">查看列表</button>
                <button type="button" id="apps-refresh">强制刷新</button>
              </div>
              <div id="apps-history" class="mem-history hidden"></div>
              <p class="hint" style="margin:5px 0 0">新装软件后点「强制刷新」即可重新收录;找不到的会自动转网址解析或搜索。</p>
            </div>
          </div><!-- /tab:voice -->

          <div class="tab-page" data-page="brain">
            <div class="llm-box">
              <div class="llm-head">文字大脑 · 主模型</div>
              <label>服务商
                <select name="llmProvider" class="llm-provider">
                  <option value="glm">智谱 GLM(免费档)</option>
                  <option value="deepseek">DeepSeek</option>
                  <option value="openai">自定义(OpenAI 兼容 / 中转站)</option>
                </select>
              </label>
              <label class="llm-field">接口地址
                <input name="llmBaseUrl" type="text" placeholder="https://…/v1(可直接粘完整 chat/completions)" autocomplete="off" spellcheck="false" />
              </label>
              <label class="llm-field">API Key
                <input name="llmApiKey" type="password" placeholder="输入你的 API Key" autocomplete="off" />
              </label>
              <label class="llm-field">模型名称
                <input name="llmModel" type="text" placeholder="如 glm-4.7-flash、gpt-4o-mini、openai/gpt-4o" autocomplete="off" spellcheck="false" />
              </label>
            </div>

            <details class="llm-fallback">
              <summary>备用端点(可选,主模型挂了自动切)</summary>
              <label>服务商
                <select name="fbProvider" class="fb-provider">
                  <option value="glm">智谱 GLM</option>
                  <option value="deepseek">DeepSeek</option>
                  <option value="openai">自定义(OpenAI 兼容 / 中转站)</option>
                </select>
              </label>
              <label>接口地址
                <input name="fbBaseUrl" type="text" placeholder="留空用该服务商官方地址" autocomplete="off" spellcheck="false" />
              </label>
              <label>API Key
                <input name="fbApiKey" type="password" placeholder="留空保持不变" autocomplete="off" />
              </label>
              <label>模型名称
                <input name="fbModel" type="text" placeholder="如 glm-4-flash-250414" autocomplete="off" spellcheck="false" />
              </label>
            </details>
            <label>天气默认城市
              <input name="weatherCity" placeholder="如 上海(留空按 IP 定位)" />
            </label>
            <label>伙伴名字
              <input name="companionName" placeholder="小硕" />
            </label>
          </div><!-- /tab:brain -->

          <div class="tab-page" data-page="tts">
            <div class="voice-box">
              <div class="voice-head">合成 · 音色(保存即生效)</div>

              <label>合成引擎
                <select name="ttsEngine">
                  <option value="auto">自动(勾选 RVC 时用 RVC,否则基座 VITS)</option>
                  <option value="sherpa">仅基座 VITS(CPU 实时)</option>
                  <option value="rvc">RVC 变声(需本地 RVC 服务)</option>
                  <option value="cosyvoice2">CosyVoice2 零样本克隆(需另部署)</option>
                </select>
              </label>
              <label>基座 VITS 音色库
                <select name="vitsModel">
                  <option value="vits-zh-hf-fanchen-C">fanchen-C(187 音色)</option>
                  <option value="vits-zh-hf-theresa">theresa(804 音色)</option>
                  <option value="vits-zh-hf-eula">eula(804 音色)</option>
                  <option value="vits-zh-aishell3">aishell3(174 音色)</option>
                </select>
              </label>
              <label>说话人编号(切换该音色库内的不同原声)
                <input name="ttsVoice" type="number" min="0" step="1" placeholder="0" />
              </label>
              <label>语速(0.5 慢 ~ 2 快,1 = 正常)
                <div class="range-row">
                  <input name="ttsSpeed" type="range" min="0.5" max="2" step="0.05" value="1" />
                  <span class="range-val" data-for="ttsSpeed">1.00</span>
                </div>
              </label>
              <label>CosyVoice 参考音频绝对路径(仅 CosyVoice2)
                <input name="refAudio" type="text" placeholder="如 C:/voice/ref.wav(5-10s)" autocomplete="off" spellcheck="false" />
              </label>

              <details class="rvc-detail">
                <summary>RVC 变声微调</summary>
                <label class="check">
                  <input name="rvcEnabled" type="checkbox" />
                  启用 RVC 目标音色(改这个需重启)
                </label>
                <label>RVC 模型名
                  <input name="rvcModel" placeholder="haoshengyin" spellcheck="false" />
                </label>
                <label>推理设备
                  <select name="rvcDevice">
                    <option value="cuda:0">cuda:0(N 卡 GPU,推荐)</option>
                    <option value="cpu:0">cpu:0(仅验证,很慢)</option>
                  </select>
                </label>
                <label>半音移调(负值更低沉 -1~-3,正值更尖)
                  <div class="range-row">
                    <input name="rvcF0" type="range" min="-12" max="12" step="1" value="0" />
                    <span class="range-val" data-for="rvcF0">0</span>
                  </div>
                </label>
                <label>音色检索比 indexRate(越高越像目标音色)
                  <div class="range-row">
                    <input name="rvcIndex" type="range" min="0" max="1" step="0.05" value="0.5" />
                    <span class="range-val" data-for="rvcIndex">0.50</span>
                  </div>
                </label>
                <label>清辅音保护 protect(防电音,越大越护原声)
                  <div class="range-row">
                    <input name="rvcProtect" type="range" min="0" max="0.5" step="0.01" value="0.33" />
                    <span class="range-val" data-for="rvcProtect">0.33</span>
                  </div>
                </label>
              </details>
            </div>
          </div><!-- /tab:tts -->

          <div class="tab-page" data-page="memory">
            <div class="memory-box">
              <div class="memory-head">记忆</div>
              <div id="mem-stats" class="memory-stats">读取中…</div>
              <div class="row">
                <button type="button" id="mem-view">查看我记得的</button>
                <button type="button" id="mem-view-history">对话历史</button>
              </div>
              <div class="row">
                <button type="button" class="danger" id="mem-clear-all">清空全部记忆</button>
              </div>
              <div id="mem-history" class="mem-history hidden"></div>
              <div id="mem-episodes" class="mem-history hidden"></div>
            </div>
          </div><!-- /tab:memory -->

          <div class="tab-page" data-page="ui">
            <div class="voice-box">
              <div class="voice-head">桌面伙伴 · 3D / Live2D</div>
              <label class="check">
                <input type="checkbox" name="petMode" /> 启用桌宠(没有可用皮肤时自动回落悬浮球)
              </label>
              <label>皮肤
                <select name="petSkinSel"></select>
              </label>
              <label>外部皮肤目录(留空回落 D:\桌宠\皮肤)
                <input name="petSkinsDir" placeholder="D:\桌宠\皮肤" autocomplete="off" spellcheck="false" />
              </label>
              <label>大小
                <div class="range-row">
                  <input name="petScale" type="range" min="0.6" max="1.6" step="0.05" value="1" />
                  <span class="range-val" data-for="petScale">1.00</span>
                </div>
              </label>
              <div class="row">
                <button type="button" id="pet-import-vrm">导入 VRM</button>
                <button type="button" id="pet-import">导入 Live2D</button>
                <button type="button" id="pet-open-folder">打开皮肤文件夹</button>
              </div>
              <label>3D 帧率<select name="petFps"><option value="15">省电 · 15 帧</option><option value="30">均衡 · 30 帧</option><option value="60">流畅 · 60 帧</option></select></label>
              <label>3D 清晰度<select name="petPixelRatio"><option value="1">标准</option><option value="1.5">清晰</option><option value="2">高清</option></select></label>
              <label class="check"><input type="checkbox" name="petGaze" checked /> 目光跟随鼠标</label>
              <p class="hint">VRM 是单个带骨骼和表情的 3D 文件。Live2D 导入整个模型文件夹。已有角色会保留，新角色请先预览，再保存。</p>
              <button type="button" id="pet-preview-button">预览所选角色</button>
              <div id="pet-preview" class="pet-preview hidden"></div>
              <div id="pet-capabilities" class="hint"></div>
              <div id="pet-preview-controls" class="pet-preview-controls hidden">
                <div class="row"><button type="button" data-pet-focus="body">全身</button><button type="button" data-pet-focus="face">看表情</button></div>
                <div class="row"><button type="button" data-pet-emotion="neutral">自然</button><button type="button" data-pet-emotion="happy">开心</button><button type="button" data-pet-emotion="sad">难过</button><button type="button" data-pet-emotion="angry">生气</button><button type="button" data-pet-emotion="surprised">惊讶</button><button type="button" data-pet-emotion="relaxed">放松</button></div>
                <div class="row"><button type="button" data-pet-state="idle">待机</button><button type="button" data-pet-state="listening">聆听</button><button type="button" data-pet-state="thinking">思考</button><button type="button" data-pet-state="speaking">嘴型演示</button><button type="button" data-pet-state="sleeping">睡眠</button><button type="button" data-pet-interaction="head">摸头</button><button type="button" data-pet-interaction="hand">挥手</button></div>
              </div>
            </div>
            <label class="check">
              <input type="checkbox" name="showAsrSub" /> 显示我的语音字幕(监听时上屏「🎤 我说的字」,默认关)
            </label>
            <label class="check">
              <input type="checkbox" name="startMinimized" /> 启动时只显示悬浮球(不自动展开面板)
            </label>
            <p class="hint" style="margin-top:6px">字幕默认只显示对方的回答与指令结果,不显示自己说话的转写。</p>
          </div><!-- /tab:ui -->

          <div class="row">
            <button type="button" class="primary" id="settings-save">保存</button>
            <button type="button" id="settings-close">关闭</button>
            <button type="button" class="danger" id="app-quit">退出程序</button>
          </div>
          <p class="hint"></p>
        </div>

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

  // ---------- 语音引擎状态 / 重试 ----------
  async _refreshEngineStatus() {
    const el = this.el.querySelector('#engine-status');
    if (!el) return;
    try {
      const { resolvedMode } = await window.companion.getConfig();
      if (resolvedMode === 'cloud') {
        // 云端模式:显示 Realtime 连接状态与模型,重试走 rtConnect
        const st = await window.companion.rtState().catch(() => ({}));
        el.innerHTML = `云端实时语音 <b>${st?.connected ? '已连接' : '未连接'}</b>${st?.model ? ` · ${this.escape(st.model)}` : ''}`;
        return;
      }
      const s = await window.companion.pipelineStatus();
      const map = {
        ready: '就绪',
        starting: '正在启动…',
        error: '未就绪(可重试)',
        stopped: '已停止',
        idle: '未启动',
      };
      const reason = s?.locate?.ok === false ? `;未找到后端(${s.locate.reason})` : '';
      el.innerHTML = `状态 <b>${this.escape(map[s?.status] || s?.status || '未知')}</b>${this.escape(reason)}`;
    } catch (err) {
      el.textContent = `状态读取失败:${err.message}`;
    }
  }

  async retryBackend() {
    try {
      const { resolvedMode } = await window.companion.getConfig();
      if (resolvedMode === 'cloud') {
        this.toast({ kind: 'warn', text: '正在重连云端语音…' });
        const r = await window.companion.rtConnect();
        this.toast({ kind: r?.ok ? 'ok' : 'error', text: r?.ok ? '云端语音已连接' : r?.error || '云端连接失败' });
      } else {
        this.toast({ kind: 'warn', text: '正在重试连接语音引擎…' });
        const r = await window.companion.pipelineRestart();
        this.toast({ kind: r?.ok ? 'ok' : 'error', text: r?.ok ? '语音引擎已重新拉起' : '重试未成功,请检查后端目录是否存在' });
      }
    } catch (err) {
      this.toast({ kind: 'error', text: `重试失败:${err.message}` });
    }
    this._refreshEngineStatus();
  }

  // ---------- 本机应用列表(查看 / 刷新) ----------
  async _refreshAppsStats() {
    const el = this.el.querySelector('#apps-stats');
    if (!el) return;
    try {
      const apps = await window.companion.appsList();
      el.innerHTML = `已收录 <b>${apps.length}</b> 个开始菜单/UWP 应用`;
    } catch (err) {
      el.textContent = `读取失败:${err.message}`;
    }
  }

  /** 查看/收起应用列表;forceOpen=true 用于刷新后保持展开并重载内容 */
  async toggleAppList(forceOpen) {
    const box = this.el.querySelector('#apps-history');
    if (!box) return;
    const willOpen = forceOpen === true ? true : box.classList.contains('hidden');
    if (!willOpen) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.textContent = '读取中…';
    try {
      const apps = await window.companion.appsList();
      box.innerHTML = apps.length
        ? apps.map((a) => `<div class="mem-line">${this.escape(a.name)}</div>`).join('')
        : '(没有枚举到应用)';
      box.scrollTop = 0;
    } catch (err) {
      box.textContent = `读取失败:${err.message}`;
    }
  }

  // ---------- 记忆(查看 / 清空) ----------
  async _refreshMemStats() {    const el = this.el.querySelector('#mem-stats');
    if (!el) return;
    try {
      const m = await window.companion.memGet({});
      const t = m?.totals || {};
      const p = m?.policy || {};
      el.innerHTML = [
        `长期记忆 <b>${t.facts ?? 0}</b> 条(本轮最多注入 ${p.injectFactsMax ?? 20} 条)`,
        `过往会话 <b>${t.episodes ?? 0}</b> 段(本轮最多注入 ${p.injectEpisodesMax ?? 5} 段,每段 ≤80 字)`,
        `对话历史 <b>${t.history ?? 0}</b> 条(本轮注入 ${p.injectHistoryMax ?? 8} 条 / ${p.sessionIdleMinutes ?? 120} 分钟会话窗口)`,
        `提醒 <b>${t.reminders ?? 0}</b> 条`,
      ].join('<br/>');
    } catch (err) {
      el.textContent = `记忆读取失败:${err.message}`;
    }
  }

  /** 「过往」分组:会话归档出来的情景记忆,每条可单独删除(错误摘要的可纠正性是验收红线) */
  async _refreshEpisodes() {
    const box = this.el.querySelector('#mem-episodes');
    if (!box) return;
    box.classList.remove('hidden');
    box.textContent = '读取中…';
    let list;
    try {
      const m = await window.companion.memGet({ episodesLimit: 50 });
      list = m?.episodes || [];
    } catch (err) {
      box.textContent = `读取失败:${err.message}`;
      return;
    }
    if (!list.length) {
      box.textContent = '过往:(还没有,聊一段再隔一会儿就会自动记下来)';
      return;
    }
    // 事件委托:列表会随删除重建,逐个挂 onclick 容易漏;删除按钮用 no-drag 避免被拖动手柄吃掉
    box.innerHTML = `<div class="mem-line" style="opacity:.7">过往(最近 ${list.length} 段):</div>${list
      .map(
        (e) =>
          `<div class="mem-line ep">${this.escape(this._episodeWhen(e))} ${this.escape(
            String(e.summary || '').slice(0, 120),
          )}<button type="button" class="ep-del no-drag" data-ep-id="${this.escape(String(e.id || ''))}" title="删除这条过往">✕</button></div>`,
      )
      .join('')}`;
    for (const btn of box.querySelectorAll('.ep-del')) {
      btn.onclick = async () => {
        try {
          await window.companion.removeEpisode(btn.dataset.epId);
          this.toast({ kind: 'ok', text: '已删除这条过往。' });
          await this._refreshEpisodes();
          await this._refreshMemStats();
        } catch (err) {
          this.toast({ kind: 'error', text: `删除失败:${err.message}` });
        }
      };
    }
  }

  /** episode 的相对日期:与注入给模型的「你记得的过往」措辞保持一致 */
  _episodeWhen(ep) {
    const ts = Number(ep?.startTs) || 0;
    if (!ts) return '未知';
    const days = Math.max(0, Math.round((Date.now() - ts) / 86400000));
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 30) return `${days}天前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  async viewMemory() {
    try {
      const m = await window.companion.memGet({ historyLimit: 6 });
      const facts = m?.facts || [];
      const t = m?.totals || {};
      // 必须纯文本:ui:subtitle-flash 处理器对内容整体 escape,夹 HTML 标签只会原样露出源码
      const lines = facts.length
        ? facts.slice(-12).map((f) => `• ${f.text}`).join('  ')
        : '(还没有记住任何事,试试说「记一下…」)';
      const hist = (m?.history || [])
        .slice(-4)
        .map((h) => `${h.role === 'user' ? '我' : '小硕'}:${h.content}`)
        .join('  ');
      const epText = t.episodes ? ` · 过往 ${t.episodes} 段` : '';
      bus.emit(
        'ui:subtitle-flash',
        `我记得的(共 ${t.facts ?? facts.length} 条${epText}) ${lines}${hist ? ` · 最近几轮:${hist}` : ''}`,
      );
      await this._refreshMemStats();
    } catch (err) {
      this.toast({ kind: 'error', text: `读取记忆失败:${err.message}` });
    }
  }

  /** 对话历史:记忆页内嵌滚动列表(最近 60 条),再点一次收起 */
  async toggleHistory() {
    const box = this.el.querySelector('#mem-history');
    if (!box) return;
    if (!box.classList.contains('hidden')) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.textContent = '读取中…';
    try {
      const m = await window.companion.memGet({ historyLimit: 60 });
      const hist = m?.history || [];
      box.innerHTML = hist.length
        ? hist
            .map(
              (h) =>
                `<div class="mem-line ${h.role === 'user' ? 'me' : 'ai'}">${h.role === 'user' ? '我' : '伴侣'}:${this.escape(
                  String(h.content || '').slice(0, 200),
                )}</div>`,
            )
            .join('')
        : '(还没有对话记录)';
      box.scrollTop = box.scrollHeight;
    } catch (err) {
      box.textContent = `读取失败:${err.message}`;
    }
  }

  _disarmMemClear() {
    clearTimeout(this._memClearTimer);
    this._memClearArmed = false;
    const btn = this.el.querySelector('#mem-clear-all');
    if (btn) {
      btn.textContent = '清空全部记忆';
      btn.classList.remove('arming');
    }
  }

  async clearAllMemory() {
    // 两段式确认(替代 window.confirm:无边框透明窗里系统确认框样式突兀):
    // 第一次点变红提示「再点一次确认」,5 秒内再点才真清,超时自动解除。
    if (!this._memClearArmed) {
      this._memClearArmed = true;
      const btn = this.el.querySelector('#mem-clear-all');
      if (btn) {
        btn.textContent = '再点一次确认清空';
        btn.classList.add('arming');
      }
      clearTimeout(this._memClearTimer);
      this._memClearTimer = setTimeout(() => this._disarmMemClear(), 5000);
      return;
    }
    this._disarmMemClear();
    try {
      await window.companion.clearAllMemory();
      this.toast({ kind: 'ok', text: '已清空全部记忆。' });
      await this._refreshMemStats();
    } catch (err) {
      this.toast({ kind: 'error', text: `清空失败:${err.message}` });
    }
  }

  // ---------- 设置 ----------
  /** 按模型填充"已验证音色"下拉;当前音色不在表内(如音色复刻 ID)时落到自定义项 */
  _fillVoiceOptions(model, currentVoice) {
    const sel = this.el.querySelector('[name=rtVoiceSel]');
    if (!sel) return;
    const voices = voicesForModel(model);
    const isCustom = !!currentVoice && !voices.includes(currentVoice);
    sel.innerHTML =
      voices.map((v) => `<option value="${this.escape(v)}">${this.escape(voiceLabel(v))}(${this.escape(v)})</option>`).join('') +
      '<option value="__custom__">自定义(音色复刻 ID)…</option>';
    sel.value = isCustom ? '__custom__' : currentVoice && voices.includes(currentVoice) ? currentVoice : voices[0];
    const row = this.el.querySelector('#rtVoiceCustomRow');
    if (row) row.classList.toggle('hidden', sel.value !== '__custom__');
  }

  async openSettings() {
    const { config, paths, secretState, resolvedMode } = await window.companion.getConfig();
    const f = this.el.querySelector('#settings');
    const st = secretState || {};
    const set = (n, v) => {
      f.querySelector(`[name=${n}]`).value = v ?? '';
    };
    set('mode', config.mode || 'auto');

    // —— 文字大脑主模型:回显"生效值"(glm 留空时实际复用 bigmodel 那套) ——
    const llm = config.localPipeline?.llm || {};
    const provider = llm.provider || 'glm';
    set('llmProvider', provider);
    set(
      'llmBaseUrl',
      llm.baseUrl || (provider === 'glm' ? config.bigmodel?.apiBase || '' : provider === 'deepseek' ? 'https://api.deepseek.com' : '')
    );
    set('llmModel', llm.model || (provider === 'glm' ? config.bigmodel?.chatModel || '' : provider === 'deepseek' ? 'deepseek-flash' : ''));
    set('llmApiKey', '');
    {
      // glm 且未单独配 Key 时,实际用的是 bigmodel 那把 Key
      const usesBigmodelKey = provider === 'glm' && !llm.apiKey;
      const keySet = usesBigmodelKey ? !!st['bigmodel.apiKey'] : !!st['localPipeline.llm.apiKey'];
      f.querySelector('[name=llmApiKey]').placeholder = keySet ? '已保存(留空保持不变)' : '输入你的 API Key';
    }

    // —— 备用端点 ——
    const fb = llm.fallback || {};
    const fbProvider = fb.provider || 'glm';
    set('fbProvider', fbProvider);
    set(
      'fbBaseUrl',
      fb.baseUrl || (fbProvider === 'glm' ? config.bigmodel?.apiBase || '' : fbProvider === 'deepseek' ? 'https://api.deepseek.com' : '')
    );
    set('fbModel', fb.model || (fbProvider === 'glm' ? 'glm-4-flash-250414' : ''));
    set('fbApiKey', '');
    {
      const fbUsesBm = fbProvider === 'glm' && !fb.apiKey;
      const fbKeySet = fbUsesBm ? !!st['bigmodel.apiKey'] : !!st['localPipeline.llm.fallback.apiKey'];
      f.querySelector('[name=fbApiKey]').placeholder = fbKeySet ? '已保存(留空保持不变)' : '输入备用端点 Key(可留空)';
    }

    // —— 云端实时语音(阶跃 StepFun):Key 不回显,只提示是否已保存 ——
    const rt = config.realtime || {};
    const rtModel = rt.model || 'stepaudio-3-realtime-preview';
    set('rtModel', rtModel);
    this._fillVoiceOptions(rtModel, rt.voice || 'qingchunshaonv');
    set('rtVoice', !voicesForModel(rtModel).includes(rt.voice || '') ? rt.voice || '' : '');
    set('rtApiKey', '');
    f.querySelector('[name=rtApiKey]').placeholder = st['realtime.apiKey']
      ? '已保存(留空保持不变)'
      : '输入你的阶跃 API Key(platform.stepfun.com 申请)';

    set('wakeWord', config.voice?.wakeWord);
    {
      const awakeSec = Number(config.voice?.awakeSeconds);
      const aw = Number.isFinite(awakeSec) ? awakeSec : 300;
      set('awakeSeconds', aw);
      // 单句回睡:默认关(未显式开启即为关)。它是"防旁人插话"的可选手段。
      const oneShotEl = f.querySelector('[name=oneShot]');
      if (oneShotEl) oneShotEl.checked = config.voice?.oneShot === true;
      // 内联勾选设置(此时下方 setChecked 尚未定义,避免 TDZ)
      const secEl = f.querySelector('[name=awakeSeconds]');
      const chkEl = f.querySelector('[name=alwaysAwake]');
      if (chkEl) chkEl.checked = aw === 0;
      // 常醒勾选 <-> 秒数 0 联动(表单只建一次,监听也只挂一次,防每次打开设置重复叠加)
      if (!this._wakeLinkWired) {
        this._wakeLinkWired = true;
        chkEl?.addEventListener('change', () => {
          if (chkEl.checked) secEl.value = 0;
          else if (Number(secEl.value) === 0) secEl.value = 300;
        });
        secEl?.addEventListener('input', () => {
          chkEl.checked = Number(secEl.value) === 0;
        });
      }
    }
    set('silenceMs', config.voice?.silenceMs ?? 600);
    set('weatherCity', config.weather?.city);
    set('companionName', config.persona?.name);
    // —— 合成 / 音色 / RVC / 麦克风(新增的完整语音区) ——
    const ttsCfg = config.localPipeline?.tts || {};
    const rvc = ttsCfg.rvc || {};
    const setRange = (n, v) => {
      const el = f.querySelector(`[name=${n}]`);
      if (el) {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    const setChecked = (n, v) => {
      const el = f.querySelector(`[name=${n}]`);
      if (el) el.checked = !!v;
    };

    set('ttsEngine', ttsCfg.engine || 'auto');
    set('vitsModel', ttsCfg.vitsModel || ttsCfg.model || 'vits-zh-hf-fanchen-C');
    set('ttsVoice', ttsCfg.voice ?? 0);
    setRange('ttsSpeed', ttsCfg.speed ?? 1);
    set('refAudio', ttsCfg.refAudio || '');

    setChecked('rvcEnabled', rvc.enabled === true);
    set('rvcModel', rvc.model || 'haoshengyin');
    set('rvcDevice', rvc.device || 'cpu:0');
    setRange('rvcF0', rvc.f0upKey ?? 0);
    setRange('rvcIndex', rvc.indexRate ?? 0.5);
    setRange('rvcProtect', rvc.protect ?? 0.33);

    const ap = config.voice?.audioProc || {};
    // 缺省视为全开(与采集器默认一致)
    setChecked('micEcho', ap.echoCancellation !== false);
    setChecked('micNoise', ap.noiseSuppression !== false);
    setChecked('micAgc', ap.autoGainControl !== false);
    setRange('vadThreshold', config.voice?.vadThreshold ?? 0.5);
    // —— 界面页:字幕开关 / 启动形态 / 桌宠 ——
    setChecked('showAsrSub', config.ui?.showAsrSubtitle === true);
    setChecked('startMinimized', config.ui?.startMinimized === true);
    setChecked('petMode', config.ui?.petMode === true);
    set('petSkinsDir', config.ui?.petSkinsDir || '');
    setRange('petScale', Number(config.ui?.petScale) || 1);
    set('petFps', config.ui?.petFps || 30);
    set('petPixelRatio', config.ui?.petPixelRatio || 1.5);
    setChecked('petGaze', config.ui?.petGaze !== false);
    this._fillPetSkins(config).catch(() => {});
    const hint = f.querySelector('.hint');
    if (hint) {
      const modeText =
        resolvedMode === 'demo'
          ? '当前:演示模式(还没配可用的语音端点,填好文字大脑或阶跃 Key 即可解锁)'
          : resolvedMode === 'cloud'
            ? '当前:云端实时语音模式(阶跃星辰,语音到语音直连)'
            : '当前:本地语音管线模式';
      hint.textContent = `${modeText}。配置文件:${paths?.configStore || '(未生成,保存后创建)'}。语速/RVC 微调/麦克风降噪保存即生效;换服务商、引擎、RVC 模型或开关需重启。`;
    }
    this._refreshMemStats();
    this._refreshEngineStatus();
    this._refreshAppsStats();
    // 设置页停留期间每 5s 自动刷新引擎/连接状态(收起即停,不常驻)
    clearInterval(this._engineTimer);
    this._engineTimer = setInterval(() => this._refreshEngineStatus(), 5000);
    this.toggleSettings(true);
  }

  toggleSettings(show) {
    this.el.querySelector('#settings').classList.toggle('hidden', !show);
    if (!show) this._stopPreview();
    if (!show && this._engineTimer) {
      clearInterval(this._engineTimer);
      this._engineTimer = null;
    }
  }

  // ---------- 设置页页签 ----------
  _showSettingsTab(name) {
    if (name !== 'ui') this._stopPreview();
    for (const b of this.el.querySelectorAll('#settings-tabs [data-tab]')) {
      b.classList.toggle('active', b.dataset.tab === name);
    }
    for (const p of this.el.querySelectorAll('#settings .tab-page')) {
      p.classList.toggle('active', p.dataset.page === name);
    }
    // 切到记忆页才拉列表:过往可能上百段,没必要在开面板时就搬一遍
    if (name === 'memory') this._refreshEpisodes();
  }

  /** 皮肤下拉:列出可用皮肤(动作/表情数做后缀);保存时取下拉值 */
  async _fillPetSkins(config) {
    const sel = this.el.querySelector('[name=petSkinSel]');
    if (!sel) return;
    const skins = await window.companion.petSkinsList().catch(() => []);
    const usable = skins.filter((s) => !s.missing.length);
    sel.innerHTML =
      usable.map((s) => `<option value="${this.escape(s.id)}">${s.format === 'vrm' ? '3D' : 'Live2D'} · ${this.escape(s.dir)}(${s.expressions}表情)</option>`).join('') ||
      '<option value="">(没有可用皮肤,先导入)</option>';
    sel.value = usable.some((s) => s.id === config?.ui?.petSkin) ? config.ui.petSkin : usable[0]?.id || '';
  }

  // ---------- 桌宠形态 ----------
  /** 按 config.ui 应用桌宠配置(启动与设置保存后都走这里);失败回落悬浮球 */
  async applyUiConfig(config) {
    this.petSkinPref = String(config?.ui?.petSkin || '');
    this.petScale = Number(config?.ui?.petScale) || 1;
    this.petScale = Math.min(1.6, Math.max(0.6, this.petScale));
    this.petQuality = { fps: [15, 30, 60].includes(Number(config?.ui?.petFps)) ? Number(config.ui.petFps) : 30,
      pixelRatio: Math.min(2, Math.max(1, Number(config?.ui?.petPixelRatio) || 1.5)), gaze: config?.ui?.petGaze !== false };
    if (config?.ui?.petMode === true) await this._enablePet();
    else this._disablePet();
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

  async saveSettings() {
    const f = this.el.querySelector('#settings');
    const get = (n) => f.querySelector(`[name=${n}]`).value.trim();
    const { secretState = {} } = await window.companion.getConfig();
    const patch = { mode: get('mode') };

    // —— 文字大脑主模型(服务商 / 地址 / Key / 模型,随时可改) ——
    const provider = get('llmProvider');
    const base = get('llmBaseUrl');
    const model = get('llmModel');
    const mainKey = get('llmApiKey');
    const mainKeyAlready = !!secretState['localPipeline.llm.apiKey'] || !!secretState['bigmodel.apiKey'];

    if (provider === 'openai' && (!base || !model || (!mainKey && !mainKeyAlready))) {
      this.toast({ kind: 'error', text: '自定义端点需把「接口地址、API Key、模型名称」都填上。' });
      return;
    }
    if ((provider === 'deepseek') && !mainKey && !secretState['localPipeline.llm.apiKey']) {
      this.toast({ kind: 'error', text: 'DeepSeek 需要单独填一把它自己的 API Key。' });
      return;
    }

    const llmPatch = { provider, baseUrl: base, model };
    if (mainKey) {
      if (provider === 'glm') {
        // 智谱:Key 写入共享的 bigmodel,聊天与「看屏幕」共用一把;地址/模型仍以 llm 覆盖优先
        patch.bigmodel = { ...(patch.bigmodel || {}), apiKey: mainKey };
      } else {
        llmPatch.apiKey = mainKey;
      }
    }

    // —— 备用端点(可选项:填了才写入,留空保持现有的免费 glm 备胎) ——
    const fbProvider = get('fbProvider');
    const fbBase = get('fbBaseUrl');
    const fbModel = get('fbModel');
    const fbKey = get('fbApiKey');
    if (fbBase || fbModel || fbKey) {
      const fb = { provider: fbProvider, baseUrl: fbBase, model: fbModel };
      if (fbKey) fb.apiKey = fbKey;
      llmPatch.fallback = fb;
    }

    patch.localPipeline = { ...(patch.localPipeline || {}), llm: llmPatch };

    // —— 云端实时语音(阶跃):模型/音色随时可改;Key 留空保持已保存值 ——
    const rtKey = get('rtApiKey');
    const rtModel = get('rtModel');
    const rtVoiceSelEl = f.querySelector('[name=rtVoiceSel]');
    const rtVoice = rtVoiceSelEl?.value === '__custom__' ? get('rtVoice').trim() : rtVoiceSelEl?.value || '';
    if (rtKey || rtModel || rtVoice) {
      patch.realtime = {
        ...(patch.realtime || {}),
        ...(rtKey ? { apiKey: rtKey } : {}),
        ...(rtModel ? { model: rtModel } : {}),
        ...(rtVoice ? { voice: rtVoice } : {}),
      };
    }
    if (get('mode') === 'cloud' && !rtKey && !secretState['realtime.apiKey']) {
      this.toast({ kind: 'warn', text: '云端模式还没配阶跃 API Key,保存后会回落到本地/演示模式。' });
    }

    if (get('wakeWord')) patch.voice = { ...(patch.voice || {}), wakeWord: get('wakeWord') };
    // 持续聆听秒数(0=常醒)。勾选常醒以秒数框最终值为准,二者已联动。
    const awakeSec = Number(get('awakeSeconds'));
    if (Number.isFinite(awakeSec) && awakeSec >= 0 && awakeSec <= 86400) {
      patch.voice = { ...(patch.voice || {}), awakeSeconds: Math.floor(awakeSec) };
    }
    // 单句模式:唤醒后只处理一句话就回睡,把"开放聆听窗口"压到最小
    const oneShotEl = f.querySelector('[name=oneShot]');
    if (oneShotEl) patch.voice = { ...(patch.voice || {}), oneShot: oneShotEl.checked === true };
    const sil = Number(get('silenceMs'));
    if (Number.isFinite(sil) && sil >= 200 && sil <= 3000) {
      patch.voice = { ...(patch.voice || {}), silenceMs: sil };
    }
    // —— 合成 / 音色 / RVC 完整写入 ——
    const checked = (n) => f.querySelector(`[name=${n}]`).checked === true;
    const rvcModel = get('rvcModel');
    patch.localPipeline.tts = {
      engine: get('ttsEngine') || 'auto',
      model: get('vitsModel') || 'vits-zh-hf-fanchen-C',
      voice: Number(get('ttsVoice')) || 0,
      speed: Number(get('ttsSpeed')) || 1,
      refAudio: get('refAudio') || '',
      rvc: {
        enabled: checked('rvcEnabled'),
        ...(rvcModel ? { model: rvcModel } : {}),
        device: get('rvcDevice') || 'cpu:0',
        f0upKey: Number(get('rvcF0')) || 0,
        indexRate: Number(get('rvcIndex')),
        protect: Number(get('rvcProtect')),
      },
    };

    // —— 麦克风抗噪开关 + VAD 阈值(写入 voice) ——
    patch.voice = {
      ...(patch.voice || {}),
      vadThreshold: Number(get('vadThreshold')) || 0.5,
      audioProc: {
        echoCancellation: checked('micEcho'),
        noiseSuppression: checked('micNoise'),
        autoGainControl: checked('micAgc'),
      },
    };

    // —— 界面(字幕开关 / 启动形态 / 桌宠) ——
    patch.ui = {
      showAsrSubtitle: checked('showAsrSub'),
      startMinimized: checked('startMinimized'),
      petMode: checked('petMode'),
      petSkin: f.querySelector('[name=petSkinSel]')?.value || '',
      petSkinsDir: get('petSkinsDir'),
      petScale: Number(get('petScale')) || 1,
      petFps: Number(get('petFps')) || 30,
      petPixelRatio: Number(get('petPixelRatio')) || 1.5,
      petGaze: checked('petGaze'),
    };

    patch.weather = { city: get('weatherCity') };
    if (get('companionName')) patch.persona = { name: get('companionName') };

    const result = await window.companion.saveConfig(patch);
    if (result?.ok) {
      // 热生效:把新配置交给会话(由 main.js 注入的回调,可能是异步的模式切换),尽量不打断当前使用
      const needRestart = this._onSavedConfig ? await this._onSavedConfig(result.config) : false;
      // 常醒模式 = "周围任何人都能指挥这台电脑",保存时必须明确警示(默认是关的)
      const alwaysAwakeOn = Number(get('awakeSeconds')) === 0;
      this.toast({
        kind: alwaysAwakeOn ? 'warn' : 'ok',
        text: alwaysAwakeOn
          ? '已保存。注意:常醒模式下周围任何人说话都会被当成指令执行,建议同时勾选"说完一句就回睡"。'
          : (needRestart
            ? '已保存。部分变更(换引擎/RVC 开关或模型)需重启应用后完全生效。'
            : '已保存并即时生效。'),
      });
      this.toggleSettings(false);
    } else {
      this.toast({ kind: 'error', text: `保存失败:${result?.error || '未知错误'}` });
    }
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
    });
    this._tickLevel();
  }

  /** rAF 循环:把音量平滑衰减后写入 CSS 变量,驱动球体律动 */
  _tickLevel() {
    const loop = () => {
      if (!this.panelOpen) {
        this._level *= 0.86;
        if (this._level < 0.01) this._level = 0;
        this.orbEl.style.setProperty('--lv', this._level.toFixed(3));
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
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
