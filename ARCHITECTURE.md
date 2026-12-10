# Kiến trúc hệ thống

## 1. Thành phần

```mermaid
flowchart LR
  subgraph S[Trình duyệt người gửi]
    SA[app.js UI] --> FS[FileSender]
    FS --> SH[SenderHub / RTCPeerConnection]
  end
  subgraph R[Trình duyệt người nhận]
    RA[app.js UI] --> FR[FileReceiver]
    FR --> RL[ReceiverLink / RTCPeerConnection]
    FR --> SK[Sink: đĩa / RAM]
  end
  SIG[(Signaling Server<br/>Node.js + Socket.io)]
  STUN[(STUN)]
  TURN[(TURN / coturn)]
  SH <-- Offer · Answer · ICE --> SIG
  RL <-- Offer · Answer · ICE --> SIG
  SH <== "DataChannel (DTLS/SCTP) – dữ liệu file" ==> RL
  SH -. lấy địa chỉ công khai .-> STUN
  RL -. lấy địa chỉ công khai .-> STUN
  SH -. "chỉ khi không đi thẳng được" .-> TURN
  RL -. "chỉ khi không đi thẳng được" .-> TURN
```

| Thành phần | Trách nhiệm | Không làm |
|---|---|---|
| Signaling Server | Quản lý phiên theo File-ID, chuyển tiếp Offer/Answer/ICE, báo sender online/offline, cấp cấu hình ICE | Không nhận/lưu/chuyển dữ liệu file |
| STUN | Cho trình duyệt biết địa chỉ công khai (srflx candidate) | — |
| TURN | Chuyển tiếp gói tin khi NAT đối xứng/tường lửa chặn P2P | Không giải mã được nội dung (DTLS đầu–cuối) |
| `peer.js` | Dựng/huỷ RTCPeerConnection, tự nối lại | — |
| `transfer.js` | Giao thức truyền, kiểm soát luồng, resume, SHA-256 | — |

## 2. Thiết lập kết nối (signaling)

```mermaid
sequenceDiagram
  participant S as Người gửi
  participant G as Signaling
  participant R as Người nhận
  S->>G: session:create {token, meta}
  G-->>S: {fileId}
  Note over S: Link = /#file-<fileId> (+ QR)
  R->>G: session:join {fileId, clientId}
  G-->>S: peer:joined {peerId, clientId}
  S->>G: signal {offer}
  G->>R: signal {offer}
  R->>G: signal {answer}
  G->>S: signal {answer}
  S-->>R: ICE candidates (trickle, hai chiều qua G)
  S<<->>R: DataChannel mở → P2P (G không còn cần thiết)
```

- Mỗi người nhận có **một RTCPeerConnection riêng** ở phía gửi (khoá theo `clientId`) → một link chia sẻ được cho nhiều người.
- Mỗi lần kết nối có mã `cid`; gói signaling mang `cid` để loại ICE candidate muộn của kết nối cũ.
- Server chỉ cho phép `signal` giữa các socket **cùng một phiên**.

## 3. NAT Traversal

ICE thu thập 3 loại candidate: **host** (IP nội bộ), **srflx** (qua STUN), **relay** (qua TURN). Trình duyệt chọn cặp tốt nhất:

| Candidate đang dùng | `classifyPath()` | Ý nghĩa |
|---|---|---|
| host ↔ host | P2P trực tiếp (LAN) | Cùng mạng nội bộ |
| srflx / prflx | P2P trực tiếp qua NAT | Xuyên NAT bằng STUN, vẫn không qua máy chủ |
| có `relay` ở một đầu | TURN relay | Dữ liệu đi vòng qua coturn → tăng RTT, giảm tốc độ, tốn băng thông server |

`iceTransportPolicy: 'relay'` (tick "Ép TURN relay") loại bỏ host/srflx để **buộc** đi qua TURN – dùng để đo riêng trường hợp relay.

## 4. Kiểm soát luồng & bộ đệm (flow control / backpressure)

Vấn đề: `RTCDataChannel.send()` **không chặn**. Nếu gọi liên tục cho file lớn, toàn bộ dữ liệu bị xếp vào hàng đợi gửi của trình duyệt
(tràn RAM, hoặc kênh bị đóng khi hàng đợi quá lớn), và người nhận ghi chậm cũng không có cách báo cho người gửi.
Hệ thống dùng **hai tầng** kiểm soát, cả hai đều nằm trong `FileSender._gate()`:

