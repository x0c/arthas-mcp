# arthas-mcp

把阿里 Arthas Java 诊断能力通过 MCP 暴露给 AI 助手的 Node 服务（stdio / HTTP 双模式）。公开镜像 `github.com/x0c/arthas-mcp`；与官方 arthas-mcp-server 的关系（独立实现，非封装）见 `README.md`。

## 硬约束

- **stdio 模式必须监听 stdin 关闭并退出**（`cli/arthas-mcp.mjs` 的 `exitWhenClientGone`，2026-08-25 修复）。删掉它会复发孤儿泄漏事故：客户端退出后扫描定时器吊住 Node 事件循环，进程永不退出，堆积吃内存，且每个实例持续空转探测。回归命令：`npm test`（stdin 关闭 5 秒内必须自行退出，挂死即回归）。
- **`transport.onclose` 只能注册、不能调用**（`cli/arthas-mcp.mjs` stdio 模式，2026-11-15 修复）。`mcpServer.connect()` 已把 SDK 的清理回调装在该属性上，写成 `transport.onclose?.(fn)` 会立即触发它，`Protocol._onclose()` 摘掉 transport，之后每个 JSON-RPC 请求都被静默丢弃——stdio 握手永不返回（v1.0.0 起即为此状态，HTTP 模式不受影响）。正确写法是链式注册。回归命令：`npm test`（20 秒内必须完成 initialize）。
- 扫描定时器默认 15 秒一轮 `jps`，**每次探测都是一个完整 JVM 启动**（约 0.3-0.5s CPU）。调整间隔或新增轮询类逻辑前先算清楚成本；活跃 agent 会话多时实例数 = 会话数，成本按实例数翻倍。
- **进程参数读取按平台分支**（lib/discovery.mjs `_getProcessArgs`）：Linux 读 `/proc/<pid>/cmdline`、macOS 用 `ps`、Windows 走 PowerShell CIM。改这段时三端语义要对齐：返回值都是完整命令行字符串；java 启动器判定用跨平台正则（容忍引号与反斜杠路径），不要退回 `^\S*java\s` 这种 Unix 假设。

## 结构

| 路径 | 职责 |
|---|---|
| `cli/arthas-mcp.mjs` | 入口：参数解析、stdio/HTTP 双模式、优雅关闭 |
| `lib/discovery.mjs` | JVM 自动发现（jps + 黑名单）+ Arthas 生命周期与端口管理 + 服务名提取（跨平台正则） |
| `lib/mcp.mjs` | MCP Server 工厂：`list_agents` / `exec` / `watch_and_trigger` / `async_exec` / `pull_results` / `interrupt_job`；返回值格式化（错误透传异常摘要、超长截断、jad 去 mappings 噪音） |
| `lib/config.mjs` | 配置解析（CLI > 环境变量 > config.json > 默认值）、arthas-boot 自动探测、`stripPrefixes` |
| `lib/log.mjs` | 日志 |
| `scripts/smoke.mjs` | stdio 握手 + 孤儿泄漏回归测试（CI 与本地共用） |

注意：入口目录刻意叫 `cli/` 不叫 `bin/`（沿用本工作区约定），不要改回 `bin/`。

## 本地配置与运行数据

`~/.config/arthas-mcp/` 与仓库分离、已 gitignore：`config.json`（含 `stripPrefixes` 服务名前缀剥离）、`aliases.json`（服务名别名）、`state.json`（Agent 运行状态）。仓库默认值不含任何用户特定前缀。

## 改动验证

```bash
npm run check          # 全部 mjs 语法检查
node cli/arthas-mcp.mjs --version
npm test               # stdio 握手（initialize/tools/list/tools/call 正常返回）+ 孤儿回归（stdin 关闭 5 秒内自行退出）
```

涉及发现/attach 逻辑的改动，再起一个带包名的长驻 JVM（如 `com.example.demo.SleeperApp`）实跑一轮：日志应出现「发现新 Java 服务」与「就绪 (port=…)」，`curl -X POST http://127.0.0.1:<port>/api -d '{"action":"exec","command":"version"}'` 应返回 `SUCCEEDED`。

## 发布

公开远端 `github.com/x0c/arthas-mcp`（main 分支）。改动合并后同推两处远端；GitHub 侧更新 Description / Topics 用 `gh repo edit`。npm 包 `arthas-mcp` 名字已留空可发布（未登录时用 `npx -y github:x0c/arthas-mcp` 作为安装口径，README 中已注明缩短形式的过渡说明）。
