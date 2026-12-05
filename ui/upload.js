/* ════════════════════════════════════════════════════════════════════
   SanServer Upload Client v3 — files AND whole folders
   • Folder upload: "Select Folder" (webkitdirectory) or drag & drop
     (webkitGetAsEntry + recursive readEntries — same approach as Google Drive)
   • Folder structure is recreated on the server
   • Chunked + parallel + resumable: the server remembers every chunk it has
   • Auto-resume: select the same folder again → finished files are skipped,
     half-done files continue where they stopped (even after refresh/restart)
   • Survives network drops: retries automatically until the link is back
   • Pause / Resume / Cancel, per-file retry, screen kept awake (Wake Lock)
═══════════════════════════════════════════════════════════════════ */

const MiB = 1024 * 1024;
const PROFILES = {
  turbo:  { baseConn: 8,  minConn: 3, maxConn: 10, maxInits: 6, chunkDefault: 4 * MiB, chunkMin: 2 * MiB, chunkMax: 64 * MiB, targetS: 8,  directMax: 16 * MiB },
  max:    { baseConn: 12, minConn: 4, maxConn: 12, maxInits: 8, chunkDefault: 8 * MiB, chunkMin: 4 * MiB, chunkMax: 64 * MiB, targetS: 10, directMax: 24 * MiB },
  stable: { baseConn: 3,  minConn: 2, maxConn: 4,  maxInits: 2, chunkDefault: 2 * MiB, chunkMin: 1 * MiB, chunkMax: 16 * MiB, targetS: 6,  directMax: 4 * MiB },
};
const CFG = {
  MAX_HARD_FAILS: 5,          // non-network errors per request before a file fails
  XHR_TIMEOUT:    180000,     // ms per request (hard limit)
  STALL_MS:       20000,      // no upload progress for 20s = dead socket → fast retry
  LOG_LIMIT:      400,
};
const SKIP_RE   = /^(\.DS_Store|Thumbs\.db|desktop\.ini|\._.+)$/i;   // OS junk files
const ACTIVE    = new Set(['queued', 'init', 'uploading', 'finalizing']);
const RETRY_HTTP = new Set([408, 425, 429, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

// ─── DOM refs ───────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const dropZone = $('dropZone'), dropTitle = $('dropTitle');
const fileInput = $('fileInput'), folderInput = $('folderInput');
const btnPickFiles = $('btnPickFiles'), btnPickFolder = $('btnPickFolder');
const queueEl = $('queue'), queueList = $('queueList'), queueTitle = $('queueTitle'),
      queueMeta = $('queueMeta'), queueIcon = $('queueIcon'), queueCounts = $('queueCounts');
const fileClear = $('fileClear'), netWarn = $('netWarn');
const stats = $('stats'), statSpeed = $('statSpeed'), statETA = $('statETA'),
      statFiles = $('statFiles'), statBytes = $('statBytes'), statBytesLbl = $('statBytesLbl');
const progressWrap = $('progressWrap'), progressLabel = $('progressLabel'),
      progressPct = $('progressPct'), bar = $('bar');
const logWrap = $('logWrap'), logBox = $('logBox');
const uploadControls = $('uploadControls'), speedProfileEl = $('speedProfile');
const btnUpload = $('btnUpload'), uploadLabel = $('uploadLabel'), uploadIconUse = $('uploadIconUse'),
      btnPause = $('btnPause'), btnCancel = $('btnCancel'),
      pauseIconUse = $('pauseIconUse'), pauseLabel = $('pauseLabel'),
      cancelLabel = $('cancelLabel'), uploadMore = $('uploadMore');
const statusDot = $('statusDot'), refreshBanner = $('refreshBanner');
const successScreen = $('successScreen'), successMeta = $('successMeta'), mainBody = $('mainBody');
const toast = $('toast');

// ─── State ──────────────────────────────────────────────────────────
let currentProfileKey = 'turbo';
function activeProfile() {
  return PROFILES[currentProfileKey] || PROFILES.turbo;
}

let S = freshState();
function freshState() {
  const prof = activeProfile();
  return {
    items: [], emptyDirs: new Set(),
    running: false, paused: false, cancelled: false,
    startTime: 0, netBytes: 0, samples: [],
    xhrs: new Set(), workers: 0, targetConn: prof.baseConn,
    congestionFactor: 1.0, cleanStreak: 0,
    connIssue: false, netDownAt: 0,
    wakeLock: null, nextId: 1, listDirty: true, rootKey: null,
  };
}

function yieldToMain() {
  if ('scheduler' in window && typeof window.scheduler?.yield === 'function') {
    return window.scheduler.yield();
  }
  return new Promise(resolve => setTimeout(resolve, 0));
}

if (speedProfileEl) {
  try {
    const savedProf = localStorage.getItem('sanstream-speed-profile');
    if (savedProf && PROFILES[savedProf]) {
      currentProfileKey = savedProf;
      speedProfileEl.value = savedProf;
      S.targetConn = activeProfile().baseConn;
    }
  } catch { /* storage blocked */ }
  speedProfileEl.addEventListener('change', () => {
    const val = speedProfileEl.value;
    if (!PROFILES[val]) return;
    currentProfileKey = val;
    try { localStorage.setItem('sanstream-speed-profile', val); } catch { /* ignore */ }
    const prof = activeProfile();
    S.targetConn = prof.baseConn;
    S.congestionFactor = 1.0;
    if (S.running && !S.paused) {
      ensureWorkers();
      workSignal.fire();
    }
    showToast(`Speed profile: ${speedProfileEl.options[speedProfileEl.selectedIndex].text} (${prof.baseConn} streams)`, 'info');
  });
}

// Wake-up signals (event driven, so background-tab timer throttling can't stall us)
function makeSignal() {
  let waiters = [];
  return {
    wait(ms) {
      return new Promise(res => {
        let t;
        const done = () => { clearTimeout(t); waiters = waiters.filter(w => w !== done); res(); };
        t = setTimeout(done, ms);
        waiters.push(done);
      });
    },
    fire() { const w = waiters; waiters = []; w.forEach(f => f()); },
  };
}
const workSignal = makeSignal();   // "there may be new work"
const netSignal  = makeSignal();   // "the network came back"

// ─── Init: feature detection ────────────────────────────────────────
const folderSupported = 'webkitdirectory' in document.createElement('input')
                        && !/iPhone|iPad|iPod/i.test(navigator.userAgent);
if (!folderSupported) btnPickFolder.style.display = 'none';

// ─── Refresh / close protection ─────────────────────────────────────
window.addEventListener('beforeunload', e => {
  if (S.running) {
    e.preventDefault();
    e.returnValue = 'Your upload is still in progress. Are you sure you want to leave?';
    return e.returnValue;
  }
});

// ─── Pickers ────────────────────────────────────────────────────────
btnPickFolder.addEventListener('click', e => { e.stopPropagation(); folderInput.click(); });
btnPickFiles.addEventListener('click',  e => { e.stopPropagation(); fileInput.click(); });
dropZone.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', () => {
  addEntries([...fileInput.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name })));
  fileInput.value = '';
});
folderInput.addEventListener('change', () => {
  const files = [...folderInput.files].map(f => ({ file: f, path: f.webkitRelativePath || f.name }));
  if (!files.length) showToast('That folder is empty', 'info');
  addEntries(files);
  folderInput.value = '';
});

