/**
 * 配置解析与自动检测
 *
 * 优先级：CLI 参数 > 环境变量 > 配置文件 > 默认值
 */

import { existsSync, readFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = homedir();

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8580,
  scanInterval: 15_000,
  attachTimeout: 30,
  requestTimeout: 30_000,
  portMin: 18500,
  portMax: 18700,
  stripPrefixes: [],
};

export function resolveConfigDir() {
  if (process.env.ARTHAS_MCP_CONFIG_DIR) return process.env.ARTHAS_MCP_CONFIG_DIR;
  return join(HOME, '.config', 'arthas-mcp');
}

export function findArthasBoot() {
  if (process.env.ARTHAS_BOOT_JAR && existsSync(process.env.ARTHAS_BOOT_JAR)) {
    return process.env.ARTHAS_BOOT_JAR;
  }

  const arthasLib = join(HOME, '.arthas', 'lib');
  if (!existsSync(arthasLib)) return null;

  let versions;
  try { versions = readdirSync(arthasLib); } catch { return null; }

  const sorted = versions
    .filter(d => /^\d+\.\d+/.test(d))
    .sort((a, b) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pb[i] || 0) - (pa[i] || 0);
        if (diff !== 0) return diff;
      }
      return 0;
    });

  for (const ver of sorted) {
    const bootJar = join(arthasLib, ver, 'arthas', 'arthas-boot.jar');
    if (existsSync(bootJar)) return bootJar;
  }
  return null;
}

export function loadAliases(configDir) {
  const aliasFile = join(configDir, 'aliases.json');
  if (!existsSync(aliasFile)) return {};
  try {
    return JSON.parse(readFileSync(aliasFile, 'utf-8'));
  } catch {
    return {};
  }
}

export function loadConfig(cliOpts = {}) {
  const configDir = resolveConfigDir();
  if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true });

  let fileConfig = {};
  const configFile = join(configDir, 'config.json');
  if (existsSync(configFile)) {
    try { fileConfig = JSON.parse(readFileSync(configFile, 'utf-8')); } catch { /* 忽略损坏配置 */ }
  }

  const envOverrides = {};
  if (process.env.ARTHAS_MCP_PORT) envOverrides.port = Number(process.env.ARTHAS_MCP_PORT);
  if (process.env.ARTHAS_MCP_HOST) envOverrides.host = process.env.ARTHAS_MCP_HOST;

  const cliOverrides = {};
  if (cliOpts.port !== undefined) cliOverrides.port = Number(cliOpts.port);
  if (cliOpts.host !== undefined) cliOverrides.host = cliOpts.host;
  if (cliOpts['scan-interval'] !== undefined) cliOverrides.scanInterval = Number(cliOpts['scan-interval']);
  if (cliOpts.verbose !== undefined) cliOverrides.verbose = cliOpts.verbose;

  const arthasBoot = findArthasBoot();

  return {
    ...DEFAULTS,
    ...fileConfig,
    ...envOverrides,
    ...cliOverrides,
    configDir,
    arthasBoot,
    stateFile: join(configDir, 'state.json'),
  };
}
