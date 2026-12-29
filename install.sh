#!/usr/bin/env bash
set -euo pipefail

PLUGIN_DIR="${HOME}/.gemini/config/plugins/chatgpt-codex"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

echo "==> Checking Node.js (>= 20)..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 20) is required. Install from https://nodejs.org/" >&2
  exit 1
fi
NODE_VERSION="$(node -v)"
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [[ -z "${NODE_MAJOR}" || "${NODE_MAJOR}" -lt 20 ]]; then
  echo "Error: Node.js >= 20 is required (found ${NODE_VERSION})." >&2
  exit 1
fi
echo "    Node.js: ${NODE_VERSION}"

PLUGIN_VERSION="$(node -p 'try { JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version || "2.4.0" } catch { "2.4.0" }' "${SCRIPT_DIR}/plugin.json")"

mkdir -p "${PLUGIN_DIR}"
TARGET_DIR="$(cd "${PLUGIN_DIR}" && pwd -P)"

if [[ "${SCRIPT_DIR}" != "${TARGET_DIR}" ]]; then
  echo "==> Installing plugin into ${PLUGIN_DIR}..."
  for item in plugin.json mcp_config.json README.md SECURITY.md LICENSE assets skills; do
    if [[ -e "${SCRIPT_DIR}/${item}" ]]; then
      rm -rf "${PLUGIN_DIR:?}/${item}"
      cp -R "${SCRIPT_DIR}/${item}" "${PLUGIN_DIR}/${item}"
    fi
  done

  rm -rf "${PLUGIN_DIR:?}/server"
  mkdir -p "${PLUGIN_DIR}/server"
  for sitem in package.json package-lock.json tsconfig.json tsconfig.test.json scripts src ui tests; do
    if [[ -e "${SCRIPT_DIR}/server/${sitem}" ]]; then
      cp -R "${SCRIPT_DIR}/server/${sitem}" "${PLUGIN_DIR}/server/${sitem}"
    fi
  done
fi

echo "==> Installing dependencies & building MCP Server + MCP App UI (v${PLUGIN_VERSION})..."
cd "${PLUGIN_DIR}/server"
npm ci
npm run build

echo ""
echo "Installed Codex · Claude · AI Bridge (v${PLUGIN_VERSION}) successfully!"
echo "Next steps:"
echo "  1. Install any provider CLI you want to use:"
echo "     - OpenAI Codex:  npm install -g @openai/codex"
echo "     - Claude Code:   npm install -g @anthropic-ai/claude-code"
echo "     - DeepSeek/OpenRouter/Groq/Ollama: configure right inside the MCP App panel"
echo "  2. Restart or refresh Google Antigravity."
echo "  3. Ask Antigravity: 'Mở bảng điều khiển Codex & Claude'."
