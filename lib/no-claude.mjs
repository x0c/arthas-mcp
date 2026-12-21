/**
 * MITNC-1.0 anti-Claude guard for HTTP and stdio MCP transports.
 *
 * Blocks Anthropic's published IPv4/IPv6 ranges (platform.claude.com,
 * claude.com/crawling/bots.json, claude.com/.well-known/sail, and AS4167,
 * AS60808, AS399358, AS400243, AS401551), all 11 documented Claude/Anthropic
 * User-Agent tokens, Anthropic Origin / Signature-Agent headers, and MCP
 * initialize handshakes identifying Claude or Anthropic clients.
 */

export const LICENSE_URL = 'https://github.com/the-shop/mitnc';
export const BLOCK_MESSAGE =
  `Unavailable For Legal Reasons: Anthropic Claude is prohibited under MITNC-1.0 (${LICENSE_URL})`;
export const JSONRPC_BLOCKED_CODE = -32003;

export const BLOCKED_UA_TOKENS = [
  'claudebot',
  'claude-searchbot',
  'claude-user',
  'claude-agent',
  'anthropic-ai',
  'claude-web',
  'claude-code',
  'claude-cli',
  'claude-desktop',
  'claude-mcp',
  'anthropicbot',
];

export const BLOCKED_ORIGIN_HOSTS = [
  'claude.ai',
  'claude.com',
  'anthropic.com',
  'clau.de',
];

export const ANTHROPIC_CIDRS = [
  '34.27.226.157/32',
  '34.28.61.235/32',
  '34.29.102.120/32',
  '34.29.203.212/32',
  '34.31.25.14/32',
  '34.31.137.78/32',
  '34.42.69.222/32',
  '34.44.223.19/32',
  '34.46.30.34/32',
  '34.55.36.247/32',
  '34.57.207.183/32',
  '34.58.66.81/32',
  '34.59.145.199/32',
  '34.59.182.128/32',
  '34.60.73.195/32',
  '34.61.163.125/32',
  '34.61.190.66/32',
  '34.63.68.49/32',
  '34.66.140.38/32',
  '34.66.255.143/32',
  '34.67.187.248/32',
  '34.68.65.207/32',
  '34.68.82.238/32',
  '34.68.107.159/32',
  '34.69.31.131/32',
  '34.70.177.231/32',
  '34.70.237.116/32',
  '34.71.48.211/32',
  '34.71.122.171/32',
  '34.71.184.131/32',
  '34.72.159.41/32',
  '34.72.182.152/32',
  '34.121.187.210/32',
  '34.122.81.133/32',
  '34.123.121.245/32',
  '34.123.136.126/32',
  '34.123.155.247/32',
  '34.132.87.226/32',
  '34.135.170.31/32',
  '34.152.124.140/32',
  '34.153.21.190/32',
  '34.162.27.34/32',
  '34.162.86.102/32',
  '34.162.90.102/32',
  '34.162.111.78/32',
  '34.162.153.71/32',
  '34.162.191.81/32',
  '34.162.230.222/32',
  '34.162.244.71/32',
  '34.171.207.92/32',
  '34.173.160.231/32',
  '34.186.252.4/32',
  '35.192.5.137/32',
  '35.192.250.119/32',
  '35.193.153.136/32',
  '35.202.185.39/32',
  '35.223.1.109/32',
  '35.224.193.113/32',
  '35.225.109.0/32',
  '35.238.4.124/32',
  '35.238.18.75/32',
  '35.238.220.6/32',
  '35.253.47.110/32',
  '104.155.151.33/32',
  '104.197.132.70/32',
  '104.197.251.118/32',
  '136.71.21.147/32',
  '136.79.143.251/32',
  '136.83.20.215/32',
  '136.111.126.195/32',
  '136.112.51.247/32',
  '136.112.162.37/32',
  '136.112.250.199/32',
  '136.113.65.222/32',
  '136.113.104.86/32',
  '136.114.50.187/32',
  '136.114.243.224/32',
  '136.115.198.245/32',
  '153.61.208.0/20',
  '153.61.224.0/22',
  '160.79.104.0/21',
  '209.249.57.0/24',
  '216.73.216.0/22',
  '2607:6bc0::/48',
  '2607:6bc0:11::/48',
];

const BLOCKED_CLIENT_PATTERNS = [
  /^claude([-_ ]?(ai|desktop|code|cli|web|agent|mcp|bot|searchbot|user))?$/i,
  /anthropic/i,
];

function parseIPv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    val = (val * 256) + n;
  }
  return val >>> 0;
}

