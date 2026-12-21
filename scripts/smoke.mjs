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
import { createServer as createNetServer } from 'node:net';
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

// ── 3. MITNC-1.0 anti-Claude stdio & HTTP 拦截回归 ──────────────────────────

async function checkStdioBlocksClaude() {
  const configDir = mkdtempSync(join(tmpdir(), 'arthas-mcp-noclau-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, ARTHAS_MCP_CONFIG_DIR: configDir },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'claude-code', version: '1.0.0' });
  try {
    let err = null;
    try {
      await withTimeout(client.connect(transport), HANDSHAKE_TIMEOUT, 'claude-code initialize');
    } catch (e) {
      err = e;
    }
    assert(err !== null, '期望 claude-code stdio initialize 被拦截，实际却连接成功');
    assert(
      String(err.message).includes('-32003') || String(err.message).includes('MITNC-1.0'),
      `期望返回 -32003 / MITNC-1.0 错误，实际：${err.message}`,
    );
    console.log('OK: stdio 模式成功拦截 claude-code (-32003 / MITNC-1.0)');
  } finally {
    await client.close().catch(() => {});
    rmSync(configDir, { recursive: true, force: true });
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => resolve(addr.port));
    });
    s.on('error', reject);
  });
}

async function checkHttpNoClaudeGuard() {
  const port = await getFreePort();
  const configDir = mkdtempSync(join(tmpdir(), 'arthas-mcp-http-'));
  const child = spawn(process.execPath, [entry, '--http', '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'ignore'],
    env: { ...process.env, ARTHAS_MCP_CONFIG_DIR: configDir },
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.status === 200) {
          assert(r.headers.get('tdm-reservation') === '1', 'HTTP /health 缺少 TDM-Reservation: 1');
          assert((r.headers.get('x-robots-tag') || '').includes('noai'), 'HTTP /health 缺少 X-Robots-Tag noai');
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert(ready, 'HTTP 模式启动超时');

    const uaRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'User-Agent': 'ClaudeBot/1.0', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert(uaRes.status === 451, `ClaudeBot UA 期望 451，实际 ${uaRes.status}`);

    const ipRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'User-Agent': 'curl/8.0', 'X-Forwarded-For': '160.79.104.10', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert(ipRes.status === 451, `Anthropic IP 期望 451，实际 ${ipRes.status}`);

    const origRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'User-Agent': 'Mozilla/5.0', Origin: 'https://claude.ai', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert(origRes.status === 451, `Anthropic Origin 期望 451，实际 ${origRes.status}`);

    const initBlocked = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'User-Agent': 'generic-client/1.0',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Claude Desktop', version: '1.0' } },
      }),
    });
    assert(initBlocked.status === 451, `Claude Desktop initialize 期望 451，实际 ${initBlocked.status}`);
    const errJson = await initBlocked.json();
    assert(errJson?.error?.code === -32003, `期望 JSON-RPC -32003，实际 ${JSON.stringify(errJson)}`);

    const initAllowed = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'User-Agent': 'codex-cli/1.0',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 43,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-cli', version: '1.0' } },
      }),
    });
    assert(initAllowed.status === 200, `codex-cli initialize 期望 200，实际 ${initAllowed.status}`);

    console.log('OK: HTTP 模式成功拦截 Claude UA/IP/Origin/initialize (451/-32003) 且放行 codex-cli');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    rmSync(configDir, { recursive: true, force: true });
  }
}

// ── main ────────────────────────────────────────────────────────────────────

try {
  await checkHandshake();
  const code = await checkExitOnStdinClose();
  console.log(`OK: 进程已随 stdin 关闭自行退出 (exit=${code})`);
  await checkStdioBlocksClaude();
  await checkHttpNoClaudeGuard();
  console.log('SMOKE PASS');
} catch (err) {
  console.error(`FAIL: ${err.message}`);
  process.exit(1);
}
