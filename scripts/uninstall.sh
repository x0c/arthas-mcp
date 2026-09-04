#!/usr/bin/env bash
set -euo pipefail

# ── arthas-mcp 卸载脚本 ─────────────────────────────────────────────────────

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
NC='\033[0m'

info()  { echo -e "${BLUE}[INFO]${NC}  $1"; }
ok()    { echo -e "${GREEN}[OK]${NC}    $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $1"; }

PLIST_LABEL="com.arthas-mcp.server"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"
CONFIG_DIR="${ARTHAS_MCP_CONFIG_DIR:-$HOME/.config/arthas-mcp}"

# 1. 停止并移除 launchd 服务
if [[ -f "$PLIST_PATH" ]]; then
  info "停止 launchd 服务..."
  launchctl unload "$PLIST_PATH" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  ok "launchd 服务已移除"
else
  info "未找到 launchd 服务，跳过"
fi

# 2. 移除 Claude Code MCP 注册
if command -v claude &>/dev/null; then
  info "移除 Claude Code MCP 注册..."
  claude mcp remove arthas-mcp -s user 2>/dev/null || true
  ok "MCP 注册已移除"
fi

# 3. 配置目录
if [[ -d "$CONFIG_DIR" ]]; then
  warn "配置目录保留: $CONFIG_DIR"
  warn "如需彻底清理，请手动删除: rm -rf $CONFIG_DIR"
fi

echo ""
echo -e "${GREEN}✓ arthas-mcp 已卸载${NC}"
echo ""
echo "项目文件未删除，如需清理请手动删除项目目录。"