// ─── Drag & drop (whole window accepts drops, like Google Drive) ────
let dragDepth = 0;
window.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
window.addEventListener('dragleave', e => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover',  e => e.preventDefault());
window.addEventListener('drop', async e => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const dt = e.dataTransfer;
  if (!dt) return;

  // webkitGetAsEntry() MUST be called synchronously inside the drop event
  const entries = [];
  if (dt.items && dt.items.length && typeof dt.items[0].webkitGetAsEntry === 'function') {
    for (const item of dt.items) {
      if (item.kind !== 'file') continue;
      const en = item.webkitGetAsEntry();
      if (en) entries.push(en);
    }
  }
  if (!entries.length) {                       // old browsers: plain file list
    addEntries([...dt.files].map(f => ({ file: f, path: f.name })));
    return;
  }

  setScanning(true);
  try {
    const { files, dirs, errors } = await walkEntries(entries);
    if (errors) log(`⚠ ${errors} item(s) could not be read and were left out`, 'warn');
    if (!files.length && !dirs.length) showToast('Nothing to upload in that drop', 'info');
    addEntries(files, dirs);
  } catch (err) {
    log(`❌ Could not read dropped items: ${err.message}`, 'err');
  } finally {
    setScanning(false);
  }
});

/** Recursively walk dropped files/folders. Chromium returns max 100 entries
 *  per readEntries() call, so we keep calling until it returns [] */
async function walkEntries(roots) {
  const files = [], dirs = [];
  let errors = 0;
  const stack = [...roots];
  while (stack.length) {
    const en = stack.pop();
    const path = en.fullPath.replace(/^\/+/, '');
    if (en.isFile) {
      try {
        const f = await new Promise((res, rej) => en.file(res, rej));
        files.push({ file: f, path: path || f.name });
      } catch { errors++; }
      if (files.length % 150 === 0) {
        dropTitle.textContent = `Scanning… ${files.length} files found`;
        await yieldToMain();
      }
    } else if (en.isDirectory) {
      const reader = en.createReader();
      const children = [];
      try {
        for (;;) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          children.push(...batch);
        }
      } catch { errors++; }
      if (!children.length && path) dirs.push(path);
      stack.push(...children);
    }
  }
  return { files, dirs, errors };
}

function setScanning(on) {
  dropZone.classList.toggle('scanning', on);
  dropTitle.textContent = on ? 'Scanning folder…' : dropTitleText();
}
function dropTitleText() {
  if (S.running) return 'Drop more files or folders to add them to the queue';
  return S.items.length ? 'Add more files or folders' : 'Drop files or whole folders here';
}

// ─── Queue management ───────────────────────────────────────────────
function addEntries(list, dirs = []) {
  const known = new Set(S.items.filter(i => i.status !== 'cancelled').map(i => i.path));
  list.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' }));

  const added = [];
  let junk = 0, dupes = 0;
  for (const { file, path } of list) {
    const clean = path.replace(/\\/g, '/').replace(/^\/+/, '');
    const name = clean.split('/').pop();
    if (SKIP_RE.test(name)) { junk++; continue; }
    if (known.has(clean)) { dupes++; continue; }
    known.add(clean);
    const it = newItem(file, clean);
    S.items.push(it);
    added.push(it);
  }
  dirs.forEach(d => S.emptyDirs.add(d.replace(/\\/g, '/')));
  if (!added.length && !dirs.length) {
    if (dupes) showToast('Those files are already in the list', 'info');
    return;
  }

  const frag = document.createDocumentFragment();
  added.forEach(it => frag.appendChild(makeRow(it)));
  queueList.appendChild(frag);

  const bytes = added.reduce((a, i) => a + i.size, 0);
  const roots = [...new Set(added.map(i => i.path.includes('/') ? i.path.split('/')[0] : null))].filter(Boolean);
  const what  = roots.length ? `📁 ${roots.join(', ')}` : `${added.length} file(s)`;
  log(`📂 Added ${what} — ${added.length} files, ${fmtBytes(bytes)}` +
      (junk ? ` (ignored ${junk} system file(s))` : '') + (dupes ? ` (${dupes} already listed)` : ''));

  queueEl.classList.add('show');
  logWrap.classList.add('show');
  dropZone.classList.add('compact');
  dropTitle.textContent = dropTitleText();
  S.listDirty = true;
  S.rootKey = null;
  if (S.running) { ensureWorkers(); workSignal.fire(); }
  renderSummary();
  syncButtons();
  emitLocalState();
}

function newItem(file, path) {
  const parts = path.split('/');
  return {
    id: S.nextId++, file, path,
    name: parts.pop(), dir: parts.join('/'),
    size: file.size, status: 'queued', note: '',
    uploadId: null, chunkSize: 0, totalChunks: 0, forceChunked: false,
    pending: [], inflight: new Map(), bytesDone: 0,
    xhrs: new Set(), gen: 0, reinit: 0, waitingNet: false,
    serverPath: '', renamed: false, row: null, ui: null, dirty: true,
  };
}

function makeRow(it) {
  const r = document.createElement('div');
  r.className = 'q-row';
  const ico = document.createElement('div'); ico.className = 'q-ico'; ico.textContent = guessIcon(it.name);
  const main = document.createElement('div'); main.className = 'q-main';
  const nm = document.createElement('div'); nm.className = 'q-name'; nm.title = it.path;
  const d = document.createElement('span'); d.className = 'q-dir';
  nm.append(d, document.createTextNode(it.name));
  const qbar = document.createElement('div'); qbar.className = 'q-bar';
  const fill = document.createElement('i'); qbar.appendChild(fill);
  main.append(nm, qbar);
  const side = document.createElement('div'); side.className = 'q-side';
  const sz = document.createElement('span'); sz.textContent = fmtBytes(it.size);
  const st = document.createElement('span'); st.className = 'q-state';
  side.append(sz, st);
  const act = document.createElement('button'); act.className = 'q-act';
  act.addEventListener('click', () => itemAction(it));
  r.append(ico, main, side, act);
  it.row = r;
  it.ui = { fill, st, act, dirEl: d };
  it.dirty = true;
  paintRow(it);
  return r;
}

function inflightBytes(it) { let s = 0; it.inflight.forEach(v => s += v); return s; }

