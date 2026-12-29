---
name: chatgpt-codex
description: "Hội chẩn kiến trúc, phân tích lỗi và review code chéo đa nhà cung cấp bằng OpenAI ChatGPT Codex CLI (gpt-6.3-astra, gpt-6.2-sol...), Anthropic Claude Code CLI (claude-sonnet-4-5, claude-opus-4-1...) và OpenAI-Compatible API (DeepSeek, OpenRouter, Groq, xAI, Ollama/LM Studio) kèm bảng điều khiển MCP App chọn model, quản lý đa tài khoản và đo Token thực tế ngay trong Antigravity. Dùng khi người dùng nhắc tới: mở bảng GPT, mở bảng Claude, chọn model GPT/Claude/DeepSeek/Ollama, xem token, hỏi GPT, hỏi Claude, review chéo bằng GPT/Claude, thêm tài khoản ChatGPT/Claude."
---

# Cầu Nối Đa Nhà Cung Cấp AI (`Codex · Claude · OpenAI-Compatible`)

Kỹ năng này kết nối Google Antigravity với **3 nhóm nhà cung cấp AI** qua chuẩn MCP Stdio + MCP App tương tác (không can thiệp proxy hệ thống, chế độ chỉ-đọc an toàn):

1. **OpenAI ChatGPT / Codex CLI (`provider: "codex"`):** Dùng gói ChatGPT Business/Pro/Plus qua `codex` chính chủ, cô lập nhiều acc theo `CODEX_HOME`, khóa cứng `-s read-only --ephemeral --ignore-user-config --json`.
2. **Anthropic Claude Code CLI (`provider: "claude"`):** Dùng gói Claude Pro/Max/Team hoặc `ANTHROPIC_API_KEY` qua `claude` chính chủ, cô lập nhiều acc theo `CLAUDE_CONFIG_DIR`, khóa cứng `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config` + `disableAllHooks: true`.
3. **OpenAI-Compatible API (`provider: "openai-compat"`):** DeepSeek, OpenRouter, Groq, xAI Grok, Ollama & LM Studio cục bộ (cấu hình endpoint/key an toàn trực tiếp trên bảng điều khiển UI).

## Bảng điều phối công cụ

- **Mở bảng điều khiển / xem Token / kiểm tra kết nối sống:** Gọi `codex_panel` hoặc `codex_accounts_status`.
- **Hỏi đáp / hội chẩn mã nguồn:** Gọi `codex_ask` (truyền `provider: "codex" | "claude" | "openai-compat"` hoặc bỏ trống để dùng nhà cung cấp đang chọn trên bảng điều khiển; truyền `workspace_dir`, và `context_files` nếu dùng `openai-compat`).
- **Review Git chéo (chỉ-đọc):** Gọi `codex_review` với `workspace_dir` và `provider: "codex" | "claude"` (`scope: "uncommitted" | "base_branch" | "commit"`).
- **Quản lý tài khoản Codex:** `codex_account_manage` (`login_browser`, `login_device`, `set_active`, `set_strategy`, `set_default_model`, `clear_cooldown`, `toggle_account`, `remove_account`, `reset_stats`).
- **Quản lý tài khoản Claude:** `claude_account_manage` (`login_browser`, `set_active`, `set_strategy`, `set_default_model`, `clear_cooldown`, `toggle_account`, `remove_account`, `reset_stats`).
- **Cấu hình API / Ollama & đổi nhà cung cấp:** Người dùng thao tác trực tiếp trên bảng điều khiển MCP App (`provider_manage` khóa `visibility: ["app"]` chống prompt injection sửa endpoint/rò rỉ API key).
