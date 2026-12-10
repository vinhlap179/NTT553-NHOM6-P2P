# Đánh giá hiệu năng

> File này là **khung đo + hướng dẫn**. Các bảng kết quả bên dưới để **trống**: hãy chạy trên thiết bị/mạng thật của nhóm rồi điền số liệu.
> Không dùng số liệu của máy ảo/loopback làm kết quả đồ án.

## 1. Cách đo

- Công cụ: trang **`/bench.html`** (máy gửi điều khiển, máy nhận mở link và để yên). Dữ liệu sinh tại chỗ nên đo được 1 GB mà không cần file thật; máy nhận **bỏ** dữ liệu nên không bị giới hạn bởi RAM/đĩa.
- **Tốc độ** = dung lượng file ÷ thời gian từ chunk đầu đến chunk cuối, đo **ở máy nhận**. Đơn vị MB/s với 1 MB = 1.048.576 byte (nhân 8 để ra Mbit/s).
- **Đường truyền / RTT** lấy từ `getStats()` (candidate pair đang chọn). Cột "Đường truyền" cho biết **P2P trực tiếp** hay **TURN relay**.
- Mỗi cấu hình lặp ≥ 3 lần, bỏ lượt khởi động (warm-up) và báo cáo **trung bình ± độ lệch** hoặc min–max.
- Kiểm tra chéo bằng `chrome://webrtc-internals` (đồ thị bitrate, candidate pair) và chụp ảnh đưa vào báo cáo.
- Ghi rõ cấu hình máy, trình duyệt, mạng (nhà mạng, Wi-Fi/4G), có/không SHA-256 (băm làm tốn CPU nên giảm tốc độ – nên đo cả hai).

## 2. Quy trình từng kịch bản (khớp sheet *Benchmark*)

Chung: máy gửi mở `/bench.html` ➜ chọn kịch bản, dung lượng, chunk ➜ **Tạo phiên** ➜ máy nhận mở link (hoặc quét QR) ➜ khi thấy "Máy nhận đã kết nối P2P ✔" bấm **Chạy**. Kết quả tự vào bảng; dùng **Tải CSV** / **Sao chép** để đưa vào Excel.

| Kịch bản | Thiết lập | Lưu ý |
|---|---|---|
| LAN 1 Gbps (100 MB) | Hai máy cùng mạng; tick cả chunk 16 KB và 64 KB | Nên cắm dây Gigabit; Wi-Fi sẽ thấp hơn nhiều |
| Internet cùng ISP (100 MB) | Hai nhà cùng nhà mạng | Cột "Đường truyền" nên là *P2P qua NAT* |
| Internet khác ISP (100 MB) | Wi-Fi ↔ 4G/5G | Nếu hiện *TURN relay* nghĩa là NAT chặn P2P – ghi nhận |
| Bắt buộc qua TURN (100 MB) | Tick **Ép TURN relay**, cùng cặp máy/mạng với dòng trên | Cần coturn đã chạy (README). So sánh trực tiếp với dòng P2P |
| Mạng yếu/chập chờn (100 MB) | Xem §3 | Kỳ vọng: không mất dữ liệu, không rớt kết nối, SHA-256 khớp |
| File lớn 1 GB | Dung lượng 1024, chunk 64 KB, **tắt warm-up** | Mở Task Manager của Chrome (Shift+Esc) chụp RAM của tab gửi/nhận. Thêm một lần thử bằng **file thật 1 GB** ở trang chính (ghi ra đĩa) |
| So sánh chunk 16 KB vs 64 KB | Tick cả hai, cùng môi trường, lặp ≥ 5 | Hai chunk chạy xen kẽ trên cùng một kết nối nên so sánh công bằng |
| **Đứt kết nối giữa chừng** (yêu cầu thầy) | Nút **⚡ Chạy kịch bản đứt kết nối** | Tự đóng kết nối ở 30 % và 60 %; xem cột "Gián đoạn", "Gián đoạn TB (s)", SHA-256 |

