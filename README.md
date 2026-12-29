# Codex · Claude · AI Bridge for Google Antigravity (`v2.4.0`)

[![License: MIT](https://img.shields.io/badge/License-MIT-10A37F.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP Stdio + SEP-1865 App](https://img.shields.io/badge/MCP-Stdio%20%2B%20Interactive%20App-18181B.svg)](https://modelcontextprotocol.io/)
[![Sandbox: Read-Only](https://img.shields.io/badge/Sandbox-Read--Only-0D8A6A.svg)](./SECURITY.md)

Plugin **MCP Server + MCP App tương tác** tích hợp **3 nhóm nhà cung cấp AI** vào chung 1 bảng điều khiển gọn đẹp ngay trong **Google Antigravity**, tối ưu sẵn **nối phiên ăn cache 85–99%** và **đọc hạn mức / kiểm tra sống 0 token**:

1. **OpenAI ChatGPT / Codex CLI** — dùng gói ChatGPT Business / Team / Pro / Plus (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6-luna`...), cô lập đa tài khoản qua `CODEX_HOME` + `cli_auth_credentials_store="file"`, xem trực tiếp **`%` hạn mức còn lại (khung 5 giờ & 7 ngày) + giờ reset** bằng **0 token**, nối phiên `codex exec resume` và tự nhảy tài khoản khi chạm trần `429`/`401`.
2. **Anthropic Claude Code CLI** — dùng gói Claude Pro / Max / Team hoặc `ANTHROPIC_API_KEY` (`claude-sonnet-4-5`, `claude-opus-4-1`, `claude-haiku-4-5`...), đa tài khoản `CLAUDE_CONFIG_DIR`, khóa cứng chế độ chỉ-đọc + tắt hooks repo lạ, đo Token & chi phí USD thật.
3. **OpenAI-Compatible API & Local LLM** — hỗ trợ **DeepSeek, OpenRouter, Groq, xAI Grok, Ollama & LM Studio cục bộ** (`0` package HTTP ngoài, dùng Node `http/https` ghim IP chống SSRF/DNS rebinding).

> **Chuẩn MCP 100%, không hack proxy:** Không chỉnh sửa file hệ thống Antigravity, không dùng `CLOUD_CODE_URL`. Xem báo cáo kiểm định bảo mật đầy đủ tại **[SECURITY.md](./SECURITY.md)**.

---

## Kiến trúc hệ thống

```mermaid
flowchart LR
    AGY["Google Antigravity\n(Chat · Side Pane · Sidebar)"] <-->|"MCP Stdio + SEP-1865 UI"| MCP["antigravity-codex-claude\nMCP Server v2.4"]
    MCP -->|"shell: false · -s read-only\nresume cache + 0-token app-server"| CODEX["OpenAI Codex CLI\n(~/.codex + CODEX_HOME)"]
    MCP -->|"shell: false · --permission-mode plan\ndisableAllHooks: true"| CLAUDE["Anthropic Claude Code CLI\n(~/.claude + CLAUDE_CONFIG_DIR)"]
    MCP -->|"IP-pinned HTTPS / Loopback\nredirect: error · 2MB cap"| API["DeepSeek · OpenRouter · Groq\nxAI · Ollama / LM Studio"]
```

---

## Tính năng nổi bật (`v2.4.0`)

- **Bảng Điều Khiển Gọn Chuẩn Linear (Light / Dark):**
  - Chuyển tức thì giữa **Codex · Claude · API** ngay trên thanh đỉnh (hiển thị trong đoạn chat, ghim ở Side Pane phải hoặc mở từ Sidebar trái).
  - Dropdown chọn model tự dựng trong DOM (miễn nhiễm lỗi trắng nền `<select>` trên Windows WebView, hỗ trợ bàn phím đầy đủ), đổi tên gợi nhớ từng tài khoản, sửa hồ sơ API, xác nhận xóa 2 bước chống bấm nhầm và lọc lịch sử theo hãng kèm dòng lý do lỗi.
- **Xem Hạn Mức Thật & Kiểm Tra Sống `0 Token` (Codex):**
  - Đọc trực tiếp từ `codex app-server` phần trăm hạn mức còn lại của khung **5 giờ** và **7 ngày**, thời điểm làm mới, loại gói (`Team`/`Plus`/`Pro`/`Free`) và tổng token trong ngày mà **không tốn một LLM token nào**.
  - Cơ chế **Stale-While-Revalidate** giúp mở bảng và chuyển tab tức thì (`< 5ms`), tự làm mới ngầm ở nền và né trước tài khoản đã chạm `0%` hạn mức.
- **Tiết Kiệm 80–95% Quota & Chạy Nhanh Như Codex Gốc:**
  - **Giữ phiên ăn cache (`codex exec resume`):** Nối tiếp phiên chỉ-đọc theo từng `tài khoản + dự án + model` để tận dụng **85–99% prompt cache** ở các câu hỏi kế tiếp (đo đúng lượng token chênh lệch từng lượt, kèm nút **Phiên mới** khi đổi chủ đề).
  - **Đính kèm sẵn `context_files` + Chế độ `1 lượt nhanh` (`fast_mode`):** Hỗ trợ đính tệp ngữ cảnh chỉ-đọc an toàn cho **cả 3 hãng (`Codex`, `Claude`, `API`)**, giúp model trả lời thẳng trong **1 lượt (~8–12s)** thay vì tốn hàng trăm nghìn token chạy vòng lặp quét cả repo.
  - **Chế độ `Dự phòng` (`auto-failover`):** Giữ liền mạch 1 tài khoản để không bị vỡ cache giữa các lượt hỏi, tự nhảy sang tài khoản kế tiếp ngay khi chạm giới hạn `429` hoặc hết hạn `401`.
- **Hội Chẩn & Review Git Chéo (`codex_ask`, `codex_review`):**
  - Gọi **OpenAI Codex** hoặc **Claude Code** review thay đổi Git (`uncommitted`, so với `develop`/`main`, hoặc theo `commit_sha`) ở chế độ chỉ-đọc hoàn toàn độc lập (`--ephemeral`).

---

## Tóm tắt kiểm định bảo mật

Đã vượt qua nhiều vòng kiểm toán đối kháng Red-Team độc lập — xem chi tiết đầy đủ & lệnh tự kiểm chứng tại **[SECURITY.md](./SECURITY.md)**:

| Hạng mục | Cơ chế bảo vệ thực thi |
|---|---|
| **Chống RCE trên repo lạ** | Codex dùng `-s read-only --ignore-user-config -c cli_auth_credentials_store="file"`. Claude Code dùng `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config` + `disableAllHooks: true` + `permissions.deny`. |
| **Chống Command & Flag Injection** | 100% `shell: false`; bóc tách shim `.cmd` đúng gói; khóa regex chặt cho `model`, `branch`, `commit_sha`, `thread_id` (chặn dấu `-` đầu chuỗi) và truyền ảnh dạng `--image=<path>` chống nuốt subcommand. |
| **Chống SSRF & DNS Rebinding** | Chặn HTTP ngoài loopback, phân tích đủ 8 nhóm IPv6 CIDR, **ghim IP đã duyệt** vào socket TLS (`servername` SNI), chặn mọi redirect `3xx` và giới hạn phản hồi `2 MB`. |
| **Chống Prompt Injection & Lộ PII** | `provider_manage` khóa cứng `visibility: ["app"]`; tự xóa `apiKey` khi đổi origin `base_url`; allowlist 12 biến môi trường LLM; lọc sạch `email`, `accountId` và `workspaceName` khỏi dữ liệu hạn mức trả về cho LLM. |
| **Chống rò rỉ tệp bí mật** | `realpathSync` fail-closed chặn xuyên hãng `.codex`, `.claude`, `.codex-accounts`; chặn `.env*`, `.credentials.json`, `.claude.json`, `.git/**`, `.ssh/**`, `.aws/**`, `appsettings.*.json`, `*.pem/*.key/*.ppk`; kiểm tra magic bytes tệp ảnh. |
| **Chuỗi phụ thuộc** | Chỉ 2 runtime dependencies (`@modelcontextprotocol/sdk`, `zod`), `npm audit --audit-level=high` = **`0 vulnerabilities`**. |

---

## Cài đặt nhanh (1 lệnh)

> **Yêu cầu:** Google Antigravity + **Node.js `>= 20`** + ít nhất 1 nhà cung cấp (OpenAI Codex CLI, Claude Code CLI, hoặc API key DeepSeek/OpenRouter/Groq/Ollama).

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

## Mẹo dùng tiết kiệm Quota nhất (như Codex gốc)

1. **Để chế độ điều phối là `Dự phòng` (`auto-failover`) + bật `Giữ phiên`:** Mọi câu hỏi nối tiếp đi vào cùng 1 tài khoản sẽ hưởng **85–99% prompt cache**; khi tài khoản đó hết hạn mức 5 giờ hệ thống mới tự nhảy sang tài khoản thứ 2.
2. **Để mức suy luận thường ngày là `Med` (hoặc `High`):** Chỉ bật `Extra` (`xhigh`) khi gặp bug hóc búa hoặc bài toán kiến trúc lớn.
3. **Bật `1 lượt nhanh` (hoặc nhờ Antigravity đính kèm tệp liên quan):** Khi đã biết tệp cần hỏi, chế độ `1 lượt nhanh` trả lời trực tiếp trong ~8–12 giây mà không mở hàng chục lệnh shell quét toàn bộ repo.
4. **Xem `%` hạn mức và bấm `Kiểm tra` thoải mái:** Cả nút **Làm mới** lẫn **Kiểm tra / Test** trên Codex đều dùng `codex app-server` nên tốn **0 token**.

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
