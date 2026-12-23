'use strict';
/**
 * logger.cjs —— 极简轮转文件日志(写 %APPDATA%/logs/companion-YYYYMMDD.log)。
 * 仅主进程使用:把关键错误/生命周期落到磁盘,打包后"双击没反应"也能排查。
 * 无第三方依赖;写失败静默(不影响主流程)。
 */
const fs = require('node:fs');
const path = require('node:path');

function createLogger(dir) {
  let file = null;
  let day = '';
  const ts = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  function write(level, args) {
    try {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      if (!file || today !== day) {
        fs.mkdirSync(dir, { recursive: true });
        file = path.join(dir, `companion-${today}.log`);
        day = today;
      }
      const body = args
        .map((a) => {
          if (typeof a === 'string') return a;
          if (a instanceof Error) return `${a.name || 'Error'}: ${a.message}${a.stack ? '\n' + a.stack : ''}`;
          try { return JSON.stringify(a); } catch { return String(a); }
        })
        .join(' ');
      fs.appendFileSync(file, `[${ts()}] [${level}] ${body}\n`, 'utf8');
    } catch {
      // 日志失败绝不拖垮主流程
    }
  }

  return {
    info: (...a) => write('INFO', a),
    warn: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
    get file() { return file; },
  };
}

module.exports = { createLogger };
