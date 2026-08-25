/**
 * JVM 自动发现 + Arthas 生命周期管理
 *
 * 每个扫描周期：jps 扫描 → 黑名单过滤 → 提取服务名 → attach Arthas → 管理端口
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { loadAliases } from './config.mjs';

const execFileAsync = promisify(execFile);

const BLACKLIST = [
  'com.intellij.idea.Main', 'com.intellij.', 'org.jetbrains.',
  'org.gradle.launcher.daemon', 'org.gradle.wrapper', 'GradleDaemon', 'GradleWorkerMain',
  'org.apache.maven.wrapper', 'org.codehaus.plexus.classworlds.launcher.Launcher',
  'org.apache.maven.surefire', 'surefirebooter', 'mvnd',
  'sun.tools.',
  'arthas-boot.jar', 'arthas-core', 'arthas-client',
  'kotlin.daemon', 'KotlinCompileDaemon', 'RemoteMavenServer',
  'org.fusesource.jansi',
  'org.eclipse.equinox', 'org.eclipse.jdt', 'redhat.java',
  'java-language-server', 'vscode', '.antigravity',
];

function extractServiceName(args) {
  const cpMatches = args.match(/[\w._-]+[/\\]target[/\\]classes/g);
  if (cpMatches) {
    const names = cpMatches.map(m => m.replace(/[/\\]target[/\\]classes/, ''));
    const hostModule = names.find(n => n.endsWith('-host'));
    if (hostModule) return hostModule;
    return names[0];
  }

  const jarMatch = args.match(/-jar\s+"?([^"\s]+)/);
  if (jarMatch) {
    let name = basename(jarMatch[1].replace(/\\/g, '/'));
    if (name.endsWith('.jar')) {
      return name.replace(/\.jar$/, '').replace(/-\d+\.\d+.*$/, '');
    }
  }

  const classMatch = args.match(/[\w.]+\.[A-Z]\w*$/);
  if (classMatch) {
    const parts = classMatch[0].split('.');
    return parts[parts.length - 1];
  }

  return null;
}

function simplifyToId(name, aliases, stripPrefixes) {
  if (aliases[name]) return aliases[name];
  let id = name;
  for (const prefix of stripPrefixes) {
    if (id.startsWith(prefix)) id = id.slice(prefix.length);
  }
  return id.replace(/-host$/, '');
}

export class DiscoveryManager {
  constructor(config, log) {
    this.config = config;
    this.log = log;
    this.agents = new Map();
    this.trackedPids = new Map();
    this.usedPorts = new Set();
    this.activeIds = new Set();
    // 正在 attach 中的 PID 集合，避免 scan 间隔 < attach 耗时导致重复 attach
    this.attachingPids = new Set();
    this.aliases = {};
    this._timer = null;
  }

  start() {
    this._loadState();
    this.aliases = loadAliases(this.config.configDir);
    this.log.info(`JVM 自动发现已启动（间隔 ${this.config.scanInterval / 1000}s）`);
    if (!this.config.arthasBoot) {
      this.log.warn('未找到 arthas-boot.jar，自动 attach 将不可用。请安装 Arthas 或设置 ARTHAS_BOOT_JAR 环境变量');
    }
    this._scan().catch(err => this.log.error(`首次扫描异常: ${err.message}`));
    this._timer = setInterval(() => {
      this._scan().catch(err => this.log.error(`扫描周期异常: ${err.message}`));
    }, this.config.scanInterval);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async _scan() {
    this.aliases = loadAliases(this.config.configDir);

    const pids = await this._getJavaPids();
    const currentPids = new Map();

    for (const pid of pids) {
      const args = await this._getProcessArgs(pid);
      if (!args) continue;
      if (BLACKLIST.some(p => args.includes(p))) continue;
      // 跨平台 java 启动器判定：容忍引号包裹的完整路径与 Windows 的反斜杠/java(w).exe
      if (!/(^|[\s"\/\\])javaw?(\.exe)?["\s]/.test(args)) continue;
      currentPids.set(pid, args);
    }

    this._cleanDeadProcesses(currentPids);
    await this._discoverNewProcesses(currentPids);
  }

  _cleanDeadProcesses(currentPids) {
    for (const [pid, info] of this.trackedPids) {
      if (!currentPids.has(pid) || !this._isPidAlive(pid)) {
        this.log.info(`进程消失：PID=${pid}，注销 ${info.id}`);
        this.agents.delete(info.id);
        this.usedPorts.delete(info.port);
        this.activeIds.delete(info.id);
        this.trackedPids.delete(pid);
        this._saveState();
      }
    }
  }

  async _discoverNewProcesses(currentPids) {
    for (const [pid, args] of currentPids) {
      // attach 中的 PID 直接跳过，避免重复 attach（attach 可能持续 30s+，scan 间隔仅 15s）
      if (this.attachingPids.has(pid)) continue;

      const existing = this.trackedPids.get(pid);

      if (existing) {
        if (!(await this._checkAlive(existing.port))) {
          this.log.info(`Arthas 掉线，重新 attach: ${existing.id} (PID=${pid})`);
          this.attachingPids.add(pid);
          try {
            await this._attachWithRetry(pid, existing.port, existing.id);
          } finally {
            this.attachingPids.delete(pid);
          }
        }
        continue;
      }

      if (!this.config.arthasBoot) continue;

      const serviceName = extractServiceName(args);
      if (!serviceName) continue;

      const baseId = simplifyToId(serviceName, this.aliases, this.config.stripPrefixes || []);
      const agentId = this._ensureUniqueId(baseId);
      const port = this._allocatePort();
      if (port === null) {
        this.log.warn(`端口池耗尽，跳过 ${agentId} (PID=${pid})`);
        continue;
      }

      this.log.info(`发现新 Java 服务：${agentId} (name=${serviceName}, PID=${pid})`);

      // 立即占位 attachingPids + activeIds，防止下一轮 scan 走重复路径
      this.attachingPids.add(pid);
      this.activeIds.add(agentId);

      try {
        if (await this._attachWithRetry(pid, port, agentId)) {
          const agent = {
            id: agentId, name: serviceName, port, pid,
            source: 'auto-discovery',
            registeredAt: new Date().toISOString(),
          };
          this.agents.set(agentId, agent);
          this.trackedPids.set(pid, { id: agentId, port });
          this._saveState();
        } else {
          this.usedPorts.delete(port);
          this.activeIds.delete(agentId);
        }
      } finally {
        this.attachingPids.delete(pid);
      }
    }
  }

  _allocatePort() {
    for (let p = this.config.portMin; p <= this.config.portMax; p++) {
      if (!this.usedPorts.has(p)) {
        this.usedPorts.add(p);
        return p;
      }
    }
    return null;
  }

  _ensureUniqueId(baseId) {
    if (!this.activeIds.has(baseId)) return baseId;
    for (let i = 2; ; i++) {
      const candidate = `${baseId}-${i}`;
      if (!this.activeIds.has(candidate)) return candidate;
    }
  }

  async arthasRequest(agentId, body, timeoutMs) {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`未知的 Agent ID: ${agentId}`);

    const url = `http://127.0.0.1:${agent.port}/api`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || this.config.requestTimeout);

    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async _checkAlive(port) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'exec', command: 'version' }),
        signal: AbortSignal.timeout(2000),
      });
      if (!r.ok) return false;
      const j = await r.json();
      return j.state === 'SUCCEEDED';
    } catch {
      return false;
    }
  }

  async _stopArthasOnPort(port) {
    try {
      await fetch(`http://127.0.0.1:${port}/api`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'exec', command: 'stop' }),
        signal: AbortSignal.timeout(3000),
      });
    } catch { /* 忽略 */ }
  }

  _attachArthas(pid, httpPort) {
    return new Promise((resolve) => {
      const child = spawn('java', [
        '-jar', this.config.arthasBoot, String(pid),
        '--http-port', String(httpPort),
        '--telnet-port', String(httpPort + 1000),
      ], { stdio: 'ignore', detached: true });
      child.unref();

      let elapsed = 0;
      const poll = setInterval(async () => {
        elapsed++;
        if (await this._checkAlive(httpPort)) {
          clearInterval(poll);
          resolve(true);
        } else if (elapsed >= this.config.attachTimeout) {
          clearInterval(poll);
          resolve(false);
        }
      }, 1000);
    });
  }

  async _attachWithRetry(pid, port, agentId) {
    this.log.debug(`Attaching: id=${agentId}, PID=${pid}, port=${port}`);

    if (await this._attachArthas(pid, port)) {
      this.log.info(`${agentId} 就绪 (port=${port})`);
      return true;
    }

    this.log.warn(`${agentId} attach 超时，清理旧 Arthas 后重试...`);
    for (let p = 8560; p <= 8580; p++) await this._stopArthasOnPort(p);
    for (let p = this.config.portMin; p <= this.config.portMin + 20; p++) await this._stopArthasOnPort(p);
    await new Promise(r => setTimeout(r, 2000));

    if (await this._attachArthas(pid, port)) {
      this.log.info(`${agentId} 重试后就绪 (port=${port})`);
      return true;
    }

    this.log.error(`${agentId} 重试仍超时 (port=${port})`);
    return false;
  }

  async _getJavaPids() {
    try {
      const { stdout } = await execFileAsync('jps', ['-q'], { timeout: 5000 });
      return stdout.trim().split('\n').filter(Boolean).map(Number);
    } catch {
      return [];
    }
  }

  async _getProcessArgs(pid) {
    // 跨平台获取完整命令行：Windows 走 PowerShell CIM，Linux 直接读 /proc（免子进程），macOS 用 ps
    if (process.platform === 'win32') {
      try {
        const { stdout } = await execFileAsync(
          'powershell',
          ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
          { timeout: 5000 },
        );
        return stdout.trim();
      } catch {
        return '';
      }
    }
    if (process.platform === 'linux') {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean).join(' ');
      } catch {
        return '';
      }
    }
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'args='], { timeout: 3000 });
      return stdout.trim();
    } catch {
      return '';
    }
  }

  _isPidAlive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  _loadState() {
    if (!existsSync(this.config.stateFile)) return;
    try {
      const data = JSON.parse(readFileSync(this.config.stateFile, 'utf-8'));
      if (!Array.isArray(data.agents)) return;
      let restored = 0;
      let skipped = 0;
      for (const a of data.agents) {
        // 校验 PID 是否还活着，死进程直接丢弃；活进程同步占用 trackedPids/usedPorts/activeIds
        if (!a.pid || !this._isPidAlive(a.pid)) {
          skipped++;
          continue;
        }
        this.agents.set(a.id, a);
        this.trackedPids.set(a.pid, { id: a.id, port: a.port });
        this.usedPorts.add(a.port);
        this.activeIds.add(a.id);
        restored++;
      }
      this.log.info(`从 state.json 恢复 ${restored} 个 agent，丢弃 ${skipped} 个失效条目`);
      if (skipped > 0) this._saveState();
    } catch (err) {
      this.log.warn(`读取 state.json 失败: ${err.message}`);
    }
  }

  _saveState() {
    try {
      writeFileSync(
        this.config.stateFile,
        JSON.stringify({ agents: [...this.agents.values()] }, null, 2),
        'utf-8',
      );
    } catch { /* 忽略 */ }
  }
}
