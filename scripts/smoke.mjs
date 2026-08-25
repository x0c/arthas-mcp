#!/usr/bin/env node
/**
 * 孤儿泄漏回归测试：stdin 关闭后进程必须在 5 秒内自行退出，否则判失败。
 * 跨平台（不依赖 bash/timeout），本地与 CI 共用。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const child = spawn(process.execPath, [join(root, 'cli', 'arthas-mcp.mjs')], {
  stdio: ['pipe', 'ignore', 'inherit'],
});

const killer = setTimeout(() => {
  child.kill('SIGKILL');
  console.error('FAIL: 进程在 stdin 关闭 5 秒后仍未退出（孤儿泄漏回归）');
  process.exit(1);
}, 5000);

child.stdin.end();
child.on('exit', (code) => {
  clearTimeout(killer);
  console.log(`OK: 进程已随 stdin 关闭自行退出 (exit=${code})`);
});
