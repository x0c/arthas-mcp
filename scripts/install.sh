#!/usr/bin/env bash
set -euo pipefail

# ── arthas-mcp 一键安装脚本 ──────────────────────────────────────────────────
#
# 用法：./scripts/install.sh [--no-launchd] [--no-claude]
#
# 功能：
#   1. 检查依赖（node >= 18、java、jps）
#   2. 安装 npm 依赖
#   3. 生成并加载 macOS launchd 服务（可选）
#   4. 注册 Claude Code 全局 MCP（可选）

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${ARTHAS_MCP_CONFIG_DIR:-$HOME/.config/arthas-mcp}"
PLIST_LABEL="com.arthas-mcp.server"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"

NO_LAUNCHD=false
NO_CLAUDE=false

for arg in "$@"; do
  case "$arg" in
    --no-launchd) NO_LAUNCHD=true ;;
    --no-claude)  NO_CLAUDE=true ;;
    --help|-h)
      echo "用法：./scripts/install.sh [--no-launchd] [--no-claude]"
      echo "  --no-launchd  跳过 macOS launchd 服务安装"
      echo "  --no-claude   跳过 Claude Code MCP 注册"
      exit 0
      ;;
  esac
done

# ── 颜色 ────────────────────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}[INFO]${NC}  $1"; }
ok()    { echo -e "${GREEN}[OK]${NC}    $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $1"; }
fail()  { echo -e "${RED}[FAIL]${NC}  $1"; exit 1; }

# ── 1. 依赖检查 ─────────────────────────────────────────────────────────────

info "检查依赖..."

# Node.js
if ! command -v node &>/dev/null; then
  fail "未找到 node，请先安装 Node.js >= 18（https://nodejs.org）"
fi

NODE_VERSION=$(node -v | sed 's/^v//' | cut -d. -f1)
if [[ "$NODE_VERSION" -lt 18 ]]; then
  fail "Node.js 版本过低（当前 $(node -v)），需要 >= 18"
fi
ok "Node.js $(node -v)"

