'use strict';
/**
 * 预加载脚本:以最小面暴露能力给渲染层(contextBridge)。
 * 渲染层永远接触不到 ipcRenderer 原生对象与 Node API。
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('companion', {
  // 配置与模式
  getConfig: () => ipcRenderer.invoke('cfg:get'),
  saveConfig: (patch) => ipcRenderer.invoke('cfg:save', patch),

  // 记忆(分页读取;clearAll 连 history 与 reminders 一起清)
  memGet: (opts) => ipcRenderer.invoke('mem:get', opts || {}),
  addFact: (text) => ipcRenderer.invoke('mem:add-fact', text),
  clearFacts: () => ipcRenderer.invoke('mem:clear-facts'),
  clearAllMemory: () => ipcRenderer.invoke('mem:clear-all'),
  addHistory: (role, content) => ipcRenderer.invoke('mem:add-history', { role, content }),
  removeEpisode: (id) => ipcRenderer.invoke('mem:remove-episode', id),
  removeReminder: (id) => ipcRenderer.invoke('mem:remove-reminder', id),

  // 端到端延迟埋点(各段毫秒数 -> 主进程日志 [latency])
  reportLatency: (payload) => ipcRenderer.send('diag:latency', payload),

  // 感知
  captureScreen: (opts) => ipcRenderer.invoke('screen:capture', opts),
  visionAsk: (payload) => ipcRenderer.invoke('vision:ask', payload),

  // AI 指令兜底(LLM 函数调用)
  resolveIntent: (text) => ipcRenderer.invoke('intent:resolve', { text }),

  // 对话大脑:流式文字模型(本地管线模式用;凭据只留在主进程)
  chatStart: (payload) => ipcRenderer.invoke('chat:start', payload),
  chatAbort: (requestId) => ipcRenderer.send('chat:abort', requestId),

  // 本地语音后端(WS 8797)自动拉起状态
  pipelineStatus: () => ipcRenderer.invoke('pipeline:status'),
  pipelineRestart: () => ipcRenderer.invoke('pipeline:restart'),
  // 切回本地模式时按需拉起后端(云端模式应用启动时不拉 Python)
  pipelineEnsure: () => ipcRenderer.invoke('pipeline:ensure'),

  // 云端实时语音(阶跃 StepFun Realtime):传输代理。API Key 只留在主进程,
  // 渲染层只发协议事件/收事件流,身份凭据永不跨 IPC 边界。
  rtConnect: () => ipcRenderer.invoke('rt:connect'),
  rtSend: (event) => ipcRenderer.invoke('rt:send', event),
  gpuStatus: () => ipcRenderer.invoke('gpu:status'),
  gpuRestore: () => ipcRenderer.invoke('gpu:restore'),
  rtClose: () => ipcRenderer.send('rt:close'),
  rtState: () => ipcRenderer.invoke('rt:state'),
  rtSessionConfig: () => ipcRenderer.invoke('rt:session-config'),
  rtToolRun: (payload) => ipcRenderer.invoke('rt:tool-run', payload),

  // 诊断元数据(只发长度/电平/耗时等数值,不发文本内容)
  diagNote: (payload) => ipcRenderer.send('diag:note', payload),

  // 窗口与系统
  hideWindow: () => ipcRenderer.invoke('win:hide'),
  toggleVisible: () => ipcRenderer.invoke('win:toggle-visible'),
  setWindowSize: (opts) => ipcRenderer.invoke('win:set-size', opts),
  getWindowBounds: () => ipcRenderer.invoke('win:get-bounds'),
  setWindowPosition: (opts) => ipcRenderer.invoke('win:set-position', opts),
  setIgnoreMouse: (ignore) => ipcRenderer.send('win:ignore-mouse', !!ignore),
  getWorkArea: (point) => ipcRenderer.invoke('screen:work-area', point),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),

  // 独立字幕气泡窗(渲染内容 / 显示 / 隐藏)
  subRender: (html) => ipcRenderer.invoke('sub:render', html),
  subShow: () => ipcRenderer.invoke('sub:show'),
  subHide: () => ipcRenderer.invoke('sub:hide'),

  // 本地任务(打开/删除/系统控制/媒体/查询)
  runTask: (payload) => ipcRenderer.invoke('task:run', payload),

  // 本机应用列表(设置页「本机应用」区块;{refresh:true} 强制重查)
  appsList: (opts) => ipcRenderer.invoke('apps:list', opts || {}),

  // 桌宠皮肤(清单/导入/打开皮肤文件夹)
  petSkinsList: () => ipcRenderer.invoke('pet:list'),
  petSkinsImport: () => ipcRenderer.invoke('pet:import'),
  petVrmImport: () => ipcRenderer.invoke('pet:import-vrm'),
  petSkinsOpenFolder: () => ipcRenderer.invoke('pet:open-folder'),

  // 订阅主进程事件
  on: (channel, listener) => {
    const allowed = [
      'chat:delta',
      'chat:done',
      'chat:error',
      'pipeline:status',
      'app:notice',
      'ui:open-settings',
      'win:visibility',
      'sub:content',
      'sub:show',
      'sub:hide',
      'rt:event',
      'rt:status',
      'app:resume',
    ];
    if (!allowed.includes(channel)) throw new Error(`channel not allowed: ${channel}`);
    const wrapped = (_e, payload) => listener(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
