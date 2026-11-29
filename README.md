# LUCKYVN MANAGER — Local PC & Render.com

## Cấu trúc thư mục tối gọn
- `server.js`, `src/`, `public/`, `Dockerfile`, `render.yaml`, `package.json`: Mã nguồn chạy trên **Render.com** và **Local PC**.
- `start-local.bat`: Chạy trực tiếp Máy chủ Local PC (`http://localhost:3456`).
- `install-autostart.bat`: Cài đặt **chạy ngầm không hiện CMD** khi mở máy Windows (tự tạo file chạy ngầm tích hợp **Local Server + Cloudflare Tunnel + tự động đồng bộ IP Local lên web Render**), đồng thời có sẵn tùy chọn tắt hoặc gỡ bỏ.

## Cách dùng nhanh
1. **Deploy lên Render.com**: Kéo các file `Dockerfile`, `render.yaml`, `package.json`, `package-lock.json`, `server.js`, `src/`, `public/` lên GitHub → Deploy bằng Docker (Region `Singapore`, Plan `Free`).
2. **Chạy Local ngầm & điều khiển từ điện thoại (4G/5G không cần chung Wi-Fi)**:
   - Nhấp đúp `install-autostart.bat` → chọn `1` → nhập link web Render của bạn.
   - Từ đó về sau mỗi khi mở máy tính Windows, Local Server + Cloudflare Tunnel tự chạy ngầm và tự gửi IP Local lên web Render.
   - Mở web Render trên điện thoại → chọn **`💻 Máy chủ Local (PC)`** → bấm **`📡 Lấy IP`** (hoặc gõ IP Local của PC) → nhập mật khẩu đăng nhập là dùng ngay!