| Tầng | Cơ chế | Tham số mặc định | Bảo vệ cái gì |
|---|---|---|---|
| 1. Bộ đệm gửi cục bộ | Dừng khi `channel.bufferedAmount > highWater`; chạy lại khi sự kiện `bufferedamountlow` (ngưỡng `bufferedAmountLowThreshold = lowWater`) | high 1 MB, low 256 KB | RAM phía **người gửi**, hàng đợi SCTP |
| 2. Cửa sổ ACK đầu–cuối | Người nhận gửi `ack{offset}` sau khi **đã ghi xong** (xuống đĩa/RAM) mỗi 512 KB; người gửi giữ `đã gửi − đã ACK < window` | window 8 MB, ack mỗi 512 KB | RAM phía **người nhận**; người nhận/đĩa chậm thì người gửi chậm theo |

Chi tiết:

- **Histeresis** (high 1 MB / low 256 KB) tránh việc dừng–chạy liên tục mỗi chunk.
- Có **timer dự phòng 250 ms** phòng khi trình duyệt không bắn `bufferedamountlow`.
- Cửa sổ 8 MB đủ lớn cho tích băng thông–độ trễ (BDP) của đường truyền thông thường (ví dụ 100 MB/s × 50 ms = 5 MB) nên không làm nghẽn đường truyền nhanh.
- Chunk không vượt `pc.sctp.maxMessageSize` đã thương lượng; 16/32/64 KB đều an toàn với mọi trình duyệt.
- Phía gửi đọc file theo khối 1 MB có **prefetch** (đọc khối kế trong lúc gửi khối hiện tại) nên `File.slice().arrayBuffer()` không thành điểm nghẽn.
- Ghi ra đĩa: `FileSystemSink` gộp chunk nhỏ thành khối 1 MB để giảm số lần ghi.
- Số liệu để chứng minh cơ chế (hiện ở *Chi tiết kỹ thuật* và bảng benchmark): số lần tạm dừng do bộ đệm / do cửa sổ ACK, bộ đệm tối đa quan sát được (luôn ≈ highWater, không bao giờ vượt xa), "cửa sổ đang chờ ghi" ở máy nhận.

## 5. Giao thức DataChannel

Kênh `ordered: true` (tin cậy) nên thứ tự chunk được đảm bảo; vị trí của chunk = offset đã commit + số byte đã nhận → không cần header cho từng chunk.

| Hướng | Thông điệp (JSON) | Ý nghĩa |
|---|---|---|
| S→R | `info {id,name,size,mime,chunk,hash}` | Gửi ngay khi kênh mở và khi hash tính xong |
| R→S | `request {id, offset}` | Bấm tải (offset 0) hoặc **tiếp tục sau đứt** (offset = số byte đã ghi) |
| S→R | *(nhị phân)* | Các chunk liên tiếp |
| R→S | `ack {offset}` | Đã ghi xong đến offset (mở rộng cửa sổ) |
| S→R | `end {id,size,hash}` | Hết dữ liệu + SHA-256 |
| R→S | `done {id,ok,report}` | Kết quả xác minh + số liệu đo |
| R→S | `abort` | Huỷ |

## 6. Chịu lỗi & tiếp tục truyền

```mermaid
stateDiagram-v2
  [*] --> waiting
  waiting --> ready: nhận info
  ready --> receiving: bấm Tải (request offset 0)
  receiving --> interrupted: kênh đóng / ICE failed / treo 12 s
  interrupted --> receiving: nối lại xong → request{offset đã ghi}
  receiving --> verifying: nhận end
  verifying --> done: đủ byte và SHA-256 khớp
  verifying --> error: sai hash / thiếu dữ liệu
```

- Phát hiện: `connectionState = failed`, `disconnected` > 6 s, kênh đóng, hoặc **watchdog** (không có byte nào trong 12 s – trường hợp mạng treo mà không báo lỗi).
- Nối lại: người nhận đóng kết nối cũ, vào lại phiên (backoff 1→5 s, tối đa 40 lần); người gửi dựng RTCPeerConnection mới.
- Người nhận **giữ nguyên** offset đã ghi + trạng thái băm SHA-256 + sink đang mở → gửi `request{offset}`; người gửi tiếp tục từ đúng offset đó. Không gửi lại từ đầu, không hash lại.
- Người gửi rớt **signaling**: server giữ phiên 120 s; người gửi lấy lại bằng token. Các kết nối P2P đang chạy **không bị ảnh hưởng** vì signaling chỉ cần cho lúc bắt tay.
- Đo: mỗi lần gián đoạn ghi `outageMs` (từ byte cuối cùng nhận được đến khi truyền tiếp) và `ms` (thời gian dựng lại kết nối sau khi phát hiện).

## 7. Toàn vẹn dữ liệu

SHA-256 tính **tăng dần** (`sha256.js`, ~200 MB/s) vì `crypto.subtle.digest` đòi cả file trong RAM. Người gửi băm một lần ở nền ngay khi chọn file (dùng chung cho mọi người nhận); người nhận băm theo từng chunk ngay trước khi ghi. Cuối phiên so sánh hai hash; sai → báo lỗi.
