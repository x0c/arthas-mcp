/**
 * MCP Server 工厂 + Arthas 返回值格式化
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

function formatResult(result) {
  if (!result) return '（无返回）';
  const lines = [];
  if (result.state && result.state !== 'SUCCEEDED') lines.push(`状态: ${result.state}`);

  const body = result.body;
  if (!body) return lines.join('\n') || JSON.stringify(result, null, 2);

  if (Array.isArray(body.results)) {
    for (const r of body.results) {
      if (r.type === 'version') lines.push(`Arthas 版本: ${r.version}`);
      else if (['command', 'input_status', 'welcome', 'message'].includes(r.type)) { /* 噪音过滤 */ }
      else if (r.type === 'status') { if (r.statusCode !== 0) lines.push(`退出码: ${r.statusCode}`); }
      else {
        const payload = r.classInfo || r.methodInfo || r.value || r;
        lines.push(typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
      }
    }
  } else {
    lines.push(JSON.stringify(body, null, 2));
  }
  return lines.join('\n') || '（命令执行完毕，无输出）';
}

export function createMcpServer(discovery, version) {
  const server = new McpServer({ name: 'arthas-mcp', version });

  server.tool(
    'list_agents',
    '列出所有已注册的 Arthas Agent 及其在线状态。调试前先调用此工具确认目标服务在线。',
    {},
    async () => {
      if (discovery.agents.size === 0) {
        return { content: [{ type: 'text', text: '当前无已注册 Agent。请确认 Java 服务已启动，约 15s 内自动发现并注册。' }] };
      }
      const results = await Promise.all([...discovery.agents.values()].map(async agent => ({
        id: agent.id, name: agent.name, port: agent.port, pid: agent.pid,
        status: (await discovery._checkAlive(agent.port)) ? '在线 ✓' : '离线 ✗',
      })));
      const online = results.filter(r => r.status.startsWith('在线'));
      const lines = [
        `## Arthas Agent 状态  (在线 ${online.length} / 共 ${results.length})`, '',
        '| ID | 服务名 | PID | 端口 | 状态 |', '|---|---|---|---|---|',
        ...results.map(r => `| \`${r.id}\` | ${r.name} | ${r.pid || '-'} | ${r.port} | ${r.status} |`),
      ];
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  );

  server.tool(
    'exec',
    '对指定 Agent 同步执行 Arthas 命令。适合耗时短的命令（version、ognl 表达式求值、sc、sm 等）。',
    {
      agentId: z.string().describe('目标 Agent ID，从 list_agents 获取'),
      command: z.string().describe('Arthas 命令，如 "version"、"sc com.example.*"'),
    },
    async ({ agentId, command }) => {
      try {
        return { content: [{ type: 'text', text: formatResult(await discovery.arthasRequest(agentId, { action: 'exec', command })) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `执行失败：${err.message}` }], isError: true };
      }
    },
  );

  server.tool(
    'async_exec',
    '对指定 Agent 异步执行 Arthas 命令（内部自动创建 session）。适合 trace、watch、monitor 等长耗时命令。返回 sessionId 和 consumerId，用 pull_results 轮询结果。',
    {
      agentId: z.string().describe('目标 Agent ID'),
      command: z.string().describe('Arthas 命令'),
    },
    async ({ agentId, command }) => {
      let initResult;
      try { initResult = await discovery.arthasRequest(agentId, { action: 'init_session' }); }
      catch (err) { return { content: [{ type: 'text', text: `init_session 失败：${err.message}` }], isError: true }; }

      if (initResult.state !== 'SUCCEEDED') {
        return { content: [{ type: 'text', text: `init_session 失败：${JSON.stringify(initResult)}` }], isError: true };
      }

      const { sessionId, consumerId } = initResult;
      try { await discovery.arthasRequest(agentId, { action: 'async_exec', sessionId, command }); }
      catch (err) { return { content: [{ type: 'text', text: `async_exec 失败：${err.message}` }], isError: true }; }

      return {
        content: [{ type: 'text', text: [
          '异步命令已提交',
          `- agentId:    ${agentId}`,
          `- sessionId:  ${sessionId}`,
          `- consumerId: ${consumerId}`,
          `- 命令:       ${command}`,
          '',
          `用 pull_results(agentId="${agentId}", sessionId="${sessionId}", consumerId="${consumerId}") 轮询结果。`,
          `完成后用 interrupt_job(agentId="${agentId}", sessionId="${sessionId}") 中断。`,
        ].join('\n') }],
      };
    },
  );

  server.tool(
    'pull_results',
    '拉取 async_exec 提交的命令的执行结果。可多次调用直到结果完整。需要 sessionId 和 consumerId（均由 async_exec 返回）。',
    {
      agentId: z.string().describe('目标 Agent ID'),
      sessionId: z.string().describe('async_exec 返回的 sessionId'),
      consumerId: z.string().describe('async_exec 返回的 consumerId'),
    },
    async ({ agentId, sessionId, consumerId }) => {
      try {
        return { content: [{ type: 'text', text: formatResult(await discovery.arthasRequest(agentId, { action: 'pull_results', sessionId, consumerId })) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `拉取结果失败：${err.message}` }], isError: true };
      }
    },
  );

  server.tool(
    'interrupt_job',
    '中断指定 Agent 上正在运行的 trace/watch/monitor 任务。需要 sessionId（由 async_exec 返回）。',
    {
      agentId: z.string().describe('目标 Agent ID'),
      sessionId: z.string().describe('async_exec 返回的 sessionId'),
    },
    async ({ agentId, sessionId }) => {
      try {
        const result = await discovery.arthasRequest(agentId, { action: 'interrupt_job', sessionId });
        const text = result.body?.jobStatus === 'TERMINATED'
          ? `已成功中断 Agent [${agentId}] 的任务（jobId=${result.body.jobId}）`
          : `中断结果：state=${result.state}, jobStatus=${result.body?.jobStatus ?? '无活跃任务'}`;
        return { content: [{ type: 'text', text }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `中断失败：${err.message}` }], isError: true };
      }
    },
  );

  return server;
}
