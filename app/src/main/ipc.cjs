'use strict';
/**
 * 主进程 IPC。从 main.cjs 原样搬出,窗口句柄和可变状态在调用时读取。
 */
const fs = require('node:fs');
const { app, ipcMain, dialog, shell, screen } = require('electron');
const { isTrustedSender } = require('./security.cjs');
const windows = require('./windows.cjs');
const {
  sendToRenderer,
  clampToBounds,
  positionSubtitle,
  minimizeToTray,
} = windows;
const {
  activeChats,
  nextChatId,
  resolveProviderChain,
  resolveOpenViaLLM,
  buildChatMessages,
  abortChat,
  llmToolToIntent,
} = require('./chat-orchestrator.cjs');

let ctx = {};
function initIpc(next) { ctx = next; }

// ---------- IPC ----------
function wireIpc() {
  const {
    maskSecrets, secretState, configStorePath, resolveMode, deepMerge, sanitizePatch,
    defaults, saveConfig, pickInjectableHistory, memStore, appendHistory,
    capturePrimaryScreen, buildVisionProvider, visionAsk, resolveIntentLLM,
    runTaskDeduped, intentCategory, sysctl, petSkins, petSkinRoots, importVrmFile,
    backendCtx, startBackend, realtimeClient, buildInstructions, realtimeToolDefs,
    saveMemNow, gpuSafeMode, gpuSafeLevel, SAFE_FLAG_FILE, RUN_SENTINEL_FILE,
    localIntentCats, SUPPRESS_TTL_MS,
  } = ctx;
  const handle = ipcMain.handle.bind(ipcMain);
  const on = ipcMain.on.bind(ipcMain);
  ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
    if (!isTrustedSender(event, [windows.getWin(), windows.getSubWin()])) throw new Error('拒绝来自未知页面的调用');
    return listener(event, ...args);
  });
  ipcMain.on = (channel, listener) => on(channel, (event, ...args) => {
    if (!isTrustedSender(event, [windows.getWin(), windows.getSubWin()])) return;
    return listener(event, ...args);
  });
  // 密钥不跨 IPC 边界:渲染层只拿得到脱敏配置 + 各密钥"是否已配置"的布尔态
  ipcMain.handle('cfg:get', () => {
    const outConfig = maskSecrets(ctx.getConfig());
    // 注入管线鉴权令牌(只进返回给渲染层的克隆,不写真实 ctx.getConfig()、不落盘、不进设置表单):
    // 渲染层 LocalPipelineSession 连接时作为 ?token= 携带,对端 Python 据此放行。
    if (ctx.getPipelineAuth().authEnabled && ctx.getPipelineAuth().token) {
      outConfig.localPipeline = outConfig.localPipeline || {};
      outConfig.localPipeline.wsToken = ctx.getPipelineAuth().token;
    }
    return {
      config: outConfig,
      secretState: secretState(ctx.getConfig()),
      paths: { userData: app.getPath('userData'), configStore: configStorePath() },
      resolvedMode: resolveMode(),
    };
  });

  ipcMain.handle('cfg:save', (_e, patch) => {
    ctx.setConfig(deepMerge(ctx.getConfig(), sanitizePatch(patch, defaults)));
    const result = saveConfig(ctx.getConfig());
    // 保存成功后回传完整新配置(含注入的 wsToken,不落盘),供渲染层"保存即热生效",
    // 不必强制重启应用。复用 cfg:get 同一套脱敏/令牌注入口径。
    if (result?.ok) {
      const outConfig = maskSecrets(ctx.getConfig());
      if (ctx.getPipelineAuth().authEnabled && ctx.getPipelineAuth().token) {
        outConfig.localPipeline = outConfig.localPipeline || {};
        outConfig.localPipeline.wsToken = ctx.getPipelineAuth().token;
      }
      result.config = outConfig;
    }
    return result;
  });

  /** 记忆读取。limit 限制回传条数(首屏只要概览时别把 200 条全搬到渲染层) */
  ipcMain.handle('mem:get', (_e, { historyLimit, factsLimit, episodesLimit } = {}) => {
    const facts = Array.isArray(ctx.getMemData().facts) ? ctx.getMemData().facts : [];
    const history = Array.isArray(ctx.getMemData().history) ? ctx.getMemData().history : [];
    const episodes = Array.isArray(ctx.getMemData().episodes) ? ctx.getMemData().episodes : [];
    const hl = Math.max(0, Number(historyLimit) || 0);
    const fl = Math.max(0, Number(factsLimit) || 0);
    const el = Math.max(0, Number(episodesLimit) || 0);
    return {
      facts: fl ? facts.slice(-fl) : facts,
      history: hl ? history.slice(-hl) : history,
      // 过往:面板按时间倒序展示(最近的在前),注入时另按「关键词+时间」重新打分
      episodes: (el ? episodes.slice(-el) : episodes).slice().reverse(),
      // memory Policy 实际生效值:注入条数 != 磁盘条数,面板要显示对用户有意义的那一组
      policy: {
        maxHistory: Number(ctx.getConfig().memory?.maxHistory) || 200,
        injectHistoryMax: Number(ctx.getConfig().memory?.injectHistoryMax) || 8,
        injectFactsMax: Number(ctx.getConfig().memory?.injectFactsMax) || 20,
        injectEpisodesMax: Number(ctx.getConfig().memory?.injectEpisodesMax) || 5,
        sessionIdleMinutes: Number(ctx.getConfig().memory?.sessionIdleMinutes) || 120,
      },
      totals: {
        facts: facts.length,
        history: history.length,
        episodes: episodes.length,
        reminders: Array.isArray(ctx.getMemData().reminders) ? ctx.getMemData().reminders.length : 0,
      },
      reminders: ctx.getScheduler()?.list?.() || [],
      injected: buildInjectablePreview(),
    };
  });

  /** 当前这一轮真正会送进模型的东西(用于面板「我到底记住了什么」自查) */
  function buildInjectablePreview() {
    const hist = pickInjectableHistory(ctx.getMemData().history, {
      injectMax: Number(ctx.getConfig().memory?.injectHistoryMax) || 8,
      sessionIdleMs: (Number(ctx.getConfig().memory?.sessionIdleMinutes) || 120) * 60 * 1000,
    });
    return { history: hist, factsCount: Array.isArray(ctx.getMemData().facts) ? ctx.getMemData().facts.length : 0 };
  }

  ipcMain.handle('mem:add-fact', (_e, text) => addFactInternal(text));

  ipcMain.handle('mem:clear-facts', () => memStore.clearFacts());

  /** 删除一条错误的过往( hallucinated 摘要的可纠正性是验收红线 ) */
  ipcMain.handle('mem:remove-reminder', (_e, id) => {
    const ok = ctx.getScheduler()?.remove?.(String(id || '')) === true;
    if (ok) ctx.getLogger()?.info('[reminder] 用户删除了一条提醒');
    return ok;
  });

  ipcMain.handle('mem:remove-episode', (_e, id) => {
    const ok = memStore.removeEpisode(String(id || ''));
    if (ok) ctx.getLogger()?.warn('[memory] 用户删除了一条过往记忆', String(id || ''));
    return ok;
  });

  /** 清空全部记忆:history + facts + episodes + reminders。用户对自己数据的最终控制权。 */
  ipcMain.handle('mem:clear-all', () => {
    // 必须走 store.clearAll():外部直接置空数组会让 archivedTurns 与实际长度失同步,
    // 之后的会话归档会切出错误的片段。
    const ok = memStore.clearAll();
    ctx.getLogger()?.warn('[memory] 用户已清空全部记忆(facts/history/episodes/reminders)');
    return ok;
  });

  function addFactInternal(text) {
    // 统一走 store:归一化去重(「老大在做 AI 桌面伴侣」与去掉空格的写法算同一条)
    // + 按打分淘汰而不是硬丢头部,与自动抽取的 facts 共用一套口径。
    return memStore.addFact(text, { source: 'user' }).added;
  }

  ipcMain.handle('mem:add-history', (_e, { role, content }) => {
    if (!['user', 'assistant'].includes(role)) throw new Error('bad role');
    appendHistory(role, content);
    return true;
  });

  ipcMain.handle('screen:capture', async (_e, opts) => capturePrimaryScreen(opts));

  ipcMain.handle('vision:ask', async (_e, { imageDataUrl, question }) => {
    // 看屏幕默认走智谱视觉模型(独立一把 bigmodel 配置),与聊天大脑解耦:
    // 没配智谱 Key(例如大脑用的是中转站)时优雅降级,不影响聊天与本地指令。
    const vp = buildVisionProvider(ctx.getConfig());
    if (!vp) throw new Error('未配置智谱视觉 Key:看屏幕需要在 bigmodel 配置一个智谱 Key');
    return visionAsk({
      apiBase: vp.apiBase,
      apiKey: vp.apiKey,
      model: vp.model,
      imageDataUrl,
      question: question || '请用不超过80个字简要描述屏幕上最重要的内容。',
    });
  });

  /** AI 指令兜底:正则没听懂时由 LLM 函数调用理解 -> 返回本地意图或 null */
  ipcMain.handle('intent:resolve', async (_e, { text }) => {
    // 与对话大脑同一条双模型链:主模型挂了/没配时自动落到备模型,
    // 让"只有 DeepSeek Key"的本地模式同样听得懂含糊说法。
    const chain = resolveProviderChain();
    for (const p of chain) {
      try {
        const r = await resolveIntentLLM({
          apiBase: p.apiBase,
          apiKey: p.apiKey,
          model: p.model,
          text,
          extraBody: p.extraBody,
        });
        // 模型明确判定"不是指令"就不必再问备模型;只有传输/服务端失败才继续下一个
        return r ? llmToolToIntent(r) : null;
      } catch (err) {
        ctx.getLogger()?.warn('[intent]', `provider=${p.provider} 指令解析失败: ${err.message}`);
      }
    }
    return null;
  });

  /** 本地任务执行(打开/删除/系统控制/媒体/查询/提醒/速记);去重防"本地+云端工具"双执行 */
  ipcMain.handle('task:run', async (_e, payload) => {
    const res = await runTaskDeduped(payload || {}, {
      weatherCity: ctx.getConfig().weather?.city || '',
      reminders: ctx.getScheduler(),
      addFact: addFactInternal,
      resolveOpenLLM: resolveOpenViaLLM,
      source: 'renderer',
    });
    // 记录本地刚执行过的类别:云端迟到的同类 function_call 会被抑制,防止覆盖本地结果
    const cat = intentCategory(payload?.type);
    if (cat && res?.ok && !res?.deduped) localIntentCats.set(cat, Date.now());
    return res;
  });

  /** 本机应用列表(设置页「本机应用」区块:查看/刷新) */
  ipcMain.handle('apps:list', (_e, opts = {}) => sysctl.startAppsList({ refresh: opts?.refresh === true }));

  // ---------- 桌宠皮肤 ----------
  ipcMain.handle('pet:list', () => petSkins.listSkins(petSkinRoots()));

  ipcMain.handle('pet:import', async () => {
    const roots = petSkinRoots();
    const r = await dialog.showOpenDialog(windows.getWin(), {
      title: '选择要导入的皮肤文件夹(内含 *.model3.json)',
      defaultPath: roots.externalRoot || roots.importedRoot,
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
    const src = r.filePaths[0];
    const check = petSkins.checkImportDir(src);
    if (!check.ok) {
      ctx.getLogger()?.warn('[pet]', `导入被拒:${src} — ${check.reason}`);
      return { ok: false, reason: check.reason };
    }
    try {
      const dest = petSkins.uniqueImportDir(roots.importedRoot, path.basename(src));
      petSkins.copyDir(src, dest);
      ctx.getLogger()?.info('[pet]', `皮肤已导入:${dest}`);
      return { ok: true, id: `imported/${path.basename(dest)}` };
    } catch (err) {
      ctx.getLogger()?.warn('[pet]', `导入失败:${err.message}`);
      return { ok: false, reason: err.message };
    }
  });

  ipcMain.handle('pet:import-vrm', async () => {
    const result = await dialog.showOpenDialog(windows.getWin(), { title: '导入 3D 角色', properties: ['openFile'], filters: [{ name: 'VRM 角色', extensions: ['vrm'] }] });
    if (result.canceled || !result.filePaths?.length) return { ok: false, canceled: true };
    try { return { ok: true, ...importVrmFile(result.filePaths[0], petSkinRoots().importedRoot) }; }
    catch (err) { return { ok: false, reason: err.message }; }
  });

  ipcMain.handle('pet:open-folder', () => {
    const dir = petSkinRoots().importedRoot;
    fs.mkdirSync(dir, { recursive: true });
    return shell.openPath(dir).then((r) => ({ ok: !r, error: r }));
  });

  /** 本地管线大脑:发起一次流式对话。增量走 chat:delta,结束 chat:done,异常 chat:error。
   *  历史/记忆由主进程单一组装;凭据只留在主进程,不再经 WebSocket 传给 Python。 */
  ipcMain.handle('chat:start', (_e, { text, context, requestId } = {}) => {
    const id = requestId || nextChatId();
    const chain = resolveProviderChain();
    if (!chain.length) {
      sendToRenderer('chat:error', {
        requestId: id,
        message: '未配置可用的文字模型端点:请到 ⚙️ 设置里选择服务商(智谱 / DeepSeek / 自定义中转)并填写接口地址、API Key、模型名称',
      });
      return { ok: false, requestId: id };
    }
    const messages = buildChatMessages({ text, context });
    const entry = { aborted: false, abort: null };
    activeChats.set(id, entry);
    // 链式执行:GLM 失败/首包超时自动切 DeepSeek(规则见 llm-fallback.cjs)
    const ftm = Math.max(0, Number(ctx.getConfig().localPipeline?.llm?.firstTokenTimeoutMs ?? 8000));
    ctx.getLlmChain()
      .run({ id, entry, chain, messages, firstTokenTimeoutMs: ftm })
      .catch((err) => ctx.getLogger()?.error('[llm-fallback] 链式执行异常', err))
      .finally(() => activeChats.delete(id));
    return { ok: true, requestId: id };
  });

  /** 打断:掐断在途的文字模型流(不带 id = 全部) */
  ipcMain.on('chat:abort', (_e, requestId) => {
    if (requestId) {
      abortChat(requestId);
      return;
    }
    for (const id of [...activeChats.keys()]) abortChat(id);
  });

  /**
   * 端到端延迟埋点(本地管线重构计划 P4)。
   * 渲染层把各段耗时送回来统一入日志 —— 云模型选型能否兑现,唯一依据就是这些数字:
   * asr_final=ASR 定稿解码 · llm_first=大模型首包 · tts_first=首个音频包 · total=本轮可感知总耗时
   */
  ipcMain.on('diag:latency', (_e, m = {}) => {
    const ms = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : '-');
    ctx.getLogger()?.info(
      '[latency]',
      `asr_final=${ms(m.asrMs)} llm_first=${ms(m.llmFirstMs)} tts_first=${ms(m.ttsFirstMs)} total=${ms(m.totalMs)} kind=${m.kind || 'chat'}`
    );
  });

  // ---- 悬浮球窗口尺寸/位置(渲染层按状态切换:球 / 球+字幕 / 面板) ----  // keep: 哪条边不动。'left'/'right' 水平锚,'top'/'bottom' 垂直锚;球固定在窗口左上,默认 'left-top'
  ipcMain.handle('win:set-size', (_e, { width, height, keep = 'left-top' }) => {
    if (!windows.getWin() || windows.getWin().isDestroyed()) return false;
    const [oldW, oldH] = windows.getWin().getSize();
    const [x, y] = windows.getWin().getPosition();
    const w = Math.max(60, Math.min(Math.round(Number(width) || 84), 1200));
    const h = Math.max(60, Math.min(Math.round(Number(height) || 84), 1200));
    let nx = x;
    let ny = y;
    if (String(keep).includes('right')) nx = x + (oldW - w);
    if (String(keep).includes('bottom')) ny = y + (oldH - h);
    windows.getWin().setBounds(clampToBounds({ x: nx, y: ny, width: w, height: h }));
    positionSubtitle();
    return true;
  });

  ipcMain.handle('win:get-bounds', () => (windows.getWin() && !windows.getWin().isDestroyed() ? windows.getWin().getBounds() : null));

  /** 最近显示器的工作区(供渲染层决定展开方向:右缘不够就向左展开) */
  ipcMain.handle('screen:work-area', (_e, { x, y } = {}) => {
    const wa = screen.getDisplayNearestPoint({ x: Math.round(x || 0), y: Math.round(y || 0) }).workArea;
    return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
  });

  ipcMain.on('win:ignore-mouse', (_e, ignore) => {
    if (!windows.getWin() || windows.getWin().isDestroyed()) return;
    windows.getWin().setIgnoreMouseEvents(!!ignore, { forward: true });
  });

  ipcMain.handle('win:set-position', (_e, { x, y } = {}) => {
    if (!windows.getWin() || windows.getWin().isDestroyed()) return false;
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y))) return false;
    const [w, h] = windows.getWin().getSize();
    windows.getWin().setBounds(clampToBounds({ x: Math.round(Number(x)), y: Math.round(Number(y)), width: w, height: h }));
    positionSubtitle();
    return true;
  });

  ipcMain.handle('win:hide', (_e, opts = {}) => {
    // 统一走"最小化到托盘":带字幕 + 托盘气泡提示,默认通知;
    // 显式传 { silent:true } 时直接隐藏(供需要静默收起的内部场景)。
    if (opts && opts.silent === true) {
      windows.getWin()?.hide();
      if (windows.getSubWin() && !windows.getSubWin().isDestroyed()) windows.getSubWin().hide();
      return true;
    }
    return minimizeToTray({ notify: true });
  });

  ipcMain.handle('win:toggle-visible', () => {
    if (!windows.getWin()) return false;
    if (windows.getWin().isVisible()) {
      windows.getWin().hide();
      windows.getSubWin()?.hide();
    } else {
      windows.getWin().show();
    }
    return windows.getWin().isVisible();
  });

  // ---- 独立字幕气泡窗 ----
  ipcMain.handle('sub:render', (_e, html) => {
    if (!windows.getSubWin() || windows.getSubWin().isDestroyed()) return false;
    windows.setLastSubHtml(String(html || ''));
    windows.getSubWin().webContents.send('sub:content', windows.getLastSubHtml());
    return true;
  });
  ipcMain.handle('sub:show', () => {
    if (!windows.getSubWin() || windows.getSubWin().isDestroyed()) return false;
    positionSubtitle(); // 先摆位再显示,避免闪现到 0,0
    if (!windows.getSubWin().isVisible()) windows.getSubWin().showInactive();
    return true;
  });
  ipcMain.handle('sub:hide', () => {
    if (windows.getSubWin() && !windows.getSubWin().isDestroyed()) windows.getSubWin().hide();
    return true;
  });

  // 本地语音后端状态 / 手动重启(渲染层据此显示"正在启动本地语音引擎")
  ipcMain.handle('pipeline:status', () => {
    const s = ctx.getBackendSup()?.status || 'idle';
    let locate = null;
    if (ctx.getBackendSup()) {
      const r = ctx.getBackendSup().locate(backendCtx());
      locate = { ok: r.ok, reason: r.reason, candidates: r.candidates };
    }
    return { status: s, autoStart: ctx.getConfig().localPipeline?.autoStart !== false, locate };
  });
  ipcMain.handle('gpu:status', () => ({
    safeMode: gpuSafeMode,
    level: gpuSafeMode ? (gpuSafeLevel || 'gpu') : 'normal',
  }));
  ipcMain.handle('gpu:restore', () => {
    try { fs.unlinkSync(SAFE_FLAG_FILE()); } catch {}
    try { fs.unlinkSync(RUN_SENTINEL_FILE()); } catch {}
    app.relaunch();
    app.exit(0);
    return { ok: true };
  });

  ipcMain.handle('pipeline:restart', async () => {
    try {
      if (ctx.getBackendSup()) await ctx.getBackendSup().stop();
    } catch {}
    return startBackend();
  });

  /** 渲染层切回本地模式时按需拉起 Python 后端(supervisor.start 对 ready/starting 幂等) */
  ipcMain.handle('pipeline:ensure', async () => {
    if (ctx.getConfig().localPipeline?.autoStart === false) return { ok: false, reason: 'auto-start-disabled' };
    try {
      await startBackend();
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
    return { ok: true, status: ctx.getBackendSup()?.status || 'idle' };
  });

  // ---- 云端实时语音(StepFun Realtime):传输代理,协议语义在渲染层 ----
  ipcMain.handle('rt:connect', async () => {
    const apiKey = ctx.getConfig().realtime?.apiKey || '';
    if (!apiKey) return { ok: false, error: '未配置阶跃星辰 API Key:请到 ⚙️「云端实时语音」填写' };
    // 初连重试 3 次:实测 api.stepfun.com 的 CDN 节点存在间歇性丢包(TCP 偶发 ETIMEDOUT),
    // 会话内的掉线由传输层退避重连兜底,这里的重试只覆盖"第一次连不上"的窗口。
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await realtimeClient().connect({
          apiKey,
          model: ctx.getConfig().realtime?.model || 'stepaudio-3-realtime-preview',
          apiBase: ctx.getConfig().realtime?.apiBase || '',
        });
        return { ok: true };
      } catch (err) {
        lastErr = err;
        if (/鉴权|401|403/.test(lastErr?.message || '')) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
      }
    }
    return { ok: false, error: lastErr?.message || String(lastErr) };
  });
  ipcMain.handle('rt:send', (_e, event) => {
    // 轻校验:只放行带 type 的 JSON 对象(音频分片约几 KB;上限防滥用)
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.type.length > 64) return false;
    try {
      if (JSON.stringify(event).length > 2 * 1024 * 1024) return false;
    } catch {
      return false;
    }
    return realtimeClient().send(event);
  });
  ipcMain.on('rt:close', () => ctx.getRtClient()?.close());
  ipcMain.handle('rt:state', () => ({
    connected: ctx.getRtClient()?.connected || false,
    model: ctx.getConfig().realtime?.model || '',
  }));
  ipcMain.handle('rt:session-config', () => ({
    instructions: buildInstructions({ realtime: true }),
    tools: realtimeToolDefs(),
  }));

  /** 云端 function_call 执行桥:与 AI 指令兜底同一套 工具->意图->task-runner 映射 */
  ipcMain.handle('rt:tool-run', async (_e, { name, args } = {}) => {
    const intent = llmToolToIntent({ name: String(name || ''), args: args || {} });
    if (!intent) {
      ctx.getLogger()?.info('[rt-tool]', `未映射的工具调用 name=${String(name || '')}`);
      return { ok: false, spoken: '这个操作我还没有学会。' };
    }
    // 类别级抑制:本地快速通道刚执行过同类指令,云端迟到的调用直接跳过(实测模型晚 ~9s
    // 才发 function_call,且参数可能是它自己猜的值,会把本地刚调好的音量又覆盖掉)
    const cat = intentCategory(intent.type);
    if (cat && Date.now() - (localIntentCats.get(cat) || 0) < SUPPRESS_TTL_MS) {
      ctx.getLogger()?.info('[rt-tool]', `${name} 在本地执行后 ${SUPPRESS_TTL_MS}ms 内迟到,已跳过`);
      return { ok: true, spoken: '这一步我刚刚已经执行过了。' };
    }
    try {
      const res = await runTaskDeduped(intent, {
        weatherCity: ctx.getConfig().weather?.city || '',
        reminders: ctx.getScheduler(),
        addFact: addFactInternal,
        resolveOpenLLM: resolveOpenViaLLM,
        source: 'cloud',
      });
      ctx.getLogger()?.info(
        '[rt-tool]',
        `${name} ${JSON.stringify(args || {}).slice(0, 100)} -> ${res?.ok ? 'ok' : 'fail'}${res?.deduped ? '(4s内重复,复用上次结果)' : ''} "${String(res?.spoken || '').slice(0, 40)}"`,
      );
      return { ok: !!res?.ok, spoken: res?.spoken || (res?.ok ? '办好了~' : '没办成…') };
    } catch (err) {
      ctx.getLogger()?.warn('[rt-tool]', `${name} 执行异常: ${err?.message || err}`);
      return { ok: false, spoken: `任务执行出错:${err?.message || err}` };
    }
  });

  /**
   * 诊断元数据落盘。**只接受显式白名单字段**(数值/布尔/事件名),
   * 从源头上杜绝把对话正文写进明文日志 —— 那会毁掉记忆加密的隐私初衷。
   */
  const DIAG_FIELDS = { ev: 'str', len: 'num', ms: 'num', peak: 'num', noise: 'bool', str: 'str' };
  ipcMain.on('diag:note', (_e, p) => {
    try {
      if (!p || typeof p !== 'object') return;
      const safe = {};
      for (const [k, kind] of Object.entries(DIAG_FIELDS)) {
        const v = p[k];
        if (kind === 'num' && typeof v === 'number' && Number.isFinite(v)) safe[k] = v;
        else if (kind === 'bool' && typeof v === 'boolean') safe[k] = v;
        else if (kind === 'str' && typeof v === 'string' && v.length <= 160) safe[k] = v;
      }
      if (Object.keys(safe).length) ctx.getLogger()?.info('[diag]', JSON.stringify(safe));
    } catch {}
  });

  ipcMain.handle('app:quit', () => {
    saveMemNow();
    globalThis.__quitting = true;
    app.quit();
    return true;
  });

  ipcMain.handle('shell:open-external', (_e, url) => {
    try {
      const u = new URL(url);
      if (['https:', 'http:'].includes(u.protocol)) require('electron').shell.openExternal(u.href);
      return true;
    } catch {
      return false;
    }
  });
}

module.exports = { initIpc, wireIpc };
