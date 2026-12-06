"""
SanServer (DropStream) v3.2 Turbo - Hardened High-Speed File & Folder Upload Server
ALP Astrology Office

Performance & Security architecture:
  * Instant Win32 Sparse Allocation: Uses DeviceIoControl(FSCTL_SET_SPARSE) +
    SetFilePointerEx + SetEndOfFile on Windows NTFS, allocating multi-GB .part
    files in < 0.5 ms instead of tens of seconds of CRT zero-fill I/O.
  * Persistent File-Handle Pool: Keeps active .part handles open with per-file
    thread locks, avoiding repeated CreateFile/CloseHandle & AV filter stalls.
  * Pipelined Streaming Direct-to-Disk: Streams incoming HTTP chunks in 4 MiB
    coalesced blocks directly to disk while network bytes are still arriving.
  * Single-Shot Fast-Path (/upload/direct): Transfers photos & small/medium
    files (<= 16 MiB) in 1 HTTP round-trip instead of 3 (init -> chunk -> complete).
  * Zero-Copy Pure ASGI Security Middleware: Enforces Fetch Metadata, Origin,
    CSP nonces, and security headers without buffering upload request bodies.
  * Multi-Channel Blind Drop-Box Isolation & Passcode-Locked Admin Vault.
"""

import os
import re
import sys
import hmac
import json
import time
import uuid
import base64
import shutil
import secrets
import asyncio
import hashlib
import threading
import unicodedata
from pathlib import Path
from urllib.parse import quote, unquote
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI, HTTPException, Request, Response, Form, Query, Body
from fastapi.responses import (
    HTMLResponse, FileResponse, JSONResponse, StreamingResponse, RedirectResponse
)
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
import uvicorn

# ─── Config ────────────────────────────────────────────────────────────────────
BASE_DIR        = Path(__file__).resolve().parent
UPLOAD_DIR      = BASE_DIR / "uploads"        # finished files (folder structure kept)
TEMP_DIR        = BASE_DIR / "temp_chunks"    # in-progress .part files + session .json
SECURITY_FILE   = BASE_DIR / ".security_config.json"
UPLOAD_DIR.mkdir(exist_ok=True)
TEMP_DIR.mkdir(exist_ok=True)

MiB = 1024 * 1024
GiB = 1024 * MiB

DEFAULT_CHUNK_SIZE  = 8 * MiB             # default chunk size; client adapts dynamically
MIN_CHUNK_SIZE      = 1 * MiB
MAX_CHUNK_SIZE      = 64 * MiB            # Cloudflare free plan caps a request at 100 MB
DIRECT_MAX_SIZE     = 32 * MiB            # max size for 1-RTT single-shot /upload/direct
STREAM_WRITE_BUF    = 4 * MiB             # coalesced streaming disk write buffer
MAX_OPEN_HANDLES    = 24                  # max cached open .part file descriptors
CHUNK_ALIGN         = 256 * 1024          # chunk sizes are multiples of 256 KiB
MAX_FILE_SIZE       = 2 * 1024 * GiB      # 2 TB per file (disk space is the real limit)
DISK_RESERVE        = 2 * GiB             # always leave this much free on the disk
SESSION_TTL         = 7 * 24 * 3600       # unfinished uploads are kept for 7 days
PERSIST_INTERVAL    = 2.0                 # seconds between session-state saves
MAX_ACTIVE_SESSIONS = 500                 # cap concurrent unfinished sessions (DoS guard)
ADMIN_SESSION_TTL   = 8 * 3600            # admin unlock session lifetime (8 hours)
SENDER_COOKIE_TTL   = 30 * 24 * 3600      # sender channel isolation cookie lifetime
LOCKOUT_WINDOW_S    = 300                 # 5-minute window for failed passcode attempts
MAX_LOGIN_ATTEMPTS  = 5                   # max wrong passcode tries per IP per window

HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))

PBKDF2_ITERATIONS     = 200_000
DEFAULT_PASSCODE_SALT = bytes.fromhex("54f88c35ec8ebdaed918bdd15d9b39e7")
DEFAULT_PASSCODE_HASH = bytes.fromhex("ca1b5f82cb5f3102420b753df1ad24816c4186f44300d02f4a886b7361afb3db")

ADMIN_COOKIE_NAME  = "sanstream_admin"
SENDER_COOKIE_NAME = "sanstream_sender"
INVITE_COOKIE_NAME = "sanstream_invite"
SAFE_TOKEN_RE      = re.compile(r"^[A-Za-z0-9_-]{16,80}$")

IS_WINDOWS = sys.platform.startswith("win")

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass

# ─── Win32 Kernel Sparse Fast-Allocation Setup ─────────────────────────────────
if IS_WINDOWS:
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _FSCTL_SET_SPARSE = 0x000900C4
    _FILE_BEGIN = 0
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel32.DeviceIoControl.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID,
    ]
    _kernel32.DeviceIoControl.restype = wintypes.BOOL
    _kernel32.SetFilePointerEx.argtypes = [
        wintypes.HANDLE, ctypes.c_longlong, ctypes.POINTER(ctypes.c_longlong), wintypes.DWORD,
    ]
    _kernel32.SetFilePointerEx.restype = wintypes.BOOL
    _kernel32.SetEndOfFile.argtypes = [wintypes.HANDLE]
    _kernel32.SetEndOfFile.restype = wintypes.BOOL


def fast_allocate_file(path_str: str, total_size: int):
    """Create and size a .part file in < 1 ms without physical zero-fill I/O."""
    f = open(path_str, "w+b", buffering=0)
    if total_size <= 0:
        return f
    if IS_WINDOWS:
        try:
            h = wintypes.HANDLE(msvcrt.get_osfhandle(f.fileno()))
            returned = wintypes.DWORD(0)
            _kernel32.DeviceIoControl(
                h, _FSCTL_SET_SPARSE, None, 0, None, 0, ctypes.byref(returned), None
            )
            new_pos = ctypes.c_longlong(0)
            if _kernel32.SetFilePointerEx(h, total_size, ctypes.byref(new_pos), _FILE_BEGIN):
                if _kernel32.SetEndOfFile(h):
                    _kernel32.SetFilePointerEx(h, 0, ctypes.byref(new_pos), _FILE_BEGIN)
                    return f
        except Exception:
            pass
    f.truncate(total_size)
    return f


# ─── Persistent File-Handle Pool (eliminates per-chunk open/close & AV stalls) ─
class PartHandlePool:
    """Thread-safe LRU pool of open .part file handles with per-file seek+write locks."""

    def __init__(self, max_open: int = MAX_OPEN_HANDLES):
        self._max_open = max_open
        self._pool_lock = threading.Lock()
        self._entries: dict[str, dict] = {}  # uid -> {"fh": file, "lock": Lock, "last": float}

    def register(self, uid: str, fh) -> None:
        with self._pool_lock:
            old = self._entries.pop(uid, None)
            if old:
                with old["lock"]:
                    try:
                        old["fh"].close()
                    except OSError:
                        pass
            self._evict_if_needed()
            self._entries[uid] = {"fh": fh, "lock": threading.Lock(), "last": time.monotonic()}

    def _evict_if_needed(self) -> None:
        while len(self._entries) >= self._max_open:
            oldest_uid = min(self._entries, key=lambda k: self._entries[k]["last"])
            entry = self._entries.pop(oldest_uid, None)
            if entry and entry["lock"].acquire(blocking=False):
                try:
                    entry["fh"].close()
                except OSError:
                    pass
                finally:
                    entry["lock"].release()
            else:
                break

    def write_at(self, uid: str, path_str: str, offset: int, data: memoryview | bytes | bytearray) -> None:
        with self._pool_lock:
            entry = self._entries.get(uid)
            if entry is None:
                self._evict_if_needed()
                fh = open(path_str, "r+b", buffering=0)
                entry = {"fh": fh, "lock": threading.Lock(), "last": time.monotonic()}
                self._entries[uid] = entry
            else:
                entry["last"] = time.monotonic()
            file_lock = entry["lock"]

        with file_lock:
            fh = entry["fh"]
            if fh.closed:
                fh = open(path_str, "r+b", buffering=0)
                entry["fh"] = fh
            fh.seek(offset)
            view = memoryview(data)
            written = 0
            total = len(view)
            while written < total:
                n = fh.write(view[written:])
                if not n:
                    raise OSError("Short write to .part file")
                written += n

    def close(self, uid: str) -> None:
        with self._pool_lock:
            entry = self._entries.pop(uid, None)
        if entry:
            with entry["lock"]:
                try:
                    entry["fh"].flush()
                except OSError:
                    pass
                try:
                    entry["fh"].close()
                except OSError:
                    pass

    def close_all(self) -> None:
        with self._pool_lock:
            uids = list(self._entries.keys())
        for uid in uids:
            self.close(uid)


