(() => {
  const BASE_TITLE = 'SanServer | ALP Astrology';
  const PROTECTED_VIEWS = new Set(['history', 'devices', 'storage']);
  const views = {
    home: null,
    transfers: ['Transfers', 'Monitor your unfinished uploads. Re-select the same files below to resume an interrupted transfer.'],
    history: ['History', 'Completed files and folders securely stored on the ALP Astrology server.'],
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
        $('historyPrev').disabled = true;
        $('historyNext').disabled = true;
        const params = new URLSearchParams({ search: search.value, offset, limit: pageSize });
        const { files, total } = await getJSON('/dashboard/history?' + params, options);
        if (controller.signal.aborted) return;
        if (offset && offset >= total) {
          offset = Math.max(0, Math.ceil(total / pageSize) - 1) * pageSize;
          refreshDetail();
          return;
        }
        records.replaceChildren(...files.map(file => completedRow(file, true)));
        setMessage(total ? '' : search.value.trim() ? 'No completed uploads match your search.' : 'No completed uploads yet.');
        $('historyPaging').hidden = total <= pageSize;
        $('historyPrev').disabled = offset === 0;
        $('historyNext').disabled = offset + files.length >= total;
        $('historyRange').textContent = (offset + 1) + '–' + (offset + files.length) + ' of ' + total;
      } else {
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
        $('historyPaging').hidden = true;
        records.replaceChildren();
        setMessage('');
        if (lockedVault) lockedVault.hidden = false;
        openPasscodePrompt(view);
      } else {
        if (lockedVault) lockedVault.hidden = true;
        if (securityBar) securityBar.hidden = !authState.unlocked;
        $('historyTools').hidden = view !== 'history';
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
