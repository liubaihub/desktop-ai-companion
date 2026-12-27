'use strict';
/**
 * config-store.cjs —— 配置补丁校验和安全写入。
 * 只接受已知字段;类型或范围不对的字段丢掉,不让一次坏保存改掉整份配置。
 */

const fs = require('node:fs');
const path = require('node:path');

const RANGES = {
  'voice.awakeSeconds': [0, 86400],
  'voice.silenceMs': [200, 3000],
  'voice.bargeInMs': [50, 2000],
  'voice.prerollMs': [0, 3000],
  'voice.partialMs': [0, 5000],
  'voice.vadThreshold': [0, 1],
  'localPipeline.llm.firstTokenTimeoutMs': [0, 30000],
  'localPipeline.llm.temperature': [0, 2],
  'localPipeline.llm.maxTokens': [0, 32000],
  'localPipeline.tts.voice': [0, 200],
  'localPipeline.tts.speed': [0.5, 2],
  'localPipeline.tts.outputSr': [0, 48000],
  'localPipeline.tts.rvc.f0upKey': [-24, 24],
  'localPipeline.tts.rvc.indexRate': [0, 1],
  'localPipeline.tts.rvc.protect': [0, 0.5],
  'realtime.inputSampleRate': [8000, 48000],
  'memory.maxHistory': [1, 2000],
  'memory.injectFactsMax': [0, 100],
  'memory.injectHistoryMax': [0, 50],
  'memory.sessionIdleMinutes': [1, 1440],
  'memory.injectEpisodesMax': [0, 20],
  'memory.episodeSummaryMaxChars': [20, 200],
  'memory.episodeMinTurns': [1, 20],
  'memory.episodeMaxPendingTurns': [2, 100],
  'memory.factsMax': [1, 2000],
  'memory.episodesMax': [1, 2000],
  'ui.marginRight': [0, 4000],
  'ui.marginBottom': [0, 4000],
  'ui.petScale': [0.4, 2.5],
  'ui.petFps': [10, 60],
  'ui.petPixelRatio': [0.5, 3],
  'ui.orbPos.x': [-10000, 10000],
  'ui.orbPos.y': [-10000, 10000],
};

const EXTRA_SHAPE = {
  voice: {
    audioProc: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  },
  localPipeline: {
    tts: { model: '' },
  },
  ui: {
    orbPos: { x: 0, y: 0 },
  },
};

function mergeShape(base, extra) {
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [key, value] of Object.entries(extra || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) out[key] = mergeShape(out[key], value);
    else if (!(key in out)) out[key] = value;
  }
  return out;
}

function clampNumber(pathKey, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const range = RANGES[pathKey];
  if (!range) return n;
  return Math.min(range[1], Math.max(range[0], n));
}

function sanitizeValue(shape, value, pathKey) {
  if (shape === null || shape === undefined) return value;
  if (typeof shape === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (typeof shape === 'number') return clampNumber(pathKey, value);
  if (typeof shape === 'string') return typeof value === 'string' ? value.slice(0, 4000) : undefined;
  if (Array.isArray(shape)) return Array.isArray(value) ? value.slice(0, 100) : undefined;
  if (typeof shape !== 'object' || !value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key.startsWith('_') || !(key in shape)) continue;
    const next = sanitizeValue(shape[key], child, pathKey ? `${pathKey}.${key}` : key);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

function sanitizePatch(patch, defaults) {
  const shape = mergeShape(defaults || {}, EXTRA_SHAPE);
  const clean = sanitizeValue(shape, patch, '');
  return clean && typeof clean === 'object' ? clean : {};
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, `${file}.bak`); } catch {}
  }
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    fs.unlinkSync(tmp);
  }
}

module.exports = { sanitizePatch, atomicWriteJson, RANGES };
