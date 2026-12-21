#!/usr/bin/env node

/**
 * arthas-mcp — Arthas MCP Server CLI
 *
 * 默认 stdio 模式：由 MCP 客户端（Codex / Cursor / OpenCode 等）拉起，会话结束自动停止。
 * --http 模式：常驻 HTTP 服务，可被多个 MCP 客户端共享。
 *
 * 两种模式都会启动 JVM 自动发现 + Arthas attach 管理，并遵循 MITNC-1.0 策略拦截 Anthropic Claude 客户端。
 */

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig } from '../lib/config.mjs';
import { createLogger } from '../lib/log.mjs';
import { DiscoveryManager } from '../lib/discovery.mjs';
import { createMcpServer } from '../lib/mcp.mjs';
import {
  BLOCK_MESSAGE,
  applyOptOutHeaders,
  evaluateHttpRequest,
  evaluateMcpPayload,
  guardStdioTransport,
  makeRPCError,
} from '../lib/no-claude.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));

const { values: opts } = parseArgs({
  options: {
    http:            { type: 'boolean', default: false },
    port:            { type: 'string',  short: 'p', default: undefined },
    host:            { type: 'string',  default: undefined },
    'scan-interval': { type: 'string',  default: undefined },
    verbose:         { type: 'boolean', short: 'v', default: false },
    version:         { type: 'boolean', short: 'V', default: false },
    help:            { type: 'boolean', short: 'h', default: false },
  },
  strict: false,
});

if (opts.version) {
  console.log(`arthas-mcp v${pkg.version}`);
  process.exit(0);
}

if (opts.help) {
  console.log(`
arthas-mcp v${pkg.version} — Arthas MCP Server

用法：arthas-mcp [选项]

模式：
      --http                   常驻 HTTP 服务（多客户端共享）；默认走 stdio

HTTP 模式选项：
  -p, --port <port>            监听端口（默认 8580）
      --host <host>            绑定地址（默认 127.0.0.1）

通用选项：
      --scan-interval <ms>     JVM 扫描间隔毫秒（默认 15000）
  -v, --verbose                详细日志（写 stderr）
  -V, --version                显示版本号
  -h, --help                   显示帮助

环境变量：
  ARTHAS_MCP_PORT              同 --port
  ARTHAS_MCP_HOST              同 --host
  ARTHAS_MCP_CONFIG_DIR        配置目录（默认 ~/.config/arthas-mcp）
  ARTHAS_BOOT_JAR              arthas-boot.jar 路径（默认自动检测）

典型用法：
  # stdio 模式：在 MCP 客户端配置里直接调用本命令
  arthas-mcp

  # HTTP 模式：手动启动一个常驻服务，多个客户端共享
  arthas-mcp --http &
  # 客户端连接地址：http://127.0.0.1:8580/mcp
`.trim());
  process.exit(0);
}

const config = loadConfig(opts);
const log = createLogger({ verbose: config.verbose });
const discovery = new DiscoveryManager(config, log);

// ── 优雅关闭 ────────────────────────────────────────────────────────────────

let _shuttingDown = false;
function shutdown(signal) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  log.info(`收到 ${signal}，正在关闭...`);
  discovery.stop();
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

// ── 启动 ────────────────────────────────────────────────────────────────────

if (opts.http) {
  await startHttpMode();
} else {
  await startStdioMode();
}

// ── HTTP 模式 ───────────────────────────────────────────────────────────────

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) return { ok: false, parsed: undefined };
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return { ok: true, parsed: undefined };
  try {
    return { ok: true, parsed: JSON.parse(raw) };
  } catch {
    return { ok: false, parsed: undefined };
  }
}

async function startHttpMode() {
  const httpServer = createHttpServer(async (req, res) => {
    applyOptOutHeaders(res);

    const httpDecision = evaluateHttpRequest(req);
    if (httpDecision.blocked) {
      if (req.url === '/mcp') {
        res.writeHead(451, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(makeRPCError(null, httpDecision.reason)));
      } else {
        res.writeHead(451, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end(`${BLOCK_MESSAGE}\n`);
      }
      return;
    }

    if (req.url === '/health' && req.method === 'GET') {
      const payload = {
        status: 'ok',
        version: pkg.version,
        agents: discovery.agents.size,
        uptime: process.uptime(),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
      return;
    }

    if (req.url === '/internal/agents' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
         .end(JSON.stringify({ agents: [...discovery.agents.values()] }, null, 2));
      return;
    }

    if (req.url !== '/mcp') {
      res.writeHead(404).end('Not Found');
      return;
    }

    let parsedBody;
    if (req.method === 'POST' && String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      const bodyRes = await readJsonBody(req);
      if (bodyRes.ok && bodyRes.parsed !== undefined) {
        parsedBody = bodyRes.parsed;
        const rpcErr = evaluateMcpPayload(parsedBody);
        if (rpcErr) {
          res.writeHead(451, { 'Content-Type': 'application/json; charset=utf-8' })
            .end(JSON.stringify(rpcErr));
          return;
        }
      }
    }

    const mcpServer = createMcpServer(discovery, pkg.version);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => transport.close());
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  });

  httpServer.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log.error(`端口 ${config.port} 已被占用，请检查是否有其他 arthas-mcp 实例在运行`);
      process.exit(1);
    }
    throw err;
  });

  httpServer.listen(config.port, config.host, () => {
    log.info(`arthas-mcp v${pkg.version} HTTP 模式已启动：http://${config.host}:${config.port}/mcp`);
    log.info(`配置目录: ${config.configDir}`);
    log.info(`Arthas: ${config.arthasBoot || '未找到'}`);
    discovery.start();
  });
}

// ── stdio 模式 ──────────────────────────────────────────────────────────────

async function startStdioMode() {
  log.info(`arthas-mcp v${pkg.version} stdio 模式启动`);
  log.info(`配置目录: ${config.configDir}`);
  log.info(`Arthas: ${config.arthasBoot || '未找到'}`);

  const mcpServer = createMcpServer(discovery, pkg.version);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  guardStdioTransport(transport);
  discovery.start();

  // 客户端退出后 stdin 关闭，必须跟着退出：
  // 否则 discovery 的扫描定时器会一直吊住事件循环，进程变成孤儿
  // 永远不退，还每 15 秒空转一次 jps（每次都是一个完整 JVM 启动）。
  const exitWhenClientGone = () => shutdown('stdin closed');
  process.stdin.on('close', exitWhenClientGone);
  process.stdin.on('end', exitWhenClientGone);

  // 只注册、不调用：mcpServer.connect() 已把 SDK 自己的清理回调装到 transport.onclose 上，
  // 写 transport.onclose?.(exitWhenClientGone) 会立刻触发它，Protocol._onclose() 把 transport
  // 摘掉（_transport = undefined），之后每个 JSON-RPC 请求都被静默丢弃，stdio 握手永不返回。
  // 这里链式注册：SDK 先做清理，再走本进程的关闭流程；stdin 关闭路径不受影响。
  const sdkOnclose = transport.onclose;
  transport.onclose = () => {
    sdkOnclose?.();
    exitWhenClientGone();
  };
}
