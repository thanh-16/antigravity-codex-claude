# Security Policy & Independent Red-Team Audit (`v2.4.0`)

This document describes the threat model, implemented defenses, and reproducible self-audit commands for **[antigravity-codex-claude](https://github.com/thanh-16/antigravity-codex-claude)** (`Codex · Claude · AI Bridge` for Google Antigravity).

---

## 1. Non-Invasive Architecture (Zero Proxy / Zero Host Tampering)

Unlike unofficial BYOM proxy hacks, this plugin **never**:
- Intercepts or redirects Antigravity traffic (never sets `CLOUD_CODE_URL`, proxies, or custom TLS roots).
- Modifies Antigravity host binaries, Electron files, or `~/.gemini/config/config.json`.
- Transmits local OAuth credentials or API keys to any third-party relay server.

All traffic goes directly from your local machine to:
- **OpenAI** via the official `codex` CLI binary (`--sandbox read-only` and `codex app-server --stdio`),
- **Anthropic** via the official `claude` CLI binary (`--permission-mode plan`), or
- **Your explicitly configured OpenAI-compatible HTTPS / local loopback endpoint** via Node's native `http`/`https` modules.

---

## 2. Implemented Security Controls (Verified Against Red-Team Audits)

| Layer | Threat Addressed | Concrete Control |
|---|---|---|
| **Read-Only Sandboxing & Session Isolation** | Unauthorized code writes, untrusted repo RCE & cross-account session bleed | **Codex** enforces `-s read-only --ignore-user-config -c cli_auth_credentials_store="file" --json` (`codex_review` always runs `--ephemeral`; `codex_ask` isolates persistent sessions strictly by `[accountAlias, canonicalWorkspace, model, mode]`, auto-invalidates on `auth.json` `mtime` change / 30m idle / 20 turns, validates `thread_id` against `/^[a-zA-Z0-9][a-zA-Z0-9_-]{5,127}$/`, passes images via `--image=<path>`, and supports stateless `--ephemeral` when `reuseSessions=false`). **Claude Code** enforces `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config --no-session-persistence` + inline `--settings` with `disableAllHooks: true` and explicit `permissions.deny` (`Read`/`Glob`/`Grep`) blocking `.codex/**`, `.claude/**`, `.codex-accounts/**`, `.ssh/**`, `.aws/**`, `.env*`, `*.pem`, `*.key`. |
| **Shell-Free Execution & Process Hygiene** | OS Command Injection, npm shim hijacking & PID reuse hazards | 100% of child processes (`codex`, `claude`, `git`, `taskkill`) run with `shell: false`. Windows npm `.cmd` shims are unwrapped directly to `node.exe + <expected package entry>` (`@openai/codex` vs `@anthropic-ai/claude-code`) with path-containment checks. Process tree termination checks `exitCode === null && signalCode === null` before invoking `taskkill` and attaches `.on("error")` fallback handlers. |
| **Environment Filtering** | Cross-provider credential leakage & git hook/diff hijacking | Child CLI and `git diff` environments are filtered via `buildFilteredChildEnv()` — stripping `CLAUDECODE`, unrelated provider API keys (`ANTHROPIC_API_KEY` from Codex, `OPENAI_API_KEY` from Claude), `GIT_EXTERNAL_DIFF`, `GIT_SSH_COMMAND`, and third-party secret env vars (`STRIPE_*`, `AWS_*`, `GITHUB_*`, `DATABASE_*`, etc.). `git` runs with `-c core.fsmonitor=false -c core.pager=cat -c diff.external= --no-ext-diff --no-textconv` and `GIT_TERMINAL_PROMPT=0`. |
| **SSRF & DNS Rebinding** | Internal network / cloud metadata SSRF & redirect key theft | `url-guard.ts` enforces HTTPS for all remote hosts, permits HTTP strictly for explicit loopback (`localhost` / `127.0.0.1` / `::1`), parses full 8-group IPv6 CIDRs (`::/96`, `::ffff:0:0/96`, `::ffff:0:0:0/96`, `64:ff9b::/96`, `2002::/16`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`), resolves DNS once and **pins the verified IP** into `http`/`https` `lookup` with RFC 6066 TLS `servername` SNI verification, rejects all `3xx` redirects, enforces wall-clock deadline timers, and caps responses at `2 MB`. |
| **Prompt-Injection Credential Lock** | LLM hijacking `base_url` or reading arbitrary env vars | `provider_manage` is restricted to `visibility: ["app"]` (human clicks in the MCP App UI only — never callable by an LLM). Changing a profile's `base_url` origin automatically **wipes** any stored `apiKey` & `apiKeyEnvVar`. Environment key lookup is restricted to a strict allowlist of 12 LLM API key variable names (`ALLOWED_LLM_API_KEY_ENV_VARS`). |
| **Secret, PII & Exfiltration Guards** | Leaking `auth.json`, `.credentials.json`, `.env`, keys, emails, spoofed images | Bidirectional `fs.realpathSync` (fail-closed) blocks `workspace_dir` from overlapping or enclosing `~/.codex`, `~/.claude`, or `~/.codex-accounts`. `context_files` enforces workspace containment, bounded reads (`64 KB`/file, `200 KB` total), binary NUL rejection, and blocks `.env*`, `.credentials.json`, `.claude.json`, `.git/**`, `.ssh/**`, `.aws/**`, `appsettings.*.json`, `*.pem/*.key/*.ppk`. Image attachments verify extension after `realpathSync` plus PNG/JPEG/WEBP/GIF magic bytes. Quota snapshots strip `email`, `accountId`, and `workspaceName` PII before returning to the MCP host. |
| **Secret Redaction & Hygiene** | Key exposure in logs, UI, errors, or Git | Raw API keys are never returned in MCP responses or UI snapshots (masked as `sk-•••1234`). `sanitizeErrorSnippet()` redacts exact keys plus `Bearer`/`sk-` patterns on the **full** string before 320-char truncation. `.gitignore` blocks `.codex/`, `.claude/`, `.codex-accounts/`, `auth.json`, `pool.json`, `providers.json`, `.credentials.json`, `*.bak`, `.env*`. *Note: on Windows NTFS, prefer environment variables (e.g., `DEEPSEEK_API_KEY`) over storing plaintext keys in `providers.json` since POSIX `0600` mode bits are ignored on Windows.* |
| **Supply Chain** | Third-party CVEs | Runtime dependencies: only `@modelcontextprotocol/sdk` and `zod` (`npm audit --audit-level=high` = **`0 vulnerabilities`**). UI is built with `innerHTML`-free DOM APIs. |

---

## 3. Reproducible Self-Audit Commands

Run these commands locally before enabling the plugin:

```bash
cd server
npm ci
npm audit --audit-level=high
npm test
```

Static injection & DOM safety check (must return **0 matches**):

```powershell
# PowerShell
Select-String -Path "server\src\*.ts","server\ui\*.ts" -Pattern "shell\s*:\s*true|execSync|child_process\.exec\(|innerHTML|outerHTML|eval\("
```

```bash
# macOS / Linux
grep -rnE "shell\s*:\s*true|execSync|child_process\.exec\(|innerHTML|outerHTML|eval\(" server/src/ server/ui/
```

---

## 4. Reporting a Vulnerability

Please report security issues responsibly via GitHub Security Advisories or GitHub Issues without attaching any real `auth.json`, `.credentials.json`, `providers.json`, or API keys.