function paintRow(it) {
  if (!it.ui) return;
  const { fill, st, act } = it.ui;
  const sent = it.bytesDone + inflightBytes(it);
  const pct  = it.size ? Math.min(100, (sent / it.size) * 100) : (it.status === 'done' ? 100 : 0);
  it.row.dataset.s = it.status;
  it.row.classList.toggle('net', it.waitingNet && ACTIVE.has(it.status));

  let text, actTxt = '', actTitle = '';
  switch (it.status) {
    case 'queued':     text = S.paused && S.running ? 'Paused' : 'Queued'; actTxt = '✕'; actTitle = S.running ? 'Cancel this file' : 'Remove'; break;
    case 'init':       text = S.paused ? 'Paused' : 'Preparing…'; actTxt = '✕'; actTitle = 'Cancel this file'; break;
    case 'uploading':  text = it.waitingNet ? 'Reconnecting…' : (S.paused ? `Paused ${pct.toFixed(0)}%` : `${pct.toFixed(1)}%`);
                       actTxt = '✕'; actTitle = 'Cancel this file'; break;
    case 'finalizing': text = 'Saving…'; break;
    case 'done':       text = it.renamed ? '✓ Saved (renamed)' : '✓ Done'; break;
    case 'skipped':    text = '✓ Already on server'; break;
    case 'failed':     text = '✕ Failed';    actTxt = '↻'; actTitle = 'Retry'; break;
    case 'cancelled':  text = 'Cancelled';   actTxt = '↻'; actTitle = 'Retry'; break;
  }
  fill.style.width = (['done', 'skipped'].includes(it.status) ? 100 : pct) + '%';
  st.textContent = text;
  st.title = it.note || (it.serverPath ? `Saved as uploads/${it.serverPath}` : '');
  act.textContent = actTxt;
  act.title = actTitle;
  it.dirty = false;
}

function itemAction(it) {
  if (it.status === 'queued' && !S.running) {          // remove from list
    S.items = S.items.filter(i => i !== it);
    it.row.remove();
    S.listDirty = true;
    renderSummary();
    syncButtons();
    if (!S.items.length) resetAll(true);
    return;
  }
  if (ACTIVE.has(it.status)) {                          // cancel one file
    if (it.status === 'finalizing') return;
    cancelItem(it);
    log(`✕ Cancelled ${it.path}`, 'warn');
    return;
  }
  if (it.status === 'failed' || it.status === 'cancelled') retryItems([it]);
}

function cancelItem(it, skipNet = false) {
  const prevId = it.uploadId;
  it.status = 'cancelled';
  it.gen++;
  it.pending = [];
  it.inflight.clear();
  [...it.xhrs].forEach(x => x.abort());
  if (!skipNet) {
    fetch('/upload/cancel-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_ids: prevId ? [prevId] : [],
        items: [{ filename: it.name, relative_path: it.path, total_size: it.size, last_modified: it.file.lastModified || 0 }],
      }),
    }).catch(() => {});
  }
  it.uploadId = null;
  it.bytesDone = 0;
  it.dirty = true;
  workSignal.fire();
  emitLocalState();
}

function retryItems(list) {
  list.forEach(it => {
    it.status = 'queued'; it.note = ''; it.reinit = 0; it.gen++;
    it.pending = []; it.inflight.clear(); it.bytesDone = 0; it.waitingNet = false;
    it.dirty = true;
  });
  S.listDirty = true;
  if (S.running) { ensureWorkers(); workSignal.fire(); }
  else startUpload();
}

// ─── Start / Controls ───────────────────────────────────────────────
btnUpload.addEventListener('click', () => {
  if (S.running && S.paused) togglePause();
  else startUpload(true);
});
btnPause.addEventListener('click', togglePause);
btnCancel.addEventListener('click', cancelAll);
fileClear.addEventListener('click', () => resetAll(true));
if (uploadMore) uploadMore.addEventListener('click', () => resetAll(true));

async function startUpload(requeueAll = false) {
  if (S.running) return;
  // The main button after a cancel/failure re-queues those files too
  if (requeueAll) S.items.forEach(it => {
    if (it.status === 'failed' || it.status === 'cancelled') {
      it.status = 'queued'; it.note = ''; it.reinit = 0; it.gen++;
      it.pending = []; it.inflight.clear(); it.bytesDone = 0; it.dirty = true;
    }
  });
  const todo = S.items.filter(i => i.status === 'queued');
  if (!todo.length && !S.emptyDirs.size) return;

  btnUpload.disabled = true;
  const need = todo.reduce((a, i) => a + i.size, 0);
  try {
    const pf = await request('POST', '/upload/preflight', form({ total_size: need, file_count: todo.length }), { timeout: 20000 });
    if (pf && !pf.ok) {
      const msg = `The server may not have enough free space.\n\nNeeded: ${fmtBytes(need)}\nFree: ${fmtBytes(pf.free_bytes)}\n\n` +
                  `(Files already on the server are skipped and need no space.)\nStart anyway?`;
      if (!confirm(msg)) { syncButtons(); return; }
    }
  } catch (err) {
    if (err && err.status === 403) {
      showToast('🔒 ' + err.message, 'error');
      log(`🔒 ${err.message}`, 'err');
    } else {
      showToast('❌ Could not connect to the server', 'error');
      log(`❌ Server unreachable: ${err.message}`, 'err');
    }
    syncButtons();
    return;
  }

  const prof = activeProfile();
  Object.assign(S, { running: true, paused: false, cancelled: false,
                     startTime: Date.now(), netBytes: 0, samples: [],
                     targetConn: prof.baseConn, congestionFactor: 1.0, cleanStreak: 0 });
  setRunningUI(true);
  log(`🚀 Uploading ${todo.length} file(s) — ${fmtBytes(need)} · ${S.targetConn} parallel streams (${currentProfileKey})`);
  acquireWakeLock();

  if (S.emptyDirs.size) {
    const dirs = [...S.emptyDirs];
    S.emptyDirs.clear();
    await Promise.all(dirs.map(d =>
      request('POST', '/upload/mkdir', form({ relative_path: d }))
        .catch(e => log(`⚠ Could not create empty folder ${d}: ${e.message}`, 'warn'))
    ));
    log(`📁 Created ${dirs.length} empty folder(s)`);
  }
  ensureWorkers();
}

// ─── Adaptive Multi-Stream Worker Pool ──────────────────────────────
function ensureWorkers() {
  const goal = Math.max(1, S.targetConn || activeProfile().baseConn);
  while (S.workers < goal) {
    S.workers++;
    worker().catch(e => console.error(e)).finally(() => {
      S.workers--;
      if (S.workers === 0) onWorkersDone();
    });
  }
}

async function worker() {
  while (S.running && !S.cancelled) {
    if (S.workers > Math.max(1, S.targetConn)) return; // graceful step-down if profile lowered
    if (S.paused) { await workSignal.wait(1000); continue; }
    const t = pickTask();
    if (!t) {
      if (!S.items.some(i => ACTIVE.has(i.status))) return;
      await workSignal.wait(600);
      continue;
    }
    if (t.type === 'direct') await directItem(t.it);
    else if (t.type === 'init') await initItem(t.it);
    else await sendChunk(t.it, t.idx, t.gen);
    workSignal.fire();
  }
}

