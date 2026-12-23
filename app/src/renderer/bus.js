/**
 * 极简发布/订阅事件总线 —— 层间解耦的枢纽。
 * 形象层、语音层、感知层、UI 都只和 bus 通信,互相不直接依赖。
 */

const listeners = new Map();

export const bus = {
  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => bus.off(event, fn);
  },
  off(event, fn) {
    listeners.get(event)?.delete(fn);
  },
  emit(event, payload) {
    listeners.get(event)?.forEach((fn) => {
      try {
        fn(payload);
      } catch (err) {
        console.error(`[bus] ${event} 处理器异常:`, err);
      }
    });
  },
};

/** 会话状态机统一枚举 */
export const AppState = {
  IDLE: 'idle',
  LISTENING: 'listening',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
};