# Java（非必须，但没有则无法 attach）
if command -v java &>/dev/null; then
  ok "Java $(java -version 2>&1 | head -1 | grep -oE '"[^"]*"' | tr -d '"')"
else
  warn "未找到 java，arthas-mcp 将无法自动 attach JVM"
fi

# jps（非必须，但没有则无法发现进程）
if command -v jps &>/dev/null; then
  ok "jps 可用"
else
  warn "未找到 jps（JDK 工具），arthas-mcp 将无法发现 JVM 进程"
fi

# Arthas
ARTHAS_FOUND=false
if [[ -n "${ARTHAS_BOOT_JAR:-}" && -f "$ARTHAS_BOOT_JAR" ]]; then
  ok "Arthas: $ARTHAS_BOOT_JAR"
  ARTHAS_FOUND=true
else
  ARTHAS_LIB="$HOME/.arthas/lib"
  if [[ -d "$ARTHAS_LIB" ]]; then
    LATEST=$(find "$ARTHAS_LIB" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' 2>/dev/null | sort -V | tail -1)
    if [[ -n "$LATEST" && -f "$LATEST/arthas/arthas-boot.jar" ]]; then
      ok "Arthas: $LATEST/arthas/arthas-boot.jar"
      ARTHAS_FOUND=true
    fi
  fi
fi

if [[ "$ARTHAS_FOUND" == "false" ]]; then
  warn "未找到 Arthas 安装。可通过以下命令安装："
  warn "  curl -O https://arthas.aliyun.com/arthas-boot.jar && java -jar arthas-boot.jar"
fi

# ── 2. npm install ──────────────────────────────────────────────────────────

info "安装 npm 依赖..."
cd "$PROJECT_DIR"
npm install --omit=dev --silent 2>&1
ok "依赖安装完成"

# ── 3. 创建配置目录 ─────────────────────────────────────────────────────────

mkdir -p "$CONFIG_DIR"
ok "配置目录: $CONFIG_DIR"

if [[ ! -f "$CONFIG_DIR/aliases.json" ]]; then
  echo '{}' > "$CONFIG_DIR/aliases.json"
  info "已创建空的 aliases.json，可按需编辑"
fi

# ── 4. 设置可执行权限 ──────────────────────────────────────────────────────

chmod +x "$PROJECT_DIR/cli/arthas-mcp.mjs"

# ── 5. macOS launchd 服务 ──────────────────────────────────────────────────

if [[ "$NO_LAUNCHD" == "false" && "$(uname)" == "Darwin" ]]; then
  info "配置 macOS launchd 服务..."

  NODE_PATH=$(command -v node)
  ENTRY_POINT="$PROJECT_DIR/cli/arthas-mcp.mjs"
  LOG_DIR="$CONFIG_DIR/logs"
  mkdir -p "$LOG_DIR"

  # 构建 PATH：包含 node 和 java 所在目录
  RUNTIME_PATH="$(dirname "$NODE_PATH")"
  if command -v java &>/dev/null; then
    JAVA_BIN_DIR="$(dirname "$(command -v java)")"
    RUNTIME_PATH="${RUNTIME_PATH}:${JAVA_BIN_DIR}"
  fi
  RUNTIME_PATH="${RUNTIME_PATH}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

  # 卸载旧服务（如果存在）
  if launchctl list "$PLIST_LABEL" &>/dev/null; then
    launchctl unload "$PLIST_PATH" 2>/dev/null || true
  fi

  cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${NODE_PATH}</string>
    <string>${ENTRY_POINT}</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>

  <key>KeepAlive</key>
  <true/>

  <key>RunAtLoad</key>
  <true/>

  <key>StandardOutPath</key>
  <string>${LOG_DIR}/stdout.log</string>

  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/stderr.log</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${RUNTIME_PATH}</string>
  </dict>

  <key>ThrottleInterval</key>
  <integer>10</integer>
</dict>
</plist>
PLIST

  launchctl load "$PLIST_PATH"
  ok "launchd 服务已安装并启动 ($PLIST_LABEL)"

  # 等待服务就绪
  sleep 2
  if curl -sf --max-time 3 http://127.0.0.1:8580/health &>/dev/null; then
    ok "服务健康检查通过"
  else
    warn "服务可能还在启动中，稍后可手动检查：curl http://127.0.0.1:8580/health"
  fi
else
  if [[ "$(uname)" != "Darwin" ]]; then
    info "非 macOS 系统，跳过 launchd 安装。可手动运行：node $PROJECT_DIR/cli/arthas-mcp.mjs"
    info "Linux 用户可参考 README 配置 systemd 服务"
  fi
fi

# ── 6. 注册 Claude Code MCP ─────────────────────────────────────────────────

if [[ "$NO_CLAUDE" == "false" ]] && command -v claude &>/dev/null; then
  info "注册 Claude Code 全局 MCP..."
  claude mcp remove arthas-mcp -s user 2>/dev/null || true
  claude mcp add arthas-mcp --transport http http://127.0.0.1:8580/mcp -s user
  ok "已注册为全局 MCP（claude mcp list -s user 可查看）"
else
  if [[ "$NO_CLAUDE" == "true" ]]; then
    info "跳过 Claude Code MCP 注册"
  else
    warn "未找到 claude CLI，请手动注册："
    warn "  claude mcp add arthas-mcp --transport http http://127.0.0.1:8580/mcp -s user"
  fi
fi

# ── 完成 ────────────────────────────────────────────────────────────────────

echo ""
echo -e "${GREEN}✓ arthas-mcp 安装完成！${NC}"
echo ""
echo "  MCP 端点:  http://127.0.0.1:8580/mcp"
echo "  健康检查:  curl http://127.0.0.1:8580/health"
echo "  查看 Agent: curl http://127.0.0.1:8580/internal/agents"
echo "  配置目录:  $CONFIG_DIR"
echo "  别名配置:  $CONFIG_DIR/aliases.json"
echo "  服务日志:  $CONFIG_DIR/logs/"
echo ""
echo "启动 Java 应用后约 15 秒自动发现并 attach Arthas。"
