# ChatGPT & Codex Multi-Account Bridge for Google Antigravity

[![License: MIT](https://img.shields.io/badge/License-MIT-10A37F.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP Stdio + SEP-1865 App](https://img.shields.io/badge/MCP-Stdio%20%2B%20Interactive%20App-18181B.svg)](https://modelcontextprotocol.io/)
[![Sandbox: Read-Only](https://img.shields.io/badge/Sandbox-Read--Only-0D8A6A.svg)](./SECURITY.md)

Plugin **MCP Server + MCP App tương tác** giúp kết nối trực tiếp dàn tài khoản **ChatGPT (Business / Pro / Plus)** vào **Google Antigravity** thông qua trình thực thi **OpenAI Codex CLI chính chủ** (`codex` / `codex.exe`).

> **Sạch & Chuẩn MCP 100%:** Không dùng proxy trung gian, không sửa file lõi hay biến môi trường của Antigravity, không thu thập token. Mọi phiên hỏi đáp và review mã nguồn chạy trong **`--sandbox read-only`**. Xem chi tiết kiểm định bảo mật tại [SECURITY.md](./SECURITY.md).

---

## Kiến trúc hoạt động

```mermaid
flowchart LR
    AGY["Google Antigravity\n(Chat · Side Pane · Sidebar)"] <-->|"MCP Stdio + SEP-1865 UI"| MCP["chatgpt-codex\nMCP Server (Node.js)"]
    MCP -->|"shell: false · read-only · --json"| CLI["OpenAI Codex CLI\n(Chính chủ)"]
    MCP -.->|"Cô lập CODEX_HOME"| POOL["~/.codex (default)\n~/.codex-accounts/acc-2..N"]
    CLI <-->|"OAuth / HTTPS trực tiếp"| OAI["OpenAI API"]
```

---

## Tính năng nổi bật

- **Bảng điều khiển MCP App gọn đẹp ngay trong Antigravity:**
  - Hiển thị trực tiếp **trong đoạn chat**, ghim tại **Side Pane** bên phải, hoặc mở từ **Sidebar** trái (`ChatGPT & Codex`).
  - Tự thích ứng giao diện **Light / Dark** theo theme của Antigravity.
  - Dải chuyển nhanh tài khoản 1-click (`default · acc-2 · + Thêm acc`), thanh đo **Token thực tế** (Input / Cache hit % / Output / Reasoning) đọc từ JSONL chính xác của Codex CLI, chọn Model (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6-luna`...) và độ sâu suy luận (`Low` → `Ultra`).
- **Đa tài khoản ChatGPT độc lập & tự nhảy dự phòng:**
  - Mỗi tài khoản nằm trong ngăn `CODEX_HOME` riêng (`~/.codex` và `~/.codex-accounts/<alias>`), không đụng phiên của nhau.
  - Hỗ trợ **Đăng nhập Trình duyệt OAuth** (`login_browser` — dùng mượt cho **ChatGPT Business** ngay cả khi workspace khóa Device Auth, kèm nút copy link mở Tab Ẩn danh) và **Mã thiết bị 1 lần** (`login_device` cho Plus/Personal).
  - 3 chế độ điều phối: **Dự phòng (`auto-failover`)** tự nhảy acc ngay trong cùng lượt hỏi khi gặp `429`/`401`, **Xoay vòng (`round-robin`)**, và **Cố định (`pinned`)**.
- **Hội chẩn kiến trúc & Review Git chéo (`codex_ask`, `codex_review`):**
  - Đọc trực tiếp workspace để phân tích bug, đối chiếu thiết kế, hoặc review thay đổi Git (`uncommitted`, so với `develop`/`main`, hoặc theo mã commit) với kết quả trả về thẳng trong luồng chat chính của Antigravity.

---

## Tóm tắt kiểm định bảo mật

Chi tiết đầy đủ & lệnh tự kiểm chứng nằm tại **[SECURITY.md](./SECURITY.md)**:

| Hạng mục | Cam kết thực thi |
|---|---|
| **Chế độ thực thi** | Khóa cứng `-s read-only --ephemeral --ignore-user-config --json` (chỉ đọc, không sửa mã nguồn). |
| **Chống Command Injection** | 100% tiến trình con chạy `shell: false`; tự bóc tách shim `.cmd` của npm sang `node.exe + codex.js`. |
| **Chống rò rỉ phiên đăng nhập** | `fs.realpathSync` chặn hai chiều mọi `workspace_dir` / `image_paths` chạm hoặc bao trùm `~/.codex` & `~/.codex-accounts`. |
| **An toàn tiến trình & bộ nhớ** | Giới hạn buffer `512 KB`, ngân sách timeout dùng chung khi failover, mutex theo từng acc, dọn sạch cây tiến trình con khi timeout/thoát. |
| **Chuỗi phụ thuộc** | Chỉ dùng 2 dependency runtime (`@modelcontextprotocol/sdk`, `zod`), `npm audit --audit-level=high` = **`0 vulnerabilities`**, `13/13` test bảo mật & failover đạt. |

---

## Yêu cầu cài đặt

1. **Google Antigravity** (hỗ trợ Plugins & MCP Apps).
2. **Node.js `>= 20`** (`node -v`).
3. **OpenAI Codex CLI chính chủ** (chọn 1 trong 2 cách):
   - Đã cài extension **OpenAI ChatGPT / Codex** trong VS Code hoặc Antigravity *(plugin tự động tìm bản mới nhất trên Windows / macOS / Linux)*, **hoặc**
   - Cài qua npm:
     ```bash
     npm install -g @openai/codex
     ```

---

## Cài đặt nhanh (1 lệnh)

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

Cài xong, khởi động lại (hoặc Refresh) **Google Antigravity** là plugin tự nạp ngay.

---

## Hướng dẫn sử dụng nhanh

1. **Mở bảng điều khiển:** Nhắn trong Antigravity:
   > *"Mở bảng điều khiển ChatGPT & Codex"*
2. **Đăng nhập tài khoản đầu tiên (`default`):**
   - Chọn tab **Tài khoản** → bấm **Đăng nhập** (hoặc **Đăng nhập Trình duyệt (Business)**) → đăng nhập trên trình duyệt → quay lại bấm **Làm mới**.
3. **Thêm tài khoản thứ 2, thứ 3 (dự phòng khi hết quota):**
   - Bấm **+ Thêm acc** trên thanh đỉnh → bấm **Đăng nhập Trình duyệt (Business)** → bấm **Sao chép link** và mở trong **Tab Ẩn danh** (hoặc Profile Chrome khác) để không làm đăng xuất tài khoản 1.
4. **Dùng trực tiếp chung với chat chính:**
   - Chọn model & mức suy luận trên bảng điều khiển, rồi nhắn tự nhiên trong khung chat Antigravity:
     - *"Hỏi GPT phân tích nguyên nhân bug 500 ở luồng thanh toán"*
     - *"Nhờ ChatGPT review các thay đổi chưa commit trong repo này"*

---

## Khắc phục sự cố thường gặp

| Triệu chứng | Nguyên nhân & cách xử lý |
|---|---|
| `Please contact your workspace admin to enable device code authentication` | Gói **ChatGPT Business** mặc định khóa Device Auth. Hãy bấm **Đăng nhập Trình duyệt (Business)** (`login_browser`) thay vì mã thiết bị. |
| `401 Unauthorized` sau vài ngày dùng | Phiên OAuth hết hạn. Bấm nút **Đăng nhập** ngay trên dòng tài khoản tương ứng trong tab **Tài khoản**. |
| `Không tìm thấy OpenAI Codex CLI` | Cài `npm install -g @openai/codex` hoặc cài extension OpenAI Codex trên VS Code/Antigravity, hoặc đặt biến môi trường `CODEX_BIN_PATH`. |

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
