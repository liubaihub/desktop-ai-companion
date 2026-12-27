/**
 * 设置页:表单 HTML 与打开/保存/记忆列表。从 orb.js 原样搬出。
 */
import { voicesForModel, voiceLabel } from '../voice/realtime-voices.js';

export const SETTINGS_HTML = `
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
              <div id="gpu-status" class="memory-stats">显示模式读取中…</div>
              <div class="row">
                <button type="button" id="gpu-restore">恢复硬件加速</button>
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
              <div id="mem-reminders" class="mem-history hidden"></div>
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
          <p class="hint" id="settings-status"></p>
        </div>
`;

export const settingsMethods = {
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
  },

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
    this._refreshGpuStatus();
  },

  async _refreshGpuStatus() {
    const el = this.el.querySelector('#gpu-status');
    if (!el) return;
    try {
      const st = await window.companion.gpuStatus();
      const label = st?.level === 'sandbox'
        ? '软件渲染，并已关闭沙箱'
        : st?.safeMode
          ? '软件渲染'
          : '硬件加速';
      el.textContent = `显示模式：${label}`;
    } catch (err) {
      el.textContent = `显示模式读取失败:${err.message}`;
    }
  },

  async restoreGpu() {
    this.toast({ kind: 'warn', text: '正在恢复硬件加速并重新启动…' });
    try {
      await window.companion.gpuRestore();
    } catch (err) {
      this.toast({ kind: 'error', text: `恢复失败:${err.message}` });
    }
  },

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
  },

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
  },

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
  },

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
  },

  /** 记忆页列出还没到的提醒,每条可单独删除 */
  async _refreshReminders() {
    const box = this.el.querySelector('#mem-reminders');
    if (!box) return;
    box.classList.remove('hidden');
    box.textContent = '读取中…';
    let list;
    try {
      const m = await window.companion.memGet({});
      list = m?.reminders || [];
    } catch (err) {
      box.textContent = `读取失败:${err.message}`;
      return;
    }
    if (!list.length) {
      box.textContent = '提醒:(现在没有)';
      return;
    }
    box.innerHTML = `<div class="mem-line" style="opacity:.7">提醒(${list.length} 条):</div>${list
      .map(
        (r) =>
          `<div class="mem-line ep">${this.escape(r.whenSpoken || '')} ${this.escape(
            String(r.note || '').slice(0, 80),
          )}<button type="button" class="ep-del no-drag" data-rm-id="${this.escape(String(r.id || ''))}" title="删除这条提醒">✕</button></div>`,
      )
      .join('')}`;
    for (const btn of box.querySelectorAll('[data-rm-id]')) {
      btn.onclick = async () => {
        try {
          await window.companion.removeReminder(btn.dataset.rmId);
          this.toast({ kind: 'ok', text: '已删除这条提醒。' });
          await this._refreshReminders();
          await this._refreshMemStats();
        } catch (err) {
          this.toast({ kind: 'error', text: `删除失败:${err.message}` });
        }
      };
    }
  },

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
  },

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
  },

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
  },

  _disarmMemClear() {
    clearTimeout(this._memClearTimer);
    this._memClearArmed = false;
    const btn = this.el.querySelector('#mem-clear-all');
    if (btn) {
      btn.textContent = '清空全部记忆';
      btn.classList.remove('arming');
    }
  },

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
  },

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
  },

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
    const hint = f.querySelector('#settings-status');
    if (hint) {
      const modeText =
        resolvedMode === 'demo'
          ? '当前:演示模式(还没配可用的语音端点,填好文字大脑即可解锁;只填了阶跃 Key 时请把运行模式改成云端)'
          : resolvedMode === 'cloud'
            ? '当前:云端实时语音模式(阶跃星辰,语音到语音直连)'
            : '当前:本地语音管线模式';
      hint.textContent = `${modeText}。配置文件:${paths?.configStore || '(未生成,保存后创建)'}。语速/RVC 微调/麦克风降噪保存即生效;换服务商、引擎、RVC 模型或开关需重启。`;
    }
    this._refreshMemStats();
    this._refreshEngineStatus();
    this._refreshGpuStatus();
    this._refreshAppsStats();
    // 设置页停留期间每 5s 自动刷新引擎/连接状态(收起即停,不常驻)
    clearInterval(this._engineTimer);
    this._engineTimer = setInterval(() => this._refreshEngineStatus(), 5000);
    this.toggleSettings(true);
  },

  toggleSettings(show) {
    this.el.querySelector('#settings').classList.toggle('hidden', !show);
    if (!show) this._stopPreview();
    if (!show && this._engineTimer) {
      clearInterval(this._engineTimer);
      this._engineTimer = null;
    }
  },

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
    if (name === 'memory') {
      this._refreshEpisodes();
      this._refreshReminders();
    }
  },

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
  },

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
      ...(f.querySelector('[name=petSkinSel]')?.value ? { petSkin: f.querySelector('[name=petSkinSel]').value } : {}),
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
  },
};
