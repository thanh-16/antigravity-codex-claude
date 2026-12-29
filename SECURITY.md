# Security Policy & Independent Red-Team Audit (`v2.0.0`)

This document describes the threat model, implemented defenses, and reproducible self-audit commands for **[antigravity-codex-claude](https://github.com/thanh-16/antigravity-codex-claude)** (`Codex · Claude · AI Bridge` for Google Antigravity).

---

## 1. Non-Invasive Architecture (Zero Proxy / Zero Host Tampering)

Unlike unofficial BYOM proxy hacks, this plugin **never**:
- Intercepts or redirects Antigravity traffic (never sets `CLOUD_CODE_URL`, proxies, or custom TLS roots).
- Modifies Antigravity host binaries, Electron files, or `~/.gemini/config/config.json`.
- Transmits local OAuth credentials or API keys to any third-party relay server.

All traffic goes directly from your local machine to:
- **OpenAI** via the official `codex` CLI binary (`--sandbox read-only`),
- **Anthropic** via the official `claude` CLI binary (`--permission-mode plan`), or
- **Your explicitly configured OpenAI-compatible HTTPS / local loopback endpoint** via Node's native `http`/`https` modules.

---

## 2. Implemented Security Controls (Verified Against Red-Team Audit)

| Layer | Threat Addressed | Concrete Control |
|---|---|---|
| **Read-Only Sandboxing** | Unauthorized code writes & untrusted repo RCE | **Codex** enforces `-s read-only --ephemeral --ignore-user-config --json`. **Claude Code** enforces `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config --no-session-persistence` + inline `--settings` with `disableAllHooks: true` and explicit `permissions.deny` rules blocking `.codex/**`, `.claude/**`, `.codex-accounts/**`, `.ssh/**`, `.aws/**`, `.env*`, `*.pem`, `*.key`. |
| **Shell-Free Execution** | OS Command Injection & npm shim hijacking | 100% of child processes run with `shell: false` (zero `cmd.exe`, `powershell`, or `/bin/sh`). Windows npm `.cmd` shims are unwrapped directly to `node.exe + <expected package entry>` (`@openai/codex` vs `@anthropic-ai/claude-code`), with path-containment verification preventing traversal escapes. |
| **Environment Filtering** | Cross-provider credential leakage & nested CLI crash | Child CLI environments are filtered via `buildFilteredChildEnv()` — stripping `CLAUDECODE`, unrelated provider API keys (`ANTHROPIC_API_KEY` from Codex, `OPENAI_API_KEY` from Claude), and third-party secret env vars (`STRIPE_*`, `AWS_*`, `GITHUB_*`, `DATABASE_*`, etc.). |
| **SSRF & DNS Rebinding** | Internal network / cloud metadata SSRF & redirect key theft | `url-guard.ts` enforces HTTPS for all remote hosts, permits HTTP strictly for explicit loopback (`localhost` / `127.0.0.1` / `::1`), parses full 8-group IPv6 CIDRs (`::/96`, `::ffff:0:0/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `2002::/16`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`), resolves DNS once and **pins the verified IP** into `http`/`https` `lookup` with TLS `servername` SNI verification, rejects all `3xx` redirects, and caps response streams at `2 MB`. |
| **Prompt-Injection Credential Lock** | LLM hijacking `base_url` or reading arbitrary env vars | `provider_manage` is restricted to `visibility: ["app"]` (human clicks in the MCP App UI only — never callable by an LLM). Changing a profile's `base_url` origin automatically **wipes** any stored `apiKey` & `apiKeyEnvVar`. Environment key lookup is restricted to a strict allowlist of 12 LLM API key variable names (`ALLOWED_LLM_API_KEY_ENV_VARS`). |
| **Secret & Exfiltration Guards** | Leaking `auth.json`, `.credentials.json`, `.env`, keys, spoofed images | Bidirectional `fs.realpathSync` (fail-closed) blocks `workspace_dir` from overlapping or enclosing `~/.codex`, `~/.claude`, or `~/.codex-accounts`. `context_files` enforces workspace containment, bounded reads (`64 KB`/file, `200 KB` total), binary NUL rejection, and blocks `.env*`, `.credentials.json`, `.claude.json`, `.git/**`, `.ssh/**`, `.aws/**`, `appsettings.*.json`, `*.pem/*.key/*.ppk`. Image attachments verify extension after `realpathSync` plus PNG/JPEG/WEBP/GIF magic bytes. |
| **Secret Redaction & Hygiene** | Key exposure in logs, UI, errors, or Git | Raw API keys are never returned in MCP responses or UI snapshots (masked as `sk-•••1234`). `sanitizeErrorSnippet()` redacts exact keys plus `Bearer`/`sk-` patterns on the **full** string before 320-char truncation. `.gitignore` blocks `.codex/`, `.claude/`, `.codex-accounts/`, `auth.json`, `pool.json`, `providers.json`, `.credentials.json`, `*.bak`, `.env*`. *Note: on Windows NTFS, prefer environment variables (e.g., `DEEPSEEK_API_KEY`) over storing plaintext keys in `providers.json` since POSIX `0600` mode bits are ignored on Windows.* |
| **Supply Chain** | Third-party CVEs | Runtime dependencies: only `@modelcontextprotocol/sdk` and `zod` (`npm audit --audit-level=high` = **`0 vulnerabilities`**). Tests use Node's built-in `node:test`. |

---

## 3. Reproducible Self-Audit Commands

Run these commands locally before enabling the plugin:

```bash
cd server
npm ci
npm audit --audit-level=high
npm test
```

Static shell-injection check (must return **0 matches**):

```powershell
# PowerShell
Select-String -Path "server\src\*.ts" -Pattern "shell:\s*true|execSync|child_process\.exec\("
```

```bash
# macOS / Linux
grep -rnE "shell:\s*true|execSync|child_process\.exec\(" server/src/
```

---

## 4. Reporting a Vulnerability

Please report security issues responsibly via GitHub Security Advisories or GitHub Issues without attaching any real `auth.json`, `.credentials.json`, `providers.json`, or API keys.
