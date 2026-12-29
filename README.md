# sbok-tunnel

Worker SBOK chạy trên máy cá nhân (Electron): Cloudflare Tunnel, sandbox PDF, tách chương,
VieNeu-TTS, đẩy MP3 lên R2.

## Yêu cầu
- Node.js >= 20
- `cloudflared` (chỉ khi có `CLOUDFLARE_TUNNEL_TOKEN`)
- Python, VieNeu-TTS, ffmpeg: app tự kiểm và tự cài (xem dưới)

## Cấu hình đọc (#208)
Khối "Cấu hình đọc" trên app: tốc độ 0.7–1.2 (bước 0.05, mặc định 1.0), khoảng lặng 0–2000 ms, model v3 Turbo /
v3nano, giọng (danh sách của model, đọc từ `{dataDir}/runtime/vieneu-voices-*.json`), bitrate 64k/96k/128k. Lưu vào
`settings.json` mục `tts`, thắng env (`SBOK_TTS_SPEED`, `SBOK_TTS_PAUSE_MS`, `SBOK_TTS_VOICE`, `VIENEU_MODEL`,
`SBOK_MP3_BITRATE`), áp dụng từ job kế tiếp. Chọn model chưa tải thì app tải model trước khi lưu (cần Internet).
"Nghe thử" đọc câu mẫu bằng cấu hình đang chọn; tắt khi đang có job hoặc môi trường chưa sẵn sàng.

## Job, đọc tiếp và MP3
- Nhận PDF → báo `QUEUED` kèm vị trí hàng đợi. Mỗi chương đọc xong → `chapter-done` (nghe được ngay).
- Lỗi ở giai đoạn TTS → `RETRYING`, đọc tiếp từ chương lỗi sau 1 / 5 / 15 phút, tối đa 3 lần, rồi `failed`. Hàng đợi
  đọc tiếp lưu ở `{dataDir}/work/jobs/{taskId}/job.json` (kèm cấu hình đọc lúc job bắt đầu); tắt/mở app vẫn chạy đúng
  hẹn. Vi phạm, không trích được chữ, cấu hình đọc sai thì không đọc tiếp.
- MP3 giữ lâu dài ở `{dataDir}/work/cache/{taskId}/{index}.mp3`, không tự xoá. Chỉ đẩy lên R2 khi sbok-service yêu cầu
  qua `POST /chapters/upload?taskId=&index=` (token worker; trả 202, kết quả báo `chapter-uploaded` /
  `chapter-upload-failed`).
- **Đổi body `complete`: deploy cùng sbok-service.**

## Môi trường tự cài (BR-15)
Lần chạy đầu app hỏi thư mục data (huỷ = `{userData}/data`), lưu ở `{userData}/settings.json`.
Mỗi lần khởi động và khi bấm "Kiểm tra lại", app kiểm từng công cụ theo thứ tự settings → `{dataDir}/runtime`;
thiếu cái nào thì tự cài cái đó vào `{dataDir}/runtime`. **Không dùng Python/ffmpeg trên PATH.** Công cụ chỉ được
nhận khi chạy thử thành công. Đang kiểm/cài: vàng, có thanh tiến độ, không nhận job; lỗi: đỏ, nút "Thử lại".

Chỉ tải qua HTTPS từ host trong `ALLOWED_HOSTS` (`src/runtimeSetup.js`, kiểm lại ở mỗi redirect). Phiên bản ghim
qua URL trong `MANIFEST`. `sha256` là tuỳ chọn: nếu đã ghim thì file tải phải khớp (sai thì xoá file, báo đỏ);
nếu để trống thì không kiểm hash. Danh sách thư viện:

| thành phần | phiên bản | loại | nguồn | SHA-256 |
|---|---|---|---|---|
| Python embeddable win64 | 3.11.9 | file tải | `www.python.org/ftp/python/3.11.9/` | tuỳ chọn |
| pip (qua get-pip.py) | 24.3.1 | file tải + pip | `bootstrap.pypa.io` | tuỳ chọn |
| ffmpeg win64 essentials (GyanD) | 7.1 | file tải | `github.com/GyanD/codexffmpeg/releases` | tuỳ chọn |
| VieNeu-TTS (`vieneu`) + gói kéo theo | 3.8.4 (`python/requirements-runtime.txt`) | pip | `pypi.org/simple` | pip kiểm |
| Model VieNeu-TTS | do SDK chọn | tải lúc cài (prefetch) | `huggingface.co` | — |