/** Finish files in order, dispatch small/medium files via 1-RTT /upload/direct,
 *  and speculatively pre-initialize upcoming large files so workers never idle. */
function pickTask() {
  const prof = activeProfile();
  let inits = 0;
  for (const it of S.items) {
    if (it.status === 'uploading' && it.pending.length) {
      return { type: 'chunk', it, idx: it.pending.shift(), gen: it.gen };
    }
    if (it.status === 'init') inits++;
  }
  if (inits >= prof.maxInits) return null;
  const directLimit = Math.min(prof.directMax, chooseChunkSize());
  for (const it of S.items) {
    if (it.status === 'queued') {
      if (!it.forceChunked && it.size <= directLimit) {
        it.status = 'uploading';
        it.dirty = true;
        return { type: 'direct', it };
      }
      it.status = 'init';
      it.dirty = true;
      return { type: 'init', it };
    }
  }
  return null;
}

function onWorkersDone() {
  if (S.cancelled || !S.running) return;
  if (S.items.some(i => ACTIVE.has(i.status))) { ensureWorkers(); return; }
  finishBatch();
}

// ─── Single-Shot 1-RTT Direct Upload (Photos & Small/Medium Files) ──
async function directItem(it) {
  const gen = ++it.gen;
  it.note = '';
  let last = 0;
  it.inflight.set(0, 0);
  const hdrs = {
    'X-File-Name': encodeURIComponent(it.name),
    'X-Relative-Path': encodeURIComponent(it.path),
    'X-Total-Size': String(it.size),
    'X-Last-Modified': String(it.file.lastModified || 0),
  };
  try {
    const r = await withRetry(it, () => {
      if (last > 0) S.netBytes = Math.max(0, S.netBytes - last);
      last = 0;
      it.inflight.set(0, 0);
      return request('POST', '/upload/direct', it.file, {
        item: it,
        headers: hdrs,
        onProgress: loaded => {
          S.netBytes += loaded - last;
          last = loaded;
          if (it.inflight.has(0)) it.inflight.set(0, loaded);
        },
      }).catch(err => {
        if (last > 0) { S.netBytes = Math.max(0, S.netBytes - last); last = 0; }
        if (it.inflight.has(0)) it.inflight.set(0, 0);
        // For multi-MB files on unstable links, fall back to resumable chunks
        if (err.retryable && it.size >= 4 * MiB) {
          err.switchChunked = true;
          err.retryable = false;
        }
        throw err;
      });
    }, gen);
    it.inflight.delete(0);
    if (it.gen !== gen) return;
    it.bytesDone = it.size;
    it.serverPath = r.path;
    it.renamed = !!r.renamed;
    it.status = r.skipped ? 'skipped' : 'done';
    it.dirty = true;
    if (r.skipped) {
      log(`↷ Already on server: ${it.path}`, 'ok');
    } else {
      log(`⚡ ${r.path}${r.renamed ? ' (saved with unique name)' : ''}`, 'ok');
    }
  } catch (e) {
    it.inflight.delete(0);
    if (it.gen !== gen || e.cancelled) return;
    if (e.switchChunked || e.status === 413) {
      it.forceChunked = true;
      it.status = 'queued';
      it.bytesDone = 0;
      it.dirty = true;
      workSignal.fire();
      return;
    }
    failItem(it, e);
  }
}

// ─── Per-file steps ─────────────────────────────────────────────────
async function initItem(it) {
  const gen = ++it.gen;
  it.note = '';
  const fd = form({
    filename:      it.name,
    total_size:    it.size,
    mime_type:     it.file.type || 'application/octet-stream',
    relative_path: it.path,
    last_modified: it.file.lastModified || 0,
    chunk_size:    chooseChunkSize(),
  });
  let r;
  try {
    r = await withRetry(it, () => request('POST', '/upload/init', fd, { item: it }), gen);
  } catch (e) {
    if (it.gen === gen) failItem(it, e);
    return;
  }
  if (it.gen !== gen || it.status !== 'init') return;

  if (r.status === 'exists') {
    it.status = 'skipped';
    it.bytesDone = it.size;
    it.serverPath = r.path;
    it.dirty = true;
    log(`↷ Already on server: ${it.path}`, 'ok');
    return;
  }
  it.uploadId    = r.upload_id;
  it.chunkSize   = r.chunk_size;
  it.totalChunks = r.total_chunks;
  const have = new Set(r.received_chunks);
  it.pending = [];
  for (let i = 0; i < it.totalChunks; i++) if (!have.has(i)) it.pending.push(i);
  it.inflight.clear();
  it.bytesDone = r.bytes_received || 0;
  it.status = 'uploading';
  it.dirty = true;
  if (r.status === 'resumed' && have.size) {
    log(`↩ Resuming ${it.path} — ${fmtBytes(it.bytesDone)} already on server`, 'ok');
  }
  if (!it.pending.length) await finalizeItem(it);
}

async function sendChunk(it, idx, gen) {
  const start = idx * it.chunkSize;
  const blob  = it.file.slice(start, Math.min(start + it.chunkSize, it.size));
  const uid   = it.uploadId;
  let last = 0;
  it.inflight.set(idx, 0);
  // Piggyback auto-finalization when sending the final remaining chunk of the file!
  const tryAutoFinalize = !it.pending.length && it.inflight.size === 1;
  const chunkUrl = `/upload/chunk/${uid}/${idx}` + (tryAutoFinalize ? '?finalize=1' : '');
  let chunkResp = null;
  try {
    chunkResp = await withRetry(it, () => {
      if (last > 0) S.netBytes = Math.max(0, S.netBytes - last);
      last = 0;
      it.inflight.set(idx, 0);
      return request('POST', chunkUrl, blob, {
        item: it,
        onProgress: loaded => {
          S.netBytes += loaded - last;
          last = loaded;
          if (it.inflight.has(idx)) it.inflight.set(idx, loaded);
        },
      }).catch(err => {
        if (last > 0) { S.netBytes = Math.max(0, S.netBytes - last); last = 0; }
        if (it.inflight.has(idx)) it.inflight.set(idx, 0);
        throw err;
      });
    }, gen);
  } catch (e) {
    it.inflight.delete(idx);
    if (it.gen !== gen || e.cancelled) return;
    if (e.status === 404) return reinitItem(it, 'server session expired');
    return failItem(it, e);
  }
  it.inflight.delete(idx);
  if (it.gen !== gen) return;
  it.bytesDone += blob.size;
  it.dirty = true;

  if (chunkResp && chunkResp.complete && chunkResp.result) {
    const r = chunkResp.result;
    it.status = 'done';
    it.bytesDone = it.size;
    it.serverPath = r.path;
    it.renamed = !!r.renamed;
    it.dirty = true;
    log(`✅ ${r.path}${r.renamed ? ' (saved with unique name)' : ''}`, 'ok');
    return;
  }
  if (it.status === 'uploading' && !it.pending.length && !it.inflight.size) await finalizeItem(it);
}