Ngoài ra thử **đứt thật**: trang chính, đang tải file lớn, tắt Wi-Fi ~10 s rồi bật lại; chụp banner "Mất kết nối… tiếp tục từ X MB".

## 3. Mô phỏng mạng yếu

- **Chrome DevTools ➜ Network ➜ Throttling thường KHÔNG áp dụng cho WebRTC** (nó chỉ tác động HTTP/WebSocket), nên "Throttle Fast 3G" trong bảng kế hoạch sẽ không cho kết quả đúng. Hãy dùng một trong các cách sau:
  - Windows: **Clumsy** (tạo trễ / mất gói / giới hạn UDP) – lọc `udp`.
  - Linux: `sudo tc qdisc add dev <iface> root netem delay 100ms 30ms loss 3% rate 2mbit`
  - macOS: *Network Link Conditioner*.
  - Hoặc dùng mạng 4G tín hiệu yếu / đứng xa router.
- Nếu không có công cụ trên, ô **Giới hạn tốc độ gửi** trong benchmark mô phỏng ở **tầng ứng dụng** (chỉ chứng minh luồng điều khiển hoạt động, **không** phải mạng thật – phải ghi rõ trong báo cáo).

## 4. Bảng kết quả (điền sau khi đo)

### 4.1 Tốc độ theo kịch bản (100 MB, chunk 64 KB, SHA-256 bật)

| Kịch bản | Đường truyền thực tế | RTT TB (ms) | Tốc độ TB (MB/s) | Min–Max | Kỳ vọng kế hoạch | Đạt? |
|---|---|---|---|---|---|---|
| LAN 1 Gbps | | | | | > 50 MB/s | |
| Internet cùng ISP | | | | | 5–20 MB/s | |
| Internet khác ISP | | | | | 2–10 MB/s | |
| Bắt buộc qua TURN | TURN relay | | | | giảm 30–50 % | |
| Mạng yếu/chập chờn | | | | | không mất chunk, không rớt | |
| File 1 GB (LAN) | | | | | thành công, không tràn RAM | |

> Gợi ý nhận xét: tốc độ DataChannel của trình duyệt thường bị giới hạn bởi CPU (một luồng SCTP/DTLS) chứ không chỉ băng thông mạng, nên mốc "> 50 MB/s" có thể không đạt kể cả trên LAN Gigabit – nếu vậy hãy báo cáo số thật và giải thích.

### 4.2 P2P trực tiếp so với TURN relay (cùng cặp máy, cùng mạng, 100 MB)

| Chỉ số | P2P trực tiếp | Qua TURN relay | Chênh lệch |
|---|---|---|---|
| Candidate (local→remote) | | relay→relay | |
| RTT TB (ms) | | | |
| Tốc độ TB (MB/s) | | | |
| Thời gian (s) | | | |

### 4.3 So sánh kích thước chunk (cùng môi trường)

| Chunk | Số lần đo | Tốc độ TB (MB/s) | Số lần dừng do bộ đệm | Nhận xét |
|---|---|---|---|---|
| 16 KB | | | | |
| 64 KB | | | | |

### 4.4 Kịch bản gián đoạn kết nối

| Lần | Cách gây đứt | Vị trí đứt | Thời gian gián đoạn (s) | Tiếp tục từ offset | SHA-256 | Ghi chú |
|---|---|---|---|---|---|---|
| 1 | Nút giả lập (30 %) | | | | | |
| 2 | Nút giả lập (60 %) | | | | | |
| 3 | Tắt Wi-Fi 10 s | | | | | |
| 4 | Dừng signaling server 10 s (P2P vẫn chạy?) | | | | | |

## 5. Các biến ảnh hưởng cần nêu trong báo cáo

CPU/trình duyệt hai đầu, Wi-Fi hay cáp, băng thông upload của máy gửi (thường là nút cổ chai ở Internet), băng thông/vị trí của VPS TURN (relay đi vòng qua VPS nên bị giới hạn bởi cả hai chiều của VPS), chunk size, bật/tắt SHA-256, file ghi ra đĩa hay bỏ.
