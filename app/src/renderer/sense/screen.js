/**
 * 屏幕感知:截图 -> 视觉模型描述 -> 注入最近上下文。
 * 实时语音模式下仅展示与记忆(该通道不支持中途注入文本指令);
 * 对话脑模式下自动进入接下来一轮问答的 system prompt。
 */
import { bus } from '../bus.js';

export async function lookAtScreen({ visionQuestion } = {}) {
  bus.emit('app:state', 'thinking');
  try {
    const shot = await window.companion.captureScreen({ maxWidth: 1280 });
    const text = await window.companion.visionAsk({
      imageDataUrl: shot.dataUrl,
      question:
        visionQuestion ||
        '请用不超过80个字概括屏幕上最重要的信息,方便一个桌面助手向主人简报。',
    });
    bus.emit('screen:note', text);
    bus.emit('ui:subtitle-flash', `👀 ${text}`);
    return text;
  } catch (err) {
    bus.emit('ui:toast', { kind: 'error', text: `看屏幕失败:${err.message}` });
    return null;
  } finally {
    bus.emit('app:state', 'idle');
  }
}
