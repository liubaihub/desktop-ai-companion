'use strict';
/**
 * StepFun Realtime API 传输层(主进程)。
 *
 * 职责只有三件事,协议语义一概不懂:
 *   1. 持有 wss 连接与 Authorization 头 —— API Key 只留在主进程,渲染层永不接触;
 *   2. 渲染层 <-> 云端 的 JSON 事件透传(IPC rt:send / rt:event);
 *   3. 连接生命周期:初次连接等待结果、掉线退避重连、28 分钟主动续期
 *      (服务端单会话上限 30 分钟,提前断开重连,由渲染层在新连接上重放 session.update)。
 *
 * 会话配置/音频流转/转写/工具调用的全部逻辑在渲染层 CloudRealtimeSession。
 */

const { WebSocket } = require('ws');

const DEFAULT_API_BASE = 'wss://api.stepfun.com/v1/realtime';
// 服务端会话上限 30 分钟:提前 2 分钟主动续期,避免对话中途被掐
const MAX_SESSION_MS = 30 * 60 * 1000;
const REFRESH_EARLY_MS = 2 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 15000;
// 掉线重连退避:1s 起、翻倍、封顶 60s;连接稳定 60s 后重置次数
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60000;
const RETRY_STABLE_MS = 60000;

function isAuthFailure(code, reason, errMsg) {
  const text = `${code || ''} ${reason || ''} ${errMsg || ''}`;
  return code === 401 || code === 403 || /\b401\b|\b403\b|unauthorized|鉴权失败/i.test(text);
}

/** 归一化云端错误:ws error / 服务端 error 事件 / 非 0 关闭码都转成人话 */
function describeClose(code, reason) {
  const r = String(reason || '').slice(0, 200);
  if (code === 401 || code === 403) return `鉴权失败(${code}):请检查阶跃 API Key${r ? ` · ${r}` : ''}`;
  if (code === 1006) return '网络连接失败(1006):请检查网络或稍后重试';
  return r || `连接关闭(code=${code})`;
}

/**
 * @param {object} opts
 * @param {function} opts.onEvent  (event) => void   云端下发的 JSON 事件原样转发
 * @param {function} opts.onStatus (status, info) => void  connected | disconnected | reconnecting | error
 * @param {function} [opts.log]    (level, ...args) => void
 */
