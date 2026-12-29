# Security Policy & Audit Report

This document details the security architecture, threat model, and verification checklist for **ChatGPT & Codex Multi-Account Bridge (`chatgpt-codex`)** for Google Antigravity.

---

## 1. Non-Invasive Design (Zero Proxy / Zero Host Modification)

Unlike unofficial BYOM proxy hacks, this plugin **never**:
- Intercepts or redirects Antigravity network traffic (does **not** touch `CLOUD_CODE_URL`, system proxies, or TLS certificates).
- Patches Antigravity host binaries, Electron files, or `~/.gemini/config/config.json`.
- Extracts, reads, prints, or transmits OpenAI OAuth tokens to any third-party endpoint.

All inference and authentication happen strictly through **OpenAI's official `codex` CLI binary** (`codex` / `codex.exe`) invoked over standard **Model Context Protocol (MCP) Stdio**.

---

## 2. Security Controls Implemented

| Layer | Control | Implementation |
|---|---|---|
| **Sandbox Isolation** | Strictly read-only execution | Every `codex_ask`, `codex_review`, and live probe enforces `-s read-only --ephemeral --ignore-user-config --json`. Codex cannot write files or mutate repositories. |
| **Command Injection Prevention** | 100% `shell: false` | Every `spawn` / `spawnSync` call sets `shell: false` — never invokes `cmd.exe`, `powershell`, or `/bin/sh`. On Windows, npm `.cmd`/`.bat` shims are statically parsed and unwrapped directly to `node.exe + codex.js` (unsafe shims are rejected). |
| **Credential Exfiltration Guard** | Bidirectional path block via `realpathSync` | `workspace_dir` and `image_paths` are canonicalized with `fs.realpathSync` and blocked if they point inside, equal, or enclose `~/.codex`, `~/.codex-accounts`, or any configured account `CODEX_HOME` (prevents reading `auth.json` or `pool.json`). |
| **Working Directory Isolation** | Isolated fallback `cwd` | When `workspace_dir` is omitted, Codex runs inside a private `0700` temp directory (`os.tmpdir()/codex-mcp-isolated-cwd`), never the user's home directory or plugin directory. |
| **Input & Argument Validation** | Zod schemas + strict allowlist regexes | Enforces strict allowlists on `alias` (`^[a-z0-9][a-z0-9_-]{0,31}$`), `model` (`SAFE_MODEL_REGEX`), `base_branch` (`SAFE_BRANCH_REGEX`), `commit_sha` (`SAFE_COMMIT_SHA_REGEX`), image extensions (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`), and prompt/instruction length caps. |
| **Resource & Process Safety** | Capped buffers & tree cleanup | Caps captured `stdout`/`stderr` at `512 KB`, enforces a shared total failover deadline (`timeout_seconds`), serializes concurrent calls per account via mutex, terminates child process trees (`taskkill /T /F` on Windows / `SIGKILL` on Unix) on timeout or shutdown, and writes `pool.json` atomically (`0600`) with `.corrupt.*.bak` auto-recovery. |
| **Secret Hygiene** | Strictly local session storage | All OAuth tokens (`auth.json`) and account pool metadata (`pool.json`) stay in `~/.codex` and `~/.codex-accounts`, completely outside the plugin folder and blocked in `.gitignore`. |
| **Supply Chain** | Minimal dependencies, 0 CVEs | Production runtime depends only on `@modelcontextprotocol/sdk` and `zod` (`npm audit --audit-level=high` = `0 vulnerabilities`). Automated tests use Node's built-in `node:test` runner (zero heavy test-runner dependencies). |

---

## 3. Reproducible Self-Audit Commands

Anyone cloning this repository can verify every security claim locally before enabling the plugin:

```bash
# 1. Verify 0 high/critical dependency vulnerabilities
cd server
npm ci
npm audit --audit-level=high

# 2. Run all 13 security, failover, shim-unwrapping, and live MCP Stdio tests
npm test
```

Static checks (confirming zero `shell: true` and zero hardcoded user paths):

```powershell
# PowerShell
Select-String -Path "server\src\*.ts" -Pattern "shell:\s*true|execSync|child_process\.exec\("
```

```bash
# macOS / Linux
grep -rnE "shell:\s*true|execSync|child_process\.exec\(" server/src/
```

Expected result: **0 matches**.

---

## 4. Reporting a Vulnerability

If you discover a security issue in this plugin, please open a private security advisory or report it via GitHub Issues without posting any personal `auth.json`, tokens, or private repository data.
