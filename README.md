# SanServer | ALP Astrology — High-Speed Two-Way File & Folder Transfer Server

**SanServer** is a fast, security-hardened, two-way resumable file and folder transfer web server built with **FastAPI**, **Uvicorn**, and **Vanilla HTML/CSS/JS** for **ALP Astrology Office** (developed by [SanStudio](https://a-santhosh-hub.github.io/in/)).

Built for real-world camera & editing teams: upload entire nested shoot folders (`64 GB–100 GB+`) straight into `uploads/` with zero double-transfer overhead, or drop footage directly into `uploads/` on the host PC so remote editors can unlock the vault and **download entire nested folders straight to disk with zero zipping**.

---

## Key Features

### Speed & Reliability (`v3.2 Turbo`)
- **Win32 NTFS Sparse Allocation:** Pre-allocates multi-GB `.part` files in `< 1 ms` using `DeviceIoControl(FSCTL_SET_SPARSE)` + `SetFilePointerEx` + `SetEndOfFile` (avoiding 30+ second zero-fill stalls on HDDs).
- **1-RTT Direct Fast Path (`/upload/direct`):** Photos and small/medium files transfer in a single HTTP round-trip instead of 3, with automatic fallback to resumable chunks on unstable links.
- **Adaptive Multi-Stream Engine:** Choose **Turbo** (8–10 adaptive streams), **Max 12×** (12 streams for LAN/fiber), or **Stable** (3 streams for weak mobile hotspots). Chunk sizes adapt dynamically (`1–64 MiB`).
- **True Pause, Resume & Instant Cancel:** Survives browser refreshes, Wi-Fi drops, and server restarts (`temp_chunks/*.json` bitmaps).
- **Cloudflare Tunnel Ready:** Pre-configured with `--protocol http2` in `start_windows.bat` and `start_linux_mac.sh` for instant remote sharing.

### Torrent-Style Direct Folder & File Download (Zero ZIP)
- **Zero-Data-Waste Studio Workflow:** Drop or copy local shoot folders directly into `uploads/` on the server—a background watcher detects manually pasted folders/videos automatically within seconds.
- **Direct Folder Download (`showDirectoryPicker`):** Remote editors unlock **Files & Downloads**, pick a destination folder on their PC, and stream `64 GB–100 GB+` nested directories directly to disk (`4` parallel streams, `< 30 MB` browser RAM, **no server or client ZIP creation**).
- **`.sanpart` Byte-Exact HTTP `Range` (`206`) Resume:** In-progress downloads write to `*.sanpart` temporary files and resume from the exact byte offset (`Range: bytes=N-`) after Pause or network drops, while automatically skipping already-completed files.
- **Granular Selection & Breadcrumb Explorer:** Browse nested shoot subfolders, select specific clips or camera bins via checkboxes (`Download Selected`), or grab an entire directory tree in one click (`Download Folder (No Zip)`).

### Security & Channel Isolation
- **Blind Drop-Box Isolation:** External senders receive an isolated `HttpOnly` channel cookie (`sanstream_sender`) and can only track, pause, or cancel their own session uploads—they cannot list, search, overwrite, or download server files.
- **Passcode-Locked Admin Vault:** **History**, **Downloads**, **Devices**, and **Server Storage** are locked behind a server-verified PBKDF2-HMAC-SHA256 passcode (with rate limiting & CSRF tokens).
  - *Tip:* Set a custom passcode via the `SANSTREAM_PASSCODE` environment variable before starting `server.py`.
- **Optional Link-Only Gate:** Toggle **Link-Only Access** from the unlocked Admin Vault to require a secret `?invite=<token>` link for all remote uploaders.
- **Defense-in-Depth Headers:** Per-request CSP nonces, `Sec-Fetch-Site` & `Origin` cross-site blocking, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and forced-attachment downloads.

---

## Project Structure

```text
├── server.py             # FastAPI backend (v3.2 Turbo + Security + SSE)
├── index.html            # Main responsive UI & passcode modal
├── alpastrology.png      # Company logo & favicon
├── requirements.txt      # Python dependencies
├── start_windows.bat     # One-click Windows launcher (+ Cloudflare Tunnel)
├── start_linux_mac.sh    # One-click Linux/macOS launcher (+ Cloudflare Tunnel)
├── ui/
│   ├── dashboard.css     # Styling & animations
│   ├── dashboard.js      # Real-time SSE dashboard & Admin Vault client
│   ├── upload.js         # Adaptive multi-stream & resumable upload engine
│   ├── folder-cloud.webp # Hero illustration
│   └── himalayan-ridge.webp
├── uploads/              # Completed files (git-ignored)
└── temp_chunks/          # Temporary resumable .part/.json files (git-ignored)
```

---

## How the Two-Way Studio Workflow Works (1× Bandwidth, Zero Cloud Waste)

Traditional cloud drives (like Google Drive) force **double data usage**: the sender uploads `100 GB` to the cloud, and the editor downloads `100 GB` from the cloud (`200 GB` total bandwidth + cloud storage limits + slow ZIP creation). **SanServer** cuts transfer overhead in half:

1. **Remote Camera → Host Studio (Upload Only):**
   - Remote cameramen open your SanServer / Cloudflare Tunnel link and drop files or entire nested shoot folders into the upload box.
   - Footage streams directly into your local `uploads/` folder—**you do not need to download anything** because the files are already saved on your PC.
2. **Host Studio → Remote Editor (Paste & Direct Download Only):**
   - Instead of uploading your own footage, simply **copy/paste any video clips or nested shoot folders directly into `uploads/`** on your PC. SanServer's live folder watcher detects them automatically within 3 seconds.
   - Share your link and vault passcode with the remote editor. They open **Files & Downloads**, browse subfolders or tick checkboxes, click **Download Folder (No Zip)** (or **Download Selected**), choose a destination folder on their PC, and receive the exact folder tree directly on disk—with **Pause / Resume** (`.sanpart` HTTP `206` byte-range resume) and automatic skip of existing files.

---

## Quick Start

1. **Install Python 3.10+** and dependencies:
   ```bash
   pip install -r requirements.txt
   ```
2. **Start the server:**
   - **Windows:** Double-click `start_windows.bat`
   - **Linux / macOS:** `./start_linux_mac.sh`
   - **Manual:** `python server.py`
3. Open **http://localhost:8000** in your browser (recommended: Chrome or Edge for native direct-to-disk folder downloads via `showDirectoryPicker`).

---

## Recent Updates (`v3.3`)

- **Direct Folder & Multi-File Download Engine (Zero ZIP):** Stream `64 GB–100 GB+` nested folders directly to disk using the File System Access API (`4` parallel streams, `< 30 MB` RAM, no server/client zipping).
- **`.sanpart` Mid-File Byte Resume (`HTTP 206`):** `/files/download` supports `Range: bytes=start-end` partial content streaming so paused or interrupted downloads resume from the exact byte without restarting.
- **Live Manual-Paste Detection:** Background `uploads/` directory watcher automatically indexes folders and videos pasted directly on the host machine.
- **Interactive Folder Explorer:** Added `/files/browse` and `/files/manifest` endpoints, breadcrumb subfolder navigation, per-file/per-folder selection checkboxes, and a real-time download progress bar with speed, ETA, Pause/Resume, and Cancel.
- **Turbo Upload Engine (`v3.2`):** Win32 NTFS sparse file pre-allocation, `1-RTT` `/upload/direct` fast path, adaptive multi-stream chunking, blind drop-box sender isolation, and PBKDF2 passcode vault protection.

---

## Credits

**ALP Astrology Office** — Developed by [SanStudio](https://a-santhosh-hub.github.io/in/)