function createRealtimeClient({ onEvent, onStatus, log = () => {} }) {
  let ws = null;
  let wanted = false; // 渲染层仍需要这条连接(stop/close 后置 false,重连随之停止)
  let opts = null; // 最近一次 connect 的 { apiBase, apiKey, model }
  let attempts = 0;
  let openedAt = 0;
  let refreshTimer = null;
  let retryTimer = null;
  let connectWait = null; // 初次连接的 { resolve, reject, timer }
  let authFailed = false;
  const closedSockets = new WeakSet(); // 每个 socket 的 close 只触发一次后续动作

  const status = (s, info) => { try { onStatus(s, info || {}); } catch {} };

  function clearTimers() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  }

  function scheduleReconnect(why, delayMs) {
    if (!wanted || authFailed) return;
    // 上一次连接稳定存活足够久,视作网络抖动,重置退避
    if (openedAt && Date.now() - openedAt > RETRY_STABLE_MS) attempts = 0;
    const delay = delayMs ?? Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempts);
    attempts += 1;
    status('reconnecting', { reason: why, attempt: attempts, delayMs: delay });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open().catch(() => {}); // 失败会再次走到 onClose -> 继续退避
    }, delay);
  }

  function open() {
    return new Promise((resolve, reject) => {
      if (!opts?.apiKey) {
        reject(new Error('未配置阶跃星辰 API Key'));
        return;
      }
      const url = `${opts.apiBase || DEFAULT_API_BASE}?model=${encodeURIComponent(opts.model || 'step-audio-2')}`;
      let sock;
      try {
        sock = new WebSocket(url, {
          headers: { Authorization: `Bearer ${opts.apiKey}` },
          handshakeTimeout: CONNECT_TIMEOUT_MS,
        });
      } catch (err) {
        reject(err);
        return;
      }
      ws = sock;
      const settleConnect = (err) => {
        const w = connectWait;
        if (!w) return;
        connectWait = null;
        clearTimeout(w.timer);
        if (err) w.reject(err);
        else w.resolve();
      };

      sock.on('open', () => {
        openedAt = Date.now();
        attempts = 0;
        log('info', '[realtime] wss 已连接', `model=${opts.model}`);
        status('connected', { model: opts.model });
        // 主动续期:到期前断开重连;渲染层监听 connected 状态重放 session.update
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          log('info', '[realtime] 会话临近 30 分钟上限,主动续期重连');
          try { sock.close(4000, 'refresh'); } catch {}
        }, MAX_SESSION_MS - REFRESH_EARLY_MS);
        settleConnect(null);
        resolve();
      });

      sock.on('message', (data, isBinary) => {
        if (isBinary) return; // 本协议全 JSON
        let evt;
        try {
          evt = JSON.parse(data.toString('utf8'));
        } catch {
          log('warn', '[realtime] 非法 JSON 事件已丢弃');
          return;
        }
        try { onEvent(evt); } catch (err) {
          log('error', '[realtime] onEvent 处理异常', err?.message);
        }
      });

      sock.on('unexpected-response', (_req, res) => {
        if (res?.statusCode === 401 || res?.statusCode === 403) {
          authFailed = true;
          wanted = false;
          status('error', { reason: 'auth', detail: describeClose(res.statusCode, '') });
        }
      });

      sock.on('error', (err) => {
        const first = !openedAt; // open 前的 error = 连接失败(鉴权/DNS/超时)
        log('warn', '[realtime] 连接错误', err?.message || err);
        if (isAuthFailure(0, '', err?.message)) {
          authFailed = true;
          wanted = false;
          status('error', { reason: 'auth', detail: describeClose(401, err?.message || '') });
        }
        settleConnect(new Error(first ? `连接失败:${err?.message || '未知错误'}` : '连接错误'));
        if (first) reject(err);
      });

      sock.on('close', (code, reason) => {
        clearTimers();
        const wasOpen = !!openedAt;
        openedAt = 0;
        if (ws === sock) ws = null;
        const detail = describeClose(code, reason);
        settleConnect(new Error(detail));
        if (firstCloseOf(sock)) {
          if (!wanted && !authFailed) return;
          if (authFailed || isAuthFailure(code, reason, detail)) {
            authFailed = true;
            wanted = false;
            status('error', { reason: 'auth', detail });
            return;
          }
          if (!wanted) return;
          status(wasOpen ? 'disconnected' : 'error', {
            code,
            reason: wasOpen ? detail : 'connect-failed',
            detail,
          });
          // 开机时网络没好也继续在后台重连,唤醒语音不能因为第一次失败就停住
          scheduleReconnect(detail);
        }
      });
    });
  }
  function firstCloseOf(sock) {
    if (closedSockets.has(sock)) return false;
    closedSockets.add(sock);
    return true;
  }

  return {
    /** 建立连接;resolve = 已 open,reject = 初次连接失败(渲染层据此给出明确提示) */
    connect(nextOpts) {
      opts = { ...(opts || {}), ...nextOpts };
      wanted = true;
      authFailed = false;
      attempts = 0;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      if (ws && ws.readyState === WebSocket.OPEN) return Promise.resolve();
      // 旧的半开连接先丢弃,避免新旧并存
      if (ws) { try { ws.close(); } catch {} ws = null; }
      return new Promise((resolve, reject) => {
        connectWait = {
          resolve,
          reject,
          timer: setTimeout(() => {
            connectWait = null;
            try { ws?.close(); } catch {}
            reject(new Error('连接超时'));
          }, CONNECT_TIMEOUT_MS + 2000),
        };
        open().then(resolve, (err) => {
          if (connectWait) {
            clearTimeout(connectWait.timer);
            connectWait = null;
          }
          reject(err);
        });
      });
    },

    /** 渲染层 -> 云端。未连接时丢弃并返回 false(渲染层有自己的状态机负责重放)。 */
    send(event) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(JSON.stringify(event));
        return true;
      } catch (err) {
        log('warn', '[realtime] 发送失败', err?.message);
        return false;
      }
    },

    close() {
      wanted = false;
      authFailed = false;
      clearTimers();
      const w = connectWait;
      if (w) { clearTimeout(w.timer); connectWait = null; try { w.reject(new Error('已取消')); } catch {} }
      if (ws) { try { ws.close(); } catch {} ws = null; }
    },

    get connected() {
      return !!(ws && ws.readyState === WebSocket.OPEN);
    },
  };
}

module.exports = { createRealtimeClient, DEFAULT_API_BASE, describeClose, isAuthFailure, RETRY_BASE_MS, RETRY_MAX_MS };