pip chạy với `--isolated --no-input --no-cache-dir --index-url https://pypi.org/simple`, env bỏ `PIP_*`/`PYTHON*`,
UTF-8 mode (`PYTHONUTF8=1`). pip tự giải gói kéo theo. Không cài torch/espeak-ng: SDK `vieneu` chạy ONNX Runtime
trên CPU. Model tải sẵn lúc cài vào `{dataDir}/runtime/hf` (file thật, không symlink), job chạy offline.

## Biến TTS (tuỳ chọn, trong `.env`)
| biến | mặc định | giới hạn |
|---|---|---|
| `VIENEU_MODEL` | trống (v3 Turbo, 48 kHz) | trống hoặc `v3nano` (24 kHz) |
| `SBOK_TTS_VOICE` | `Thiện Minh` | tên có trong `list_preset_voices()` của SDK |
| `SBOK_TTS_SPEED` | `0.9` | 0.7–1.2 (ffmpeg `atempo`, giữ cao độ) |
| `SBOK_TTS_PAUSE_MS` | `400` | 0–2000 (khoảng lặng giữa các câu) |

Giá trị sai thì job lỗi, có thông báo.

## Cấu hình
Nhập trên app ở tab "Kết nối & khởi động" (cổng, token worker, tunnel, R2, cảnh báo admin), hoặc chép `.env.example`
thành `.env` rồi điền giá trị. Ứng dụng tự đọc `.env` ở thư mục chạy lệnh (`npm start`), thư mục app, hoặc cạnh file
`.exe` (bản đóng gói). Biến đã đặt cho tiến trình được ưu tiên hơn `.env`.

- Thứ tự: giá trị lưu trên app → biến môi trường/`.env` → mặc định. Đã lưu trên app thì sửa 13 biến đó trong `.env`
  không còn tác dụng.
- Bản cài: `.env` cạnh `.exe` không được giữ khi cập nhật. Bấm "Lưu" trên app ở cả hai tab cấu hình (kết nối và giọng
  đọc) trước khi cập nhật.
- Lưu ở `{userData}/settings.json` mục `env`, `envSecret`. Token và khoá mã hoá theo tài khoản Windows; chép file sang
  máy hoặc tài khoản khác thì phải nhập lại.
- Có hiệu lực sau khi khởi động lại app: nút "Lưu và khởi động lại" (bị từ chối khi đang có job).
- `SBOK_ADMIN_ALERT_URL`: production `https://admin.xvibe.me/api/admin` (qua Kong), local `http://localhost:2020`.
  `SBOK_ADMIN_API_KEY` trùng `OOM_API_KEY` của admin-service.
- "Khởi động cùng Windows" (mặc định tắt): app tự mở, thu nhỏ ở taskbar. Chạy từ mã nguồn mà chuyển thư mục repo thì
  tích lại ô này.

## Nhận request qua Cloudflare (`/sbok`)
App nhận cả `/sbok/...` và đường dẫn cũ. `GET /sbok` (kèm header `X-Worker-Token`) trả 200 khi sẵn sàng, 503 khi chưa.

- Cloudflare, Public Hostname của tunnel: host `tunnel-social.xvibe.me`, path `^/sbok`, service `http://localhost:7860`
  (đúng cổng trên app), đặt trên luật chung cùng host.
- `SBOK_WORKER_URL` ở sbok-service: production `https://tunnel-social.xvibe.me/sbok`, local `http://localhost:7860`.
- Thứ tự: cập nhật app → đổi luật Cloudflare → đổi `SBOK_WORKER_URL` rồi deploy sbok-service.

## Phát hành và cập nhật
Chạy trên máy có quyền đẩy lên GitHub, khi mọi thay đổi đã commit. Test đỏ hoặc còn file sửa dở thì lệnh dừng.

| lệnh | tác dụng |
|---|---|
| `npm run release:patch` | 1.0.0 → 1.0.1, commit, tạo tag, đẩy lên GitHub |
| `npm run release:minor` | 1.0.0 → 1.1.0, còn lại như trên |
| `npm run release:major` | 1.0.0 → 2.0.0, còn lại như trên |
| `npm run release:publish` | chỉ đẩy commit và tag đang có (khi lần đẩy trước bị từ chối) |

