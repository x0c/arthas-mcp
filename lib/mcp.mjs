/**
 * MCP Server 工厂 + Arthas 返回值格式化
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

// ── 格式化 ──────────────────────────────────────────────────────────────────

// 单次结果的最大字符数：超出截断，避免超长输出（如整个 bean dump）烧尽上下文
const MAX_OUTPUT = 15000;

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
      else if (r.type === 'status') {
        // 失败时必须带上 message：Arthas 会把异常摘要（ognl 报错/方法抛出的异常）放在这里；
        // 只回「退出码: -1」会迫使调用方再挂 watch + pull_results 才能看到原因
        if (r.statusCode !== 0) lines.push(`退出码: ${r.statusCode}${r.message ? `\n${r.message}` : ''}`);
      }
      else if (r.type === 'jad' && r.source) {
        // jad 只取反编译源码；mappings 行号映射表是纯噪音，丢弃
        lines.push(r.source);
      }
      else {
        const payload = r.classInfo || r.methodInfo || r.value || r;
        lines.push(typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
      }
    }
  } else {
    lines.push(JSON.stringify(body, null, 2));
  }
  let text = lines.join('\n');
  if (!text) return '（命令执行完毕，无输出）';
  if (text.length > MAX_OUTPUT) {
    text = text.slice(0, MAX_OUTPUT) + `\n\n…（输出超过 ${MAX_OUTPUT} 字符已截断；可用管道精确过滤，如 \`jad --source-only 类名 | grep -A 5 方法名\`）`;
  }
  return text;
}

// pull_results 里无诊断价值的噪音类型；出现其余类型即视为有真实结果
const PULL_NOISE_TYPES = ['message', 'welcome', 'input_status', 'command'];

function hasUsefulResults(result) {
  const rs = result?.body?.results;
  return Array.isArray(rs) && rs.some(r => r && !PULL_NOISE_TYPES.includes(r.type));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── MCP Server 创建 ─────────────────────────────────────────────────────────

export function createMcpServer(discovery, version) {
  const server = new McpServer({ name: 'arthas-mcp', version });

  // list_agents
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

  // exec
  server.tool(
    'exec',
    [
      '对指定 Agent 同步执行 Arthas 命令。适合耗时短的命令（version、ognl 表达式求值、sc、sm、jad 等）。',
     '命令失败（ognl 表达式错误、方法抛异常等）时返回退出码及异常摘要，无需额外挂 watch 就能直接看到原因。',
     '',
      '示例：',
     '- command: "sc -d com.example.MyService"（查类加载器）',
     '- command: "ognl @com.example.SpringUtil@getBean(@com.example.MyService@class).getStatus()"（无登录态直调业务方法）',
     '- command: "jad --source-only com.example.MyService | head -60"（看反编译源码，支持管道过滤）',
   ].join('\n'),
    {
      agentId: z.string().describe('目标 Agent ID，从 list_agents 获取'),
      command: z.string().describe('完整 Arthas 命令字符串（含命令名本身），如 "version"、"sc com.example.*"'),
    },
    async ({ agentId, command }) => {
      try {
        return { content: [{ type: 'text', text: formatResult(await discovery.arthasRequest(agentId, { action: 'exec', command })) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `执行失败：${err.message}` }], isError: true };
      }
    },
  );

  // async_exec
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
          '注意：带 -n 次数限制的命令收满后自动结束，无需 interrupt；仅持续型命令（watch -f、monitor、无自然结束的 trace）才需要用 interrupt_job(agentId, sessionId) 手动中断。',
        ].join('\n') }],
      };
    },
  );

  // pull_results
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

  // watch_and_trigger：一步完成「挂观察点 → 触发 → 收结果」，替代 async_exec + exec + pull_results 三步往返
  server.tool(
    'watch_and_trigger',
    [
      '一步完成「挂观察点 → 触发一次调用 → 拿回观察结果」：服务端自动提交观察命令、执行触发命令、轮询收集结果并清理会话。',
      '适合想看某个方法被真实调用时的入参/返回值/异常现场（watch）、调用链耗时（trace）、调用栈（stack）的场景。',
      '',
      '示例：',
      '- watchCommand: "watch com.example.MyService updateStatus \'{params, returnObj, throwExp}\' -x 2 -n 1"',
      '- triggerCommand: "ognl @com.example.SpringUtil@getBean(@com.example.MyService@class).updateStatus(#req)"（先构造入参再直调）',
    ].join('\n'),
    {
      agentId: z.string().describe('目标 Agent ID，从 list_agents 获取'),
      watchCommand: z.string().describe('观察命令（watch/trace/stack/tt），建议带 -n 1 收满自动结束'),
      triggerCommand: z.string().describe('触发命令（通常为 ognl 直调目标方法），在观察命令生效后执行'),
      waitMs: z.number().optional().describe('等待观察结果的最长时间（毫秒），默认 15000，上限 120000'),
    },
    async ({ agentId, watchCommand, triggerCommand, waitMs }) => {
      const timeout = Math.min(Math.max(waitMs ?? 15000, 1000), 120000);

      let initResult;
      try { initResult = await discovery.arthasRequest(agentId, { action: 'init_session' }); }
      catch (err) { return { content: [{ type: 'text', text: `init_session 失败：${err.message}` }], isError: true }; }
      const { sessionId, consumerId } = initResult;

      try { await discovery.arthasRequest(agentId, { action: 'async_exec', sessionId, command: watchCommand }); }
      catch (err) { return { content: [{ type: 'text', text: `观察命令提交失败：${err.message}` }], isError: true }; }

      // 等类增强生效（首次约几百毫秒），再触发
      await sleep(800);

      let triggerText;
      try { triggerText = formatResult(await discovery.arthasRequest(agentId, { action: 'exec', command: triggerCommand }, timeout)); }
      catch (err) { triggerText = `触发命令执行失败：${err.message}`; }

      // 轮询收集观察结果（方法被调用且 watch 捕获后，会出现非噪音类型的结果）
      let watchText = null;
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        await sleep(500);
        let pulled;
        try { pulled = await discovery.arthasRequest(agentId, { action: 'pull_results', sessionId, consumerId }); }
        catch { continue; }
        if (hasUsefulResults(pulled)) { watchText = formatResult(pulled); break; }
      }

      // 清理（-n 1 类任务已自动结束；interrupt 幂等，兜底清掉持续型命令）
      try { await discovery.arthasRequest(agentId, { action: 'interrupt_job', sessionId }); } catch { /* 忽略 */ }

      const parts = [];
      if (watchText) {
        parts.push('## 观察结果（watch 命中）', watchText, '');
      } else {
        parts.push(`## 观察结果：等待 ${timeout}ms 内未捕获到方法调用`,
          '可能原因：触发命令未真正调用目标方法 / 类名方法名不匹配 / 方法被内联。', '');
      }
      parts.push('## 触发命令输出', triggerText);
      return { content: [{ type: 'text', text: parts.join('\n') }] };
    },
  );

  // interrupt_job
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