async function finalizeItem(it) {
  const gen = it.gen;
  it.status = 'finalizing';
  it.dirty = true;
  try {
    const r = await withRetry(it, () => request('POST', `/upload/complete/${it.uploadId}`, null, { item: it }), gen);
    if (it.gen !== gen) return;
    it.status = 'done';
    it.bytesDone = it.size;
    it.serverPath = r.path;
    it.renamed = !!r.renamed;
    it.dirty = true;
    log(`✅ ${r.path}${r.renamed ? '  (a different file with that name existed — saved with a new name)' : ''}`, 'ok');
  } catch (e) {
    if (it.gen !== gen || e.cancelled) return;
    if (e.status === 409 && e.data && Array.isArray(e.data.missing)) {
      it.pending = e.data.missing.slice();
      it.bytesDone = Math.max(0, it.size - it.pending.reduce((a, i) =>
        a + Math.min(it.chunkSize, it.size - i * it.chunkSize), 0));
      it.status = 'uploading';
      it.dirty = true;
      log(`⚠ ${it.path}: server is missing ${it.pending.length} chunk(s) — re-sending`, 'warn');
      return;
    }
    if (e.status === 404) return reinitItem(it, 'server session expired');
    failItem(it, e);
  }
}

function reinitItem(it, why) {
  if (++it.reinit > 3) return failItem(it, new Error(why));
  log(`↻ ${it.path}: ${why} — reconnecting the file`, 'warn');
  it.gen++;
  [...it.xhrs].forEach(x => x.abort());
  it.uploadId = null;
  it.pending = [];
  it.inflight.clear();
  it.bytesDone = 0;
  it.status = 'queued';
  it.dirty = true;
  workSignal.fire();
}

function failItem(it, e) {
  if ((e && e.cancelled) || it.status === 'cancelled' || S.cancelled) return;
  it.status = 'failed';
  it.note = e && e.message ? e.message : 'Unknown error';
  it.gen++;
  it.pending = [];
  it.inflight.clear();
  [...it.xhrs].forEach(x => x.abort());
  it.dirty = true;
  log(`❌ ${it.path}: ${it.note}`, 'err');
  if (e && e.status === 507) showToast('❌ Server disk is full', 'error');
}

// ─── Network layer ──────────────────────────────────────────────────
function form(obj) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) fd.append(k, String(v));
  return fd;
}

function mkErr(message, props) { return Object.assign(new Error(message), props); }

function request(method, url, body, { item, onProgress, timeout, headers } = {}) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url, true);
    x.timeout = timeout || CFG.XHR_TIMEOUT;
    if (body instanceof Blob) x.setRequestHeader('Content-Type', 'application/octet-stream');
    if (headers) {
      for (const [hk, hv] of Object.entries(headers)) x.setRequestHeader(hk, hv);
    }
    let lastActivity = Date.now(), watchdog = null;
    if (body instanceof Blob) {
      x.upload.onprogress = ev => { lastActivity = Date.now(); if (onProgress) onProgress(ev.loaded); };
      x.upload.onload = () => { lastActivity = Date.now(); };
      watchdog = setInterval(() => {
        if (Date.now() - lastActivity > CFG.STALL_MS) { x._stalled = true; x.abort(); }
      }, 3000);
    }
    S.xhrs.add(x);
    if (item) item.xhrs.add(x);
    const end = () => { clearInterval(watchdog); S.xhrs.delete(x); if (item) item.xhrs.delete(x); };
    x.onload = () => {
      end();
      let data = null;
      try { data = x.responseText ? JSON.parse(x.responseText) : null; } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) return resolve(data);
      const msg = data && typeof data.detail === 'string' ? data.detail : `HTTP ${x.status}`;
      reject(mkErr(msg, { status: x.status, data,
                          retryable: RETRY_HTTP.has(x.status),
                          fatal: x.status === 413 || x.status === 507 }));
    };
    x.onerror   = () => { end(); reject(mkErr('Network error', { status: 0, retryable: true })); };
    x.ontimeout = () => { end(); reject(mkErr('Request timed out', { status: 0, retryable: true, timeout: true })); };
    x.onabort   = () => {
      end();
      reject(x._stalled ? mkErr('Connection stalled', { status: 0, retryable: true, timeout: true })
                        : mkErr('Aborted', { aborted: true }));
    };
    x.send(body ?? null);
  });
}

async function pingServer() {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch('/health', { cache: 'no-store', signal: ac.signal });
    return r.ok;
  } catch { return false; }
  finally { clearTimeout(t); }
}

/** Run fn until it succeeds.
 *  • Network / gateway errors: retry forever with backoff (link drops, PC asleep)
 *  • Other errors: retry a few times, then give up on this file
 *  • Pause: in-flight requests are aborted and resumed later */
async function withRetry(it, fn, gen) {
  let hard = 0, soft = 0;
  const dead = () => S.cancelled || it.status === 'cancelled' || it.status === 'failed'
                     || (gen !== undefined && it.gen !== gen);
  for (;;) {
    while (S.paused && !dead()) await workSignal.wait(1000);
    if (dead()) throw mkErr('cancelled', { cancelled: true });
    const startedAt = Date.now();
    try {
      const r = await fn();
      if (it.waitingNet) { it.waitingNet = false; it.dirty = true; }
      netOK(startedAt);
      return r;
    } catch (e) {
      if (dead()) throw mkErr('cancelled', { cancelled: true });
      if (e.aborted) continue;                       // paused → wait at top of loop
      if (e.status === 404 || e.status === 409 || e.fatal) throw e;

      let retryable = e.retryable;
      // "Network error" while the server answers fine = this file can't be read
      // (e.g. USB drive unplugged) → count it as a real failure, not a network blip
      if (e.status === 0 && !e.timeout && navigator.onLine !== false && await pingServer()) retryable = false;

      if (retryable) {
        soft++;
        it.waitingNet = true; it.dirty = true;
        netDown(e.message);
        await netSignal.wait(Math.min(30000, 1000 * 2 ** Math.min(soft, 5)) + Math.random() * 1000);
        continue;
      }
      if (++hard > CFG.MAX_HARD_FAILS) throw e;
      log(`⚠ ${it.name}: ${e.message} — retry ${hard}/${CFG.MAX_HARD_FAILS}`, 'warn');
      await sleep(1500 * hard);
    }
  }
}

