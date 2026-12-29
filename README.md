# Codex · Claude · AI Bridge for Google Antigravity (`v2.0.0`)

[![License: MIT](https://img.shields.io/badge/License-MIT-10A37F.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP Stdio + SEP-1865 App](https://img.shields.io/badge/MCP-Stdio%20%2B%20Interactive%20App-18181B.svg)](https://modelcontextprotocol.io/)
[![Sandbox: Read-Only](https://img.shields.io/badge/Sandbox-Read--Only-0D8A6A.svg)](./SECURITY.md)

Plugin **MCP Server + MCP App tương tác** tích hợp **3 nhóm nhà cung cấp AI** vào chung 1 bảng điều khiển gọn đẹp ngay trong **Google Antigravity**:

1. **OpenAI ChatGPT / Codex CLI** — dùng gói ChatGPT Business / Pro / Plus (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6-luna`...), đa tài khoản `CODEX_HOME`, tự nhảy khi `429`/`401`.
2. **Anthropic Claude Code CLI** — dùng gói Claude Pro / Max / Team hoặc `ANTHROPIC_API_KEY` (`claude-sonnet-4-5`, `claude-opus-4-1`, `claude-haiku-4-5`...), đa tài khoản `CLAUDE_CONFIG_DIR`, khóa cứng chế độ chỉ-đọc + tắt hooks repo lạ, đo Token & chi phí USD thật.
3. **OpenAI-Compatible API & Local LLM** — hỗ trợ **DeepSeek, OpenRouter, Groq, xAI Grok, Ollama & LM Studio cục bộ** (`0` package ngoài, dùng Node `http/https` ghim IP chống SSRF/DNS rebinding).

> **Chuẩn MCP 100%, không hack proxy:** Không chỉnh sửa file hệ thống Antigravity, không dùng `CLOUD_CODE_URL`. Xem báo cáo kiểm định bảo mật đầy đủ tại **[SECURITY.md](./SECURITY.md)**.

---

## Kiến trúc hệ thống

```mermaid
flowchart LR
    AGY["Google Antigravity\n(Chat · Side Pane · Sidebar)"] <-->|"MCP Stdio + SEP-1865 UI"| MCP["antigravity-codex-claude\nMCP Server v2.0"]
    MCP -->|"shell: false · -s read-only"| CODEX["OpenAI Codex CLI\n(~/.codex + CODEX_HOME)"]
    MCP -->|"shell: false · --permission-mode plan\ndisableAllHooks: true"| CLAUDE["Anthropic Claude Code CLI\n(~/.claude + CLAUDE_CONFIG_DIR)"]
    MCP -->|"IP-pinned HTTPS / Loopback\nredirect: error · 2MB cap"| API["DeepSeek · OpenRouter · Groq\nxAI · Ollama / LM Studio"]
```

---

## Tính năng nổi bật

- **1 Bảng Điều Khiển MCP App Thống Nhất:**
  - Chuyển tức thì giữa **OpenAI Codex · Claude Code · API / Ollama** ngay trên thanh đỉnh (hiển thị trong đoạn chat, ghim ở Side Pane phải hoặc mở từ Sidebar trái).
  - Tự đồng bộ giao diện **Light / Dark** theo Antigravity, lưới `4px`, `tabular-nums`, thanh đo tỷ lệ **Prompt Cache hit** và **Lịch sử đa nhà cung cấp** ghi nhận Token thực tế (`in / cache % / out / cost`).
- **Đa Tài Khoản & Tự Nhảy Dự Phòng (`auto-failover` / `round-robin` / `pinned`):**
  - **OpenAI Codex:** Cô lập qua `CODEX_HOME`, hỗ trợ đăng nhập trình duyệt OAuth (`Business`, kèm copy link mở Tab Ẩn danh) và mã thiết bị (`Plus`).
  - **Claude Code:** Cô lập qua `CLAUDE_CONFIG_DIR`, hỗ trợ `claude auth login` cho nhiều tài khoản Claude Pro/Max/Team hoặc `ANTHROPIC_API_KEY`.
- **Hội Chẩn & Review Git Chéo (`codex_ask`, `codex_review`):**
  - Gọi **OpenAI Codex** hoặc **Claude Code** đọc trực tiếp workspace để review thay đổi Git (`uncommitted`, so với `develop`/`main`, hoặc theo `commit_sha`) ở chế độ chỉ-đọc an toàn (với Claude Code, server tự thu thập `git diff` an toàn từ Node rồi đưa vào prompt nên review chính xác dù tắt hoàn toàn `Bash`).
- **Cấu Hình API / Ollama 1 Click:**
  - Tích hợp sẵn 7 mẫu (DeepSeek, OpenRouter, Groq, xAI Grok, Ollama Local, LM Studio, Custom HTTPS), nút **Test** dò danh sách model trực tiếp từ `GET /models`, và đính kèm `context_files` chỉ-đọc an toàn (tự chặn `.env`, `.git`, khóa bí mật).

---

## Tóm tắt kiểm định bảo mật

Đã trải qua kiểm toán đối kháng Red-Team độc lập — xem chi tiết đầy đủ & lệnh tự kiểm chứng tại **[SECURITY.md](./SECURITY.md)**:

| Hạng mục | Cơ chế bảo vệ thực thi |
|---|---|
| **Chống RCE trên repo lạ** | Codex dùng `-s read-only --ignore-user-config`. Claude Code dùng `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config` + `disableAllHooks: true` + `permissions.deny`. |
| **Chống Command Injection** | 100% `shell: false`; bóc tách shim `.cmd` của npm đúng theo gói `@openai/codex` hoặc `@anthropic-ai/claude-code` kèm kiểm tra path traversal. |
| **Chống SSRF & DNS Rebinding** | Chặn HTTP ngoài loopback, phân tích đủ 8 nhóm IPv6 CIDR (chặn metadata/ULA/NAT64/6to4/IPv4-mapped), **ghim IP đã duyệt** vào socket TLS (`servername` SNI), chặn mọi redirect `3xx` và giới hạn phản hồi `2 MB`. |
| **Chống Prompt Injection trộm API Key** | `provider_manage` khóa cứng `visibility: ["app"]` (chỉ thao tác tay trên UI); tự xóa `apiKey` nếu đổi origin `base_url`; allowlist 12 tên biến môi trường LLM hợp lệ; che key trên chuỗi gốc trước khi cắt gọn lỗi. |
| **Chống rò rỉ tệp bí mật** | `realpathSync` fail-closed chặn xuyên hãng `.codex`, `.claude`, `.codex-accounts`; chặn `.env*`, `.credentials.json`, `.claude.json`, `.git/**`, `.ssh/**`, `.aws/**`, `appsettings.*.json`, `*.pem/*.key/*.ppk`; kiểm tra magic bytes tệp ảnh. |
| **Chuỗi phụ thuộc** | Chỉ 2 runtime dependencies (`@modelcontextprotocol/sdk`, `zod`), `npm audit --audit-level=high` = **`0 vulnerabilities`**. |

---

## Yêu cầu môi trường

1. **Google Antigravity** (hỗ trợ Plugins & MCP Apps).
2. **Node.js `>= 20`** (`node -v`).
3. **Cài nhà cung cấp bạn muốn dùng** *(có thể cài 1 hoặc cả 3 — bảng điều khiển tự nhận diện)*:
   - **OpenAI Codex:** Cài extension OpenAI ChatGPT/Codex trên VS Code/Antigravity, hoặc `npm install -g @openai/codex`
   - **Anthropic Claude Code:** `npm install -g @anthropic-ai/claude-code`
   - **DeepSeek / OpenRouter / Groq / xAI / Ollama:** Không cần cài thêm CLI! *(Trên Windows khuyên đặt API key qua biến môi trường như `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`...)*

---

## Cài đặt nhanh (1 lệnh)

### Windows (PowerShell)
```powershell
git clone https://github.com/thanh-16/antigravity-codex-claude.git "$env:USERPROFILE\.gemini\config\plugins\chatgpt-codex"
& "$env:USERPROFILE\.gemini\config\plugins\chatgpt-codex\install.ps1"
```

### macOS / Linux
```bash
git clone https://github.com/thanh-16/antigravity-codex-claude.git ~/.gemini/config/plugins/chatgpt-codex
bash ~/.gemini/config/plugins/chatgpt-codex/install.sh
```

Cài xong, khởi động lại (hoặc Refresh) **Google Antigravity** là plugin tự nạp ngay.

---

## Cách dùng nhanh

1. **Mở bảng điều khiển:** Nhắn trong khung chat Antigravity:
   > *"Mở bảng điều khiển Codex & Claude"*
2. **Chọn hãng ở thanh trên cùng (`OpenAI Codex` / `Claude Code` / `API / Ollama`):**
   - **OpenAI Codex:** Bấm tab **Tài khoản** → **Đăng nhập** (Business dùng Trình duyệt; acc phụ bấm **Sao chép link** mở Tab Ẩn danh).
   - **Claude Code:** Bấm tab **Tài khoản** → **Đăng nhập** (`claude auth login`) hoặc đặt sẵn `ANTHROPIC_API_KEY`.
   - **API / Ollama:** Bấm tab **Cấu hình API** → chọn mẫu (DeepSeek / OpenRouter / Groq / Ollama) → nhập biến môi trường hoặc API key → **Lưu** → bấm **Test**.
3. **Hỏi & Review code trực tiếp trong chat chính:**
   - *"Hỏi GPT (`gpt-6.3-astra`) phân tích kiến trúc module auth này"*
   - *"Nhờ Claude (`claude-sonnet-4-5`) review các thay đổi chưa commit trong repo"*
   - *"Hỏi DeepSeek (`deepseek-reasoner`) giải thích thuật toán này kèm file `src/index.ts`"*

---

## Phát triển & Kiểm thử

```bash
cd server
npm ci
npm test
npm audit --audit-level=high
```

## Giấy phép

Phát hành theo giấy phép [MIT](./LICENSE).
