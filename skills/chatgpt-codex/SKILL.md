---
name: chatgpt-codex
description: "Hội chẩn kiến trúc, phân tích lỗi và review code chéo đa nhà cung cấp bằng OpenAI ChatGPT Codex CLI (gpt-6.3-astra, gpt-6.2-sol...), Anthropic Claude Code CLI (claude-sonnet-4-5, claude-opus-4-1...) và OpenAI-Compatible API (DeepSeek, OpenRouter, Groq, xAI, Ollama/LM Studio) kèm bảng điều khiển MCP App chọn model, quản lý đa tài khoản, xem hạn mức % 5h/7d 0-token và nối phiên ăn cache ngay trong Antigravity. Dùng khi người dùng nhắc tới: mở bảng GPT, mở bảng Claude, chọn model GPT/Claude/DeepSeek/Ollama, xem hạn mức/quota/token, hỏi GPT, hỏi Claude, review chéo bằng GPT/Claude, thêm tài khoản ChatGPT/Claude."
---

# Cầu Nối Đa Nhà Cung Cấp AI (`Codex · Claude · OpenAI-Compatible` — `v2.4.0`)

Kỹ năng này kết nối Google Antigravity với **3 nhóm nhà cung cấp AI** qua chuẩn MCP Stdio + MCP App tương tác (không can thiệp proxy hệ thống, chế độ chỉ-đọc an toàn):

1. **OpenAI ChatGPT / Codex CLI (`provider: "codex"`):** Dùng gói ChatGPT Business/Team/Pro/Plus qua `codex` chính chủ, cô lập nhiều acc theo `CODEX_HOME` + `cli_auth_credentials_store="file"`, xem `%` hạn mức còn lại (5 giờ / 7 ngày) và kiểm tra sống bằng **0 token** qua `codex app-server`, nối phiên `codex exec resume` ăn 85–99% prompt cache.
2. **Anthropic Claude Code CLI (`provider: "claude"`):** Dùng gói Claude Pro/Max/Team hoặc `ANTHROPIC_API_KEY` qua `claude` chính chủ, cô lập nhiều acc theo `CLAUDE_CONFIG_DIR`, khóa cứng `--permission-mode plan --tools Read,Glob,Grep --setting-sources user --strict-mcp-config` + `disableAllHooks: true`.
3. **OpenAI-Compatible API (`provider: "openai-compat"`):** DeepSeek, OpenRouter, Groq, xAI Grok, Ollama & LM Studio cục bộ (cấu hình endpoint/key an toàn trực tiếp trên bảng điều khiển UI).

## Quy tắc tối ưu tốc độ & tiết kiệm Quota (BẮT BUỘC KHI GỌI `codex_ask`)

1. **Đính kèm sẵn `context_files` + bật `fast_mode: true` khi đã biết rõ tệp cần hỏi:**
   - Nếu bạn (Antigravity) đã định vị được `1–10` tệp mã nguồn liên quan trong `workspace_dir`, **luôn truyền danh sách đường dẫn tương đối vào `context_files`** và đặt **`fast_mode: true`** (với Codex).
   - Nhờ vậy Codex/Claude phân tích trực tiếp trong **1 lượt (~8–12s, tiết kiệm 80–95% quota)** thay vì tự mở 15–20 lệnh shell quét mò toàn bộ repo.
   - Chỉ bỏ `fast_mode` (`fast_mode: false` hoặc bỏ trống) khi câu hỏi mang tính khảo sát rộng và chưa biết mã nguồn nằm ở tệp nào.
2. **Tận dụng nối phiên ăn cache (`new_session`):**
   - Giữ mặc định `new_session: false` cho các câu hỏi nối tiếp cùng chủ đề/dự án để hưởng 85–99% prompt cache.
   - Chỉ đặt `new_session: true` khi người dùng chuyển hẳn sang bài toán mới không liên quan.
3. **Xem hạn mức / kiểm tra kết nối 0 token:**
   - Dùng `codex_panel` hoặc `codex_accounts_status` (`refresh_quota: true` khi cần ép cập nhật `%` 5h/7d mới nhất; `verify_live: true` trên Codex cũng dùng `codex app-server` tốn **0 token**).

## Bảng điều phối công cụ

- **Mở bảng điều khiển / xem `%` hạn mức 5h & 7d / xem Token:** `codex_panel` hoặc `codex_accounts_status` (`verify_live`, `refresh_quota`).
- **Hỏi đáp / hội chẩn mã nguồn:** `codex_ask` (`prompt`, `provider`, `workspace_dir`, `context_files`, `fast_mode`, `new_session`, `model`, `reasoning_effort`, `account`, `profile_id`).
- **Review Git chéo (chỉ-đọc, phiên độc lập):** `codex_review` (`workspace_dir`, `provider: "codex" | "claude"`, `scope: "uncommitted" | "base_branch" | "commit"`).
- **Quản lý tài khoản Codex:** `codex_account_manage` (`login_browser`, `login_device`, `set_active`, `rename_account`, `probe_account`, `set_strategy`, `set_default_model`, `set_reuse_sessions`, `set_fast_mode`, `reset_sessions`, `clear_cooldown`, `toggle_account`, `remove_account`, `reset_stats`).
- **Quản lý tài khoản Claude:** `claude_account_manage` (`login_browser`, `set_active`, `rename_account`, `probe_account`, `set_strategy`, `set_default_model`, `clear_cooldown`, `toggle_account`, `remove_account`, `reset_stats`).
- **Cấu hình API / Ollama & đổi nhà cung cấp:** Người dùng thao tác trực tiếp trên bảng điều khiển MCP App (`provider_manage` khóa `visibility: ["app"]`).
