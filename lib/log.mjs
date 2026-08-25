/**
 * 日志工具
 */

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };

export function createLogger(opts = {}) {
  const minLevel = opts.verbose ? LEVELS.debug : LEVELS.info;

  function fmt(level, msg) {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    return `[${ts}] [${level.toUpperCase()}] ${msg}`;
  }

  // 全部写 stderr：stdio MCP 模式下 stdout 是协议通道，写日志会破坏 JSON-RPC
  const write = (level, msg) => process.stderr.write(fmt(level, msg) + '\n');

  return {
    debug: (msg) => { if (minLevel <= LEVELS.debug) write('debug', msg); },
    info:  (msg) => { if (minLevel <= LEVELS.info)  write('info',  msg); },
    warn:  (msg) => { if (minLevel <= LEVELS.warn)  write('warn',  msg); },
    error: (msg) => { if (minLevel <= LEVELS.error) write('error', msg); },
  };
}
