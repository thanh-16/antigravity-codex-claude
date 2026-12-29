# ChatGPT & Codex Multi-Account Bridge cho Google Antigravity

Plugin MCP + **MCP App tương tác** giúp kết nối trực tiếp tài khoản **ChatGPT (Business / Pro / Plus)** vào khung chat **Google Antigravity** thông qua trình thực thi **OpenAI Codex CLI chính chủ** (`codex` / `codex.exe`).

> **Hoạt động sạch chuẩn MCP:** Không can thiệp proxy mạng, không sửa file hệ thống hay biến môi trường lõi của Antigravity, toàn bộ phiên hỏi đáp & review code chạy trong chế độ **`--sandbox read-only`**.

---

## Tính năng chính

- **Bảng điều khiển tương tác ngay trong Antigravity (MCP App):**
  - Mở trực tiếp **trong đoạn chat**, ghim ở **Side Pane** bên phải, hoặc mở toàn trang từ **Sidebar** bên trái (`ChatGPT & Codex`).
  - Bấm chọn Model theo gói tài khoản (`gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`...), chọn độ sâu suy luận (`low` → `ultra`) và xem thống kê **Token thực tế** (Input / Cache / Output) đọc trực tiếp từ JSONL của Codex CLI.
  - Dải chuyển nhanh tài khoản ngay trên đầu bảng (`default`, `acc-2`, `acc-3`...) để đổi acc chỉ bằng 1 click.
- **Quản lý nhiều tài khoản ChatGPT độc lập:**
  - Cô lập hoàn toàn từng tài khoản qua `CODEX_HOME` riêng (`~/.codex` cho `default`, `~/.codex-accounts/<alias>` cho các tài khoản phụ).
  - Hỗ trợ cả **đăng nhập trình duyệt OAuth** (`login_browser` — dùng tốt cho **ChatGPT Business** kể cả khi workspace tắt Device Auth, kèm nút copy link mở Tab Ẩn danh cho acc thứ 2, thứ 3) lẫn **mã thiết bị 1 lần** (`login_device` cho Plus/Personal).
  - Tự động xoay vòng và chuyển tài khoản dự phòng ngay trong cùng lượt hỏi khi gặp `429` (hết hạn mức) hoặc `401` (hết hạn phiên): `auto-failover`, `round-robin`, hoặc `pinned`.
- **Hội chẩn mã nguồn & Review Git chéo (`codex_ask`, `codex_review`):**
  - Cho ChatGPT đọc trực tiếp workspace để phân tích lỗi, đối chiếu kiến trúc hoặc review thay đổi Git (`uncommitted`, so với nhánh `develop`/`main`, hoặc theo mã commit) với kết quả trả về ngay trong luồng chat chính của Antigravity.

---

## Yêu cầu môi trường

1. **Google Antigravity** (phiên bản hỗ trợ Plugin & MCP App).
2. **Node.js `>= 20`** (`node -v`).
3. **OpenAI Codex CLI chính chủ** (chọn 1 trong 2 cách):
   - Đã cài sẵn extension **OpenAI ChatGPT / Codex** trong VS Code hoặc Antigravity (plugin tự tìm `codex.exe` / `codex` bản mới nhất), **hoặc**
   - Cài toàn cục qua npm:
     ```bash
     npm install -g @openai/codex
     ```

---

## Cài đặt nhanh

### Windows (PowerShell)
```powershell
git clone https://github.com/thanh-16/antigravity-chatgpt-codex.git "$env:USERPROFILE\.gemini\config\plugins\chatgpt-codex"
& "$env:USERPROFILE\.gemini\config\plugins\chatgpt-codex\install.ps1"
```

### macOS / Linux
```bash
git clone https://github.com/thanh-16/antigravity-chatgpt-codex.git ~/.gemini/config/plugins/chatgpt-codex
bash ~/.gemini/config/plugins/chatgpt-codex/install.sh
```

Sau khi cài xong, khởi động lại (hoặc Refresh) **Google Antigravity** để nhận plugin `chatgpt-codex`.

---

## Cách sử dụng

1. **Mở bảng điều khiển:** Nhắn trong khung chat Antigravity:
   > *"Mở bảng điều khiển ChatGPT & Codex"*
2. **Đăng nhập tài khoản ChatGPT đầu tiên (`default`):**
   - Bấm nút **Đăng nhập trình duyệt** trên bảng điều khiển (khuyên dùng cho **ChatGPT Business**), đăng nhập xong là dùng ngay.
3. **Thêm tài khoản thứ 2, thứ 3:**
   - Vào tab **Tài khoản** → đặt tên (ví dụ `acc-2`) → bấm **Đăng nhập trình duyệt** → bấm **Copy link OAuth** dán vào **Tab Ẩn danh** để đăng nhập tài khoản ChatGPT khác mà không bị đăng xuất tài khoản chính.
4. **Hỏi & Review code chung với chat chính:**
   - Chọn model trên bảng điều khiển, rồi nhắn trực tiếp trong Antigravity, ví dụ:
     - *"Hỏi GPT phân tích kiến trúc luồng auth của project này"*
     - *"Nhờ ChatGPT review các thay đổi chưa commit trong repo"*

---

## Bảo mật & Quyền riêng tư

- **Không lưu token trong thư mục plugin:** Phiên đăng nhập OAuth và cấu hình tài khoản nằm hoàn toàn trên máy cá nhân của từng người tại `~/.codex` và `~/.codex-accounts` (được chặn sẵn trong `.gitignore`).
- **Chống rò rỉ dữ liệu & chống Command Injection:**
  - 100% tiến trình con chạy với `shell: false` (không gọi `cmd.exe` / `/bin/sh`).
  - Khóa cứng `--sandbox read-only --ephemeral` cho mọi lệnh hỏi/review.
  - Tự động chặn đọc/đính kèm mọi đường dẫn trỏ vào `~/.codex` hoặc `~/.codex-accounts`.

---

## Kiểm thử (Development)

```bash
cd server
npm ci
npm test
```

## Giấy phép

Phát hành theo giấy phép [MIT](./LICENSE).
