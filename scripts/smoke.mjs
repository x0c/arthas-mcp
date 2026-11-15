#!/usr/bin/env node
/**
 * 回归测试（CI 与本地共用，跨平台，不依赖 bash/timeout）：
 *  1) stdio 握手：initialize / tools/list / tools/call 必须正常返回。
 *     这条守住 transport 生命周期：若有人再次「调用」而非「注册」transport.onclose，
 *     SDK 的 Protocol._onclose() 会摘掉 transport，握手永远不返回，本测试 20s 内失败。
 *  2) 孤儿泄漏：stdin 关闭后进程必须在 5 秒内自行退出（exit=0）。
 * 全部使用临时配置目录，不触碰 ~/.config/arthas-mcp。
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'cli', 'arthas-mcp.mjs');
const HANDSHAKE_TIMEOUT = 20_000;
const EXIT_TIMEOUT = 5_000;

// 期望的工具面：名称 → 入参属性（必填项另列）
const EXPECTED_TOOLS = {
  list_agents:       { props: [], required: [] },
  exec:              { props: ['agentId', 'command'], required: ['agentId', 'command'] },
  watch_and_trigger: { props: ['agentId', 'triggerCommand', 'waitMs', 'watchCommand'], required: ['agentId', 'triggerCommand', 'watchCommand'] },
  async_exec:        { props: ['agentId', 'command'], required: ['agentId', 'command'] },
  pull_results:      { props: ['agentId', 'consumerId', 'sessionId'], required: ['agentId', 'consumerId', 'sessionId'] },
  interrupt_job:     { props: ['agentId', 'sessionId'], required: ['agentId', 'sessionId'] },
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms 内无响应）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// ── 1. stdio 握手 ───────────────────────────────────────────────────────────

async function checkHandshake() {
  const configDir = mkdtempSync(join(tmpdir(), 'arthas-mcp-smoke-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, ARTHAS_MCP_CONFIG_DIR: configDir },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'arthas-mcp-smoke', version: '1.1.0' });
  try {
    await withTimeout(client.connect(transport), HANDSHAKE_TIMEOUT, 'initialize');

    const info = client.getServerVersion();
    assert(info?.name === 'arthas-mcp', `initialize serverInfo.name 期望 arthas-mcp，实际 ${JSON.stringify(info)}`);

    const { tools } = await withTimeout(client.listTools(), HANDSHAKE_TIMEOUT, 'tools/list');
    const names = tools.map(t => t.name).sort();
    const expectedNames = Object.keys(EXPECTED_TOOLS).sort();
    assert(JSON.stringify(names) === JSON.stringify(expectedNames),
      `tools/list 名称不匹配：期望 ${expectedNames.join(',')}，实际 ${names.join(',')}`);

    for (const tool of tools) {
      const want = EXPECTED_TOOLS[tool.name];
      assert(tool.inputSchema?.type === 'object', `${tool.name} 的 inputSchema.type 不是 object`);
      assert(typeof tool.description === 'string' && tool.description.trim(), `${tool.name} 缺少 description`);
      const props = Object.keys(tool.inputSchema.properties ?? {}).sort();
      const required = [...(tool.inputSchema.required ?? [])].sort();
      assert(JSON.stringify(props) === JSON.stringify(want.props),
        `${tool.name} 入参属性不匹配：期望 ${want.props.join(',')}，实际 ${props.join(',')}`);
      assert(JSON.stringify(required) === JSON.stringify(want.required),
        `${tool.name} 必填项不匹配：期望 ${want.required.join(',')}，实际 ${required.join(',')}`);
    }

    const res = await withTimeout(client.callTool({ name: 'list_agents', arguments: {} }), HANDSHAKE_TIMEOUT, 'tools/call list_agents');
    assert(res.isError !== true, `tools/call list_agents 返回 isError`);
    const text = res.content?.[0]?.text;
    assert(typeof text === 'string' && text.trim().length > 0, 'tools/call list_agents 无文本内容');

    console.log(`OK: stdio 握手通过（serverInfo=${info.name} v${info.version}，${tools.length} 个工具，list_agents="${text.split('\n')[0].slice(0, 40)}…"）`);
  } finally {
    await client.close().catch(() => {});
    rmSync(configDir, { recursive: true, force: true });
  }
}

// ── 2. 孤儿泄漏回归 ─────────────────────────────────────────────────────────

function checkExitOnStdinClose() {
  const configDir = mkdtempSync(join(tmpdir(), 'arthas-mcp-smoke-'));
  const child = spawn(process.execPath, [entry], {
    stdio: ['pipe', 'ignore', 'ignore'],
    env: { ...process.env, ARTHAS_MCP_CONFIG_DIR: configDir },
  });

  return new Promise((resolve, reject) => {
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      rmSync(configDir, { recursive: true, force: true });
      reject(new Error('进程在 stdin 关闭 5 秒后仍未退出（孤儿泄漏回归）'));
    }, EXIT_TIMEOUT);

    child.stdin.end();
    child.on('exit', (code) => {
      clearTimeout(killer);
      rmSync(configDir, { recursive: true, force: true });
      if (code !== 0) reject(new Error(`进程未以 0 退出（exit=${code}）`));
      else resolve(code);
    });
  });
}

// ── main ────────────────────────────────────────────────────────────────────

try {
  await checkHandshake();
  const code = await checkExitOnStdinClose();
  console.log(`OK: 进程已随 stdin 关闭自行退出 (exit=${code})`);
  console.log('SMOKE PASS');
} catch (err) {
  console.error(`FAIL: ${err.message}`);
  process.exit(1);
}
