# Capcut (YT Downloader + OpenCut)

App desktop chạy trên Windows, gồm:

- **Tải video YouTube** bằng yt-dlp, chọn được bản lồng tiếng (audio theo ngôn ngữ), phụ đề, chỉ âm thanh.
- **Chỉnh sửa video** bằng [OpenCut](https://github.com/opencut-app/opencut-classic) nhúng sẵn trong app (khung hình, chữ, font, logo...).
- **Mẫu OpenCut + xuất hàng loạt**: thiết kế project trong OpenCut rồi bấm **Lưu làm mẫu**; sau đó áp mẫu cho
  nhiều video (chọn file hoặc cả thư mục) ngay trong tab **Xuất hàng loạt** của app, không cần mở OpenCut.
  - Video trên track chính của project (video mẫu) được thay bằng từng video mới.
  - Chữ `{title}` được thay bằng tiêu đề của từng video (mặc định là tên file, sửa/dán danh sách được trước khi xuất).
  - Mỗi mẫu có thư mục xuất riêng.
  - Nhãn dán **Sóng âm** (thư viện Shapes trong OpenCut): dải sóng chuyển động theo âm thanh của timeline, nền
    trong suốt, 15 kiểu (sóng liền, vạch, nét mảnh, vạch bo tròn, chấm, LED, cột từ đáy/bo tròn/rủ xuống, đồi sóng,
    sóng dọc, vòng tròn, vòng đối xứng, bán nguyệt), tô một màu / chuyển màu ngang, dọc, từ tâm / cầu vồng; chỉnh
    được độ nhạy, số vạch, kích thước, khung nền tuỳ chọn. Khi xuất nhanh, ffmpeg vẽ sóng bằng `showwaves` + bảng
    tra `remap` và ảnh lớp màu do OpenCut dựng theo cùng quy tắc nên trông như bản xem trước.
  - Cắt intro: đặt một đoạn intro mẫu cho mẫu, app so dấu vân tay âm thanh (Chromaprint trong ffmpeg) để tìm
    intro trong vài phút đầu mỗi video và cắt tới hết intro; mỗi video cũng nhập tay được số giây cắt.
  - Mẫu chỉ có chữ/logo/ảnh/video phủ xuất nhanh bằng ffmpeg + GPU; mẫu có keyframe/hiệu ứng thì OpenCut tự dựng
    (chậm hơn). Việc xuất chạy trong cửa sổ OpenCut ẩn (`/batch-runner`), mẫu lưu ở `app/oc_templates/`.
- **Đăng Facebook**: đăng video đã xuất lên nhiều page (video thường hoặc Reels), đăng ngay hoặc hẹn giờ
  bằng lịch của Facebook, chia đều video cho các page. Cần một app Meta của riêng bạn (chế độ Development là đủ)
  và User Access Token từ Graph API Explorer; token page lưu trong `app/facebook.json` (không đưa lên git).
- **Thu nhập**: tổng hợp thu nhập ước tính của các page (Page Insights `monetization_approximate_earnings`) theo
  ngày/tháng, theo page, theo nguồn và theo từng video (đánh dấu video đăng từ app), cộng các khoản nhập tay
  (YouTube, TikTok, tài trợ…), xuất CSV. Cần thêm quyền `read_insights` khi tạo token; lịch sử lưu ở `app/income.json`.

## Cấu trúc

```
app/        App desktop (Python + pywebview): server.py, editor.py, oc_launcher.py, index.html
opencut/    Mã nguồn OpenCut (bản classic, MIT) + phần xuất hàng loạt (apps/web/src/batch)
_tools/     Python, Node, Bun, ffmpeg cài cục bộ (không đưa lên git)
yt-dlp/     Mã nguồn yt-dlp (không đưa lên git)
```

## Cài đặt

1. Đặt các công cụ vào `_tools/`:
   - `_tools/Python314/` (Python 3.14), cài thêm `pywebview`
   - `_tools/node/node.exe`
   - `_tools/bun/`
   - `_tools/ffmpeg/` (ffmpeg.exe, ffprobe.exe)
2. Clone yt-dlp vào `yt-dlp/`:
   ```
   git clone https://github.com/yt-dlp/yt-dlp yt-dlp
   ```
3. Build OpenCut:
   ```
   cd opencut
   bun install
   copy apps\web\.env.example apps\web\.env.local   # rồi sửa NEXT_PUBLIC_SITE_URL=http://127.0.0.1:3917
   powershell -File ..\app\build_opencut.ps1
   ```
4. Chạy app:
   ```
   _tools\Python314\pythonw.exe app\server.py
   ```

## Đóng gói cho máy khác

```
_tools\Python314\python.exe app\dist\build_dist.py
```

Cần build OpenCut trước. Kết quả nằm trong `dist\`:

- `YT Downloader Setup.exe`: bộ cài một file (~270 MB). Chạy là cài vào `%LOCALAPPDATA%\YT Downloader`, tạo lối tắt
  trên Desktop/Start Menu rồi mở app; chạy bản mới hơn để cập nhật (giữ nguyên cài đặt, mẫu, token). Tuỳ chọn:
  `/dir=<thư mục>`, `/noshortcut`, `/nolaunch`.
- `YT Downloader\`: bản chạy ngay, chép cả thư mục sang máy khác rồi mở `YT Downloader.exe`.

Máy chạy cần Windows 10/11 64-bit và Microsoft Edge WebView2 Runtime (Windows 11 có sẵn; thiếu thì app báo và mở
trang tải). Không đóng gói dữ liệu cá nhân (token Facebook, cài đặt, thu nhập, mẫu OpenCut); video tải về và video
xuất mặc định nằm trong `Videos\YT Downloader`.

## Giấy phép

OpenCut thuộc bản quyền OpenCut, phát hành theo giấy phép MIT (xem `opencut/LICENSE`).