- Bản đầu 1.0.0: `git tag -a v1.0.0 -m "release v1.0.0"` rồi `npm run release:publish`.
- GitHub Actions build bộ cài khi có tag `v*`; tag phải khớp `version` trong `package.json`. Tải
  `sbok-worker-setup-<phiên bản>.exe` ở trang Releases của repo. Bộ cài chưa ký số, Windows có thể cảnh báo.
- Tạo bộ cài ngay trên máy Windows: `npm install` rồi `npm run dist`. Gửi client file
  `dist/sbok-worker-setup-<phiên bản>.exe`. Lệnh này không đổi phiên bản, không đẩy gì lên GitHub.
- Dùng `npm run dist` để thử hoặc gửi file trực tiếp. Muốn client tải từ Releases và app đã cài nhận bản mới thì dùng
  `npm run release:*`.
- App đã cài tự kiểm tra bản mới khi mở và mỗi 6 giờ. Tải và cài ở thẻ "Phiên bản", tab "Kết nối & khởi động". Repo
  phải công khai thì app mới tải được.
- Bấm "Tải bản mới": app tải gói chỉ-code `code.tgz` (lưu ở `{userData}/code/<phiên bản>`), "Cài và khởi động lại" chỉ
  mở lại app. Đã tải mà chưa bấm cài thì lần mở app sau tự dùng code mới.
- App tự chuyển sang bộ cài đầy đủ khi `dependencies` hoặc số chính của Electron đổi, thiếu `code.tgz`, hay tải/giải nén
  lỗi. App cài trước khi có tính năng này cần cập nhật bằng bộ cài đầy đủ một lần cuối.
- Bản chỉ đổi `boot.js`, `package-lock.json` hoặc bản phụ của Electron: xoá `code.tgz` khỏi release đó để app dùng bộ cài.
- Code mới lỗi ngay khi mở thì app tự quay về code của bộ cài. Lỗi khi đang chạy: phát hành bản vá, hoặc thoát app, xoá
  `{userData}/code` rồi mở lại.
- Cập nhật giữ cấu hình đã lưu trên app và thư mục data. Gói code giữ cả `.env` cạnh `.exe`; bộ cài đầy đủ thì không: bấm
  "Lưu" ở cả hai tab cấu hình trước khi cập nhật.
- Chuyển từ chạy mã nguồn sang bản cài: tích lại "Khởi động cùng Windows". Chạy từ mã nguồn thì cập nhật bằng
  `git pull` rồi `npm install`.

## Chạy local không Cloudflare
Dùng để build và test cả luồng trên một máy, sbok-service và sbok-tunnel gọi nhau qua `localhost:port` (BR-11a).
Chỉ đổi `.env`, không cần sửa code:

| biến (`.env` của sbok-tunnel) | giá trị local | ghi chú |
|---|---|---|
| `CLOUDFLARE_TUNNEL_TOKEN` | để trống | không chạy `cloudflared`, không kiểm tunnel |
| `SBOK_WORKER_PORT` | `7860` (mặc định) | job server nghe `127.0.0.1:7860` |
| `SBOK_BACKEND_URL` | `http://localhost:2040` | gọi thẳng sbok-service, **không** có `/api/sbok` (không qua Kong) |
| `SBOK_WORKER_TOKEN` | giống `SBOK_WORKER_TOKEN` của sbok-service | token vẫn bắt buộc 2 chiều |

Phía sbok-service đặt `SBOK_WORKER_URL=http://localhost:7860` (sbok-service chạy trong Docker thì
`http://host.docker.internal:7860`). sbok-web chạy `ng serve`, proxy `/api/sbok` → `http://localhost:2040`.
`http://` chỉ dùng cho local; bản production giữ mặc định `https://sbok.xvibe.me/api/sbok`.

Kiểm nhanh: `GET http://localhost:2040/v1/system/status` trả ONLINE, trang web hiện nút Import, không có tiến trình
`cloudflared`.

## Lệnh build
```bash
# Cài dependency
npm ci

# Chạy unit test (node:test)
npm test

# Chạy ứng dụng
npm start

# Chạy thử riêng script TTS
python python/tts_runner.py --help
```
