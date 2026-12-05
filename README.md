# SanServer | ALP Astrology — High-Speed Resumable File & Folder Upload Server

**SanServer** is a fast, security-hardened, resumable file and folder transfer web server built with **FastAPI**, **Uvicorn**, and **Vanilla HTML/CSS/JS** for **ALP Astrology Office** (developed by [SanStudio](https://a-santhosh-hub.github.io/in/)).

Senders can upload entire nested folders or multi-gigabyte video shoots straight from a browser, while the server enforces strict multi-channel isolation, Win32 NTFS sparse allocation, and passcode-protected archive management.

---

## Key Features

### Speed & Reliability (`v3.2 Turbo`)
- **Win32 NTFS Sparse Allocation:** Pre-allocates multi-GB `.part` files in `< 1 ms` using `DeviceIoControl(FSCTL_SET_SPARSE)` + `SetFilePointerEx` + `SetEndOfFile` (avoiding 30+ second zero-fill stalls on HDDs).
- **1-RTT Direct Fast Path (`/upload/direct`):** Photos and small/medium files transfer in a single HTTP round-trip instead of 3, with automatic fallback to resumable chunks on unstable links.
- **Adaptive Multi-Stream Engine:** Choose **Turbo** (8–10 adaptive streams), **Max 12×** (12 streams for LAN/fiber), or **Stable** (3 streams for weak mobile hotspots). Chunk sizes adapt dynamically (`1–64 MiB`).
- **True Pause, Resume & Instant Cancel:** Survives browser refreshes, Wi-Fi drops, and server restarts (`temp_chunks/*.json` bitmaps).
- **Cloudflare Tunnel Ready:** Pre-configured with `--protocol http2` in `start_windows.bat` and `start_linux_mac.sh` for instant remote sharing.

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

## Quick Start

1. **Install Python 3.10+** and dependencies:
   ```bash
   pip install -r requirements.txt
   ```
2. **Start the server:**
   - **Windows:** Double-click `start_windows.bat`
   - **Linux / macOS:** `./start_linux_mac.sh`
   - **Manual:** `python server.py`
3. Open **http://localhost:8000** in your browser.

---

## Credits

**ALP Astrology Office** — Developed by [SanStudio](https://a-santhosh-hub.github.io/in/)
