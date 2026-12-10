# P2P Share – Chia sẻ file ngang hàng bằng WebRTC (NT533 – Nhóm 6)

Ứng dụng web chia sẻ file **trực tiếp giữa hai trình duyệt** qua WebRTC DataChannel. Máy chủ Node.js + Socket.io
chỉ làm nhiệm vụ **signaling** (điều phối bắt tay); dữ liệu file **không đi qua máy chủ** (trừ khi bắt buộc phải qua TURN relay
vì NAT/tường lửa).

## Tính năng

| Nhóm | Nội dung |
|---|---|
| Signaling | Node.js + Express + Socket.io; phiên định danh bằng **File-ID ngẫu nhiên 96 bit** (`/#file-<id>`), không có Room ID tĩnh; sender giữ token bí mật để lấy lại phiên khi rớt mạng |
| Truyền file | Chia file bằng `File.slice()` thành chunk **16/32/64 KB**, đọc trước (prefetch) theo khối 1 MB, tái tổ hợp theo thứ tự ở phía nhận |
| Kiểm soát luồng | 2 tầng: `bufferedAmount`/`bufferedamountlow` (bộ đệm gửi) + **cửa sổ ACK đầu–cuối** 8 MB (người nhận chậm → người gửi chậm lại) |
| Toàn vẹn | SHA-256 tăng dần (streaming) ở hai đầu – chạy được với file 1 GB mà không tràn RAM |
| NAT Traversal | STUN + TURN (coturn, credential tạm thời HMAC), ép relay bằng `iceTransportPolicy: 'relay'` |
| Chịu lỗi | Đứt kết nối giữa chừng → tự nối lại (backoff), **tiếp tục từ đúng offset**; watchdog phát hiện treo 12 s; mất signaling không làm đứt P2P đang chạy |
| Đo lường | `getStats()` → RTT, bitrate, loại candidate (host/srflx/relay) → phân biệt **P2P trực tiếp** và **TURN relay**; trang `/bench.html` tự chạy ma trận kịch bản |
| Khác | Kéo thả, QR, nhiều người nhận cùng lúc, ghi thẳng ra đĩa (File System Access API), PWA |

## Yêu cầu

- Node.js ≥ 18 (đã kiểm thử với Node 22)
- Trình duyệt: **Chrome/Edge (máy tính)** cho trải nghiệm đầy đủ (ghi thẳng ra đĩa, file lớn). Firefox/Safari/điện thoại vẫn truyền được nhưng file được giữ trong RAM.

## Cài đặt & chạy

```bash
npm install
npm start                # http://localhost:3000
npm test                 # unit test: SHA-256 + signaling
npm run dev              # tự khởi động lại khi sửa code (nodemon)
```

Dùng thử: mở `http://localhost:3000` ở tab 1, thả file vào → copy link → mở ở tab 2 (hoặc thiết bị khác) → **Tải file xuống**.

## Cấu hình STUN/TURN

Cấu hình bằng biến môi trường (xem `.env.example`). Client lấy cấu hình qua `GET /api/ice`.

```bash
# Ví dụ chạy với coturn trên VPS 203.0.113.10
TURN_URLS="turn:203.0.113.10:3478?transport=udp,turn:203.0.113.10:3478?transport=tcp" \
TURN_SECRET="chuoi-bi-mat" npm start
```

### Dựng coturn (khi cần TURN thật)

1. Cần một VPS có **IP công khai** và cho phép **UDP** (Render/Railway gói free *không* chạy được coturn). Ví dụ Oracle Cloud Free, DigitalOcean, Vultr…
2. Mở firewall: `UDP+TCP 3478`, `UDP 49152–49252`.
3. Sửa `coturn/turnserver.conf` (`external-ip`, `static-auth-secret`), rồi chạy
   `docker compose up -d` (cả app + coturn) hoặc `turnserver -c coturn/turnserver.conf`.
4. Đặt `TURN_URLS`, `TURN_SECRET` (cùng giá trị `static-auth-secret`) cho server Node.
5. Kiểm tra: trang chủ ➜ *Tuỳ chọn nâng cao* ➜ tick **Ép TURN relay** ➜ gửi file ➜ huy hiệu phải hiện **🔁 TURN relay**.

Dịch vụ TURN bên thứ ba (Metered/OpenRelay…) dùng `TURN_USERNAME` + `TURN_CREDENTIAL`.

## Deploy lên Cloud + HTTPS

Signaling Server là Node.js thuần nên deploy được lên Render / Railway / Fly.io (đều cấp HTTPS miễn phí):

