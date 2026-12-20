**语言：** [English](README.md) | 简体中文

<div align="center">
  <img src="assets/logo.svg" width="132" alt="arthas-mcp 标识" />
  <h1>arthas-mcp</h1>
  <p><b>让 AI 助手用 Arthas 直接调试你正在运行的 Java 服务</b><br/>零配置 · JVM 自动发现 · 兼容任意 MCP 客户端</p>
  <p>
    <a href="https://github.com/x0c/arthas-mcp/actions/workflows/ci.yml"><img src="https://github.com/x0c/arthas-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D18-blue.svg" alt="Node >= 18">
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg" alt="平台">
  </p>
</div>

一个 [MCP](https://modelcontextprotocol.io) 服务，把[阿里 Arthas](https://github.com/alibaba/arthas) 接进 Claude Code、Cursor、Codex 等任意支持 MCP 的 AI 助手。它**每 15 秒扫描本机 JVM、自动过滤 IDE 与构建守护进程、自动 attach Arthas、把诊断能力整理成即用工具**--你可以直接问助手「订单服务为什么慢」，它就能对运行中的进程执行 `thread`、`trace`、`watch`、`ognl`。

```
AI 助手 ──stdio/HTTP──> arthas-mcp ──自动 attach──> Arthas Agent ──> 你的 JVM
                             ▲
                    每 15s jps 自动发现
```

## 与同类方案对比

| | arthas-mcp（本项目） | 官方 [arthas-mcp-server] | 社区封装 |
|---|---|---|---|
| 接入方式 | **零配置**，启动即用 | 跑在目标 JVM 内的 Java 模组 | 手动起 Arthas WebConsole 再填 URL |
| 目标发现 | **自动**（jps 扫描 + 黑名单） | 无（它本身就在应用里） | 手动 |
| 实现语言 | Node（无需维护 Java 代码） | Java | 各异 |
| 适合场景 | 在开发机上调任意本地服务 | 进程内、生产托管的诊断 | 临时一次性使用 |

[arthas-mcp-server]: https://arthas.aliyun.com/en/doc/mcp-server.html

## 功能

- **零配置发现** - 用 `jps` 找业务 JVM，内置黑名单跳过 IntelliJ / Gradle / Maven / 语言服务器守护进程
- **自动 attach 与重连** - 每个进程在受管端口池上起 `arthas-boot`，Agent 掉线自动重连
- **同步 + 异步命令** - 短命令（`version`、`sc`、`sm`、`ognl`）直接返回；长命令（`trace`、`watch`、`monitor`）经 `pull_results` 拉取结果、可中断
- **stdio 与 HTTP 双模式** - 每个客户端会话一个实例（stdio），或常驻共享服务（`--http`，含 `/mcp` 与 `/healthz`）
- **对 LLM 友好的输出** - Arthas 任务结果收敛成干净的文本
- **跨平台** - macOS、Linux、Windows（按系统选择 `/proc`、`ps`、PowerShell CIM 读取进程信息）

## 支持的平台

| 平台 | 状态 |
|---|---|
| macOS | ✅ |
| Linux | ✅ |
| Windows | ✅（需要 JDK 的 `jps`/`java` 在 PATH 上） |

前置条件：**Node ≥ 18**、**JDK**（提供 `jps` 与 `java`）、[Arthas](https://arthas.aliyun.com/doc/download.html)（自动探测 `~/.arthas/lib`，装过 arthas-boot 即可；也可用 `ARTHAS_BOOT_JAR` 指定路径）。所有依赖均免费开源。

## 安装

### 免安装直接跑（推荐）

```bash
npx -y github:x0c/arthas-mcp --version
```

### 全局安装

```bash
npm install -g github:x0c/arthas-mcp
arthas-mcp --version
```

> macOS、Linux、Windows 命令相同。发布到 npm 仓库后两条命令可缩短为 `npx -y arthas-mcp` / `npm install -g arthas-mcp`。

### 从源码

```bash
git clone https://github.com/x0c/arthas-mcp.git
cd arthas-mcp && npm install
node cli/arthas-mcp.mjs --version
```

## 配置 MCP 客户端

Claude Code：

```bash
claude mcp add arthas -- npx -y github:x0c/arthas-mcp
```

Cursor / 任何读 `mcpServers` JSON 的客户端：

```json
{
  "mcpServers": {
    "arthas": {
      "command": "npx",
      "args": ["-y", "github:x0c/arthas-mcp"]
    }
  }
}
```

共享常驻模式（一个实例服务所有客户端）：

```json
{
  "mcpServers": {
    "arthas": {
      "command": "npx",
      "args": ["-y", "github:x0c/arthas-mcp", "--http"],
      "url": "http://127.0.0.1:8580/mcp"
    }
  }
}
```

## 使用

启动你的 Java 服务，等几秒，然后直接问助手--或自己调用这些工具：

| 工具 | 用途 |
|---|---|
| `list_agents` | 列出已发现的服务与在线状态，先调这个 |
| `exec` | 同步执行短命令（`version`、`sc`、`sm`、`ognl …`）；失败时返回退出码**及异常摘要**，无需再挂 watch 排查 |
| `watch_and_trigger` | 一步完成「挂观察点 → 触发一次调用 → 收回观察结果」，想看方法真实入参/返回值/异常现场时用，替代 async_exec + exec + pull_results 三步往返 |
| `async_exec` | 提交持续型长耗时命令（`watch -f`、`monitor`），返回 `sessionId` / `consumerId` |
| `pull_results` | 轮询 `async_exec` 的执行结果 |
| `interrupt_job` | 中断正在运行的持续型任务 |

示例对话：

```text
你：  订单服务为什么这么慢？
助手：（list_agents）-> order-service 在线，端口 18501
      （exec order-service "thread -n 3"）      -> 最热线程
      （watch_and_trigger order-service
         watch "watch *OrderService create '{params, returnObj, throwExp}' -x 2 -n 1"
         trigger "ognl …create(#req)")          -> 一步拿到观察结果
```

## 配置

优先级：CLI 参数 > 环境变量 > `~/.config/arthas-mcp/config.json` > 默认值。

| 来源 | 内容 |
|---|---|
| `config.json` | `host`、`port`、`scanInterval`、`attachTimeout`、`requestTimeout`、`portMin`/`portMax`、`stripPrefixes`（从服务 id 中剥离的前缀列表） |
| `aliases.json` | 把探测到的服务名映射成更友好的 agent id |
| `ARTHAS_MCP_PORT` / `ARTHAS_MCP_HOST` | HTTP 模式绑定地址 |
| `ARTHAS_MCP_CONFIG_DIR` | 整个配置目录搬家 |
| `ARTHAS_BOOT_JAR` | 显式指定 `arthas-boot.jar` 路径 |
| `--scan-interval <ms>` | JVM 扫描间隔（默认 15000） |

## FAQ

**为什么不用官方 arthas-mcp-server？** 两者解决的问题不同：官方是进程内 Java 模组，面向生产托管诊断；本项目是本地侧封装，不改应用就能发现并 attach 任意 JVM。可以共存。

**会修改我的应用吗？** 它向运行中的 JVM attach Arthas agent（等价于手动跑 `arthas-boot`）--不重启、不改代码。停掉工具或执行 `stop` 即可卸载。

**让 LLM 连生产安全吗？** 它给助手的能力等同于 Arthas 本身（包括字节码级 watch）。建议指向本地/开发 JVM；对生产保持只读的谨慎判断。

## 许可证

[MITNC-1.0](LICENSE)