handle_pool = PartHandlePool()


# ─── Security State & Helpers ──────────────────────────────────────────────────
_admin_sessions: dict[str, dict] = {}
_login_attempts: dict[str, list[float]] = {}
_sender_completed: dict[str, list[dict]] = {}
_sec_cfg: dict = {
    "invite_only": False,
    "invite_token": "",
    "hmac_secret": "",
}


def load_security_config() -> None:
    changed = False
    if SECURITY_FILE.exists():
        try:
            raw = json.loads(SECURITY_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                _sec_cfg["invite_only"] = bool(raw.get("invite_only", False))
                if isinstance(raw.get("invite_token"), str) and SAFE_TOKEN_RE.match(raw["invite_token"]):
                    _sec_cfg["invite_token"] = raw["invite_token"]
                if isinstance(raw.get("hmac_secret"), str) and len(raw["hmac_secret"]) >= 32:
                    _sec_cfg["hmac_secret"] = raw["hmac_secret"]
        except Exception as e:
            print(f"[WARN] Could not read security config, regenerating defaults: {e}")

    if not _sec_cfg["invite_token"]:
        _sec_cfg["invite_token"] = secrets.token_urlsafe(24)
        changed = True
    if not _sec_cfg["hmac_secret"]:
        _sec_cfg["hmac_secret"] = secrets.token_hex(32)
        changed = True
    if changed or not SECURITY_FILE.exists():
        save_security_config()


def save_security_config() -> None:
    tmp = SECURITY_FILE.with_suffix(".json.tmp")
    data = {
        "invite_only": bool(_sec_cfg["invite_only"]),
        "invite_token": _sec_cfg["invite_token"],
        "hmac_secret": _sec_cfg["hmac_secret"],
    }
    try:
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        os.replace(tmp, SECURITY_FILE)
        if not IS_WINDOWS:
            os.chmod(SECURITY_FILE, 0o600)
    except OSError as e:
        print(f"[WARN] Could not save security config: {e}")


def verify_passcode(candidate: str) -> bool:
    env_override = os.environ.get("SANSTREAM_PASSCODE")
    cand_bytes = (candidate or "").encode("utf-8")
    if env_override:
        expected = hashlib.pbkdf2_hmac("sha256", env_override.encode("utf-8"), DEFAULT_PASSCODE_SALT, PBKDF2_ITERATIONS)
    else:
        expected = DEFAULT_PASSCODE_HASH
    actual = hashlib.pbkdf2_hmac("sha256", cand_bytes, DEFAULT_PASSCODE_SALT, PBKDF2_ITERATIONS)
    return hmac.compare_digest(actual, expected)


def client_ip(request: Request) -> str:
    cf_ip = request.headers.get("cf-connecting-ip")
    if cf_ip:
        return cf_ip.strip()[:64]
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "unknown")[:64]


def is_direct_loopback(request: Request) -> bool:
    if request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for"):
        return False
    host = request.client.host if request.client else ""
    return host in ("127.0.0.1", "::1", "localhost")


def is_https_request(request: Request) -> bool:
    if request.url.scheme == "https":
        return True
    proto = request.headers.get("x-forwarded-proto", "")
    return proto.split(",")[0].strip().lower() == "https"


def get_admin_session(request: Request) -> dict | None:
    sid = request.cookies.get(ADMIN_COOKIE_NAME, "")
    if not sid or not SAFE_TOKEN_RE.match(sid):
        return None
    sess = _admin_sessions.get(sid)
    if not sess:
        return None
    if time.time() >= sess["expires"]:
        _admin_sessions.pop(sid, None)
        return None
    return sess


def is_admin(request: Request) -> bool:
    return get_admin_session(request) is not None


def require_admin(request: Request, check_csrf: bool = False) -> dict:
    sess = get_admin_session(request)
    if not sess:
        raise HTTPException(401, "Admin passcode required to access this protected resource.")
    if check_csrf:
        header_csrf = request.headers.get("x-csrf-token", "")
        if not header_csrf or not hmac.compare_digest(header_csrf, sess["csrf"]):
            raise HTTPException(403, "Invalid or missing security CSRF token.")
    return sess


def make_invite_cookie_val() -> str:
    msg = f"invite:{_sec_cfg['invite_token']}".encode("utf-8")
    return hmac.new(_sec_cfg["hmac_secret"].encode("utf-8"), msg, hashlib.sha256).hexdigest()


def is_invite_authorized(request: Request) -> bool:
    if not _sec_cfg["invite_only"]:
        return True
    if is_admin(request) or is_direct_loopback(request):
        return True
    cookie_val = request.cookies.get(INVITE_COOKIE_NAME, "")
    if not cookie_val:
        return False
    return hmac.compare_digest(cookie_val, make_invite_cookie_val())


def require_upload_access(request: Request) -> None:
    if not is_invite_authorized(request):
        raise HTTPException(403, "Access restricted. Please open a valid ALP Astrology invite link.")


def get_or_create_sender_id(request: Request) -> tuple[str, bool]:
    existing = request.cookies.get(SENDER_COOKIE_NAME, "")
    if existing and SAFE_TOKEN_RE.match(existing):
        return existing, False
    return secrets.token_urlsafe(24), True


def attach_sender_cookie(response: Response, request: Request, sender_id: str) -> None:
    response.set_cookie(
        key=SENDER_COOKIE_NAME,
        value=sender_id,
        max_age=SENDER_COOKIE_TTL,
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )


# ─── Helpers: paths ────────────────────────────────────────────────────────────
def lp(p: Path) -> str:
    """Long-path-safe string for file operations (Windows MAX_PATH = 260)."""
    s = str(p.resolve())
    if IS_WINDOWS and not s.startswith("\\\\?\\"):
        s = "\\\\?\\" + s
    return s


_ILLEGAL  = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_RESERVED = {"CON", "PRN", "AUX", "NUL",
             *(f"COM{i}" for i in range(1, 10)),
             *(f"LPT{i}" for i in range(1, 10))}


def sanitize_segment(seg: str) -> str | None:
    seg = unicodedata.normalize("NFC", seg)
    seg = _ILLEGAL.sub("_", seg).strip().rstrip(". ")
    if seg in ("", ".", ".."):
        return None
    if seg.split(".")[0].upper() in _RESERVED:
        seg = "_" + seg
    if len(seg) > 150:
        stem, ext = os.path.splitext(seg)
        ext = ext[:20]
        seg = stem[: 150 - len(ext)].rstrip(". ") + ext
    return seg


def sanitize_rel_path(rel: str, fallback: str) -> list[str]:
    parts = [sanitize_segment(p) for p in re.split(r"[\\/]+", rel or "")]
    parts = [p for p in parts if p]
    if not parts:
        name = sanitize_segment(fallback or "") or "unnamed"
        parts = [name]
    if len(parts) > 40:
        parts = parts[:39] + [parts[-1]]
    return parts


def _variants(name: str, is_file: bool):
    yield name
    stem, ext = os.path.splitext(name) if is_file else (name, "")
    for n in range(1, 10000):
        yield f"{stem} ({n}){ext}"


def _inside_uploads(p: Path) -> bool:
    try:
        resolved = p.resolve()
        resolved.relative_to(UPLOAD_DIR.resolve())
        return not os.path.islink(lp(p))
    except ValueError:
        return False


def resolve_dir(segments: list[str]) -> Path:
    cur = UPLOAD_DIR
    for seg in segments:
        for cand_name in _variants(seg, is_file=False):
            cand = cur / cand_name
            if os.path.islink(lp(cand)):
                continue
            if not os.path.exists(lp(cand)) or os.path.isdir(lp(cand)):
                cur = cand
                break
    if not _inside_uploads(cur):
        raise HTTPException(400, "Invalid path")
    return cur


def pick_unique_destination(segments: list[str]) -> Path:
    d = resolve_dir(segments[:-1])
    for cand_name in _variants(segments[-1], is_file=True):
        cand = d / cand_name
        if not os.path.exists(lp(cand)) and not os.path.islink(lp(cand)):
            if not _inside_uploads(cand):
                raise HTTPException(400, "Invalid destination path")
            return cand
    raise HTTPException(409, "Too many files with the same name")


def rel_to_uploads(p: Path) -> str:
    return p.resolve().relative_to(UPLOAD_DIR.resolve()).as_posix()


