/**
 * 云端实时语音音色表 —— 用真 Key 对各模型 session.update 逐一试探验证的结果
 * (2026-10-04,scripts/dev/cloud-simulate.mjs --voices;详见 docs/云端实时语音接入方案.md)。
 *
 * 说明:
 * - stepaudio-3-realtime-preview 是免费预览模型,实测 5 个音色(比官方文档多一个 linjiajiejie);
 * - step-audio-2 / stepaudio-2.5-realtime 实测返回 402(需付费额度),音色按官方文档收录,待有额度再实测;
 * - step-audio-2-mini 实测 4 个音色(linjiajiejie 不支持),且官方要求在 instructions 注明男/女声;
 * - 音色复刻(自定义 voiceid)不在表内,设置面板选「自定义」手动填。
 */
export const REALTIME_VOICES = {
  'stepaudio-3-realtime-preview': ['qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female', 'linjiajiejie'],
  'step-audio-2-mini': ['qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female'],
  'step-audio-2': ['qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female'],
  'stepaudio-2.5-realtime': ['qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female'],
  'step-1o-audio': ['qingchunshaonv', 'wenrounansheng', 'elegantgentle-female', 'livelybreezy-female'],
};

/** 某模型的有效音色;未知模型(如音色复刻新模型)回退到实测覆盖最全的一档 */
export function voicesForModel(model) {
  return REALTIME_VOICES[String(model || '').trim()] || REALTIME_VOICES['stepaudio-3-realtime-preview'];
}

/** step-audio-2-mini 需在 instructions 结尾注明男声/女声(官方要求),其余模型不用 */
export function voiceInstructionHint(model, voice) {
  if (!/mini/i.test(String(model || ''))) return '';
  return /nansheng|male/i.test(String(voice || '')) ? '请用男声说话。' : '请用女声说话。';
}

/** 音色名的人话标签(设置面板显示用) */
export const VOICE_LABELS = {
  qingchunshaonv: '青春少女',
  wenrounansheng: '温柔男声',
  'elegantgentle-female': '高雅女声',
  'livelybreezy-female': '活力女声',
  linjiajiejie: '邻家姐姐',
};

export function voiceLabel(voice) {
  return VOICE_LABELS[String(voice || '')] || String(voice || '');
}
