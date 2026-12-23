'use strict';
/**
 * pipeline-token.cjs —— 本地语音管线(WS 8797)鉴权令牌管理(纯逻辑,可单测)。
 *
 * 目标:8797 默认不再"零门禁"。本机任意进程/网页(DNS-rebinding)此前都能连,
 * 后果包括推送任意文本让 TTS 念出来、接收上行音频帧(等同窃听麦克风)。
 *
 * 令牌解析优先级(高 -> 低):
 *   1. 环境变量 LOCAL_PIPELINE_TOKEN(显式覆盖;置字符串 "none" 表示强制关闭鉴权)
 *   2. 配置 localPipeline.wsToken(用户在设置里显式指定)
 *   3. 自动生成:userData/pipeline.token 中持久化的 32 字节随机十六进制串
 *
 * 设计:
 * · 随机令牌首次启动生成并落 userData(ACL 继承用户目录),随后复用;
 * · "none" 开关方便开发态免鉴权直连(README 写明);
 * · 令牌经环境变量注入 Python(server_v2 已支持),渲染层连接时自动携带,用户无感知。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TOKEN_FILENAME = 'pipeline.token';
const TOKEN_BYTES = 32;
const NONE = 'none';

/** 生成 32 字节随机令牌(十六进制)。注入 crypto 便于测试。 */
function generateToken(randomBytes = crypto.randomBytes) {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/**
 * 规范化令牌值:去掉首尾空白;空串/非法值返回 ''。
 * 仅接受 [A-Za-z0-9._-]{8,128}(URL query 安全、长度合理)。
 */
function normalizeToken(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (s === NONE) return NONE;
  return /^[A-Za-z0-9._-]{8,128}$/.test(s) ? s : '';
}

/**
 * 解析应使用的鉴权令牌(纯逻辑,不碰文件系统,便于单测)。
 * @param {object} input
 * @param {string} [input.envToken]   process.env.LOCAL_PIPELINE_TOKEN
 * @param {string} [input.wsToken]    config.localPipeline.wsToken
 * @param {string} [input.fileToken]  pipeline.token 文件内容
 * @returns {{token:string, authEnabled:boolean, source:string}}
 *          token=''/authEnabled=false 表示不鉴权;source 标识来源便于日志
 */
function resolveToken({ envToken, wsToken, fileToken } = {}) {
  const envNorm = normalizeToken(envToken);
  if (envNorm === NONE) return { token: '', authEnabled: false, source: 'env-none' };
  if (envNorm) return { token: envNorm, authEnabled: true, source: 'env' };

  const cfgNorm = normalizeToken(wsToken);
  if (cfgNorm === NONE) return { token: '', authEnabled: false, source: 'config-none' };
  if (cfgNorm) return { token: cfgNorm, authEnabled: true, source: 'config' };

  const fileNorm = normalizeToken(fileToken);
  if (fileNorm) return { token: fileNorm, authEnabled: true, source: 'file' };

  return { token: '', authEnabled: false, source: 'none' };
}

/**
 * 确保有一个可用的自动令牌:读 userData/pipeline.token;缺失则生成并落盘。
 * 返回文件中的令牌(读/写失败返回 '')。注入依赖便于单测。
 */
function ensureFileToken(userDataDir, deps = {}) {
  const exists = deps.existsSync || fs.existsSync;
  const read = deps.readFileSync || fs.readFileSync;
  const write = deps.writeFileSync || fs.writeFileSync;
  const rand = deps.randomBytes || crypto.randomBytes;
  const file = path.join(userDataDir, TOKEN_FILENAME);

  if (exists(file)) {
    const got = normalizeToken(read(file, 'utf8'));
    if (got && got !== NONE) return got;
  }
  const token = generateToken(rand);
  try {
    write(file, token, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 落盘失败仍允许本轮在内存中使用(应用重启会重新生成),不阻塞启动
  }
  return token;
}

/**
 * 一站式:计算当前生效的鉴权令牌(主进程启动后端时调用)。
 * @returns {{token, authEnabled, source}}
 */
function resolveEffectiveToken({ userDataDir, envToken, wsToken, deps } = {}) {
  // 显式来源优先:env / config 已声明时不去碰文件
  const envNorm = normalizeToken(envToken);
  const cfgNorm = normalizeToken(wsToken);
  if (envNorm || cfgNorm) {
    return resolveToken({ envToken, wsToken });
  }
  const fileToken = userDataDir ? ensureFileToken(userDataDir, deps) : '';
  return resolveToken({ fileToken });
}

module.exports = {
  TOKEN_FILENAME,
  generateToken,
  normalizeToken,
  resolveToken,
  ensureFileToken,
  resolveEffectiveToken,
};