function netDown(reason) {
  if (!S.running) return;
  S.netDownAt = Date.now();
  S.cleanStreak = 0;
  const prof = activeProfile();
  if (currentProfileKey === 'turbo') {
    S.targetConn = Math.max(prof.minConn, S.targetConn - 2);
    S.congestionFactor = Math.max(0.25, S.congestionFactor * 0.5);
  }
  if (S.connIssue) return;
  S.connIssue = true;
  netWarn.classList.add('show');
  statusDot.className = 'status-dot warn';
  log(`📡 Connection problem (${reason}) — adapting stream rate & retrying…`, 'warn');
}
function netOK(startedAt) {
  if (currentProfileKey === 'turbo' && ++S.cleanStreak >= 10) {
    S.cleanStreak = 0;
    const prof = activeProfile();
    if (S.targetConn < prof.maxConn) {
      S.targetConn++;
      if (S.running && !S.paused) ensureWorkers();
    }
    S.congestionFactor = Math.min(1.0, S.congestionFactor + 0.25);
  }
  if (!S.connIssue || startedAt < S.netDownAt) return;
  S.connIssue = false;
  netWarn.classList.remove('show');
  if (S.running && !S.paused) statusDot.className = 'status-dot active';
  log('📡 Connection restored — continuing', 'ok');
}
window.addEventListener('online',  () => { netSignal.fire(); workSignal.fire(); });
window.addEventListener('offline', () => netDown('device offline'));

function currentSpeed() {
  const s = S.samples;
  if (s.length < 2) return 0;
  const a = s[0], b = s[s.length - 1];
  const dt = (b.t - a.t) / 1000;
  return dt > 0.35 ? (b.b - a.b) / dt : 0;
}

/** Adaptive BDP chunk sizing: fast-starts small, scales up to 64 MiB on fast links,
 *  and shrinks automatically if packet loss / stalls occur. */
function chooseChunkSize() {
  const prof = activeProfile();
  const sp = currentSpeed();
  if (!sp) return prof.chunkDefault;
  const conns = Math.max(1, S.targetConn || prof.baseConn);
  const raw = (sp / conns) * prof.targetS * (S.congestionFactor || 1);
  const aligned = Math.floor(Math.max(prof.chunkMin, Math.min(prof.chunkMax, raw)) / (256 * 1024)) * (256 * 1024);
  return Math.max(prof.chunkMin, aligned);
}

// ─── Pause / Resume / Cancel ────────────────────────────────────────
function notifyServerPause(paused) {
  const ids = S.items.filter(i => i.uploadId && ACTIVE.has(i.status)).map(i => i.uploadId);
  if (!ids.length) return;
  fetch('/upload/pause', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_ids: ids, paused }),
  }).catch(() => {});
}

function togglePause() {
  if (!S.running) return;
  S.paused = !S.paused;
  if (S.paused) {
    [...S.xhrs].forEach(x => x.abort());      // stop immediately; chunks are re-sent on resume
    S.items.forEach(i => {
      if (ACTIVE.has(i.status)) {
        i.inflight.clear();
        i.dirty = true;
      }
    });
    S.samples = [];
    bar.classList.add('paused');
    statusDot.className = 'status-dot paused';
    notifyServerPause(true);
    log('⏸ Upload paused — click Resume to continue.', 'warn');
    showToast('Upload paused', 'info');
  } else {
    bar.classList.remove('paused', 'cancelled');
    statusDot.className = S.connIssue ? 'status-dot warn' : 'status-dot active';
    S.items.forEach(i => { if (ACTIVE.has(i.status)) i.dirty = true; });
    notifyServerPause(false);
    log('▶ Upload resumed!', 'ok');
    showToast('Upload resumed', 'info');
    ensureWorkers();
    workSignal.fire();
    netSignal.fire();
  }
  syncButtons();
  tick();
  emitLocalState();
}

async function cancelAll() {
  if (!S.running) {
    if (S.items.length || S.emptyDirs.size) {
      resetAll(true);
      showToast('Upload queue cleared', 'info');
    }
    return;
  }
  const activeItems = S.items.filter(it => ACTIVE.has(it.status));
  const uploadIds = activeItems.map(it => it.uploadId).filter(Boolean);
  const itemSpecs = activeItems.map(it => ({
    filename: it.name,
    relative_path: it.path,
    total_size: it.size,
    last_modified: it.file.lastModified || 0,
  }));

  S.cancelled = true;
  S.paused = false;
  S.running = false;
  [...S.xhrs].forEach(x => x.abort());
  for (const it of activeItems) cancelItem(it, true);

  fetch('/upload/cancel-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_ids: uploadIds, items: itemSpecs }),
  }).catch(() => {});

  releaseWakeLock();
  setRunningUI(false);
  bar.style.width = '0%';
  bar.className = 'bar cancelled';
  progressPct.textContent = '0%';
  progressLabel.textContent = 'Upload cancelled';
  statSpeed.textContent = '—';
  statETA.textContent = '—';
  statusDot.className = 'status-dot cancelled';
  log('✕ Upload cancelled.', 'err');
  showToast('Upload cancelled', 'info');
  workSignal.fire();
  S.items.forEach(it => paintRow(it));
  syncButtons();
  emitLocalState();
}

// ─── Finish ─────────────────────────────────────────────────────────
function finishBatch() {
  S.running = false;
  releaseWakeLock();
  setRunningUI(false);
  const c = counts();
  const elapsed = (Date.now() - S.startTime) / 1000;
  const avg = elapsed > 0 ? fmtBytes(S.netBytes / elapsed) + '/s' : '—';

  if (c.failed) {
    statusDot.className = 'status-dot error';
    log(`⚠ Finished with ${c.failed} failed file(s). Use "Retry failed" to try them again.`, 'err');
    showToast(`⚠ ${c.failed} file(s) failed — click Retry`, 'error');
    return;
  }
  if (!c.done && !c.skipped) return;              // everything was cancelled

  bar.style.width = '100%';
  bar.classList.remove('paused');
  bar.classList.add('done');
  progressPct.textContent = '100%';
  statusDot.className = 'status-dot';
  log(`🎉 All done — ${c.done + c.skipped} file(s), ${fmtBytes(c.totalBytes)} in ${fmtTime(elapsed)}`, 'ok');

  const parts = [`${c.done + c.skipped} file(s)`, fmtBytes(c.totalBytes), fmtTime(elapsed)];
  if (S.netBytes > 0) parts.push(`avg ${avg}`);
  if (c.skipped) parts.push(`${c.skipped} already on server`);
  setTimeout(() => {
    mainBody.style.display = 'none';
    successScreen.classList.add('show');
    successMeta.textContent = parts.join(' · ');
    showToast('✅ Upload complete!', 'success');
  }, 600);
}

// ─── Wake Lock (stop the laptop sleeping mid-upload) ────────────────
async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !S.wakeLock && document.visibilityState === 'visible') {
      S.wakeLock = await navigator.wakeLock.request('screen');
      S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
    }
  } catch { /* not supported / denied — fine */ }
}
function releaseWakeLock() {
  if (S.wakeLock) S.wakeLock.release().catch(() => {});
  S.wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.running) acquireWakeLock();
});

// ─── UI ─────────────────────────────────────────────────────────────
function counts() {
  const c = { total: 0, queued: 0, active: 0, done: 0, skipped: 0, failed: 0, cancelled: 0,
              totalBytes: 0, sentBytes: 0 };
  for (const it of S.items) {
    if (it.status === 'cancelled') { c.cancelled++; continue; }
    c.total++;
    c.totalBytes += it.size;
    if (it.status === 'done' || it.status === 'skipped') c.sentBytes += it.size;
    else c.sentBytes += it.bytesDone + inflightBytes(it);
    if (it.status === 'queued') c.queued++;
    else if (it.status === 'done') c.done++;
    else if (it.status === 'skipped') c.skipped++;
    else if (it.status === 'failed') c.failed++;
    else c.active++;
  }
  return c;
}

