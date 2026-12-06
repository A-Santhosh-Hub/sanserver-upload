(() => {
  const BASE_TITLE = 'SanServer | ALP Astrology';
  const PROTECTED_VIEWS = new Set(['history', 'devices', 'storage']);
  const views = {
    home: null,
    transfers: ['Transfers', 'Monitor your unfinished uploads. Re-select the same files below to resume an interrupted transfer.'],
    history: ['Files & Downloads', 'Browse uploaded or manually pasted shoot folders and download directly to disk without zipping.'],
    devices: ['Devices', 'Browsers actively connected to SanServer in real time.'],
    storage: ['Server Storage', 'Real-time upload storage and disk capacity on the server drive.'],
  };
  const pageSize = 25;
  const number = new Intl.NumberFormat();
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  const homePanels = document.querySelectorAll('.home-panel');
  const navLinks = document.querySelectorAll('[data-nav]');
  const guideItems = [...document.querySelectorAll('#guideItems details')];
  const organization = document.querySelector('.organization');
  const page = $('pageView');
  const pageActions = $('pageActions');
  const records = $('pageRecords');
  const message = $('pageMessage');
  const search = $('historySearch');
  const liveBadge = $('liveBadge');
  const liveText = $('liveText');

  // Security & Passcode DOM elements
  const inviteGate = $('inviteGate');
  const securityBar = $('securityBar');
  const lockedVault = $('lockedVault');
  const historyLockUse = $('historyLockUse');
  const menuAuthUse = $('menuAuthUse');
  const menuAuthLabel = $('menuAuthLabel');
  const btnMenuAuth = $('btnMenuAuth');
  const btnLockAdmin = $('btnLockAdmin');
  const btnVaultUnlock = $('btnVaultUnlock');
  const btnGateUnlock = $('btnGateUnlock');
  const chkInviteOnly = $('chkInviteOnly');
  const btnCopyInvite = $('btnCopyInvite');
  const btnRotateInvite = $('btnRotateInvite');

  // Archive Folder Browser & Zero-ZIP Direct Download elements
  const archiveToolbar = $('archiveToolbar');
  const archiveBreadcrumbs = $('archiveBreadcrumbs');
  const chkSelectAll = $('chkSelectAll');
  const btnRefreshArchive = $('btnRefreshArchive');
  const btnDownloadSelected = $('btnDownloadSelected');
  const dlSelectedLabel = $('dlSelectedLabel');
  const btnDownloadFolder = $('btnDownloadFolder');
  const dlFolderLabel = $('dlFolderLabel');
  const downloadPanel = $('downloadPanel');
  const dlTitle = $('dlTitle');
  const dlTargetLabel = $('dlTargetLabel');
  const dlStatusText = $('dlStatusText');
  const dlPct = $('dlPct');
  const dlBar = $('dlBar');
  const dlSpeed = $('dlSpeed');
  const dlETA = $('dlETA');
  const dlFiles = $('dlFiles');
  const dlBytes = $('dlBytes');
  const dlBytesLbl = $('dlBytesLbl');
  const btnDlPause = $('btnDlPause');
  const btnDlCancel = $('btnDlCancel');

  const passcodeDialog = $('passcodeDialog');
  const passcodeForm = $('passcodeForm');
  const passcodeInput = $('passcodeInput');
  const passcodeError = $('passcodeError');
  const btnTogglePasscode = $('btnTogglePasscode');
  const btnPasscodeCancel = $('btnPasscodeCancel');
  const btnPasscodeSubmit = $('btnPasscodeSubmit');
  const passcodeSubmitLabel = $('passcodeSubmitLabel');

  let view = 'home';
  let offset = 0;
  let summary = null;
  let lastCompletedCount = -1;
  let summaryPending = false;
  let detailRequest;
  let searchTimer;
  let eventSource = null;
  let sseRetryTimer = null;
  let pendingUnlockHash = null;
  let unlockBusy = false;
  let localState = { running: false, paused: false, queued: 0, active: 0 };

  let browsePath = '';
  let browseForceRefresh = false;
  let currentListing = { folders: [], files: [], total_files: 0, total_size: 0 };
  const selectedFolders = new Set();
  const selectedFiles = new Set();
  const dlState = {
    active: false,
    paused: false,
    cancelled: false,
    abortCtrl: null,
    totalFiles: 0,
    doneFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    totalBytes: 0,
    doneBytes: 0,
    inflight: new Map(),
    startTime: 0,
    netBytes: 0,
    samples: [],
    timer: null,
  };

  const authState = {
    unlocked: false,
    csrfToken: '',
    inviteOnly: false,
    inviteAuthorized: true,
    inviteToken: '',
  };

  function element(tag, className, value) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (value !== undefined) el.textContent = value;
    return el;
  }

  function icon(name) {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    const use = document.createElementNS(namespace, 'use');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    use.setAttribute('href', '#i-' + name);
    svg.append(use);
    return svg;
  }

  function meter(value, label) {
    const progress = document.createElement('progress');
    progress.max = 100;
    progress.value = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
    progress.setAttribute('aria-label', label);
    return progress;
  }

  function record(type, label, description, trailing, className = '') {
    const row = element('li', ('data-row ' + className).trim());
    const detail = element('div');
    detail.append(element('strong', '', label), element('small', '', description));
    row.append(icon(type), detail);
    if (typeof trailing === 'string') row.append(element('span', 'data-value', trailing));
    else if (trailing) row.append(trailing);
    return row;
  }

  function bytes(n) {
    const val = Number.isFinite(n) && n > 0 ? n : 0;
    if (val >= 1024 ** 4) return (val / 1024 ** 4).toFixed(2) + ' TB';
    if (val >= 1024 ** 3) return (val / 1024 ** 3).toFixed(2) + ' GB';
    if (val >= 1024 ** 2) return (val / 1024 ** 2).toFixed(1) + ' MB';
    if (val >= 1024) return Math.round(val / 1024) + ' KB';
    return Math.round(val) + ' B';
  }

  function setLiveStatus(online) {
    if (!liveBadge || !liveText) return;
    liveBadge.classList.toggle('offline', !online);
    liveText.textContent = online ? 'Live' : 'Reconnecting';
  }

  function syncAuthIndicators() {
    const unlocked = authState.unlocked;
    if (historyLockUse) historyLockUse.setAttribute('href', unlocked ? '#i-unlock' : '#i-lock');
    if (menuAuthUse) menuAuthUse.setAttribute('href', unlocked ? '#i-lock' : '#i-unlock');
    if (menuAuthLabel) menuAuthLabel.textContent = unlocked ? 'Lock Admin Vault' : 'Unlock Admin';
    if (chkInviteOnly) chkInviteOnly.checked = !!authState.inviteOnly;
  }

  function applyInviteGateVisibility() {
    const blocked = !authState.unlocked && !authState.inviteAuthorized;
    if (inviteGate) inviteGate.hidden = !blocked;
    if (blocked) {
      $('hero').hidden = true;
      page.hidden = true;
      $('dashboardGrid').hidden = true;
      $('uploadControls').hidden = true;
      return true;
    }
    return false;
  }

  function clearPasscodeError() {
    if (!passcodeError || !passcodeInput) return;
    passcodeError.textContent = '';
    passcodeError.hidden = true;
    passcodeInput.removeAttribute('aria-invalid');
  }

  function showPasscodeError(msg) {
    if (!passcodeError || !passcodeInput) return;
    passcodeError.textContent = msg;
    passcodeError.hidden = false;
    passcodeInput.setAttribute('aria-invalid', 'true');
  }

  function setPasscodeMasked(masked) {
    if (!passcodeInput || !btnTogglePasscode) return;
    passcodeInput.type = masked ? 'password' : 'text';
    btnTogglePasscode.setAttribute('aria-pressed', masked ? 'false' : 'true');
    btnTogglePasscode.setAttribute('aria-label', masked ? 'Show passcode' : 'Hide passcode');
  }

  function openPasscodePrompt(targetHash = null) {
    if (!passcodeDialog) return;
    if (organization) organization.open = false;
    pendingUnlockHash = targetHash;
    passcodeInput.value = '';
    setPasscodeMasked(true);
    clearPasscodeError();
    if (!passcodeDialog.open) {
      passcodeDialog.showModal();
    }
    passcodeInput.focus();
  }

  async function fetchSecuritySettings() {
    if (!authState.unlocked) return;
    try {
      const sec = await getJSON('/auth/security');
      authState.inviteOnly = !!sec.invite_only;
      authState.inviteToken = sec.invite_token || '';
      syncAuthIndicators();
    } catch {
      // Ignore transient errors
    }
  }

  async function syncAuthStatus() {
    try {
      const st = await getJSON('/auth/status');
      authState.unlocked = !!st.unlocked;
      authState.csrfToken = st.csrf_token || '';
      authState.inviteOnly = !!st.invite_only;
      authState.inviteAuthorized = st.invite_authorized !== false;
      syncAuthIndicators();
      if (authState.unlocked) {
        await fetchSecuritySettings();
      }
    } catch {
      // Handled by dashboard refresh
    }
  }

  async function handlePasscodeSubmit(event) {
    event.preventDefault();
    if (unlockBusy) return;
    const code = passcodeInput.value.trim();
    if (!code) {
      showPasscodeError('Please enter the 6-digit security passcode.');
      passcodeInput.focus();
      return;
    }

    unlockBusy = true;
    btnPasscodeSubmit.disabled = true;
    passcodeSubmitLabel.textContent = 'Verifying…';
    clearPasscodeError();

    try {
      const res = await fetch('/auth/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showPasscodeError(data.detail || 'Incorrect passcode.');
        passcodeInput.select();
        passcodeInput.focus();
        return;
      }

      authState.unlocked = true;
      authState.csrfToken = data.csrf_token || '';
      authState.inviteOnly = !!data.invite_only;
      authState.inviteToken = data.invite_token || '';
      authState.inviteAuthorized = true;
      syncAuthIndicators();

      passcodeInput.value = '';
      setPasscodeMasked(true);
      passcodeDialog.close();

      // Reconnect SSE stream under unlocked admin cookie
      connectLiveStream();
      await refreshSummary();

      const dest = pendingUnlockHash;
      pendingUnlockHash = null;
      if (dest && location.hash.slice(1) !== dest) {
        location.hash = dest;
      } else {
        route(false);
      }
      window.SanStreamUpload?.showToast?.('🔓 Admin vault unlocked', 'success');
    } catch {
      showPasscodeError('Could not reach server to verify passcode.');
    } finally {
      unlockBusy = false;
      btnPasscodeSubmit.disabled = false;
      passcodeSubmitLabel.textContent = 'Unlock History';
    }
  }

  async function lockAdminVault() {
    if (!authState.unlocked) return;
    try {
      await fetch('/auth/logout', {
        method: 'POST',
        headers: { 'X-CSRF-Token': authState.csrfToken },
      });
    } catch {
      // Clear local state regardless
    }
    authState.unlocked = false;
    authState.csrfToken = '';
    authState.inviteToken = '';
    syncAuthIndicators();
    connectLiveStream();
    if (PROTECTED_VIEWS.has(view)) {
      location.hash = 'home';
    } else {
      route(false);
    }
    await syncAuthStatus();
    await refreshSummary();
    window.SanStreamUpload?.showToast?.('🔒 Admin vault locked', 'info');
  }

  async function toggleInviteOnly() {
    if (!authState.unlocked || !chkInviteOnly) return;
    const desired = chkInviteOnly.checked;
    chkInviteOnly.disabled = true;
    try {
      const res = await fetch('/auth/security', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': authState.csrfToken,
        },
        body: JSON.stringify({ invite_only: desired }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      authState.inviteOnly = !!data.invite_only;
      authState.inviteToken = data.invite_token || authState.inviteToken;
      chkInviteOnly.checked = authState.inviteOnly;
      window.SanStreamUpload?.showToast?.(
        authState.inviteOnly
          ? '🔒 Link-Only mode enabled (only invited links can access)'
          : 'Public upload drop enabled (history stays locked)',
        'info'
      );
    } catch {
      chkInviteOnly.checked = authState.inviteOnly;
      window.SanStreamUpload?.showToast?.('Could not update security setting', 'error');
    } finally {
      chkInviteOnly.disabled = false;
    }
  }

  async function copyInviteLink() {
    if (!authState.unlocked) return;
    if (!authState.inviteToken) await fetchSecuritySettings();
    if (!authState.inviteToken) return;
    const url = `${location.origin}/?invite=${encodeURIComponent(authState.inviteToken)}`;
    try {
      await navigator.clipboard.writeText(url);
      window.SanStreamUpload?.showToast?.('🔗 Secret invite link copied!', 'success');
    } catch {
      window.prompt('Copy this secret upload invite link:', url);
    }
  }

  async function rotateInviteLink() {
    if (!authState.unlocked) return;
    btnRotateInvite.disabled = true;
    try {
      const res = await fetch('/auth/security', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': authState.csrfToken,
        },
        body: JSON.stringify({ rotate_invite: true }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      authState.inviteToken = data.invite_token || '';
      const url = `${location.origin}/?invite=${encodeURIComponent(authState.inviteToken)}`;
      try { await navigator.clipboard.writeText(url); } catch { /* fallback ignored */ }
      window.SanStreamUpload?.showToast?.('🔄 New invite link generated & copied (old link revoked)', 'success');
    } catch {
      window.SanStreamUpload?.showToast?.('Could not rotate invite link', 'error');
    } finally {
      btnRotateInvite.disabled = false;
    }
  }

  async function cancelServerTransfer(uploadId, fileName) {
    if (!uploadId) return;
    try {
      const res = await fetch('/upload/cancel/' + encodeURIComponent(uploadId), { method: 'DELETE' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      window.SanStreamUpload?.showToast?.('Cancelled ' + fileName, 'info');
      refreshSummary();
    } catch {
      window.SanStreamUpload?.showToast?.('Could not cancel transfer', 'error');
    }
  }

  async function clearAllServerTransfers() {
    try {
      const headers = authState.unlocked && authState.csrfToken
        ? { 'X-CSRF-Token': authState.csrfToken }
        : {};
      const res = await fetch('/upload/transfers/clear', { method: 'DELETE', headers });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (window.SanStreamUpload?.isRunning?.()) {
        window.SanStreamUpload.cancelAll();
      }
      window.SanStreamUpload?.showToast?.('Cleared unfinished transfers', 'info');
      refreshSummary();
    } catch {
      window.SanStreamUpload?.showToast?.('Could not clear transfers', 'error');
    }
  }

  function downloadLink(filePath, fileName) {
    const link = element('a', 'icon-btn download-btn');
    link.href = '/files/download?' + new URLSearchParams({ path: filePath });
    link.setAttribute('download', fileName || '');
    link.setAttribute('aria-label', 'Download ' + fileName);
    link.title = 'Download ' + fileName;
    link.append(icon('download'));
    return link;
  }

  function activeRow(file, showPath) {
    const percent = file.size ? Math.floor((file.received / file.size) * 100) : 0;
    const stateLabel = file.paused ? 'Paused · ' + percent + '%' : percent + '% received';
    const detail = [
      showPath && file.name !== file.path ? file.path : '',
      bytes(file.received) + ' of ' + bytes(file.size),
      stateLabel,
    ].filter(Boolean).join(' · ');

    const trailing = element('div', 'data-trailing');
    trailing.append(meter(percent, 'Progress for ' + file.name));
    if (showPath && file.upload_id) {
      const cancelBtn = element('button', 'icon-btn');
      cancelBtn.type = 'button';
      cancelBtn.title = 'Cancel transfer';
      cancelBtn.setAttribute('aria-label', 'Cancel ' + file.name);
      cancelBtn.append(icon('cancel'));
      cancelBtn.addEventListener('click', () => cancelServerTransfer(file.upload_id, file.name));
      trailing.append(cancelBtn);
    }
    return record('transfer', file.name, detail, trailing, file.paused ? 'paused' : '');
  }

  function completedRow(file, showPath) {
    const detail = [
      showPath && file.name !== file.path ? file.path : '',
      bytes(file.size),
      authState.unlocked ? 'Completed' : 'Sent · Read-only on server',
    ].filter(Boolean).join(' · ');

    const trailing = element('div', 'data-trailing');
    if (showPath && file.modified) {
      trailing.append(element('span', 'data-value', date.format(new Date(file.modified))));
    }
    // Only unlocked administrators can download files from the server archive
    if (authState.unlocked && file.path) {
      trailing.append(downloadLink(file.path, file.name));
    } else if (!authState.unlocked) {
      trailing.append(element('span', 'state-tag done', 'Sent'));
    }
    return record('check', file.name, detail, trailing, 'completed');
  }

  function setMessage(text) {
    message.textContent = text;
    message.hidden = !text;
  }

  function renderPageActions() {
    if (!pageActions) return;
    pageActions.replaceChildren();
    if (view === 'transfers' && summary && summary.active_count > 0) {
      const clearBtn = element('button', 'button button-neutral');
      clearBtn.type = 'button';
      clearBtn.append(icon('trash'), document.createTextNode('Cancel Unfinished'));
      clearBtn.addEventListener('click', clearAllServerTransfers);
      pageActions.append(clearBtn);
      pageActions.hidden = false;
    } else {
      pageActions.hidden = true;
    }
  }

  function renderSummary() {
    if (!summary) return;
    if (typeof summary.locked === 'boolean') {
      const wasUnlocked = authState.unlocked;
      authState.unlocked = !summary.locked;
      authState.inviteOnly = !!summary.invite_only;
      authState.inviteAuthorized = summary.invite_authorized !== false;
      syncAuthIndicators();
      if (!wasUnlocked && authState.unlocked && !authState.csrfToken) {
        syncAuthStatus();
      }
    }

    if (applyInviteGateVisibility()) return;

    const { active, active_count, recent, completed_count, storage } = summary;
    const uploadsBytes = summary.uploads_bytes ?? 0;

    const localPending = Math.max(0, (localState.queued || 0) + (localState.active || 0) - active_count);
    const liveInProgress = active_count + localPending;

    $('uploadCount').textContent = number.format(completed_count + liveInProgress);
    $('completedCount').textContent = number.format(completed_count);
    $('activeCount').textContent = number.format(liveInProgress);
    $('storageTotal').textContent = bytes(uploadsBytes);

    if (authState.unlocked && storage.total) {
      $('storageAmount').textContent = bytes(storage.used) + ' / ' + bytes(storage.total);
      $('storageMeter').value = (storage.used * 100) / storage.total;
    } else {
      const isReady = storage.ready !== false;
      $('storageAmount').textContent = isReady ? 'Ready · Protected' : 'Low Disk Space';
      $('storageMeter').value = isReady ? 12 : 100;
    }

    const recentRows = [
      ...active.map(file => ({ file, active: true, time: file.updated * 1000 })),
      ...recent.map(file => ({ file, active: false, time: Date.parse(file.modified) || 0 })),
    ].sort((a, b) => b.time - a.time).slice(0, 5);

    $('recentList').replaceChildren(...recentRows.map(item =>
      item.active ? activeRow(item.file, false) : completedRow(item.file, false)
    ));
    $('recentMessage').textContent = authState.unlocked
      ? 'No transfers yet. Uploaded files will appear here automatically.'
      : 'Private Drop Channel · Only files you send in this session appear here. Server history is passcode-locked.';
    $('recentMessage').hidden = recentRows.length > 0;

    renderLivePage();

    if (authState.unlocked && lastCompletedCount !== -1 && completed_count !== lastCompletedCount && view === 'history') {
      refreshDetail();
    }
    lastCompletedCount = completed_count;
  }

  function renderLivePage() {
    if (securityBar) {
      securityBar.hidden = !authState.unlocked || view === 'home';
    }
    renderPageActions();

    if (PROTECTED_VIEWS.has(view) && !authState.unlocked) {
      if (lockedVault) lockedVault.hidden = false;
      $('historyTools').hidden = true;
      if (archiveToolbar) archiveToolbar.hidden = true;
      $('historyPaging').hidden = true;
      records.replaceChildren();
      setMessage('');
      return;
    }
    if (lockedVault) lockedVault.hidden = true;

    if (!summary || !['transfers', 'storage'].includes(view)) return;
    if (view === 'transfers') {
      records.replaceChildren(...summary.active.map(file => activeRow(file, true)));
      const remaining = summary.active_count - summary.active.length;
      setMessage(summary.active_count
        ? (remaining > 0 ? 'Showing the 50 most recently updated transfers.' : '')
        : 'There are no unfinished transfers right now.');
    } else if (view === 'storage' && authState.unlocked) {
      const { total, used, free } = summary.storage;
      const uploadsBytes = summary.uploads_bytes ?? 0;
      const tempBytes = summary.temp_bytes ?? 0;
      const folderCount = summary.folder_count ?? 0;
      const percent = total ? Math.round((used * 100) / total) : 0;
      const usage = element('li', 'storage-overview');
      usage.append(meter(percent, 'Server disk usage'));
      records.replaceChildren(
        usage,
        record('check', 'Completed uploads', number.format(summary.completed_count) + ' file(s)' + (folderCount ? ' across ' + number.format(folderCount) + ' folder(s)' : ''), bytes(uploadsBytes), 'completed'),
        record('transfer', 'In-progress temp data', number.format(summary.active_count) + ' unfinished session(s)', bytes(tempBytes)),
        record('storage', 'Drive used space', percent + '% of drive capacity', bytes(used)),
        record('folder', 'Drive available space', 'Free space ready for uploads', bytes(free)),
        record('storage', 'Drive total capacity', 'Server storage volume', bytes(total)),
      );
      setMessage('');
    }
  }

  async function getJSON(url, options) {
    const res = await fetch(url, { cache: 'no-store', ...options });
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function refreshSummary() {
    if (summaryPending) return;
    summaryPending = true;
    try {
      summary = await getJSON('/dashboard');
      setLiveStatus(true);
      renderSummary();
    } catch {
      setLiveStatus(false);
      if (!summary) {
        $('recentMessage').textContent = 'Could not load transfer data.';
        $('storageAmount').textContent = 'Unavailable';
      }
      if (['transfers', 'storage'].includes(view) && (view === 'transfers' || authState.unlocked)) {
        setMessage(summary ? 'Reconnecting to live server… showing last snapshot.' : 'Could not load server data.');
      }
    } finally {
      summaryPending = false;
    }
  }

  function connectLiveStream() {
    if (typeof EventSource === 'undefined') return;
    clearTimeout(sseRetryTimer);
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    try {
      const es = new EventSource('/dashboard/events');
      eventSource = es;
      es.onopen = () => setLiveStatus(true);
      es.onmessage = event => {
        try {
          summary = JSON.parse(event.data);
          setLiveStatus(true);
          renderSummary();
        } catch {
          // Ignore malformed event frames
        }
      };
      es.onerror = () => {
        setLiveStatus(false);
        es.close();
        if (eventSource === es) eventSource = null;
        clearTimeout(sseRetryTimer);
        sseRetryTimer = setTimeout(connectLiveStream, 3000);
      };
    } catch {
      setLiveStatus(false);
    }
  }

  function fmtTime(s) {
    if (!Number.isFinite(s) || s <= 0) return '—';
    if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
    if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    if (s >= 60) return Math.floor(s / 60) + 'm ' + Math.floor(s % 60) + 's';
    return Math.round(s) + 's';
  }

  function syncSelectionUI() {
    const totalShown = currentListing.folders.length + currentListing.files.length;
    const selectedCount = selectedFolders.size + selectedFiles.size;
    if (chkSelectAll) {
      chkSelectAll.checked = totalShown > 0 && selectedCount === totalShown;
      chkSelectAll.indeterminate = selectedCount > 0 && selectedCount < totalShown;
    }
    if (btnDownloadSelected) {
      btnDownloadSelected.disabled = selectedCount === 0;
    }
    if (dlSelectedLabel) {
      dlSelectedLabel.textContent = selectedCount > 0 ? `Download Selected (${selectedCount})` : 'Download Selected';
    }
    if (dlFolderLabel) {
      const folderName = browsePath ? browsePath.split('/').pop() : 'All Uploads';
      dlFolderLabel.textContent = `Download ${folderName} (No Zip)`;
    }
  }

  function renderBreadcrumbs() {
    if (!archiveBreadcrumbs) return;
    const parts = browsePath ? browsePath.split('/') : [];
    const nodes = [];
    const rootBtn = element('button', 'crumb-btn', 'uploads');
    rootBtn.type = 'button';
    if (!parts.length) rootBtn.setAttribute('aria-current', 'location');
    rootBtn.addEventListener('click', () => {
      if (browsePath !== '') {
        browsePath = '';
        refreshDetail();
      }
    });
    nodes.push(rootBtn);

    let acc = '';
    parts.forEach((seg, idx) => {
      acc = acc ? acc + '/' + seg : seg;
      const target = acc;
      nodes.push(element('span', 'crumb-sep', '/'));
      const btn = element('button', 'crumb-btn', seg);
      btn.type = 'button';
      if (idx === parts.length - 1) btn.setAttribute('aria-current', 'location');
      btn.addEventListener('click', () => {
        if (browsePath !== target) {
          browsePath = target;
          refreshDetail();
        }
      });
      nodes.push(btn);
    });
    archiveBreadcrumbs.replaceChildren(...nodes);
  }

  function folderRow(folder) {
    const row = element('li', 'data-row selectable');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'row-check';
    cb.checked = selectedFolders.has(folder.path);
    cb.setAttribute('aria-label', 'Select folder ' + folder.name);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedFolders.add(folder.path);
      else selectedFolders.delete(folder.path);
      syncSelectionUI();
    });

    const detail = element('div');
    const openBtn = element('button', 'folder-link', folder.name);
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      search.value = '';
      browsePath = folder.path;
      refreshDetail();
    });
    const desc = `${number.format(folder.file_count)} file(s) · ${bytes(folder.size)}`;
    detail.append(openBtn, element('small', '', desc));

    const trailing = element('div', 'data-trailing');
    if (folder.modified) {
      trailing.append(element('span', 'data-value', date.format(new Date(folder.modified))));
    }
    const dlBtn = element('button', 'icon-btn download-btn');
    dlBtn.type = 'button';
    dlBtn.title = 'Download entire folder directly (No Zip)';
    dlBtn.setAttribute('aria-label', 'Download folder ' + folder.name);
    dlBtn.append(icon('download'));
    dlBtn.addEventListener('click', () => startDirectDownload({ folders: [folder.path], label: folder.name }));
    trailing.append(dlBtn);

    row.append(cb, icon('folder'), detail, trailing);
    return row;
  }

  function archiveFileRow(file, showPath) {
    const row = element('li', 'data-row selectable completed');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'row-check';
    cb.checked = selectedFiles.has(file.path);
    cb.setAttribute('aria-label', 'Select file ' + file.name);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedFiles.add(file.path);
      else selectedFiles.delete(file.path);
      syncSelectionUI();
    });

    const detailText = [
      showPath && file.name !== file.path ? file.path : '',
      bytes(file.size),
      'Ready to download',
    ].filter(Boolean).join(' · ');
    const detail = element('div');
    detail.append(element('strong', '', file.name), element('small', '', detailText));

    const trailing = element('div', 'data-trailing');
    if (file.modified) {
      trailing.append(element('span', 'data-value', date.format(new Date(file.modified))));
    }
    trailing.append(downloadLink(file.path, file.name));

    row.append(cb, icon('check'), detail, trailing);
    return row;
  }

  async function ensureSubDir(rootHandle, relSegments, dirCache) {
    let key = '';
    let dir = rootHandle;
    for (const seg of relSegments) {
      key = key ? key + '/' + seg : seg;
      let cached = dirCache.get(key);
      if (!cached) {
        cached = dir.getDirectoryHandle(seg, { create: true });
        dirCache.set(key, cached);
      }
      dir = await cached;
    }
    return dir;
  }

  let dlWakeLock = null;
  async function acquireDlWakeLock() {
    try {
      if ('wakeLock' in navigator && !dlWakeLock && document.visibilityState === 'visible') {
        dlWakeLock = await navigator.wakeLock.request('screen');
        dlWakeLock.addEventListener('release', () => { dlWakeLock = null; });
      }
    } catch { /* ignore */ }
  }
  function releaseDlWakeLock() {
    if (dlWakeLock) dlWakeLock.release().catch(() => {});
    dlWakeLock = null;
  }
  window.addEventListener('beforeunload', e => {
    if (dlState.active) {
      e.preventDefault();
      e.returnValue = 'A folder download is still in progress. Leave anyway?';
      return e.returnValue;
    }
  });

  function updateDownloadPanelUI() {
    if (!downloadPanel || !dlState.active) return;
    const now = performance.now();
    if (!dlState.paused) {
      dlState.samples.push({ t: now, b: dlState.netBytes });
      while (dlState.samples.length > 2 && now - dlState.samples[0].t > 6000) {
        dlState.samples.shift();
      }
    }
    let inflightSum = 0;
    dlState.inflight.forEach(v => { inflightSum += v; });
    const totalDoneBytes = Math.min(dlState.totalBytes, dlState.doneBytes + inflightSum);
    const pct = dlState.totalBytes > 0 ? Math.min(100, (totalDoneBytes / dlState.totalBytes) * 100) : 100;

    let speed = 0;
    if (!dlState.paused && dlState.samples.length >= 2) {
      const a = dlState.samples[0];
      const b = dlState.samples[dlState.samples.length - 1];
      const dt = (b.t - a.t) / 1000;
      if (dt > 0.3) speed = Math.max(0, (b.b - a.b) / dt);
    }

    dlBar.style.width = pct.toFixed(1) + '%';
    dlBar.className = dlState.paused ? 'bar paused' : 'bar';
    dlPct.textContent = pct.toFixed(pct < 10 ? 1 : 0) + '%';
    dlSpeed.textContent = dlState.paused ? 'Paused' : bytes(speed) + '/s';
    dlETA.textContent = (!dlState.paused && speed > 0)
      ? fmtTime((dlState.totalBytes - totalDoneBytes) / speed)
      : '—';
    dlFiles.textContent = `${dlState.doneFiles + dlState.skippedFiles}/${dlState.totalFiles}`;
    dlBytes.textContent = bytes(totalDoneBytes);
    dlBytesLbl.textContent = `of ${bytes(dlState.totalBytes)}`;
  }

  async function startDirectDownload({ folders = [], files = [], all = false, label = 'Selected Files' }) {
    if (dlState.active) {
      window.SanStreamUpload?.showToast?.('A folder download is already in progress', 'info');
      return;
    }

    let manifest;
    try {
      const res = await fetch('/files/manifest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folders, files, all, refresh: true }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      manifest = await res.json();
    } catch {
      window.SanStreamUpload?.showToast?.('Could not load file list from server', 'error');
      return;
    }

    if (!manifest.files || !manifest.files.length) {
      window.SanStreamUpload?.showToast?.('No files found in that selection', 'info');
      return;
    }

    // Fallback for browsers without File System Access API (Firefox/Safari or non-HTTPS remote)
    if (typeof window.showDirectoryPicker !== 'function') {
      const ok = window.confirm(
        `Zero-ZIP direct folder writing requires Chrome or Edge (on localhost or https://).\n\n` +
        `Download ${manifest.total_files} file(s) (${bytes(manifest.total_size)}) via standard browser downloads instead?`
      );
      if (!ok) return;
      for (let i = 0; i < manifest.files.length; i++) {
        const f = manifest.files[i];
        const a = document.createElement('a');
        a.href = '/files/download?' + new URLSearchParams({ path: f.path });
        a.download = f.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        await new Promise(r => setTimeout(r, 350));
      }
      window.SanStreamUpload?.showToast?.(`Started ${manifest.total_files} file download(s)`, 'success');
      return;
    }

    let rootDirHandle;
    try {
      rootDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        window.SanStreamUpload?.showToast?.('Could not access destination folder', 'error');
      }
      return;
    }

    // Strip common base path cleanly so selected subfolders land neatly inside chosen directory
    let stripPrefix = '';
    if (folders.length === 1 && !files.length && !all) {
      stripPrefix = folders[0].includes('/') ? folders[0].slice(0, folders[0].lastIndexOf('/') + 1) : '';
    } else if (!all && browsePath) {
      stripPrefix = browsePath + '/';
    }

    Object.assign(dlState, {
      active: true,
      paused: false,
      cancelled: false,
      abortCtrl: new AbortController(),
      totalFiles: manifest.total_files,
      doneFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      totalBytes: manifest.total_size,
      doneBytes: 0,
      inflight: new Map(),
      startTime: Date.now(),
      netBytes: 0,
      samples: [],
    });

    acquireDlWakeLock();
    downloadPanel.hidden = false;
    dlTitle.textContent = `Direct Folder Download · ${label}`;
    dlTargetLabel.textContent = `Saving directly to: ${rootDirHandle.name}/ (Zero-ZIP · byte-level resume enabled)`;
    dlStatusText.textContent = 'Starting parallel streams…';
    btnDlPause.textContent = 'Pause';
    btnDlPause.disabled = false;
    btnDlCancel.disabled = false;
    clearInterval(dlState.timer);
    dlState.timer = setInterval(updateDownloadPanelUI, 250);
    updateDownloadPanelUI();

    const queue = manifest.files.slice();
    const dirCache = new Map();
    const supportsAtomicMove = typeof window.FileSystemFileHandle !== 'undefined'
      && typeof window.FileSystemFileHandle.prototype.move === 'function';
    const CONCURRENCY = 4;

    async function downloadSingleItem(item) {
      const relPath = stripPrefix && item.path.startsWith(stripPrefix)
        ? item.path.slice(stripPrefix.length)
        : item.path;
      const parts = relPath.split('/').filter(Boolean);
      const fileName = parts.pop() || item.name;
      const targetDir = await ensureSubDir(rootHandleOrThrow(rootDirHandle), parts, dirCache);

      // 1) Torrent-style instant skip if final file already exists with exact byte size
      try {
        const existingHandle = await targetDir.getFileHandle(fileName, { create: false });
        const existingFile = await existingHandle.getFile();
        if (existingFile.size === item.size) {
          dlState.skippedFiles++;
          dlState.doneBytes += item.size;
          dlStatusText.textContent = `Skipped (already on disk): ${fileName}`;
          return;
        }
      } catch {
        // File does not exist yet
      }

      const workName = supportsAtomicMove ? `${fileName}.sanpart` : fileName;
      let hardFails = 0;

      for (;;) {
        while (dlState.paused && !dlState.cancelled) {
          await new Promise(r => setTimeout(r, 250));
        }
        if (dlState.cancelled) {
          if (supportsAtomicMove) {
            await targetDir.removeEntry(workName).catch(() => {});
          }
          return;
        }

        // 2) Check partial .sanpart file on disk for exact byte-offset HTTP Range resume!
        let resumeOffset = 0;
        if (item.size > 0) {
          try {
            const existingWork = await targetDir.getFileHandle(workName, { create: false });
            const wf = await existingWork.getFile();
            if (wf.size > 0 && wf.size < item.size) {
              resumeOffset = wf.size;
            } else if (wf.size === item.size && supportsAtomicMove) {
              await targetDir.removeEntry(fileName).catch(() => {});
              await existingWork.move(fileName);
              dlState.doneFiles++;
              dlState.doneBytes += item.size;
              return;
            }
          } catch {
            resumeOffset = 0;
          }
        }

        dlStatusText.textContent = resumeOffset > 0
          ? `Resuming (${bytes(resumeOffset)}) · ${item.name}`
          : `Downloading · ${item.name}`;
        dlState.inflight.set(item.path, resumeOffset);

        const fileAbort = new AbortController();
        const onGlobalAbort = () => fileAbort.abort();
        dlState.abortCtrl.signal.addEventListener('abort', onGlobalAbort, { once: true });

        let writable = null;
        let reader = null;
        let pausedBreak = false;
        try {
          const headers = resumeOffset > 0 ? { Range: `bytes=${resumeOffset}-` } : {};
          const res = await fetch('/files/download?' + new URLSearchParams({ path: item.path }), {
            headers,
            signal: fileAbort.signal,
            cache: 'no-store',
          });

          if (res.status === 416) {
            await targetDir.removeEntry(workName).catch(() => {});
            continue;
          }
          if (!res.ok) {
            const httpErr = new Error('HTTP ' + res.status);
            httpErr.status = res.status;
            throw httpErr;
          }
          if (resumeOffset > 0 && res.status !== 206) {
            resumeOffset = 0;
            dlState.inflight.set(item.path, 0);
          }

          const workHandle = await targetDir.getFileHandle(workName, { create: true });
          writable = await workHandle.createWritable({ keepExistingData: resumeOffset > 0 });
          if (resumeOffset > 0) {
            await writable.seek(resumeOffset);
          }

          if (item.size > 0 && res.body) {
            reader = res.body.getReader();
            let fileBytes = resumeOffset;
            for (;;) {
              if (dlState.cancelled) {
                await reader.cancel().catch(() => {});
                await writable.abort().catch(() => {});
                if (supportsAtomicMove) await targetDir.removeEntry(workName).catch(() => {});
                return;
              }
              if (dlState.paused) {
                // Flush partial bytes safely to disk & close connection cleanly so Cloudflare never times out while paused!
                pausedBreak = true;
                await reader.cancel().catch(() => {});
                await writable.close().catch(() => {});
                writable = null;
                break;
              }
              const { value, done } = await reader.read();
              if (done) break;
              if (value && value.byteLength) {
                await writable.write(value);
                fileBytes += value.byteLength;
                dlState.netBytes += value.byteLength;
                dlState.inflight.set(item.path, fileBytes);
              }
            }
          }

          if (pausedBreak) {
            continue;
          }

          if (writable) {
            await writable.close();
            writable = null;
          }

          if (supportsAtomicMove) {
            await targetDir.removeEntry(fileName).catch(() => {});
            await workHandle.move(fileName);
          }

          dlState.inflight.delete(item.path);
          dlState.doneFiles++;
          dlState.doneBytes += item.size;
          return;
        } catch (err) {
          if (writable) {
            // Close (not abort) when possible so already-written bytes are preserved for Range resume!
            await writable.close().catch(() => {});
          }
          if (dlState.cancelled) {
            dlState.inflight.delete(item.path);
            if (supportsAtomicMove) await targetDir.removeEntry(workName).catch(() => {});
            return;
          }
          if (dlState.paused) {
            continue;
          }
          const fatal = err && (err.status === 401 || err.status === 403 || err.status === 404);
          if (fatal || ++hardFails > 6) {
            dlState.inflight.delete(item.path);
            dlState.failedFiles++;
            return;
          }
          dlStatusText.textContent = `Reconnecting (${hardFails}/6) · ${item.name}`;
          await new Promise(r => setTimeout(r, Math.min(15000, 1500 * 2 ** (hardFails - 1))));
        } finally {
          dlState.abortCtrl.signal.removeEventListener('abort', onGlobalAbort);
        }
      }
    }

    function rootHandleOrThrow(h) { return h; }

    async function dlWorker() {
      while (queue.length > 0 && !dlState.cancelled) {
        while (dlState.paused && !dlState.cancelled) {
          await new Promise(r => setTimeout(r, 250));
        }
        if (dlState.cancelled) return;
        const item = queue.shift();
        if (!item) return;
        await downloadSingleItem(item);
      }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, dlWorker));

    releaseDlWakeLock();
    clearInterval(dlState.timer);
    dlState.active = false;
    btnDlPause.disabled = true;

    if (dlState.cancelled) {
      dlBar.className = 'bar cancelled';
      dlStatusText.textContent = 'Folder download cancelled';
      window.SanStreamUpload?.showToast?.('Download cancelled', 'info');
    } else {
      dlBar.style.width = '100%';
      dlBar.className = 'bar done';
      dlPct.textContent = '100%';
      dlSpeed.textContent = 'Done';
      dlETA.textContent = '0s';
      const summaryMsg = `Complete: ${dlState.doneFiles} downloaded, ${dlState.skippedFiles} skipped` +
        (dlState.failedFiles ? `, ${dlState.failedFiles} failed` : '');
      dlStatusText.textContent = summaryMsg;
      window.SanStreamUpload?.showToast?.('✅ ' + summaryMsg, dlState.failedFiles ? 'error' : 'success');
    }
  }

  async function refreshDetail() {
    const requestedView = view;
    if (!['history', 'devices'].includes(requestedView)) return;
    if (!authState.unlocked) {
      renderLivePage();
      return;
    }
    detailRequest?.abort();
    const controller = new AbortController();
    detailRequest = controller;
    const options = { signal: controller.signal };
    try {
      if (requestedView === 'history') {
        const forceRefresh = browseForceRefresh;
        browseForceRefresh = false;
        const params = new URLSearchParams({
          path: browsePath,
          search: search.value,
          refresh: forceRefresh ? 'true' : 'false',
        });
        const data = await getJSON('/files/browse?' + params, options);
        if (controller.signal.aborted) return;

        currentListing = data;
        if (archiveToolbar) archiveToolbar.hidden = false;
        $('historyPaging').hidden = true;
        renderBreadcrumbs();

        const rows = [
          ...(data.folders || []).map(fld => folderRow(fld)),
          ...(data.files || []).map(file => archiveFileRow(file, !!data.search)),
        ];
        records.replaceChildren(...rows);
        syncSelectionUI();

        setMessage(rows.length
          ? ''
          : data.search
            ? 'No files match your search.'
            : 'This folder is empty. Uploaded or manually pasted files will appear here.');
      } else {
        if (archiveToolbar) archiveToolbar.hidden = true;
        const devices = await getJSON('/dashboard/devices', options);
        if (controller.signal.aborted) return;
        records.replaceChildren(...devices.map(device => record(
          'device',
          device.label,
          device.id === deviceId ? 'This browser · Online now' : 'Connected browser',
          date.format(new Date(device.seen * 1000))
        )));
        setMessage(devices.length ? '' : 'No browsers are currently registered.');
      }
    } catch (error) {
      if (error.status === 401) {
        authState.unlocked = false;
        syncAuthIndicators();
        renderLivePage();
        openPasscodePrompt(requestedView);
        return;
      }
      if (error.name !== 'AbortError' && !controller.signal.aborted) {
        $('historyPaging').hidden = true;
        setMessage('Could not load ' + requestedView + '.');
      }
    }
  }

  function route(moveFocus) {
    const hash = location.hash.slice(1);
    view = Object.hasOwn(views, hash) ? hash : 'home';
    const isHome = view === 'home';
    const isTransfers = view === 'transfers';
    detailRequest?.abort();
    clearTimeout(searchTimer);
    if (organization) organization.open = false;

    if (applyInviteGateVisibility()) return;

    $('hero').hidden = !isHome;
    page.hidden = isHome;
    $('dashboardGrid').hidden = !isHome && !isTransfers;
    $('dashboardGrid').classList.toggle('transfers-layout', isTransfers);
    $('uploadControls').hidden = !isHome && !isTransfers;
    homePanels.forEach(panel => { panel.hidden = !isHome; });
    navLinks.forEach(link => {
      if (link.dataset.nav === view) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    document.title = isHome ? BASE_TITLE : views[view][0] + ' — ' + BASE_TITLE;

    if (!isHome) {
      $('pageTitle').textContent = views[view][0];
      $('pageDescription').textContent = views[view][1];

      if (PROTECTED_VIEWS.has(view) && !authState.unlocked) {
        if (securityBar) securityBar.hidden = true;
        $('historyTools').hidden = true;
        if (archiveToolbar) archiveToolbar.hidden = true;
        $('historyPaging').hidden = true;
        records.replaceChildren();
        setMessage('');
        if (lockedVault) lockedVault.hidden = false;
        openPasscodePrompt(view);
      } else {
        if (lockedVault) lockedVault.hidden = true;
        if (securityBar) securityBar.hidden = !authState.unlocked;
        $('historyTools').hidden = view !== 'history';
        if (archiveToolbar) archiveToolbar.hidden = view !== 'history';
        $('historyPaging').hidden = true;
        records.replaceChildren();
        setMessage('Loading…');
        renderLivePage();
        refreshDetail();
      }
    } else {
      if (pageActions) pageActions.hidden = true;
      if (securityBar) securityBar.hidden = true;
      if (lockedVault) lockedVault.hidden = true;
      if (archiveToolbar) archiveToolbar.hidden = true;
    }

    if (moveFocus) {
      window.scrollTo(0, 0);
      if (!isHome && (!PROTECTED_VIEWS.has(view) || authState.unlocked)) {
        $('pageTitle').focus({ preventScroll: true });
      }
    }
    refreshSummary();
  }

  function getDeviceId() {
    const values = crypto.getRandomValues(new Uint8Array(16));
    values[6] = (values[6] & 15) | 64;
    values[8] = (values[8] & 63) | 128;
    const hex = Array.from(values, value => value.toString(16).padStart(2, '0')).join('');
    const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    try {
      const stored = localStorage.getItem('sanstream-device-id');
      if (stored && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(stored)) return stored;
      localStorage.setItem('sanstream-device-id', id);
    } catch {
      return id;
    }
    return id;
  }

  function deviceLabel() {
    const ua = navigator.userAgent;
    const browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' :
      /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser';
    const platform = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' :
      /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
    return platform ? browser + ' on ' + platform : browser;
  }

  const deviceId = getDeviceId();
  async function heartbeat() {
    const body = new URLSearchParams({ label: deviceLabel() });
    try {
      await getJSON('/dashboard/devices/' + deviceId, { method: 'POST', body });
      if (view === 'devices' && authState.unlocked) refreshDetail();
    } catch {
      // Retried on next interval
    }
  }

  // Intercept protected navigation links (#history, #devices, #storage) while locked
  // so clicking History asks for the passcode right away without losing current view!
  document.addEventListener('click', event => {
    const anchor = event.target.closest('a[href^="#"]');
    if (!anchor) return;
    const targetHash = anchor.getAttribute('href').slice(1);
    if (PROTECTED_VIEWS.has(targetHash) && !authState.unlocked) {
      event.preventDefault();
      openPasscodePrompt(targetHash);
    }
  });

  // Passcode modal events
  passcodeForm?.addEventListener('submit', handlePasscodeSubmit);
  passcodeInput?.addEventListener('input', clearPasscodeError);
  btnTogglePasscode?.addEventListener('click', () => {
    setPasscodeMasked(passcodeInput.type !== 'password');
    passcodeInput.focus();
  });
  btnPasscodeCancel?.addEventListener('click', () => {
    pendingUnlockHash = null;
    clearPasscodeError();
    setPasscodeMasked(true);
    passcodeDialog.close();
  });
  passcodeDialog?.addEventListener('close', () => {
    passcodeDialog.returnValue = '';
    setPasscodeMasked(true);
  });

  // Security & Lock buttons
  btnVaultUnlock?.addEventListener('click', () => openPasscodePrompt(view));
  btnGateUnlock?.addEventListener('click', () => openPasscodePrompt('home'));
  btnLockAdmin?.addEventListener('click', lockAdminVault);
  btnMenuAuth?.addEventListener('click', () => {
    if (organization) organization.open = false;
    if (authState.unlocked) lockAdminVault();
    else openPasscodePrompt('history');
  });
  chkInviteOnly?.addEventListener('change', toggleInviteOnly);
  btnCopyInvite?.addEventListener('click', copyInviteLink);
  btnRotateInvite?.addEventListener('click', rotateInviteLink);

  // Archive browser & direct folder download controls
  btnRefreshArchive?.addEventListener('click', () => {
    browseForceRefresh = true;
    refreshDetail();
    refreshSummary();
    window.SanStreamUpload?.showToast?.('Refreshed uploads folder', 'info');
  });
  chkSelectAll?.addEventListener('change', () => {
    const check = chkSelectAll.checked;
    currentListing.folders.forEach(f => {
      if (check) selectedFolders.add(f.path);
      else selectedFolders.delete(f.path);
    });
    currentListing.files.forEach(f => {
      if (check) selectedFiles.add(f.path);
      else selectedFiles.delete(f.path);
    });
    records.querySelectorAll('.row-check').forEach(el => { el.checked = check; });
    syncSelectionUI();
  });
  btnDownloadSelected?.addEventListener('click', () => {
    startDirectDownload({
      folders: [...selectedFolders],
      files: [...selectedFiles],
      label: `${selectedFolders.size + selectedFiles.size} Selected Item(s)`,
    });
  });
  btnDownloadFolder?.addEventListener('click', () => {
    if (browsePath) {
      startDirectDownload({ folders: [browsePath], label: browsePath.split('/').pop() });
    } else {
      startDirectDownload({ all: true, label: 'All Uploads' });
    }
  });
  btnDlPause?.addEventListener('click', () => {
    if (!dlState.active) return;
    dlState.paused = !dlState.paused;
    btnDlPause.textContent = dlState.paused ? 'Resume' : 'Pause';
    dlStatusText.textContent = dlState.paused ? 'Download paused' : 'Resuming…';
    updateDownloadPanelUI();
  });
  btnDlCancel?.addEventListener('click', () => {
    if (!dlState.active) {
      downloadPanel.hidden = true;
      return;
    }
    dlState.cancelled = true;
    dlState.paused = false;
    dlState.abortCtrl?.abort();
  });

  // Hero "Upload Now" smart action
  $('uploadNow').addEventListener('click', () => {
    const uploaderCard = $('uploader');
    if (successScreen.classList.contains('show')) {
      window.SanStreamUpload?.resetAll?.(true);
    }
    if (window.SanStreamUpload?.isPaused?.()) {
      window.SanStreamUpload.togglePause();
      uploaderCard?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    if (!window.SanStreamUpload?.isRunning?.() && window.SanStreamUpload?.hasQueued?.()) {
      window.SanStreamUpload.startUpload();
      uploaderCard?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    uploaderCard?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    $('fileInput')?.click();
  });

  // Light-dismiss & Escape key for top-right ALP Astrology organization menu
  document.addEventListener('click', event => {
    if (organization?.open && !organization.contains(event.target)) {
      organization.open = false;
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && organization?.open) {
      organization.open = false;
      organization.querySelector('summary')?.focus();
    }
  });

  $('guideToggle').addEventListener('click', () => {
    const expand = !guideItems.every(item => item.open);
    guideItems.forEach(item => { item.open = expand; });
  });
  guideItems.forEach(item => item.addEventListener('toggle', () => {
    const expanded = guideItems.every(section => section.open);
    $('guideToggle').setAttribute('aria-expanded', expanded);
    $('guideToggle').setAttribute('aria-label', expanded ? 'Collapse transfer guide' : 'Expand transfer guide');
  }));

  search.addEventListener('input', () => {
    offset = 0;
    clearTimeout(searchTimer);
    detailRequest?.abort();
    searchTimer = setTimeout(refreshDetail, 180);
  });
  $('historyPrev').addEventListener('click', () => { offset = Math.max(0, offset - pageSize); refreshDetail(); });
  $('historyNext').addEventListener('click', () => { offset += pageSize; refreshDetail(); });

  window.addEventListener('sanstream:local-change', event => {
    localState = event.detail || localState;
    if (summary) renderSummary();
  });
  window.addEventListener('hashchange', () => route(true));
  window.addEventListener('online', () => { connectLiveStream(); refreshSummary(); refreshDetail(); heartbeat(); });
  window.addEventListener('drop', event => {
    if (event.dataTransfer?.files.length && !['home', 'transfers'].includes(view)) location.hash = 'transfers';
  }, { capture: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      if (!eventSource || eventSource.readyState === EventSource.CLOSED) connectLiveStream();
      refreshSummary();
      refreshDetail();
      heartbeat();
    }
  });
  new MutationObserver(() => refreshSummary()).observe(statusDot, { attributes: true, attributeFilter: ['class'] });

  setInterval(() => {
    if (!document.hidden) {
      if (!eventSource || eventSource.readyState !== EventSource.OPEN) refreshSummary();
      if (view === 'devices' && authState.unlocked) refreshDetail();
    }
  }, 6000);
  setInterval(heartbeat, 30000);

  // Initialize auth status first, then route & connect real-time stream
  (async () => {
    await syncAuthStatus();
    route(false);
    connectLiveStream();
    heartbeat();
  })();
})();
