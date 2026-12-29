#!/usr/bin/env bash
set -euo pipefail

PLUGIN_DIR="${HOME}/.gemini/config/plugins/chatgpt-codex"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Checking Node.js..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 20) is required. Install from https://nodejs.org/" >&2
  exit 1
fi
echo "    Node.js: $(node -v)"

if [[ "${SCRIPT_DIR}" != "${PLUGIN_DIR}" ]]; then
  echo "==> Installing plugin into ${PLUGIN_DIR}..."
  mkdir -p "${PLUGIN_DIR}"
  for item in plugin.json mcp_config.json README.md SECURITY.md LICENSE assets skills server; do
    if [[ -e "${SCRIPT_DIR}/${item}" ]]; then
      rm -rf "${PLUGIN_DIR:?}/${item}"
      cp -R "${SCRIPT_DIR}/${item}" "${PLUGIN_DIR}/${item}"
    fi
  done
fi

echo "==> Installing dependencies & building MCP Server + MCP App UI (v2.0.0)..."
cd "${PLUGIN_DIR}/server"
npm ci
npm run build

echo ""
echo "Installed Codex · Claude · AI Bridge plugin successfully!"
echo "Next steps:"
echo "  1. Install any provider CLI you want to use:"
echo "     - OpenAI Codex:  npm install -g @openai/codex"
echo "     - Claude Code:   npm install -g @anthropic-ai/claude-code"
echo "     - DeepSeek/OpenRouter/Groq/Ollama: configure right inside the MCP App panel"
echo "  2. Restart or refresh Google Antigravity."
echo "  3. Ask Antigravity: 'Mở bảng điều khiển Codex & Claude'."