def fmt_size(b: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if b < 1024 or unit == "TB":
            return f"{b:.1f} {unit}" if unit != "B" else f"{int(b)} B"
        b /= 1024
    return f"{b:.1f} TB"


# ─── Session store (memory + disk) ─────────────────────────────────────────────
sessions: dict[str, dict] = {}
by_fingerprint: dict[str, str] = {}
init_lock  = asyncio.Lock()
place_lock = asyncio.Lock()


def make_fingerprint(sender_id: str, rel: str, total_size: int, last_modified: int) -> str:
    return hashlib.sha256(f"{sender_id}|{rel}|{total_size}|{last_modified}".encode("utf-8")).hexdigest()


def part_path(uid: str) -> Path:
    return TEMP_DIR / f"{uid}.part"


def meta_path(uid: str) -> Path:
    return TEMP_DIR / f"{uid}.json"


def bit_get(bm: bytearray, i: int) -> bool:
    return bool(bm[i >> 3] & (1 << (i & 7)))


def bit_set(bm: bytearray, i: int) -> None:
    bm[i >> 3] |= (1 << (i & 7))


def received_list(s: dict) -> list[int]:
    bm = s["bitmap"]
    return [i for i in range(s["total_chunks"]) if bit_get(bm, i)]


def chunk_len(s: dict, idx: int) -> int:
    start = idx * s["chunk_size"]
    return max(0, min(s["chunk_size"], s["total_size"] - start))


def persist(s: dict, force: bool = False) -> None:
    now = time.time()
    if not force and now - s.get("_saved", 0) < PERSIST_INTERVAL:
        return
    data = {k: v for k, v in s.items() if not k.startswith("_") and k != "bitmap"}
    data["bitmap_b64"] = base64.b64encode(bytes(s["bitmap"])).decode()
    tmp = meta_path(s["upload_id"]).with_suffix(".json.tmp")
    try:
        tmp.write_text(json.dumps(data), encoding="utf-8")
        os.replace(tmp, meta_path(s["upload_id"]))
        s["_saved"] = now
    except OSError as e:
        print(f"[WARN] could not save session {s['upload_id'][:8]}: {e}")


def drop_session(uid: str, delete_files: bool = True) -> None:
    handle_pool.close(uid)
    s = sessions.pop(uid, None)
    if s and by_fingerprint.get(s.get("fingerprint")) == uid:
        by_fingerprint.pop(s["fingerprint"], None)
    if delete_files:
        for p in (part_path(uid), meta_path(uid)):
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass


def load_sessions() -> None:
    restored = 0
    for mp in TEMP_DIR.glob("*.json"):
        try:
            data = json.loads(mp.read_text(encoding="utf-8"))
            uid = data["upload_id"]
            if not SAFE_TOKEN_RE.match(uid) or not part_path(uid).exists():
                mp.unlink(missing_ok=True)
                continue
            data["bitmap"] = bytearray(base64.b64decode(data.pop("bitmap_b64", "")))
            need = (data["total_chunks"] + 7) // 8
            if len(data["bitmap"]) < need:
                data["bitmap"].extend(b"\x00" * (need - len(data["bitmap"])))
            data.setdefault("sender_id", "")
            data["chunks_done"] = sum(1 for i in range(data["total_chunks"]) if bit_get(data["bitmap"], i))
            data["_saved"] = time.time()
            sessions[uid] = data
            by_fingerprint[data["fingerprint"]] = uid
            restored += 1
        except Exception as e:
            print(f"[WARN] skipping unreadable session file {mp.name}: {e}")
    if restored:
        print(f"[RESTORE] {restored} unfinished upload(s) can be resumed")


async def cleanup_loop() -> None:
    while True:
        try:
            now = time.time()
            for uid, s in list(sessions.items()):
                if s["status"] == "active" and now - s["updated_at"] > SESSION_TTL:
                    print(f"[EXPIRE] {s['rel_path']} (idle > {SESSION_TTL // 3600} h)")
                    drop_session(uid)
                elif s["status"] == "complete" and now - s["updated_at"] > 3600:
                    sessions.pop(uid, None)
            for pp in TEMP_DIR.glob("*.part"):
                uid = pp.stem
                if uid not in sessions and now - pp.stat().st_mtime > SESSION_TTL:
                    handle_pool.close(uid)
                    pp.unlink(missing_ok=True)
            for dt in TEMP_DIR.glob("*.direct.tmp"):
                if now - dt.stat().st_mtime > 3600:
                    dt.unlink(missing_ok=True)
            for child in TEMP_DIR.iterdir():
                if child.is_dir() and now - child.stat().st_mtime > SESSION_TTL:
                    shutil.rmtree(child, ignore_errors=True)
            for sid, sess in list(_admin_sessions.items()):
                if now >= sess["expires"]:
                    _admin_sessions.pop(sid, None)
            for ip, tries in list(_login_attempts.items()):
                recent_tries = [t for t in tries if now - t < LOCKOUT_WINDOW_S]
                if recent_tries:
                    _login_attempts[ip] = recent_tries
                else:
                    _login_attempts.pop(ip, None)
        except Exception as e:
            print(f"[WARN] cleanup: {e}")
        await asyncio.sleep(900)


async def flush_loop() -> None:
    while True:
        await asyncio.sleep(3)
        for s in list(sessions.values()):
            if s["status"] == "active" and s["updated_at"] > s.get("_saved", 0):
                persist(s, force=True)


_SKIP_JUNK_RE = re.compile(r"^(\.gitkeep|\.DS_Store|Thumbs\.db|desktop\.ini|\._.+|.*\.sanpart)$", re.IGNORECASE)
_last_uploads_sig: tuple | None = None


def scan_uploads_signature() -> tuple:
    """Fast signature of uploads/ to auto-detect manually pasted folders/videos."""
    f_count = 0
    d_count = 0
    total_sz = 0
    max_mtime = 0
    for root, dirs, files in os.walk(UPLOAD_DIR):
        d_count += len(dirs)
        for name in files:
            if _SKIP_JUNK_RE.match(name):
                continue
            p = Path(root) / name
            try:
                st = p.stat()
            except OSError:
                continue
            f_count += 1
            total_sz += st.st_size
            if st.st_mtime_ns > max_mtime:
                max_mtime = st.st_mtime_ns
    return (d_count, f_count, total_sz, max_mtime)


async def watch_uploads_loop() -> None:
    """Broadcast real-time SSE updates whenever files are manually pasted into uploads/."""
    global _last_uploads_sig
    while True:
        try:
            sig = await run_in_threadpool(scan_uploads_signature)
            if _last_uploads_sig is not None and sig != _last_uploads_sig:
                notify_dashboard(invalidate=True)
            _last_uploads_sig = sig
        except Exception as e:
            print(f"[WARN] uploads watcher: {e}")
        await asyncio.sleep(3)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_security_config()
    load_sessions()
    tasks = [
        asyncio.create_task(cleanup_loop()),
        asyncio.create_task(flush_loop()),
        asyncio.create_task(watch_uploads_loop()),
    ]
    yield
    for t in tasks:
        t.cancel()
    handle_pool.close_all()
    for s in sessions.values():
        if s["status"] == "active":
            persist(s, force=True)


# ─── Zero-Copy Pure ASGI Security Middleware ───────────────────────────────────
class SecurityASGIMiddleware:
    """Zero-copy ASGI middleware: enforces Fetch Metadata & Origin checks and
    injects HTTP security headers without buffering incoming upload streams."""

    _STATIC_HEADERS = (
        (b"x-content-type-options", b"nosniff"),
        (b"x-frame-options", b"DENY"),
        (b"referrer-policy", b"no-referrer"),
        (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), payment=(), usb=()"),
        (b"cross-origin-opener-policy", b"same-origin"),
        (b"cross-origin-resource-policy", b"same-origin"),
        (b"vary", b"Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site"),
    )

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = scope.get("method", "GET")
        req_headers = {}
        for k, v in scope.get("headers", ()):
            if k in (
                b"sec-fetch-site", b"sec-fetch-mode", b"sec-fetch-dest",
                b"origin", b"host", b"x-forwarded-proto",
            ):
                req_headers[k] = v.decode("latin1")

        site = req_headers.get(b"sec-fetch-site", "")
        if site == "cross-site":
            mode = req_headers.get(b"sec-fetch-mode", "")
            dest = req_headers.get(b"sec-fetch-dest", "")
            is_safe_top_nav = (
                method in ("GET", "HEAD")
                and mode == "navigate"
                and dest not in ("object", "embed", "iframe", "frame")
            )
            if not is_safe_top_nav:
                resp = JSONResponse({"detail": "Cross-site request blocked."}, status_code=403)
                await resp(scope, receive, send)
                return

        if method in ("POST", "PUT", "PATCH", "DELETE"):
            origin = req_headers.get(b"origin")
            host = req_headers.get(b"host")
            if origin and host:
                ol = origin.lower()
                hl = host.lower()
                if ol != f"http://{hl}" and ol != f"https://{hl}":
                    resp = JSONResponse({"detail": "Origin mismatch blocked."}, status_code=403)
                    await resp(scope, receive, send)
                    return

        is_https = (
            scope.get("scheme") == "https"
            or req_headers.get(b"x-forwarded-proto", "").split(",")[0].strip().lower() == "https"
        )

        async def send_with_security_headers(message):
            if message["type"] == "http.response.start":
                out_headers = list(message.get("headers", ()))
                existing = {k.lower() for k, _ in out_headers}
                for hk, hv in self._STATIC_HEADERS:
                    if hk not in existing:
                        out_headers.append((hk, hv))
                if is_https and b"strict-transport-security" not in existing:
                    out_headers.append((b"strict-transport-security", b"max-age=31536000; includeSubDomains"))
                message = {**message, "headers": out_headers}
            await send(message)

        await self.app(scope, receive, send_with_security_headers)


app = FastAPI(
    title="SanServer Upload Server",
    version="3.2.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
app.add_middleware(SecurityASGIMiddleware)
app.mount("/ui", StaticFiles(directory=BASE_DIR / "ui"), name="ui")


def get_owned_session(upload_id: str, request: Request) -> dict:
    if not SAFE_TOKEN_RE.match(upload_id) and not re.match(r"^[0-9a-f-]{36}$", upload_id):
        raise HTTPException(404, "Upload session not found.")
    s = sessions.get(upload_id)
    if not s:
        raise HTTPException(404, "Upload session not found (expired or removed).")
    if not is_admin(request):
        sender_id = request.cookies.get(SENDER_COOKIE_NAME, "")
        if not sender_id or s.get("sender_id") != sender_id:
            raise HTTPException(403, "Access denied to another channel's transfer.")
    return s


def public_session(s: dict, status: str) -> dict:
    rec = received_list(s)
    return {
        "upload_id":       s["upload_id"],
        "status":          status,
        "chunk_size":      s["chunk_size"],
        "total_chunks":    s["total_chunks"],
        "received_chunks": rec,
        "bytes_received":  sum(chunk_len(s, i) for i in rec),
        "path":            s["rel_path"],
    }


def record_sender_completion(sender_id: str, rel_final: str, orig_rel: str, name: str, size: int, mtime: int, now_iso: str) -> None:
    if not sender_id:
        return
    lst = _sender_completed.setdefault(sender_id, [])
    lst.insert(0, {
        "path":     rel_final,
        "orig_rel": orig_rel,
        "name":     name,
        "size":     size,
        "mtime":    mtime,
        "modified": now_iso,
    })
    if len(lst) > 200:
        del lst[200:]


# ─── Routes: UI & Auth ─────────────────────────────────────────────────────────
@app.get("/", response_class=HTMLResponse)
async def serve_ui(request: Request, invite: str | None = Query(default=None)):
    if invite is not None:
        if hmac.compare_digest(invite, _sec_cfg["invite_token"]):
            redir = RedirectResponse(url="/", status_code=303)
            redir.set_cookie(
                key=INVITE_COOKIE_NAME,
                value=make_invite_cookie_val(),
                max_age=SENDER_COOKIE_TTL,
                httponly=True,
                samesite="lax",
                secure=is_https_request(request),
                path="/",
            )
            sender_id, is_new_sender = get_or_create_sender_id(request)
            if is_new_sender:
                attach_sender_cookie(redir, request, sender_id)
            return redir
        return RedirectResponse(url="/", status_code=303)

    html_path = BASE_DIR / "index.html"
    if not html_path.exists():
        return HTMLResponse("<h1>index.html not found — place it next to server.py</h1>", 404)

    nonce = secrets.token_urlsafe(18)
    html = html_path.read_text(encoding="utf-8").replace("__CSP_NONCE__", nonce)
    csp = (
        f"default-src 'self'; "
        f"script-src 'nonce-{nonce}' 'strict-dynamic'; "
        f"style-src 'self'; "
        f"img-src 'self' data:; "
        f"connect-src 'self'; "
        f"font-src 'self'; "
        f"object-src 'none'; "
        f"base-uri 'none'; "
        f"form-action 'self'; "
        f"frame-ancestors 'none'"
    )
    resp = HTMLResponse(html, headers={
        "Cache-Control": "no-cache",
        "Content-Security-Policy": csp,
    })
    sender_id, is_new_sender = get_or_create_sender_id(request)
    if is_new_sender:
        attach_sender_cookie(resp, request, sender_id)
    return resp


@app.get("/alpastrology.png")
async def serve_logo():
    logo_path = BASE_DIR / "alpastrology.png"
    if logo_path.exists():
        return FileResponse(logo_path, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
    raise HTTPException(404, "Logo not found")


@app.get("/auth/status")
async def auth_status(request: Request, response: Response):
    sender_id, is_new = get_or_create_sender_id(request)
    if is_new:
        attach_sender_cookie(response, request, sender_id)
    sess = get_admin_session(request)
    return {
        "unlocked": sess is not None,
        "csrf_token": sess["csrf"] if sess else "",
        "invite_only": bool(_sec_cfg["invite_only"]),
        "invite_authorized": is_invite_authorized(request),
    }


@app.post("/auth/unlock")
async def auth_unlock(request: Request, response: Response, payload: dict = Body(default={})):
    ip = client_ip(request)
    now = time.time()
    tries = [t for t in _login_attempts.get(ip, []) if now - t < LOCKOUT_WINDOW_S]
    if len(tries) >= MAX_LOGIN_ATTEMPTS:
        retry_after = max(1, int(LOCKOUT_WINDOW_S - (now - tries[0])))
        raise HTTPException(429, f"Too many incorrect passcode attempts. Locked for {retry_after}s.")

    passcode = str(payload.get("passcode") or "").strip()
    if not passcode or len(passcode) > 64:
        raise HTTPException(400, "Please enter the passcode.")

    is_valid = await run_in_threadpool(verify_passcode, passcode)
    if not is_valid:
        tries.append(now)
        _login_attempts[ip] = tries
        remaining = max(0, MAX_LOGIN_ATTEMPTS - len(tries))
        print(f"[SECURITY] Failed passcode attempt from {ip} ({remaining} tries remaining)")
        if remaining == 0:
            raise HTTPException(429, f"Too many incorrect attempts. Locked for {LOCKOUT_WINDOW_S}s.")
        raise HTTPException(401, f"Incorrect passcode. {remaining} attempt(s) remaining.")

    _login_attempts.pop(ip, None)
    sid = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(24)
    _admin_sessions[sid] = {"csrf": csrf, "expires": now + ADMIN_SESSION_TTL, "ip": ip}
    response.set_cookie(
        key=ADMIN_COOKIE_NAME,
        value=sid,
        max_age=ADMIN_SESSION_TTL,
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )
    print(f"[SECURITY] Admin vault unlocked from {ip}")
    notify_dashboard()
    return {
        "unlocked": True,
        "csrf_token": csrf,
        "invite_only": bool(_sec_cfg["invite_only"]),
        "invite_token": _sec_cfg["invite_token"],
    }


@app.post("/auth/logout")
async def auth_logout(request: Request, response: Response):
    require_admin(request, check_csrf=True)
    sid = request.cookies.get(ADMIN_COOKIE_NAME, "")
    _admin_sessions.pop(sid, None)
    response.delete_cookie(key=ADMIN_COOKIE_NAME, path="/")
    notify_dashboard()
    return {"unlocked": False}


@app.get("/auth/security")
async def get_security_settings(request: Request):
    require_admin(request)
    return {
        "invite_only": bool(_sec_cfg["invite_only"]),
        "invite_token": _sec_cfg["invite_token"],
    }


@app.post("/auth/security")
async def update_security_settings(request: Request, payload: dict = Body(default={})):
    require_admin(request, check_csrf=True)
    if "invite_only" in payload:
        _sec_cfg["invite_only"] = bool(payload["invite_only"])
    if payload.get("rotate_invite"):
        _sec_cfg["invite_token"] = secrets.token_urlsafe(24)
    save_security_config()
    notify_dashboard()
    return {
        "invite_only": bool(_sec_cfg["invite_only"]),
        "invite_token": _sec_cfg["invite_token"],
    }


_free_disk_cache = 0
_free_disk_until = 0.0


def cached_free_disk() -> int:
    global _free_disk_cache, _free_disk_until
    now = time.monotonic()
    if now >= _free_disk_until:
        _free_disk_cache = shutil.disk_usage(TEMP_DIR).free
        _free_disk_until = now + 2.0
    return _free_disk_cache


# ─── Routes: High-Speed Upload Protocol ────────────────────────────────────────
@app.post("/upload/preflight")
async def preflight(request: Request, response: Response,
                    total_size: int = Form(...), file_count: int = Form(default=0)):
    require_upload_access(request)
    sender_id, is_new = get_or_create_sender_id(request)
    if is_new:
        attach_sender_cookie(response, request, sender_id)
    free = shutil.disk_usage(TEMP_DIR).free
    needed = max(0, total_size) + DISK_RESERVE
    if is_admin(request):
        return {"ok": free >= needed, "free_bytes": free, "needed_bytes": needed, "file_count": file_count}
    return {"ok": free >= needed, "free_bytes": free if free < needed else needed, "needed_bytes": needed, "file_count": file_count}


@app.post("/upload/direct")
async def upload_direct(request: Request, response: Response):
    """Single-shot 1-RTT fast path for photos & small/medium files (<= DIRECT_MAX_SIZE).
    Streams straight to disk and atomically moves into uploads/ without .json/bitmap overhead."""
    require_upload_access(request)
    sender_id, is_new_sender = get_or_create_sender_id(request)
    if is_new_sender:
        attach_sender_cookie(response, request, sender_id)

    raw_name = unquote(request.headers.get("x-file-name", "") or "unnamed")
    raw_rel  = unquote(request.headers.get("x-relative-path", "") or raw_name)
    try:
        total_size = int(request.headers.get("x-total-size", "0"))
        last_modified = int(request.headers.get("x-last-modified", "0"))
    except ValueError:
        raise HTTPException(400, "Invalid size or timestamp header")

    if total_size < 0 or total_size > DIRECT_MAX_SIZE:
        raise HTTPException(413, f"Direct upload exceeds {DIRECT_MAX_SIZE // MiB} MB; use chunked protocol.")

    segments = sanitize_rel_path(raw_rel, raw_name)
    rel = "/".join(segments)

    for done_file in _sender_completed.get(sender_id, ()):
        if done_file.get("orig_rel") == rel and done_file.get("size") == total_size and done_file.get("mtime") == last_modified:
            return {
                "success": True,
                "skipped": True,
                "filename": done_file["name"],
                "path": done_file["path"],
                "renamed": False,
                "size": total_size,
                "size_mb": round(total_size / MiB, 2),
                "elapsed_s": 0.0,
            }

    free = cached_free_disk()
    if total_size + DISK_RESERVE > free:
        raise HTTPException(507, "Server disk does not have enough free space for this upload.")

    t0 = time.time()
    tmp_file = TEMP_DIR / f"{uuid.uuid4()}.direct.tmp"
    tmp_str = str(tmp_file)
    received = 0
    buf = bytearray()
    fh = None

    def _write_buf(handle, path_s: str, data_bytes: bytes):
        if handle is None:
            handle = open(path_s, "wb", buffering=0)
        if data_bytes:
            handle.write(data_bytes)
        return handle

    def _close_fh(handle):
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass

    try:
        async for piece in request.stream():
            if not piece:
                continue
            received += len(piece)
            if received > total_size:
                raise HTTPException(400, "Stream exceeded declared file size")
            buf.extend(piece)
            if len(buf) >= STREAM_WRITE_BUF:
                payload = bytes(buf)
                buf.clear()
                fh = await run_in_threadpool(_write_buf, fh, tmp_str, payload)
        if buf or fh is None:
            payload = bytes(buf)
            buf.clear()
            fh = await run_in_threadpool(_write_buf, fh, tmp_str, payload)
        await run_in_threadpool(_close_fh, fh)
        fh = None
    except ClientDisconnect:
        await run_in_threadpool(_close_fh, fh)
        tmp_file.unlink(missing_ok=True)
        raise HTTPException(400, "Client disconnected during direct upload")
    except Exception:
        await run_in_threadpool(_close_fh, fh)
        tmp_file.unlink(missing_ok=True)
        raise

    if received != total_size:
        tmp_file.unlink(missing_ok=True)
        raise HTTPException(400, f"Size mismatch: got {received}, expected {total_size}")

    async with place_lock:
        dest = await run_in_threadpool(pick_unique_destination, segments)

        def _place():
            os.makedirs(lp(dest.parent), exist_ok=True)
            for attempt in range(10):
                try:
                    os.replace(tmp_str, lp(dest))
                    return
                except PermissionError:
                    if attempt == 9:
                        raise
                    time.sleep(0.2)
        try:
            await run_in_threadpool(_place)
        except Exception:
            tmp_file.unlink(missing_ok=True)
            raise

    rel_final = rel_to_uploads(dest)
    elapsed = time.time() - t0
    now_iso = datetime.now().isoformat()
    record_sender_completion(sender_id, rel_final, rel, dest.name, total_size, last_modified, now_iso)
    notify_dashboard(invalidate=True, throttle_s=0.35)
    return {
        "success":   True,
        "skipped":   False,
        "filename":  dest.name,
        "path":      rel_final,
        "renamed":   rel_final != rel,
        "size":      total_size,
        "size_mb":   round(total_size / MiB, 2),
        "elapsed_s": round(elapsed, 2),
    }


@app.post("/upload/init")
async def init_upload(
    request:       Request,
    response:      Response,
    filename:      str = Form(...),
    total_size:    int = Form(...),
    mime_type:     str = Form(default="application/octet-stream"),
    relative_path: str = Form(default=""),
    last_modified: int = Form(default=0),
    chunk_size:    int = Form(default=0),
    total_chunks:  int = Form(default=0),
):
    """Start - or resume - the upload of one file (lock-free Win32 sparse allocation)."""
    require_upload_access(request)
    if total_size < 0 or total_size > MAX_FILE_SIZE:
        raise HTTPException(413, f"File too large. Max {MAX_FILE_SIZE // GiB} GB per file.")

    sender_id, is_new_sender = get_or_create_sender_id(request)
    if is_new_sender:
        attach_sender_cookie(response, request, sender_id)

    segments = sanitize_rel_path(relative_path or filename, filename)
    rel = "/".join(segments)
    fingerprint = make_fingerprint(sender_id, rel, total_size, last_modified)

    async with init_lock:
        uid = by_fingerprint.get(fingerprint)
        if uid and uid in sessions and sessions[uid]["status"] == "active":
            s = sessions[uid]
            if part_path(uid).exists():
                s["paused"] = False
                s["updated_at"] = time.time()
                info = public_session(s, "resumed")
                notify_dashboard(throttle_s=0.3)
                return info
            drop_session(uid)

        for done_file in _sender_completed.get(sender_id, ()):
            if done_file.get("orig_rel") == rel and done_file.get("size") == total_size and done_file.get("mtime") == last_modified:
                return {
                    "status": "exists",
                    "path": done_file["path"],
                    "chunk_size": 0,
                    "total_chunks": 0,
                    "received_chunks": [],
                    "bytes_received": total_size,
                }

        active_total = sum(1 for sess in sessions.values() if sess["status"] == "active")
        if active_total >= MAX_ACTIVE_SESSIONS:
            raise HTTPException(429, "Too many concurrent uploads on server. Please wait and retry.")

        free = cached_free_disk()
        if total_size + DISK_RESERVE > free:
            raise HTTPException(507, "Server disk does not have enough free space for this upload.")

        cs = chunk_size or DEFAULT_CHUNK_SIZE
        cs = max(MIN_CHUNK_SIZE, min(MAX_CHUNK_SIZE, cs))
        cs = (cs // CHUNK_ALIGN) * CHUNK_ALIGN
        n_chunks = (total_size + cs - 1) // cs if total_size > 0 else 0

        uid = str(uuid.uuid4())
        now = time.time()
        s = {
            "upload_id":     uid,
            "sender_id":     sender_id,
            "fingerprint":   fingerprint,
            "rel_path":      rel,
            "segments":      segments,
            "filename":      segments[-1],
            "mime_type":     mime_type,
            "total_size":    total_size,
            "chunk_size":    cs,
            "total_chunks":  n_chunks,
            "chunks_done":   0,
            "last_modified": last_modified,
            "bitmap":        bytearray((n_chunks + 7) // 8),
            "status":        "active",
            "paused":        False,
            "started_at":    now,
            "updated_at":    now,
        }
        sessions[uid] = s
        by_fingerprint[fingerprint] = uid

    # Allocate .part file OUTSIDE init_lock (< 0.5 ms via Win32 sparse!)
    try:
        fh = await run_in_threadpool(fast_allocate_file, str(part_path(uid)), total_size)
        handle_pool.register(uid, fh)
        await run_in_threadpool(persist, s, True)
    except Exception:
        drop_session(uid)
        raise

    print(f"[INIT] {uid[:8]} | {rel} | {fmt_size(total_size)} | {n_chunks} x {cs // MiB} MB")
    notify_dashboard(throttle_s=0.3)
    return public_session(s, "new")


@app.post("/upload/chunk/{upload_id}/{chunk_index}")
async def upload_chunk(
    upload_id: str,
    chunk_index: int,
    request: Request,
    finalize: bool = Query(default=False),
):
    """Stream incoming chunk in 4 MiB coalesced blocks directly into persistent .part handle."""
    require_upload_access(request)
    s = get_owned_session(upload_id, request)
    if s["status"] == "complete":
        return {"chunk_index": chunk_index, "complete": True, "already": True, "result": s.get("result")}
    if chunk_index < 0 or chunk_index >= s["total_chunks"]:
        raise HTTPException(400, f"Invalid chunk index {chunk_index}")

    expected = chunk_len(s, chunk_index)
    cl = request.headers.get("content-length")
    if cl and cl.isdigit() and int(cl) > expected:
        raise HTTPException(413, f"Chunk too large: {cl} > {expected}")

    already_have = bit_get(s["bitmap"], chunk_index)
    p_str = str(part_path(upload_id))
    base_offset = chunk_index * s["chunk_size"]
    received = 0
    write_pos = base_offset
    buf = bytearray()

    try:
        async for piece in request.stream():
            if not piece:
                continue
            received += len(piece)
            if received > expected:
                raise HTTPException(400, f"Chunk {chunk_index} exceeded expected {expected} bytes")
            if not already_have:
                buf.extend(piece)
                if len(buf) >= STREAM_WRITE_BUF:
                    if upload_id not in sessions:
                        raise HTTPException(404, "Upload was cancelled")
                    block = bytes(buf)
                    buf.clear()
                    await run_in_threadpool(handle_pool.write_at, upload_id, p_str, write_pos, block)
                    write_pos += len(block)
        if not already_have and buf:
            if upload_id not in sessions:
                raise HTTPException(404, "Upload was cancelled")
            block = bytes(buf)
            buf.clear()
            await run_in_threadpool(handle_pool.write_at, upload_id, p_str, write_pos, block)
            write_pos += len(block)
    except ClientDisconnect:
        raise HTTPException(400, "Client disconnected during chunk")
    except FileNotFoundError:
        drop_session(upload_id)
        raise HTTPException(404, "Upload data missing on server; restart this file.")
    except OSError as e:
        raise HTTPException(507 if getattr(e, "errno", 0) == 28 else 500, "Server disk write failed.")

    if received != expected:
        raise HTTPException(400, f"Chunk {chunk_index} size mismatch: got {received}, expected {expected}")

    if upload_id not in sessions:
        raise HTTPException(404, "Upload was cancelled")

    if not already_have:
        if not bit_get(s["bitmap"], chunk_index):
            bit_set(s["bitmap"], chunk_index)
            s["chunks_done"] = s.get("chunks_done", 0) + 1
        s["paused"] = False
        s["updated_at"] = time.time()
        persist(s)
        notify_dashboard(throttle_s=0.45)

    all_done = s.get("chunks_done", 0) >= s["total_chunks"]
    if finalize and all_done:
        res = await _finalize_session(upload_id, s)
        return {"chunk_index": chunk_index, "complete": True, "result": res}

    return {"chunk_index": chunk_index, "complete": False, "all_received": all_done}


@app.get("/upload/status/{upload_id}")
async def upload_status(upload_id: str, request: Request):
    require_upload_access(request)
    s = get_owned_session(upload_id, request)
    rec = received_list(s)
    return {
        "upload_id":       upload_id,
        "filename":        s["filename"],
        "path":            s["rel_path"],
        "total_chunks":    s["total_chunks"],
        "chunk_size":      s["chunk_size"],
        "received_chunks": rec,
        "bytes_received":  sum(chunk_len(s, i) for i in rec),
        "total_size":      s["total_size"],
        "percent":         round(len(rec) / s["total_chunks"] * 100, 2) if s["total_chunks"] else 100.0,
        "status":          s["status"],
    }


async def _finalize_session(upload_id: str, s: dict) -> dict:
    if s["status"] == "complete":
        return s["result"]

    missing = [i for i in range(s["total_chunks"]) if not bit_get(s["bitmap"], i)]
    if missing:
        return JSONResponse(status_code=409, content={
            "detail": f"{len(missing)} chunk(s) still missing", "missing": missing[:5000]})

    # Close persistent handle BEFORE moving file on Windows NTFS!
    await run_in_threadpool(handle_pool.close, upload_id)

    pp = part_path(upload_id)
    if not pp.exists() or pp.stat().st_size != s["total_size"]:
        drop_session(upload_id)
        raise HTTPException(404, "Upload data is incomplete on server; restart this file.")

    async with place_lock:
        dest = await run_in_threadpool(pick_unique_destination, s["segments"])

        def _place():
            os.makedirs(lp(dest.parent), exist_ok=True)
            for attempt in range(10):
                try:
                    os.replace(str(pp), lp(dest))
                    return
                except PermissionError:
                    if attempt == 9:
                        raise
                    time.sleep(0.25)
        await run_in_threadpool(_place)

    rel_final = rel_to_uploads(dest)
    elapsed = time.time() - s["started_at"]
    now_iso = datetime.now().isoformat()
    result = {
        "success":   True,
        "filename":  dest.name,
        "path":      rel_final,
        "renamed":   rel_final != s["rel_path"],
        "size":      s["total_size"],
        "size_mb":   round(s["total_size"] / MiB, 2),
        "elapsed_s": round(elapsed, 2),
    }
    s["status"] = "complete"
    s["paused"] = False
    s["result"] = result
    s["updated_at"] = time.time()
    by_fingerprint.pop(s["fingerprint"], None)
    record_sender_completion(
        s.get("sender_id") or "", rel_final, s["rel_path"], dest.name,
        s["total_size"], s.get("last_modified", 0), now_iso
    )

    try:
        meta_path(upload_id).unlink(missing_ok=True)
    except OSError:
        pass
    print(f"[DONE] {rel_final} | {fmt_size(s['total_size'])} in {elapsed:.1f}s")
    notify_dashboard(invalidate=True)
    return result


@app.post("/upload/complete/{upload_id}")
async def complete_upload(upload_id: str, request: Request):
    require_upload_access(request)
    s = get_owned_session(upload_id, request)
    return await _finalize_session(upload_id, s)


@app.post("/upload/pause")
async def pause_uploads(request: Request, payload: dict = Body(default={})):
    require_upload_access(request)
    admin_user = is_admin(request)
    sender_id = request.cookies.get(SENDER_COOKIE_NAME, "")
    upload_ids = (payload.get("upload_ids") or [])[:200]
    paused = bool(payload.get("paused", True))
    now = time.time()
    changed = 0
    for uid in upload_ids:
        if not isinstance(uid, str):
            continue
        s = sessions.get(uid)
        if s and s["status"] == "active" and (admin_user or (sender_id and s.get("sender_id") == sender_id)):
            s["paused"] = paused
            s["updated_at"] = now
            if paused:
                handle_pool.close(uid)
            persist(s, force=True)
            changed += 1
    if changed:
        notify_dashboard()
    return {"updated": changed, "paused": paused}


@app.post("/upload/cancel-batch")
async def cancel_batch(request: Request, payload: dict = Body(default={})):
    require_upload_access(request)
    admin_user = is_admin(request)
    sender_id = request.cookies.get(SENDER_COOKIE_NAME, "")
    cancelled = 0
    for uid in (payload.get("upload_ids") or [])[:500]:
        if not isinstance(uid, str):
            continue
        s = sessions.get(uid)
        if s and s["status"] != "complete" and (admin_user or (sender_id and s.get("sender_id") == sender_id)):
            drop_session(uid)
            cancelled += 1
    if sender_id:
        for item in (payload.get("items") or [])[:500]:
            if not isinstance(item, dict):
                continue
            rel_raw = str(item.get("relative_path") or item.get("filename") or "")
            fname = str(item.get("filename") or "")
            size = int(item.get("total_size") or 0)
            mtime = int(item.get("last_modified") or 0)
            segments = sanitize_rel_path(rel_raw, fname)
            rel = "/".join(segments)
            fp = make_fingerprint(sender_id, rel, size, mtime)
            uid = by_fingerprint.get(fp)
            if uid and uid in sessions and sessions[uid]["status"] != "complete":
                drop_session(uid)
                cancelled += 1
    if cancelled:
        print(f"[CANCEL-BATCH] {cancelled} session(s) cancelled")
        notify_dashboard()
    return {"cancelled": cancelled}


@app.delete("/upload/cancel/{upload_id}")
async def cancel_upload(upload_id: str, request: Request):
    require_upload_access(request)
    s = get_owned_session(upload_id, request)
    if s["status"] != "complete":
        drop_session(upload_id)
        print(f"[CANCEL] {s['rel_path']}")
        notify_dashboard()
    return {"cancelled": True}


@app.delete("/upload/transfers/clear")
async def clear_unfinished_transfers(request: Request):
    require_upload_access(request)
    admin_user = is_admin(request)
    if admin_user:
        require_admin(request, check_csrf=True)
    sender_id = request.cookies.get(SENDER_COOKIE_NAME, "")
    removed = 0
    for uid, s in list(sessions.items()):
        if s["status"] == "active" and (admin_user or (sender_id and s.get("sender_id") == sender_id)):
            drop_session(uid)
            removed += 1
    if removed:
        print(f"[CLEAR] Removed {removed} unfinished session(s)")
        notify_dashboard()
    return {"removed": removed}


@app.post("/upload/mkdir")
async def make_dir(request: Request, relative_path: str = Form(...)):
    require_upload_access(request)
    segments = sanitize_rel_path(relative_path, "")
    d = await run_in_threadpool(resolve_dir, segments)
    await run_in_threadpool(lambda: os.makedirs(lp(d), exist_ok=True))
    return {"path": rel_to_uploads(d)}


# ─── Admin-Protected Archive & Real-Time Dashboard ─────────────────────────────
def scan_uploads() -> list[dict]:
    out = []
    for root, _dirs, files in os.walk(UPLOAD_DIR):
        for name in files:
            if _SKIP_JUNK_RE.match(name):
                continue
            p = Path(root) / name
            if os.path.islink(lp(p)):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            out.append({
                "path":     p.relative_to(UPLOAD_DIR).as_posix(),
                "name":     name,
                "size":     st.st_size,
                "size_mb":  round(st.st_size / MiB, 2),
                "modified": datetime.fromtimestamp(st.st_mtime).isoformat(),
            })
    out.sort(key=lambda x: (x["modified"], x["path"]), reverse=True)
    return out


@app.get("/files")
async def list_files(request: Request, limit: int = Query(default=5000, ge=1, le=5000)):
    require_admin(request)
    return (await run_in_threadpool(scan_uploads))[:limit]


def _stream_file_range(path_str: str, start: int, end: int, chunk_bytes: int = 2 * MiB):
    with open(path_str, "rb") as f:
        f.seek(start)
        remaining = end - start + 1
        while remaining > 0:
            data = f.read(min(chunk_bytes, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


@app.get("/files/download")
async def download_file(request: Request, path: str = Query(..., min_length=1, max_length=1000)):
    """Admin-only: Stream a file with HTTP Range (206 Partial Content) support for resumable 4GB+ downloads."""
    require_admin(request)
    segments = [p for p in re.split(r"[\\/]+", path) if p and p not in (".", "..")]
    if not segments:
        raise HTTPException(400, "Invalid file path")
    target = UPLOAD_DIR.joinpath(*segments)
    if not _inside_uploads(target) or not os.path.isfile(lp(target)):
        raise HTTPException(404, "File not found")

    file_size = os.path.getsize(lp(target))
    ascii_fallback = re.sub(r'[^A-Za-z0-9._ -]', '_', target.name) or "download.bin"
    encoded_name = quote(target.name)
    base_headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded_name}",
        "Content-Security-Policy": "sandbox",
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
    }

    range_hdr = request.headers.get("range")
    if range_hdr and range_hdr.startswith("bytes="):
        spec = range_hdr[6:].split(",", 1)[0].strip()
        if "-" not in spec:
            raise HTTPException(416, "Invalid Range header")
        s_str, e_str = spec.split("-", 1)
        try:
            if s_str == "":
                suffix = int(e_str)
                start = max(0, file_size - suffix)
                end = file_size - 1
            else:
                start = int(s_str)
                end = int(e_str) if e_str else file_size - 1
        except ValueError:
            raise HTTPException(416, "Invalid Range values")
        if file_size == 0 or start < 0 or start >= file_size or end < start:
            raise HTTPException(416, "Requested range not satisfiable", headers={"Content-Range": f"bytes */{file_size}"})
        end = min(end, file_size - 1)
        length = end - start + 1
        headers = {
            **base_headers,
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(length),
        }
        return StreamingResponse(
            _stream_file_range(lp(target), start, end),
            status_code=206,
            media_type="application/octet-stream",
            headers=headers,
        )

    return FileResponse(lp(target), media_type="application/octet-stream", headers=base_headers)


@app.post("/files/manifest")
async def files_manifest(request: Request, payload: dict = Body(default={})):
    """Admin-only: Return recursive file list for selected folders/files for zero-zip torrent-style folder download."""
    require_admin(request)
    global _inventory_until
    if payload.get("refresh"):
        _inventory_until = 0.0
    all_files = await dashboard_inventory()

    req_folders = [
        str(f).strip("/\\") for f in (payload.get("folders") or []) if isinstance(f, str)
    ]
    req_files = set(
        str(f).strip("/\\") for f in (payload.get("files") or []) if isinstance(f, str)
    )
    include_all = bool(payload.get("all"))

    selected = []
    seen = set()
    for f in all_files:
        p = f["path"]
        match = include_all or (p in req_files)
        if not match:
            for fld in req_folders:
                if fld == "" or p.startswith(fld + "/"):
                    match = True
                    break
        if match and p not in seen:
            seen.add(p)
            selected.append({"path": p, "name": f["name"], "size": f["size"]})

    selected.sort(key=lambda x: x["path"])
    total_size = sum(x["size"] for x in selected)
    return {"files": selected, "total_files": len(selected), "total_size": total_size}


@app.get("/files/browse")
async def browse_files(
    request: Request,
    path: str = Query("", max_length=500),
    search: str = Query("", max_length=250),
    refresh: bool = Query(False),
):
    """Admin-only: Browse folders & files inside uploads/ with folder totals & manual paste refresh."""
    require_admin(request)
    global _inventory_until
    if refresh:
        _inventory_until = 0.0
    all_files = await dashboard_inventory()

    clean_path = "/".join(p for p in re.split(r"[\\/]+", path or "") if p and p not in (".", ".."))
    term = search.strip().casefold()

    if term:
        matched_files = [f for f in all_files if term in f["path"].casefold()]
        return {
            "path": clean_path,
            "search": search.strip(),
            "folders": [],
            "files": matched_files[:500],
            "total_files": len(matched_files),
            "total_size": sum(f["size"] for f in matched_files),
        }

    prefix = (clean_path + "/") if clean_path else ""
    folder_map: dict[str, dict] = {}
    direct_files: list[dict] = []

    # Include empty subdirectories pasted manually into uploads/
    target_dir = UPLOAD_DIR.joinpath(*clean_path.split("/")) if clean_path else UPLOAD_DIR
    if _inside_uploads(target_dir) and os.path.isdir(lp(target_dir)):
        try:
            for entry in os.scandir(lp(target_dir)):
                if entry.is_dir(follow_symlinks=False) and not _SKIP_JUNK_RE.match(entry.name):
                    sub_path = prefix + entry.name
                    try:
                        mtime_iso = datetime.fromtimestamp(entry.stat().st_mtime).isoformat()
                    except OSError:
                        mtime_iso = ""
                    folder_map[sub_path] = {
                        "name": entry.name,
                        "path": sub_path,
                        "file_count": 0,
                        "size": 0,
                        "modified": mtime_iso,
                    }
        except OSError:
            pass

    for f in all_files:
        p = f["path"]
        if prefix and not p.startswith(prefix):
            continue
        rest = p[len(prefix):]
        if "/" in rest:
            sub = rest.split("/", 1)[0]
            sub_path = prefix + sub
            entry = folder_map.get(sub_path)
            if entry is None:
                entry = {
                    "name": sub,
                    "path": sub_path,
                    "file_count": 0,
                    "size": 0,
                    "modified": f["modified"],
                }
                folder_map[sub_path] = entry
            entry["file_count"] += 1
            entry["size"] += f["size"]
            if f["modified"] > entry["modified"]:
                entry["modified"] = f["modified"]
        else:
            direct_files.append(f)

    folders = sorted(folder_map.values(), key=lambda x: x["name"].casefold())
    direct_files.sort(key=lambda x: x["name"].casefold())
    total_size = sum(fld["size"] for fld in folders) + sum(f["size"] for f in direct_files)
    total_count = sum(fld["file_count"] for fld in folders) + len(direct_files)

    return {
        "path": clean_path,
        "search": "",
        "folders": folders,
        "files": direct_files,
        "total_files": total_count,
        "total_size": total_size,
    }


_inventory_lock = asyncio.Lock()
_inventory: list[dict] = []
_inventory_until = 0.0
_devices: dict[uuid.UUID, dict] = {}
DEVICE_TTL = 120

_subscribers: set[asyncio.Queue] = set()
_last_push_at = 0.0
_trailing_handle: asyncio.TimerHandle | None = None


def _broadcast_now() -> None:
    global _last_push_at, _trailing_handle
    _trailing_handle = None
    _last_push_at = time.monotonic()
    for q in list(_subscribers):
        while not q.empty():
            try:
                q.get_nowait()
            except asyncio.QueueEmpty:
                break
        try:
            q.put_nowait(True)
        except asyncio.QueueFull:
            pass


def notify_dashboard(invalidate: bool = False, throttle_s: float = 0.0) -> None:
    global _inventory_until, _trailing_handle
    if invalidate:
        _inventory_until = 0.0
    if not _subscribers:
        return
    now = time.monotonic()
    elapsed = now - _last_push_at
    if throttle_s <= 0 or elapsed >= throttle_s:
        if _trailing_handle is not None:
            _trailing_handle.cancel()
            _trailing_handle = None
        _broadcast_now()
    elif _trailing_handle is None:
        loop = asyncio.get_running_loop()
        _trailing_handle = loop.call_later(max(0.05, throttle_s - elapsed), _broadcast_now)


def scan_temp_bytes() -> int:
    total = 0
    try:
        for entry in os.scandir(TEMP_DIR):
            if entry.is_file() and entry.name.endswith(".part"):
                try:
                    total += entry.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


async def dashboard_inventory() -> list[dict]:
    global _inventory, _inventory_until
    async with _inventory_lock:
        if time.monotonic() >= _inventory_until:
            _inventory = await run_in_threadpool(scan_uploads)
            _inventory_until = time.monotonic() + 3.0
        return _inventory


async def build_dashboard_payload(request: Request, sender_id: str) -> dict:
    admin_sess = get_admin_session(request)
    invite_ok = is_invite_authorized(request)
    disk = shutil.disk_usage(UPLOAD_DIR)

    if admin_sess:
        files = await dashboard_inventory()
        temp_bytes = await run_in_threadpool(scan_temp_bytes)
        expire_devices(time.time())
        active = sorted((s for s in sessions.values() if s["status"] == "active"),
                        key=lambda s: s["updated_at"], reverse=True)
        transfers = []
        paused_count = 0
        for s in active[:50]:
            received = min(s["total_size"], s.get("chunks_done", 0) * s["chunk_size"]) if s["total_chunks"] else 0
            if s.get("chunks_done", 0) == s["total_chunks"]:
                received = s["total_size"]
            is_paused = bool(s.get("paused", False))
            if is_paused:
                paused_count += 1
            transfers.append({
                "upload_id": s["upload_id"],
                "path":      s["rel_path"],
                "name":      s["filename"],
                "size":      s["total_size"],
                "received":  received,
                "paused":    is_paused,
                "updated":   s["updated_at"],
                "started":   s["started_at"],
            })
        uploads_bytes = sum(f["size"] for f in files)
        folders = {f["path"].rsplit("/", 1)[0] for f in files if "/" in f["path"]}
        return {
            "locked":            False,
            "invite_only":       bool(_sec_cfg["invite_only"]),
            "invite_authorized": True,
            "completed_count":   len(files),
            "active_count":      len(active),
            "paused_count":      paused_count,
            "uploads_bytes":     uploads_bytes,
            "temp_bytes":        temp_bytes,
            "folder_count":      len(folders),
            "device_count":      len(_devices),
            "active":            transfers,
            "recent":            files[:6],
            "storage":           disk._asdict(),
            "server_time":       time.time(),
        }

    own_active = sorted(
        (s for s in sessions.values() if s["status"] == "active" and sender_id and s.get("sender_id") == sender_id),
        key=lambda s: s["updated_at"],
        reverse=True,
    ) if invite_ok else []
    transfers = []
    paused_count = 0
    for s in own_active[:50]:
        received = min(s["total_size"], s.get("chunks_done", 0) * s["chunk_size"]) if s["total_chunks"] else 0
        if s.get("chunks_done", 0) == s["total_chunks"]:
            received = s["total_size"]
        is_paused = bool(s.get("paused", False))
        if is_paused:
            paused_count += 1
        transfers.append({
            "upload_id": s["upload_id"],
            "path":      s["rel_path"],
            "name":      s["filename"],
            "size":      s["total_size"],
            "received":  received,
            "paused":    is_paused,
            "updated":   s["updated_at"],
            "started":   s["started_at"],
        })
    own_done = _sender_completed.get(sender_id, []) if (sender_id and invite_ok) else []
    own_bytes = sum(f["size"] for f in own_done)
    return {
        "locked":            True,
        "invite_only":       bool(_sec_cfg["invite_only"]),
        "invite_authorized": invite_ok,
        "completed_count":   len(own_done),
        "active_count":      len(own_active),
        "paused_count":      paused_count,
        "uploads_bytes":     own_bytes,
        "temp_bytes":        0,
        "folder_count":      0,
        "device_count":      1 if invite_ok else 0,
        "active":            transfers,
        "recent":            [
            {"name": f["name"], "path": f["name"], "size": f["size"], "modified": f["modified"]}
            for f in own_done[:5]
        ],
        "storage": {
            "ready": disk.free > DISK_RESERVE,
            "total": 0,
            "used":  0,
            "free":  0,
        },
        "server_time": time.time(),
    }


@app.get("/dashboard")
async def dashboard(request: Request, response: Response):
    sender_id, is_new = get_or_create_sender_id(request)
    if is_new:
        attach_sender_cookie(response, request, sender_id)
    return await build_dashboard_payload(request, sender_id)


@app.get("/dashboard/events")
async def dashboard_events(request: Request):
    if len(_subscribers) >= 128:
        raise HTTPException(429, "Too many live streams")
    sender_id, _ = get_or_create_sender_id(request)
    q: asyncio.Queue = asyncio.Queue(maxsize=1)
    _subscribers.add(q)

    async def event_generator():
        try:
            initial = await build_dashboard_payload(request, sender_id)
            yield f"data: {json.dumps(initial)}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    await asyncio.wait_for(q.get(), timeout=15.0)
                    payload = await build_dashboard_payload(request, sender_id)
                    yield f"data: {json.dumps(payload)}\n\n"
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            _subscribers.discard(q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/dashboard/history")
async def upload_history(
    request: Request,
    search: str = Query("", max_length=250),
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    refresh: bool = Query(False),
):
    require_admin(request)
    global _inventory_until
    if refresh:
        _inventory_until = 0.0
    files = await dashboard_inventory()
    term = search.strip().casefold()
    if term:
        files = [file for file in files if term in file["path"].casefold()]
    return {"files": files[offset:offset + limit], "total": len(files)}


def expire_devices(now: float) -> None:
    for device_id, device in list(_devices.items()):
        if now - device["seen"] >= DEVICE_TTL:
            del _devices[device_id]


@app.post("/dashboard/devices/{device_id}")
async def register_device(request: Request, device_id: uuid.UUID,
                          label: str = Form(..., min_length=1, max_length=64)):
    if not is_invite_authorized(request):
        return {"registered": False}
    now = time.time()
    expire_devices(now)
    is_new = device_id not in _devices
    if is_new and len(_devices) >= 512:
        raise HTTPException(429, "Device list is full")
    clean_label = re.sub(r"[\x00-\x1f\x7f<>]", "", label).strip()[:64] or "Browser"
    _devices[device_id] = {"id": str(device_id), "label": clean_label, "seen": now}
    if is_new:
        notify_dashboard()
    return {"registered": True}


@app.get("/dashboard/devices")
async def connected_devices(request: Request):
    require_admin(request)
    expire_devices(time.time())
    return sorted(_devices.values(), key=lambda device: device["seen"], reverse=True)


@app.get("/health")
async def health(request: Request):
    if is_admin(request):
        active = sum(1 for s in sessions.values() if s["status"] == "active")
        return {
            "status": "ok",
            "version": app.version,
            "active_uploads": active,
            "free_bytes": shutil.disk_usage(TEMP_DIR).free,
            "time": datetime.now(timezone.utc).isoformat(),
        }
    return {"status": "ok"}


# ─── Entry point ───────────────────────────────────────────────────────────────
if __name__ == "__main__":
    print("=" * 60)
    print("  SanServer Upload Server  v3.2 Turbo  (NTFS Sparse + Direct I/O)")
    print(f"  http://localhost:{PORT}")
    print(f"  Saving to: {UPLOAD_DIR}")
    print(f"  Free disk: {fmt_size(shutil.disk_usage(TEMP_DIR).free)}")
    print("  Ctrl+C to stop")
    print("=" * 60)
    uvicorn.run(
        app,
        host=HOST,
        port=PORT,
        reload=False,
        workers=1,
        http="httptools",
        timeout_keep_alive=120,
        backlog=2048,
        log_level="warning",
    )