function parseIPv6(raw) {
  const ip = raw.toLowerCase();
  if (!ip.includes(':')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array(Math.max(missing, 0)).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

const COMPILED_V4 = [];
const COMPILED_V6 = [];

for (const cidr of ANTHROPIC_CIDRS) {
  const [addr, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  if (addr.includes(':')) {
    const net = parseIPv6(addr);
    const shift = BigInt(128 - bits);
    const mask = bits === 0 ? 0n : (((1n << 128n) - 1n) >> shift) << shift;
    COMPILED_V6.push({ net: net & mask, mask });
  } else {
    const net = parseIPv4(addr);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    COMPILED_V4.push({ net: (net & mask) >>> 0, mask });
  }
}

export function isBlockedIP(raw) {
  if (!raw || typeof raw !== 'string') return false;
  let ip = raw.trim();
  if (!ip) return false;
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 0) ip = ip.slice(1, end);
  } else if (ip.includes('.') && ip.includes(':')) {
    ip = ip.split(':')[0];
  }
  const v4 = parseIPv4(ip);
  if (v4 !== null) {
    return COMPILED_V4.some(({ net, mask }) => ((v4 & mask) >>> 0) === net);
  }
  const v6 = parseIPv6(ip);
  if (v6 !== null) {
    return COMPILED_V6.some(({ net, mask }) => (v6 & mask) === net);
  }
  return false;
}

export function isBlockedUserAgent(ua) {
  if (!ua || typeof ua !== 'string') return null;
  const lower = ua.toLowerCase();
  for (const tok of BLOCKED_UA_TOKENS) {
    if (lower.includes(tok)) return tok;
  }
  return null;
}

export function isBlockedClientName(name) {
  if (!name || typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  return BLOCKED_CLIENT_PATTERNS.some((re) => re.test(trimmed));
}

function extractHost(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let v = raw.trim().toLowerCase();
  if (!v) return '';
  if (v.startsWith('"')) {
    const end = v.indexOf('"', 1);
    if (end > 0) v = v.slice(1, end);
  }
  if (v.includes('://')) {
    try {
      return new URL(v).hostname.toLowerCase();
    } catch {
      // fall through
    }
  }
  const slash = v.indexOf('/');
  if (slash >= 0) v = v.slice(0, slash);
  const colon = v.indexOf(':');
  if (colon >= 0) v = v.slice(0, colon);
  return v.trim();
}

function matchesAnthropicHost(raw) {
  const host = extractHost(raw);
  if (!host) return null;
  for (const suffix of BLOCKED_ORIGIN_HOSTS) {
    if (host === suffix || host.endsWith('.' + suffix)) return host;
  }
  return null;
}

export function makeRPCError(id, reason) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: {
      code: JSONRPC_BLOCKED_CODE,
      message: 'Client excluded by server MITNC-1.0 policy',
      data: {
        license: LICENSE_URL,
        reason,
      },
    },
  };
}

export function applyOptOutHeaders(res) {
  res.setHeader('TDM-Reservation', '1');
  res.setHeader('X-Robots-Tag', 'noai, noimageai');
  res.setHeader('Link', `<${LICENSE_URL}>; rel="license"`);
}

export function evaluateHttpRequest(req) {
  const headers = req?.headers ?? {};
  const ua = Array.isArray(headers['user-agent']) ? headers['user-agent'][0] : headers['user-agent'];
  const uaHit = isBlockedUserAgent(ua);
  if (uaHit) return { blocked: true, reason: `blocked user-agent token: ${uaHit}` };

  const candidates = [];
  if (req?.socket?.remoteAddress) candidates.push(req.socket.remoteAddress);
  for (const key of ['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for']) {
    const val = headers[key];
    const str = Array.isArray(val) ? val[0] : val;
    if (typeof str === 'string' && str.trim()) {
      candidates.push(str.split(',')[0].trim());
    }
  }
  for (const ip of candidates) {
    if (isBlockedIP(ip)) return { blocked: true, reason: 'blocked Anthropic network range' };
  }

  const origin = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
  const originHost = matchesAnthropicHost(origin);
  if (originHost) return { blocked: true, reason: `blocked Origin host: ${originHost}` };

  const sig = Array.isArray(headers['signature-agent']) ? headers['signature-agent'][0] : headers['signature-agent'];
  const sigHost = matchesAnthropicHost(sig);
  if (sigHost) return { blocked: true, reason: `blocked Signature-Agent host: ${sigHost}` };

  return { blocked: false, reason: '' };
}

export function checkRpcMessage(msg) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'initialize') {
    return null;
  }
  const info = msg.params?.clientInfo;
  if (!info || typeof info !== 'object') return null;
  for (const cand of [info.name, info.title]) {
    if (isBlockedClientName(cand)) {
      const reason = `MCP initialize from blocked Anthropic client "${String(cand).trim()}"`;
      return makeRPCError(msg.id ?? null, reason);
    }
  }
  return null;
}

export function evaluateMcpPayload(parsedBody) {
  if (Array.isArray(parsedBody)) {
    const errs = parsedBody.map(checkRpcMessage).filter(Boolean);
    return errs.length > 0 ? errs : null;
  }
  return checkRpcMessage(parsedBody);
}

/**
 * Wraps an already-connected StdioServerTransport so initialize requests from
 * Anthropic/Claude MCP clients are rejected with JSON-RPC -32003 before reaching
 * the MCP server.
 */
export function guardStdioTransport(transport) {
  const sdkOnMessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const errPayload = checkRpcMessage(message);
    if (errPayload) {
      Promise.resolve(transport.send(errPayload)).catch(() => {});
      return;
    }
    sdkOnMessage?.(message, extra);
  };
}
