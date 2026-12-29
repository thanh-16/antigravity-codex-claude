---
name: chatgpt-codex
description: "Hội chẩn kiến trúc, phân tích lỗi, review code chéo bằng ChatGPT (gpt-6.3-astra / gpt-6.2-astra / gpt-6.2-sol qua OpenAI Codex CLI chính chủ), mở bảng điều khiển MCP App chọn model + theo dõi Token thực tế và quản lý xoay vòng nhiều tài khoản ChatGPT ngay trong khung chat Antigravity. Dùng khi người dùng nhắc tới: mở bảng GPT, xem token GPT, chọn model GPT, hỏi GPT, nhờ ChatGPT, Codex, review chéo bằng GPT, thêm tài khoản ChatGPT, đổi acc ChatGPT."
---

# Cầu Nối Đa Tài Khoản ChatGPT & Codex + Bảng Điều Khiển MCP App (`chatgpt-codex`)

Kỹ năng này kết nối trực tiếp Antigravity với dàn tài khoản ChatGPT (Business / Pro / Plus) thông qua MCP App + MCP Server `chatgpt-codex` chạy trên `codex.exe` chính chủ của OpenAI, hoàn toàn không can thiệp proxy hệ thống.

## 1. Bảng Điều Phối Công Cụ Theo Ý Định Người Dùng

1. **Mở bảng điều khiển chọn Model, xem lượng Token thực tế hoặc quản lý tài khoản bằng nút bấm:**
   - Gọi `codex_panel` (hỗ trợ mở thành khung **Side Pane** cạnh phải hoặc toàn trang từ Sidebar trái với nhãn **ChatGPT & Codex**) hoặc `codex_accounts_status` (hiển thị bảng tương tác trực tiếp **ngay trong đoạn chat**).
2. **Hỏi đáp, hội chẩn kiến trúc, phân tích bug hoặc đọc tệp dự án bằng GPT:**
   - Gọi `codex_ask` với `prompt` rõ ràng và truyền `workspace_dir` là đường dẫn tuyệt đối thư mục dự án (khóa cứng `--sandbox read-only --ephemeral --json`).
   - Mặc định dùng model & mức suy luận mà người dùng đang bấm chọn trên bảng điều khiển (`gpt-6.3-astra` / `gpt-6.2-astra` / `gpt-6.2-sol`, hỗ trợ `low | medium | high | xhigh | max | ultra`).
3. **Thẩm định mã nguồn Git (Code Review chéo độc lập):**
   - Gọi `codex_review` với `workspace_dir` trỏ tới thư mục chứa `.git` (`scope: "uncommitted" | "base_branch" | "commit"`).
4. **Thêm tài khoản ChatGPT thứ 2, thứ 3... hoặc đăng nhập lại:**
   - **Với tài khoản ChatGPT Business (mặc định khóa mã thiết bị):** Gọi `codex_account_manage` với `action: "login_browser"` để mở thẳng luồng OAuth trình duyệt chính thức.
   - **Với tài khoản Plus / Personal (hoặc Tab Ẩn danh):** Có thể dùng `action: "login_device"` để nhận link `https://auth.openai.com/codex/device` + mã 1 lần.
5. **Đổi chế độ điều phối đa tài khoản hoặc đặt lại bộ đếm token:**
   - Gọi `codex_account_manage` với `action: "set_strategy"` (`auto-failover` | `round-robin` | `pinned`), `action: "set_default_model"`, hoặc `action: "reset_stats"`.

## 2. Nguyên Tắc An Toàn Bắt Buộc

- **Chỉ-Đọc & Bảo toàn Hooks:** Mọi lệnh chạy qua `chatgpt-codex` khóa cứng `--sandbox read-only --ephemeral`, không bao giờ gọi `cmd.exe` (`shell: false`), và chặn cứng mọi truy cập vào thư mục `.codex` / `.codex-accounts`.
- **Bảo mật phiên xác thực:** Tuyệt đối không đọc hoặc in tệp `auth.json`.