- **Render**: New ➜ Web Service ➜ chọn repo ➜ Build `npm install`, Start `npm start` ➜ thêm biến môi trường `TURN_*`.
- **Docker/VPS**: `docker compose up -d --build`, đặt Nginx/Caddy phía trước để có HTTPS (cần proxy WebSocket).

> HTTPS là **bắt buộc** để dùng PWA, File System Access API và nút sao chép trên thiết bị thật (localhost thì được miễn).

## Cấu trúc thư mục

```
server/index.js          Signaling server + /api/ice + /api/health
public/index.html        Giao diện gửi/nhận
public/bench.html        Công cụ benchmark
public/js/peer.js        RTCPeerConnection, signaling, tự nối lại (SenderHub, ReceiverLink)
public/js/transfer.js    Giao thức truyền: chunking, backpressure, ACK window, resume, SHA-256
public/js/stats.js       getStats(): RTT, bitrate, loại candidate
public/js/sha256.js      SHA-256 streaming
public/js/sources.js     FileSource, SyntheticSource (dữ liệu giả lập cho benchmark)
public/js/sinks.js       FileSystemSink (ghi đĩa), MemorySink, DiscardSink
public/js/app.js         UI chính     public/js/bench.js  UI benchmark
coturn/turnserver.conf   Mẫu cấu hình TURN
test/                    Unit test
```

## Hướng dẫn kiểm thử nhanh

| # | Kiểm thử | Cách làm | Kết quả mong đợi |
|---|---|---|---|
| 1 | Cơ bản | 2 tab, file nhỏ | Nhận được, "SHA-256 hai đầu khớp ✔" |
| 2 | Hai thiết bị | Điện thoại quét QR | Nhận được; mở *Chi tiết kỹ thuật* xem đường truyền |
| 3 | File lớn | File ≥ 1 GB bằng Chrome desktop, mở **Task Manager của Chrome** (Shift+Esc) | Hoàn tất, RAM tab không tăng theo dung lượng file |
| 4 | Đứt kết nối | Đang tải bấm **Giả lập đứt kết nối P2P** (nhiều lần), hoặc tắt Wi-Fi ~10 s rồi bật lại | Banner "Mất kết nối… nối lại", sau đó "tiếp tục từ X MB", file cuối đúng hash |
| 5 | TURN | Tick "Ép TURN relay" (cần đã cấu hình TURN) | Huy hiệu 🔁 TURN relay, vẫn nhận đủ |
| 6 | Mất signaling | Đang tải, dừng `npm start` vài giây rồi bật lại | Việc tải **vẫn tiếp tục** (P2P độc lập với signaling) |
| 7 | Nhiều người nhận | Mở link ở 2–3 tab, cùng bấm tải | Cả hai đều nhận đủ, hiển thị tiến độ riêng ở máy gửi |

Số liệu hiệu năng: xem [BENCHMARK.md](BENCHMARK.md). Thiết kế: [ARCHITECTURE.md](ARCHITECTURE.md).

## Giới hạn đã biết

- Tiếp tục sau đứt kết nối chỉ hoạt động khi **trang người nhận (và người gửi) vẫn mở**; tải lại trang (F5) sẽ mất trạng thái.
- Người gửi phải giữ tab mở suốt quá trình chia sẻ (không có server lưu file – đây là thiết kế).
- Firefox/Safari/di động: không ghi thẳng ra đĩa được → file nằm trong RAM; file vài GB có thể làm tab treo.
- Chrome ẩn IP nội bộ bằng mDNS (`xxxx.local`); một số mạng chặn mDNS khiến hai máy cùng LAN phải đi vòng qua NAT/TURN.
- Ứng dụng chưa mã hoá thêm ngoài DTLS của WebRTC (đã đủ mã hoá đường truyền); File-ID là bí mật duy nhất, ai có link đều nhận được file.

## Đối chiếu yêu cầu giảng viên

| Yêu cầu | Nơi thực hiện |
|---|---|
| Kiểm soát luồng & bộ đệm | `transfer.js` (`_gate`, ACK window) – giải thích ở ARCHITECTURE.md §4 |
| Kịch bản gián đoạn kết nối | Nút đứt kết nối (app + `/bench.html`), `peer.js` tự nối lại, `transfer.js` resume |
| P2P trực tiếp vs TURN relay | `stats.js` (`classifyPath`), tuỳ chọn ép relay, cột "Đường truyền" trong benchmark |
| Deploy đa nút | Dockerfile + docker-compose (app + coturn), nhiều client là các máy/điện thoại |
| Phân tích thành phần | ARCHITECTURE.md |
| Kiểm thử bằng công cụ | `/bench.html`, `npm test`, `chrome://webrtc-internals` |
| Tài liệu cài đặt | README.md này |