function renderSummary() {
  const live = S.items.filter(i => i.status !== 'cancelled');
  const roots = new Set(live.map(i => i.path.split('/')[0]));
  refreshDirLabels(roots);
  const folders = new Set(live.filter(i => i.dir).map(i => i.dir));
  const bytes = live.reduce((a, i) => a + i.size, 0);
  const oneFolder = roots.size === 1 && live.length && live[0].path.includes('/');
  queueIcon.textContent = oneFolder ? '📁' : (live.length === 1 ? guessIcon(live[0].name) : '🗂');
  queueTitle.textContent = oneFolder ? [...roots][0]
                         : live.length === 1 ? live[0].name
                         : `${live.length} items`;
  queueTitle.title = queueTitle.textContent;
  queueMeta.textContent = `${live.length} file(s) · ${fmtBytes(bytes)}` +
                          (folders.size ? ` · ${folders.size} folder(s)` : '');
}

/** When everything is inside one top folder (shown in the header), hide that
 *  folder name on each row so the actual file names stay readable. */
function refreshDirLabels(roots) {
  const single = roots.size === 1 && S.items.some(i => i.dir);
  const key = single ? [...roots][0] : '*';
  if (key === S.rootKey) return;
  S.rootKey = key;
  for (const it of S.items) {
    if (!it.ui) continue;
    const shown = single ? it.dir.split('/').slice(1).join('/') : it.dir;
    it.ui.dirEl.textContent = shown ? shown + '/' : '';
  }
}

function renderCounts(c) {
  queueCounts.textContent = '';
  const add = (cls, label, n) => {
    if (!n) return;
    const s = document.createElement('span'); s.className = cls;
    const b = document.createElement('b'); b.textContent = n;
    s.append(b, ' ' + label);
    queueCounts.appendChild(s);
  };
  add('c-done', 'done', c.done);
  add('c-skip', 'already on server', c.skipped);
  add('c-act', 'uploading', c.active);
  add('c-q', 'queued', c.queued);
  add('c-fail', 'failed', c.failed);
  add('c-can', 'cancelled', c.cancelled);
  if (c.failed && !S.running) {
    const btn = document.createElement('button');
    btn.className = 'retry-all';
    btn.textContent = '↻ Retry failed';
    btn.onclick = () => retryItems(S.items.filter(i => i.status === 'failed'));
    queueCounts.appendChild(btn);
  }
}

let lastCountsKey = '';
function tick() {
  const now = performance.now();
  if (S.running && !S.paused) {
    S.samples.push({ t: now, b: S.netBytes });
    while (S.samples.length > 2 && now - S.samples[0].t > 8000) S.samples.shift();
  }
  for (const it of S.items) {
    if (it.dirty || it.status === 'uploading') paintRow(it);
  }
  if (!S.items.length) return;

  const c = counts();
  const key = [c.done, c.skipped, c.active, c.queued, c.failed, c.cancelled, S.running].join();
  if (key !== lastCountsKey || S.listDirty) {
    lastCountsKey = key;
    S.listDirty = false;
    renderCounts(c);
    renderSummary();
  }
  if (!stats.classList.contains('show')) return;

  const pct = c.totalBytes ? (c.sentBytes / c.totalBytes) * 100 : 100;
  const speed = currentSpeed();
  bar.style.width = pct.toFixed(2) + '%';
  progressPct.textContent = (pct >= 99.95 && c.active ? 99.9 : pct).toFixed(pct < 10 ? 1 : 0) + '%';
  statSpeed.textContent = S.running && !S.paused ? fmtBytes(speed) + '/s' : '—';
  statETA.textContent   = S.running && !S.paused && speed > 0 ? fmtTime((c.totalBytes - c.sentBytes) / speed) : '—';
  statFiles.textContent = `${c.done + c.skipped}/${c.total}`;
  statBytes.textContent = fmtBytes(c.sentBytes);
  statBytesLbl.textContent = `of ${fmtBytes(c.totalBytes)}`;

  if (S.running) {
    const cur = S.items.find(i => i.status === 'uploading' || i.status === 'finalizing');
    progressLabel.textContent = S.paused ? 'Paused'
      : S.connIssue ? 'Waiting for connection…'
      : cur ? `Uploading · ${cur.name}` : 'Preparing…';
    if (!S.paused) {
      const shownPct = (pct >= 99.95 && c.active ? 99.9 : pct).toFixed(0);
      uploadLabel.textContent = `Uploading · ${shownPct}%`;
    }
  } else if (!bar.classList.contains('cancelled')) {
    progressLabel.textContent = 'Upload Progress';
  }
  emitLocalState();
}
setInterval(tick, 300);

function emitLocalState() {
  const c = counts();
  window.dispatchEvent(new CustomEvent('sanstream:local-change', {
    detail: {
      running: S.running,
      paused: S.paused,
      queued: c.queued,
      active: c.active,
      done: c.done,
      skipped: c.skipped,
      failed: c.failed,
      cancelled: c.cancelled,
      totalBytes: c.totalBytes,
      sentBytes: c.sentBytes,
    },
  }));
}

function setRunningUI(running) {
  refreshBanner.classList.toggle('show', running);
  if (running) {
    statusDot.className = S.paused ? 'status-dot paused' : 'status-dot active';
    stats.classList.add('show');
    progressWrap.classList.add('show');
    logWrap.classList.add('show');
    bar.className = S.paused ? 'bar paused' : 'bar';
  } else {
    netWarn.classList.remove('show');
    S.connIssue = false;
    bar.classList.remove('paused');
  }
  dropTitle.textContent = dropTitleText();
  syncButtons();
  S.listDirty = true;
  tick();
}

function syncButtons() {
  const queuedCount = S.items.filter(i => i.status === 'queued').length;
  const retryCount = S.items.filter(i => i.status === 'failed' || i.status === 'cancelled').length;
  const workCount = queuedCount + retryCount;
  const hasWork = workCount > 0 || S.emptyDirs.size > 0;
  const hasResumable = retryCount > 0;

  if (S.running && S.paused) {
    uploadControls.dataset.dockState = 'paused';
    btnUpload.disabled = false;
    btnUpload.className = 'action action-green dock-btn dock-start';
    uploadIconUse.setAttribute('href', '#i-play');
    uploadLabel.textContent = 'Resume Upload';

    btnPause.disabled = false;
    btnPause.setAttribute('aria-pressed', 'true');
    btnPause.className = 'action action-green dock-btn dock-pause';
    pauseIconUse.setAttribute('href', '#i-play');
    pauseLabel.textContent = 'Resume';

    btnCancel.disabled = false;
    btnCancel.className = 'action action-danger dock-btn dock-cancel';
    cancelLabel.textContent = 'Cancel';
  } else if (S.running) {
    uploadControls.dataset.dockState = 'uploading';
    btnUpload.disabled = true;
    btnUpload.className = 'action action-red dock-btn dock-start';
    uploadIconUse.setAttribute('href', '#i-uploading');
    uploadLabel.textContent = 'Uploading…';

    btnPause.disabled = false;
    btnPause.setAttribute('aria-pressed', 'false');
    btnPause.className = 'action action-amber dock-btn dock-pause';
    pauseIconUse.setAttribute('href', '#i-pause');
    pauseLabel.textContent = 'Pause';

    btnCancel.disabled = false;
    btnCancel.className = 'action action-danger dock-btn dock-cancel';
    cancelLabel.textContent = 'Cancel';
  } else if (hasWork) {
    uploadControls.dataset.dockState = 'ready';
    btnUpload.disabled = false;
    btnUpload.className = 'action action-red dock-btn dock-start';
    const resumeMode = hasResumable && queuedCount === 0;
    uploadIconUse.setAttribute('href', resumeMode ? '#i-play' : '#i-upload');
    uploadLabel.textContent = resumeMode
      ? (workCount > 1 ? `Resume Upload (${workCount})` : 'Resume Upload')
      : (workCount > 1 ? `Start Upload (${workCount})` : 'Start Upload');

    btnPause.disabled = true;
    btnPause.setAttribute('aria-pressed', 'false');
    btnPause.className = 'action action-muted dock-btn dock-pause';
    pauseIconUse.setAttribute('href', '#i-pause');
    pauseLabel.textContent = 'Pause';

    btnCancel.disabled = false;
    btnCancel.className = 'action action-danger dock-btn dock-cancel';
    cancelLabel.textContent = 'Cancel';
  } else {
    uploadControls.dataset.dockState = 'idle';
    btnUpload.disabled = true;
    btnUpload.className = 'action action-red dock-btn dock-start';
    uploadIconUse.setAttribute('href', '#i-upload');
    uploadLabel.textContent = 'Start Upload';

    btnPause.disabled = true;
    btnPause.setAttribute('aria-pressed', 'false');
    btnPause.className = 'action action-muted dock-btn dock-pause';
    pauseIconUse.setAttribute('href', '#i-pause');
    pauseLabel.textContent = 'Pause';

    btnCancel.disabled = true;
    btnCancel.className = 'action action-muted dock-btn dock-cancel';
    cancelLabel.textContent = 'Cancel';
  }

  fileClear.disabled = S.running;
  fileClear.style.visibility = S.running ? 'hidden' : '';
}

// ─── Reset ──────────────────────────────────────────────────────────
function resetAll(silent) {
  if (S.running) {
    S.cancelled = true;
    S.paused = false;
    S.running = false;
    [...S.xhrs].forEach(x => x.abort());
    const activeItems = S.items.filter(it => ACTIVE.has(it.status));
    const uploadIds = activeItems.map(it => it.uploadId).filter(Boolean);
    const itemSpecs = activeItems.map(it => ({
      filename: it.name, relative_path: it.path, total_size: it.size, last_modified: it.file.lastModified || 0,
    }));
    activeItems.forEach(it => cancelItem(it, true));
    fetch('/upload/cancel-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upload_ids: uploadIds, items: itemSpecs }),
    }).catch(() => {});
    releaseWakeLock();
  }
  S = freshState();
  workSignal.fire();
  lastCountsKey = '';

  queueList.textContent = '';
  queueCounts.textContent = '';
  queueEl.classList.remove('show');
  stats.classList.remove('show');
  progressWrap.classList.remove('show');
  logWrap.classList.remove('show');
  successScreen.classList.remove('show');
  netWarn.classList.remove('show');
  refreshBanner.classList.remove('show');
  dropZone.classList.remove('compact');
  mainBody.style.display = '';
  bar.style.width = '0%';
  bar.className = 'bar';
  progressPct.textContent = '0%';
  progressLabel.textContent = 'Upload Progress';
  logBox.textContent = '';
  fileInput.value = '';
  folderInput.value = '';
  statusDot.className = 'status-dot';
  statSpeed.textContent = '0 MB/s';
  statETA.textContent = '—';
  statFiles.textContent = '0/0';
  statBytes.textContent = '0 B';
  statBytesLbl.textContent = 'Uploaded';
  dropTitle.textContent = dropTitleText();
  syncButtons();
  emitLocalState();
}

window.resetAll = resetAll;
window.SanStreamUpload = {
  isRunning: () => S.running,
  isPaused: () => S.paused,
  hasQueued: () => S.items.some(i => ['queued', 'failed', 'cancelled'].includes(i.status)) || S.emptyDirs.size > 0,
  startUpload: () => startUpload(true),
  togglePause,
  cancelAll,
  resetAll,
  showToast,
};

// ─── Logging ────────────────────────────────────────────────────────
function log(msg, cls = '') {
  const p = document.createElement('p');
  p.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  if (cls) p.className = cls;
  logBox.appendChild(p);
  while (logBox.childElementCount > CFG.LOG_LIMIT) logBox.firstElementChild.remove();
  logBox.scrollTop = logBox.scrollHeight;
}

// ─── Toast ──────────────────────────────────────────────────────────
let toastTimer;
function showToast(msg, type = 'info') {
  clearTimeout(toastTimer);
  toast.textContent = msg;
  toast.className = `toast ${type} show`;
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3500);
}

// ─── Helpers ────────────────────────────────────────────────────────
function guessIcon(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (['mp4','mkv','avi','mov','webm','mts','m2ts','mxf','m4v','wmv','braw','r3d','3gp'].includes(ext)) return '🎬';
  if (['arw','cr2','cr3','nef','dng','raf','orf','rw2','raw'].includes(ext)) return '📷';
  if (['jpg','jpeg','png','gif','webp','heic','tif','tiff','bmp'].includes(ext)) return '🖼';
  if (['zip','rar','7z','tar','gz'].includes(ext)) return '📦';
  if (['mp3','wav','flac','aac','m4a','ogg'].includes(ext)) return '🎵';
  if (['pdf'].includes(ext)) return '📕';
  if (['prproj','aep','drp','fcpxml','xml','xmp','srt'].includes(ext)) return '🧩';
  return '📄';
}
// Binary units (1 GB = 1024³ bytes) so sizes match Windows Explorer
function fmtBytes(b) {
  if (!isFinite(b) || b < 0) b = 0;
  if (b >= 1024 ** 4) return (b / 1024 ** 4).toFixed(2) + ' TB';
  if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + ' GB';
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' MB';
  if (b >= 1024)      return (b / 1024).toFixed(0) + ' KB';
  return Math.round(b) + ' B';
}
function fmtTime(s) {
  if (!isFinite(s) || s <= 0) return '—';
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600)  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60)    return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
  return `${Math.round(s)}s`;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
