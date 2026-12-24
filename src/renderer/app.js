'use strict';
const $ = (id) => document.getElementById(id);
const QUALITY = {
  low: { maxWidth: 960, maxHeight: 540, maxFps: 15, maxBitrate: 800000 },
  balanced: { maxWidth: 1280, maxHeight: 720, maxFps: 30, maxBitrate: 2500000 },
  high: { maxWidth: 1920, maxHeight: 1080, maxFps: 30, maxBitrate: 6000000 },
  max: { maxWidth: 3840, maxHeight: 2160, maxFps: 60, maxBitrate: 12000000 },
};
let state = null;
let displays = [];
let selectedDevice = null; // {ip, port, name}
let incomingTimer = null;
let settingsOpen = false;

// ---- host WebRTC ----
let hostPc = null, hostDc = null, hostStream = null, hostIceQueue = [];
// ---- controller WebRTC ----
let ctrlPc = null, ctrlDc = null, ctrlIceQueue = [], ctrlRemoteSet = false;
let sessionInfo = { viewOnly: false, clipboard: true, inputAvailable: true };
let statsTimer = null, lastBytes = 0, lastStatsAt = 0, pingTimer = null, pingSentAt = 0, pingMs = null;
const pressedKeys = new Set();

function toast(text, ms = 3400) {
  const el = $('toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}
function osLabel(osName) {
  return { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[osName] || osName || '';
}
function showView(name) {
  for (const v of ['home', 'session']) {
    $('view-' + v).classList.toggle('hidden', v !== name);
  }
}

// Settings popup over the one main UI (small circular gear, no tab/page).
function openSettings() {
  if (settingsOpen) return;
  settingsOpen = true;
  releasePressedKeys(); // never leave a remote key stuck while typing here
  const modal = $('settings-modal');
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
  $('settings-close').focus();
}
function closeSettings() {
  if (!settingsOpen) return;
  settingsOpen = false;
  const modal = $('settings-modal');
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
  $('settings-gear').focus();
}
function bindSettingsPopup() {
  $('settings-gear').addEventListener('click', openSettings);
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-modal').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (!settingsOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSettings();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = [...$('settings-modal').querySelectorAll(
      'button, input, select, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }, true);
}

// ---- state rendering ------------------------------------------------------
function render() {
  if (!state) return;
  const s = state.settings;
  const setIfIdle = (id, value) => { const el = $(id); if (document.activeElement !== el) el.value = value; };
  setIfIdle('device-name', s.deviceName);
  setIfIdle('settings-name', s.deviceName);
  $('host-enabled').checked = s.hostEnabled;
  $('settings-host-enabled').checked = s.hostEnabled;
  $('view-only').checked = s.viewOnly;
  $('settings-view-only').checked = s.viewOnly;
  $('clipboard-enabled').checked = s.clipboardEnabled;
  $('settings-clipboard').checked = s.clipboardEnabled;
  $('settings-quality').value = s.quality;
  if (document.activeElement !== $('quality-select')) $('quality-select').value = s.quality;
  $('share-on').classList.toggle('hidden', !s.hostEnabled);
  $('share-off').classList.toggle('hidden', s.hostEnabled);
  $('pairing-code').textContent = state.host.code || '------';
  $('host-ip').textContent = state.host.ips.length ? state.host.ips.join('  ·  ') : 'No network found';
  const err = $('host-error');
  err.textContent = state.host.error || '';
  err.classList.toggle('hidden', !state.host.error);
  $('input-status').textContent = !s.hostEnabled ? '' : state.host.inputAvailable
    ? 'Input helper ready — accepted controllers can really move the mouse and type.'
    : 'Input helper not ready: ' + (state.host.inputError || 'starting…') +
      ' Sessions will be view-only until this is fixed.';
  $('about-line').textContent = `Pairvelo ${state.version} · ${osLabel(state.platform)} · Free and open source (MIT). No account, no cloud.`;

  // host session banner
  const banner = $('host-session-banner');
  banner.classList.toggle('hidden', !state.host.sessionActive);
  if (state.host.sessionActive && state.host.peer) {
    $('host-session-text').textContent =
      `${state.host.peer.name} is ${s.viewOnly ? 'viewing' : 'controlling'} this device`;
  }
  $('host-send-clipboard').disabled = !s.clipboardEnabled;

  renderSavedDevices();
  renderTrustedDevices();
  renderDevices();
  renderPermissionHelp();
}

function lastConnectedLabel(t) {
  if (!t) return 'Not connected yet';
  const mins = Math.round((Date.now() - t) / 60000);
  if (mins < 1) return 'Last connected just now';
  if (mins < 60) return `Last connected ${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `Last connected ${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'Last connected yesterday' : `Last connected ${days} days ago`;
}
function iconButton(label, path, extraClass = '') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'mini-icon-btn ' + extraClass;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">` +
    `<path d="${path}" fill="none" stroke="currentColor" stroke-width="2" ` +
    `stroke-linecap="round" stroke-linejoin="round"></path></svg>`;
  return btn;
}
const PENCIL_PATH = 'M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z';
const TRASH_PATH = 'M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6';

function renderSavedDevices() {
  const list = $('saved-list');
  const saved = state.settings.savedDevices || [];
  list.innerHTML = '';
  if (!saved.length) {
    list.innerHTML = '<div class="empty">No saved devices yet.<br>' +
      'Devices you connect to appear here for one-tap reconnect — ' +
      'or add one yourself with Add device.</div>';
    return;
  }
  const seenById = new Map((state.devices || []).map((d) => [d.id, d]));
  for (const d of saved) {
    const seen = seenById.get(d.id);
    const status = seen ? (seen.sharing === false ? 'sharing-off' : 'online') : 'not-seen';
    const statusLabel = { online: 'Online', 'sharing-off': 'Sharing off', 'not-seen': 'Not seen' }[status];
    const row = document.createElement('div');
    row.className = 'saved-device';
    row.dataset.savedId = d.id;
    const dot = document.createElement('span');
    dot.className = 'dot ' + status;
    const main = document.createElement('div');
    main.className = 'saved-main';
    const name = document.createElement('div');
    name.className = 'saved-name';
    name.textContent = d.name;
    const meta = document.createElement('div');
    meta.className = 'saved-meta';
    meta.textContent = [osLabel(d.os), seen ? seen.ip : d.ip, lastConnectedLabel(d.lastConnectedAt)]
      .filter(Boolean).join(' · ');
    main.append(name, meta);
    const pill = document.createElement('span');
    pill.className = 'status-pill ' + status;
    pill.textContent = statusLabel;
    const actions = document.createElement('div');
    actions.className = 'saved-actions';
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'btn small primary saved-connect';
    connectBtn.textContent = d.hasToken ? 'Reconnect' : 'Connect';
    connectBtn.disabled = status === 'sharing-off';
    connectBtn.addEventListener('click', () => connectSaved(d));
    const renameBtn = iconButton(`Rename ${d.name}`, PENCIL_PATH);
    renameBtn.addEventListener('click', () => openDeviceForm('rename', d));
    const removeBtn = iconButton(`Remove ${d.name}`, TRASH_PATH, 'danger');
    removeBtn.addEventListener('click', async () => {
      const r = await window.pairvelo.removeSavedDevice(d.id);
      state = r.state; render();
      toast(`${d.name} removed from saved devices.`);
    });
    actions.append(connectBtn, renameBtn, removeBtn);
    row.append(dot, main, pill, actions);
    list.appendChild(row);
  }
}

async function connectSaved(d) {
  $('connect-status').textContent = `Connecting to ${d.name}…`;
  const r = await window.pairvelo.connectSaved(d.id);
  if (r.ok) {
    $('connect-btn').textContent = 'Cancel';
    return;
  }
  // No token yet (or trust gone): fall back to the pairing code, prefilled.
  selectedDevice = { ip: r.ip || d.ip, port: r.port || d.port, name: d.name, savedId: d.id };
  $('manual-ip').value = selectedDevice.ip;
  $('connect-status').textContent = r.error || 'Could not connect.';
  if (r.needsCode) $('connect-code').focus();
}

let deviceFormMode = 'add'; // 'add' | 'rename'
let deviceFormId = '';
function openDeviceForm(mode, device = null) {
  deviceFormMode = mode;
  deviceFormId = device ? device.id : '';
  $('device-form-name').value = device ? device.name : '';
  $('device-form-ip').value = device ? device.ip : '';
  $('device-form-ip-row').classList.toggle('hidden', mode === 'rename');
  $('device-form-save').textContent = mode === 'rename' ? 'Save name' : 'Save device';
  $('device-form-error').classList.add('hidden');
  $('device-form').classList.remove('hidden');
  $('device-form-name').focus();
  $('device-form-name').select();
}
function closeDeviceForm() {
  $('device-form').classList.add('hidden');
  deviceFormId = '';
}
function bindSavedDevices() {
  $('add-device-btn').addEventListener('click', () => openDeviceForm('add'));
  $('device-form-cancel').addEventListener('click', closeDeviceForm);
  $('device-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('device-form-name').value.trim();
    const r = deviceFormMode === 'rename'
      ? await window.pairvelo.renameSavedDevice(deviceFormId, name)
      : await window.pairvelo.addSavedDevice({ name, ip: $('device-form-ip').value.trim() });
    if (!r.ok) {
      const err = $('device-form-error');
      err.textContent = r.error || 'Could not save that device.';
      err.classList.remove('hidden');
      return;
    }
    state = r.state;
    closeDeviceForm();
    render();
    toast(deviceFormMode === 'rename' ? 'Device renamed.' : 'Device saved. Connect with its pairing code the first time.');
  });
}

function renderTrustedDevices() {
  const list = $('trusted-list');
  const trusted = state.settings.trustedDevices || [];
  list.innerHTML = '';
  if (!trusted.length) {
    list.innerHTML = '<div class="empty">No trusted devices yet.<br>' +
      'After someone pairs with this computer once, they appear here.</div>';
    return;
  }
  for (const d of trusted) {
    const row = document.createElement('div');
    row.className = 'trusted-device';
    const main = document.createElement('div');
    main.className = 'saved-main';
    const name = document.createElement('div');
    name.className = 'saved-name';
    name.textContent = d.name;
    const meta = document.createElement('div');
    meta.className = 'saved-meta';
    meta.textContent = [osLabel(d.os), lastConnectedLabel(d.lastConnectedAt)]
      .filter(Boolean).join(' · ');
    main.append(name, meta);
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'btn small danger';
    revoke.textContent = 'Revoke';
    revoke.addEventListener('click', async () => {
      const r = await window.pairvelo.revokeTrustedDevice(d.id);
      state = r.state; render();
      toast(`${d.name} can no longer reconnect without the pairing code.`);
    });
    row.append(main, revoke);
    list.appendChild(row);
  }
}

function renderDevices() {
  const list = $('device-list');
  const devices = (state ? state.devices : []).filter((d) => d.sharing !== false);
  if (!devices.length) {
    list.innerHTML = '<div class="empty">No devices found yet.<br>Open Pairvelo on the other computer, same Wi-Fi, with Share turned on.</div>';
    return;
  }
  list.innerHTML = '';
  for (const d of devices) {
    const btn = document.createElement('button');
    btn.className = 'device' + (selectedDevice && selectedDevice.ip === d.ip && selectedDevice.port === d.port ? ' selected' : '');
    const dot = document.createElement('span'); dot.className = 'dot';
    const name = document.createElement('span'); name.textContent = d.name;
    const meta = document.createElement('span'); meta.className = 'meta';
    meta.textContent = `${osLabel(d.os)}\n${d.ip}`;
    meta.style.whiteSpace = 'pre-line';
    btn.append(dot, name, meta);
    btn.addEventListener('click', () => {
      const savedMatch = (state.settings.savedDevices || []).find((s) => s.id === d.id);
      selectedDevice = { ip: d.ip, port: d.port, name: d.name, savedId: savedMatch ? savedMatch.id : '' };
      $('manual-ip').value = d.ip;
      renderDevices();
      $('connect-code').focus();
      $('connect-status').textContent = `Selected ${d.name}. Enter its pairing code, then Connect.`;
    });
    list.appendChild(btn);
  }
}
function renderPermissionHelp() {
  if (!state || renderPermissionHelp._done === state.platform) return;
  renderPermissionHelp._done = state.platform;
  const box = $('permission-help');
  box.innerHTML = '';
  const block = (html, buttons = []) => {
    const div = document.createElement('div');
    div.className = 'help-block';
    div.innerHTML = html;
    for (const [label, kind] of buttons) {
      const b = document.createElement('button');
      b.className = 'btn small';
      b.textContent = label;
      b.addEventListener('click', async () => {
        const r = await window.pairvelo.openPermissionSettings(kind);
        if (!r.ok) toast('Could not open system settings from here.');
      });
      div.appendChild(document.createElement('br'));
      div.appendChild(b);
    }
    box.appendChild(div);
  };
  if (state.platform === 'darwin') {
    block('<strong>macOS permissions.</strong> To share this Mac, allow Pairvelo under ' +
      '<strong>Screen Recording</strong> (so the other device can see the screen) and ' +
      '<strong>Accessibility</strong> (so it can move the mouse and type). ' +
      'macOS may ask you to restart Pairvelo after changing these.',
      [['Open Screen Recording settings', 'screen'], ['Open Accessibility settings', 'accessibility']]);
  } else if (state.platform === 'win32') {
    block('<strong>Windows firewall.</strong> The first time you share, Windows may ask to allow ' +
      'Pairvelo on <strong>private networks</strong> — allow it, or other devices cannot reach this PC. ' +
      'The login screen and UAC prompts cannot be controlled remotely (Windows blocks that).',
      [['Open firewall settings', 'firewall']]);
  } else {
    block('<strong>Linux notes.</strong> On X11, sharing and control work directly. On Wayland, ' +
      'your desktop will show its own screen-picker when a session starts, and input control ' +
      'depends on your compositor supporting virtual input (some, like GNOME, block it — ' +
      'the session then stays view-only and Pairvelo says so). If control does not ' +
      'work on Wayland, logging into an X11 session is the reliable fallback.');
  }
  block('<strong>Same network.</strong> Both devices must be on the same Wi-Fi/LAN. ' +
    'Guest Wi-Fi and some routers block device-to-device traffic ("AP isolation") — ' +
    'if no devices appear, try the manual IP address, then check that router setting.');
}
setInterval(() => {
  if (!state || !state.host.code) return;
  const left = Math.max(0, Math.round((state.host.codeExpiresAt - Date.now()) / 1000));
  $('code-note').textContent = left > 0
    ? `Changes in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} and after each session.`
    : 'Refreshing code…';
}, 1000);

// ---- settings wiring --------------------------------------------------------
async function updateSettings(partial) {
  state = await window.pairvelo.updateSettings(partial);
  render();
  $('settings-saved').textContent = 'Saved.';
  clearTimeout(updateSettings._t);
  updateSettings._t = setTimeout(() => { $('settings-saved').textContent = ''; }, 1600);
}
function bindSettings() {
  $('host-enabled').addEventListener('change', (e) => updateSettings({ hostEnabled: e.target.checked }));
  $('settings-host-enabled').addEventListener('change', (e) => updateSettings({ hostEnabled: e.target.checked }));
  $('view-only').addEventListener('change', (e) => updateSettings({ viewOnly: e.target.checked }));
  $('settings-view-only').addEventListener('change', (e) => updateSettings({ viewOnly: e.target.checked }));
  $('clipboard-enabled').addEventListener('change', (e) => updateSettings({ clipboardEnabled: e.target.checked }));
  $('settings-clipboard').addEventListener('change', (e) => updateSettings({ clipboardEnabled: e.target.checked }));
  $('settings-quality').addEventListener('change', (e) => updateSettings({ quality: e.target.value }));
  for (const id of ['device-name', 'settings-name']) {
    $(id).addEventListener('change', (e) => {
      const name = e.target.value.trim();
      if (name) updateSettings({ deviceName: name });
      else render();
    });
  }
  $('rotate-code').addEventListener('click', async () => { state = await window.pairvelo.rotateCode(); render(); });
  $('copy-code').addEventListener('click', async () => {
    await window.pairvelo.clipboardWrite(state.host.code);
    toast('Pairing code copied.');
  });
  $('copy-ip').addEventListener('click', async () => {
    if (state.host.ips.length) { await window.pairvelo.clipboardWrite(state.host.ips[0]); toast('IP address copied.'); }
  });
  $('refresh-devices').addEventListener('click', async () => {
    $('connect-status').textContent = 'Looking for devices…';
    await window.pairvelo.refreshDiscovery();
    setTimeout(() => { $('connect-status').textContent = ''; }, 1200);
  });
  $('host-stop').addEventListener('click', () => window.pairvelo.stopHostSession());
  $('host-send-clipboard').addEventListener('click', () => sendClipboard(hostDc));
}

// ---- displays ---------------------------------------------------------------
async function loadDisplays() {
  displays = await window.pairvelo.listDisplays();
  const select = $('display-select');
  select.innerHTML = '';
  if (!displays.length) {
    const opt = document.createElement('option');
    opt.textContent = 'No display found (permission needed?)';
    opt.value = '';
    select.appendChild(opt);
    $('display-thumb').classList.add('hidden');
    return;
  }
  for (const d of displays) {
    const opt = document.createElement('option');
    opt.value = d.sourceId;
    const size = d.bounds ? ` · ${d.bounds.width}×${d.bounds.height}` : '';
    opt.textContent = d.name + size + (d.primary ? ' · main' : '');
    select.appendChild(opt);
  }
  const preferred = displays.find((d) => d.displayId === state.settings.displayId) ||
    displays.find((d) => d.primary) || displays[0];
  select.value = preferred.sourceId;
  await applyDisplaySelection();
}
async function applyDisplaySelection() {
  const d = displays.find((x) => x.sourceId === $('display-select').value);
  if (!d) return;
  await window.pairvelo.setDisplay(d.sourceId, d.displayId);
  if (hostPc) startHostRtc(); // switch the live stream to the new display
  if (d.thumbnail) {
    $('display-thumb-img').src = d.thumbnail;
    $('display-thumb').classList.remove('hidden');
  } else {
    $('display-thumb').classList.add('hidden');
  }
}

// ---- clipboard ---------------------------------------------------------------
async function sendClipboard(dc) {
  if (!dc || dc.readyState !== 'open') { toast('No active session to send clipboard to.'); return; }
  if (!state.settings.clipboardEnabled) { toast('Clipboard sharing is turned off in settings.'); return; }
  const r = await window.pairvelo.clipboardRead();
  if (!r.ok) { toast(r.error || 'Could not read clipboard.'); return; }
  if (!r.text) { toast('Clipboard is empty.'); return; }
  dc.send(JSON.stringify({ t: 'clipboard', text: r.text }));
  toast('Clipboard sent.');
}
async function receiveClipboard(text) {
  if (!state.settings.clipboardEnabled) return;
  if (typeof text !== 'string' || text.length > 32768) return;
  await window.pairvelo.clipboardWrite(text);
  toast('Clipboard received from the other device.');
}

// ---- host WebRTC --------------------------------------------------------------
async function startHostRtc() {
  stopHostRtc();
  hostPc = new RTCPeerConnection({ iceServers: [] });
  hostIceQueue = [];
  hostDc = hostPc.createDataChannel('pairvelo', { ordered: true });
  hostDc.onmessage = (e) => onHostDataMessage(e.data);
  hostPc.onicecandidate = (e) => {
    window.pairvelo.sendSignal('host', { t: 'ice', candidate: e.candidate ? e.candidate.toJSON() : null });
  };
  hostPc.onconnectionstatechange = () => {
    if (hostPc && ['failed', 'closed'].includes(hostPc.connectionState)) {
      toast('Session connection ended.');
    }
  };
  try {
    hostStream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } }, audio: false,
    });
  } catch (err) {
    toast('Screen capture was blocked or cancelled. Check screen-recording permission, then try again.');
    await window.pairvelo.stopHostSession();
    stopHostRtc();
    return;
  }
  const track = hostStream.getVideoTracks()[0];
  track.addEventListener('ended', () => {
    toast('Screen sharing ended.');
    window.pairvelo.stopHostSession();
  });
  hostPc.addTrack(track, hostStream);
  await applyHostQuality(state.settings.quality);
  const offer = await hostPc.createOffer();
  await hostPc.setLocalDescription(offer);
  await window.pairvelo.sendSignal('host', { t: 'offer', sdp: hostPc.localDescription.sdp });
}
async function applyHostQuality(preset) {
  const q = QUALITY[preset];
  if (!q || !hostPc) return;
  const sender = hostPc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (sender && sender.track) {
    try {
      await sender.track.applyConstraints({
        width: { max: q.maxWidth }, height: { max: q.maxHeight },
        frameRate: { max: q.maxFps },
      });
    } catch { /* capture source may not accept constraints; bitrate still applies */ }
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = q.maxBitrate;
      params.encodings[0].maxFramerate = q.maxFps;
      await sender.setParameters(params);
    } catch { /* older stack */ }
  }
  if (hostDc && hostDc.readyState === 'open') {
    hostDc.send(JSON.stringify({ t: 'quality-applied', preset }));
  }
}
function onHostDataMessage(data) {
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  if (!msg || typeof msg.t !== 'string') return;
  if (['mouse-move', 'mouse-button', 'wheel', 'key', 'release-all'].includes(msg.t)) {
    window.pairvelo.sendInput(msg); // main process re-validates + view-only gate
  } else if (msg.t === 'clipboard') {
    receiveClipboard(msg.text);
  } else if (msg.t === 'quality' && QUALITY[msg.preset]) {
    applyHostQuality(msg.preset);
  } else if (msg.t === 'ping' && hostDc && hostDc.readyState === 'open') {
    hostDc.send(JSON.stringify({ t: 'pong', id: msg.id }));
  }
}
function stopHostRtc() {
  if (hostStream) { hostStream.getTracks().forEach((t) => t.stop()); hostStream = null; }
  if (hostDc) { try { hostDc.close(); } catch { /* closed */ } hostDc = null; }
  if (hostPc) { try { hostPc.close(); } catch { /* closed */ } hostPc = null; }
}
async function onHostSignal(msg) {
  if (!hostPc) return;
  if (msg.t === 'answer') {
    await hostPc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    for (const c of hostIceQueue.splice(0)) { try { await hostPc.addIceCandidate(c); } catch { /* stale */ } }
  } else if (msg.t === 'ice') {
    if (hostPc.remoteDescription) {
      try { await hostPc.addIceCandidate(msg.candidate); } catch { /* stale */ }
    } else if (msg.candidate) hostIceQueue.push(msg.candidate);
  }
}

// ---- controller WebRTC ---------------------------------------------------------
function startControllerRtc(peer) {
  stopControllerRtc();
  ctrlPc = new RTCPeerConnection({ iceServers: [] });
  ctrlIceQueue = [];
  ctrlRemoteSet = false;
  $('session-peer').textContent = peer ? peer.name : 'Device';
  renderSessionBadges();
  $('video-placeholder').textContent = 'Connecting…';
  $('video-placeholder').classList.remove('hidden');
  showView('session');
  ctrlPc.ontrack = (e) => {
    const video = $('remote-video');
    video.srcObject = e.streams[0];
    video.play().catch(() => {});
    video.onplaying = () => $('video-placeholder').classList.add('hidden');
  };
  clearTimeout(startControllerRtc._connectTimer);
  startControllerRtc._connectTimer = setTimeout(() => {
    if (ctrlPc && ctrlPc.connectionState !== 'connected') {
      $('video-placeholder').textContent =
        'Still connecting… If this does not finish, a firewall or router setting may be ' +
        'blocking device-to-device traffic. Check both devices are on the same private Wi-Fi ' +
        'and Pairvelo is allowed through the firewall on both.';
      $('video-placeholder').classList.remove('hidden');
    }
  }, 15000);
  ctrlPc.ondatachannel = (e) => {
    ctrlDc = e.channel;
    ctrlDc.onopen = () => {
      sendData({ t: 'quality', preset: $('quality-select').value });
      startPing();
    };
    ctrlDc.onmessage = (ev) => onControllerDataMessage(ev.data);
  };
  ctrlPc.onicecandidate = (e) => {
    window.pairvelo.sendSignal('controller', { t: 'ice', candidate: e.candidate ? e.candidate.toJSON() : null });
  };
  ctrlPc.onconnectionstatechange = () => {
    if (ctrlPc && ctrlPc.connectionState === 'connected') {
      clearTimeout(startControllerRtc._connectTimer);
      startStats();
    }
    if (ctrlPc && ['failed', 'closed'].includes(ctrlPc.connectionState)) {
      $('session-stats').textContent = 'Connection lost.';
    }
  };
}
function renderSessionBadges() {
  const badges = [];
  if (sessionInfo.viewOnly) badges.push('<span class="badge warn">View only</span>');
  if (!sessionInfo.inputAvailable && !sessionInfo.viewOnly) {
    badges.push('<span class="badge warn">Input unavailable on that device</span>');
  }
  if (!sessionInfo.clipboard) badges.push('<span class="badge">Clipboard off</span>');
  $('session-badges').innerHTML = badges.join('');
  $('send-clipboard').disabled = !sessionInfo.clipboard;
}
async function onControllerSignal(msg) {
  if (!ctrlPc) return;
  if (msg.t === 'offer') {
    await ctrlPc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    ctrlRemoteSet = true;
    for (const c of ctrlIceQueue.splice(0)) { try { await ctrlPc.addIceCandidate(c); } catch { /* stale */ } }
    const answer = await ctrlPc.createAnswer();
    await ctrlPc.setLocalDescription(answer);
    await window.pairvelo.sendSignal('controller', { t: 'answer', sdp: ctrlPc.localDescription.sdp });
  } else if (msg.t === 'ice') {
    if (ctrlRemoteSet) {
      try { await ctrlPc.addIceCandidate(msg.candidate); } catch { /* stale */ }
    } else if (msg.candidate) ctrlIceQueue.push(msg.candidate);
  }
}
function onControllerDataMessage(data) {
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  if (!msg || typeof msg.t !== 'string') return;
  if (msg.t === 'clipboard') receiveClipboard(msg.text);
  else if (msg.t === 'pong') pingMs = Math.round(performance.now() - pingSentAt);
  else if (msg.t === 'quality-applied') toast(`Quality: ${msg.preset}`);
}
function sendData(msg) {
  if (ctrlDc && ctrlDc.readyState === 'open') ctrlDc.send(JSON.stringify(msg));
}
function startPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => {
    pingSentAt = performance.now();
    sendData({ t: 'ping', id: Math.floor(pingSentAt) });
  }, 2000);
}
function startStats() {
  clearInterval(statsTimer);
  lastBytes = 0; lastStatsAt = performance.now();
  statsTimer = setInterval(async () => {
    if (!ctrlPc) return;
    try {
      const stats = await ctrlPc.getStats();
      let fps = null, width = 0, height = 0, bytes = 0, rtt = null;
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') {
          fps = r.framesPerSecond; width = r.frameWidth || 0; height = r.frameHeight || 0;
          bytes = r.bytesReceived || 0;
        }
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) {
          rtt = Math.round(r.currentRoundTripTime * 1000);
        }
      });
      const now = performance.now();
      const bitrate = lastBytes && now > lastStatsAt
        ? ((bytes - lastBytes) * 8) / ((now - lastStatsAt) / 1000) : 0;
      lastBytes = bytes; lastStatsAt = now;
      const parts = [];
      if (width) parts.push(`${width}×${height}`);
      if (fps != null) parts.push(`${Math.round(fps)} fps`);
      if (bitrate > 0) parts.push(bitrate >= 1e6 ? `${(bitrate / 1e6).toFixed(1)} Mbps` : `${Math.round(bitrate / 1000)} kbps`);
      const latency = rtt != null ? rtt : pingMs;
      if (latency != null) parts.push(`${latency} ms`);
      $('session-stats').textContent = parts.join(' · ') || 'Connected';
    } catch { /* stats unavailable this tick */ }
  }, 1000);
}
function stopControllerRtc() {
  clearInterval(statsTimer);
  clearInterval(pingTimer);
  releasePressedKeys();
  const video = $('remote-video');
  if (video.srcObject) { video.srcObject.getTracks().forEach((t) => t.stop()); video.srcObject = null; }
  if (ctrlDc) { try { ctrlDc.close(); } catch { /* closed */ } ctrlDc = null; }
  if (ctrlPc) { try { ctrlPc.close(); } catch { /* closed */ } ctrlPc = null; }
}
function endControllerUi(reasonText) {
  stopControllerRtc();
  showView('home');
  if (reasonText) {
    $('connect-status').textContent = reasonText;
    toast(reasonText);
  }
}

// ---- input capture --------------------------------------------------------------
function pointerNormalized(e) {
  const video = $('remote-video');
  const rect = video.getBoundingClientRect();
  if (!video.videoWidth || !video.videoHeight) return null;
  const scale = Math.min(rect.width / video.videoWidth, rect.height / video.videoHeight);
  const dispW = video.videoWidth * scale;
  const dispH = video.videoHeight * scale;
  const x = (e.clientX - rect.left - (rect.width - dispW) / 2) / dispW;
  const y = (e.clientY - rect.top - (rect.height - dispH) / 2) / dispH;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}
function canControl() {
  // While the settings popup is open, typing/clicking there must never leak
  // through as remote input.
  return !settingsOpen && ctrlDc && ctrlDc.readyState === 'open' &&
    !sessionInfo.viewOnly && sessionInfo.inputAvailable;
}
function releasePressedKeys() {
  for (const code of pressedKeys) sendData({ t: 'key', code, down: false });
  pressedKeys.clear();
  sendData({ t: 'release-all' });
}
function bindSessionInput() {
  const wrap = $('video-wrap');
  let moveQueued = null;
  wrap.addEventListener('mousemove', (e) => {
    if (!canControl()) return;
    const p = pointerNormalized(e);
    if (!p) return;
    moveQueued = p;
    if (!bindSessionInput._raf) {
      bindSessionInput._raf = requestAnimationFrame(() => {
        bindSessionInput._raf = null;
        if (moveQueued) sendData({ t: 'mouse-move', ...moveQueued });
        moveQueued = null;
      });
    }
  });
  const buttonName = (b) => ['left', 'middle', 'right'][b] || null;
  wrap.addEventListener('mousedown', (e) => {
    wrap.focus();
    if (!canControl()) return;
    const p = pointerNormalized(e);
    const button = buttonName(e.button);
    if (p && button) { sendData({ t: 'mouse-button', button, down: true, ...p }); e.preventDefault(); }
  });
  wrap.addEventListener('mouseup', (e) => {
    if (!canControl()) return;
    const p = pointerNormalized(e) || { x: 0.5, y: 0.5 };
    const button = buttonName(e.button);
    if (button) { sendData({ t: 'mouse-button', button, down: false, ...p }); e.preventDefault(); }
  });
  wrap.addEventListener('contextmenu', (e) => e.preventDefault());
  let wheelAccX = 0, wheelAccY = 0;
  wrap.addEventListener('wheel', (e) => {
    if (!canControl()) return;
    const p = pointerNormalized(e);
    if (!p) return;
    e.preventDefault();
    const factor = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    wheelAccX += e.deltaX * factor;
    wheelAccY += e.deltaY * factor;
    const dx = Math.trunc(wheelAccX / 100) * 100;
    const dy = Math.trunc(wheelAccY / 100) * 100;
    if (dx === 0 && dy === 0) return;
    wheelAccX -= dx;
    wheelAccY -= dy;
    sendData({
      t: 'wheel',
      dx: Math.max(-2400, Math.min(2400, dx)),
      dy: Math.max(-2400, Math.min(2400, dy)),
      ...p,
    });
  }, { passive: false });
  wrap.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.altKey && e.shiftKey && e.code === 'KeyQ') {
      e.preventDefault();
      $('disconnect-btn').click();
      return;
    }
    if (!canControl()) return;
    e.preventDefault();
    if (!e.repeat) {
      pressedKeys.add(e.code);
      sendData({ t: 'key', code: e.code, down: true });
    }
  });
  wrap.addEventListener('keyup', (e) => {
    if (!canControl()) return;
    e.preventDefault();
    pressedKeys.delete(e.code);
    sendData({ t: 'key', code: e.code, down: false });
  });
  wrap.addEventListener('blur', () => {
    releasePressedKeys();
    $('keyboard-state').textContent = '';
  });
  wrap.addEventListener('focus', () => {
    $('keyboard-state').textContent = canControl() ? 'Keyboard captured.' : '';
  });
  $('quality-select').addEventListener('change', (e) => {
    sendData({ t: 'quality', preset: e.target.value });
    updateSettings({ quality: e.target.value });
  });
  $('send-clipboard').addEventListener('click', () => sendClipboard(ctrlDc));
  $('fullscreen-btn').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else wrap.requestFullscreen().catch(() => toast('Fullscreen was blocked.'));
  });
  $('disconnect-btn').addEventListener('click', async () => {
    await window.pairvelo.disconnectController();
    endControllerUi('Disconnected.');
  });
}

// ---- connect flow ---------------------------------------------------------------
function bindConnect() {
  $('manual-ip').addEventListener('input', () => {
    if (selectedDevice && $('manual-ip').value.trim() !== selectedDevice.ip) {
      selectedDevice = null;
      renderDevices();
    }
  });
  $('connect-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/[^0-9]/g, '').slice(0, 6);
  });
  $('connect-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('connect-btn').click();
  });
  $('connect-btn').addEventListener('click', async () => {
    if (state && (state.controller.state === 'connecting' || state.controller.state === 'waiting')) {
      await window.pairvelo.disconnectController();
      $('connect-btn').disabled = false;
      $('connect-btn').textContent = 'Connect';
      $('connect-status').textContent = 'Cancelled.';
      return;
    }
    const ip = $('manual-ip').value.trim();
    const code = $('connect-code').value.trim();
    const port = selectedDevice && selectedDevice.ip === ip ? selectedDevice.port : 47820;
    $('connect-btn').textContent = 'Cancel';
    $('connect-status').textContent = 'Connecting…';
    const savedId = selectedDevice && selectedDevice.ip === ip ? (selectedDevice.savedId || '') : '';
    const r = await window.pairvelo.connect({ ip, port, code, savedId });
    if (!r.ok) {
      $('connect-btn').textContent = 'Connect';
      $('connect-status').textContent = r.error || 'Could not connect.';
    }
  });
}
const END_REASONS = {
  'wrong-code': 'Wrong pairing code. Check the code on the other device and try again.',
  declined: 'The other device declined the request.',
  busy: 'That device is already in a session.',
  unreachable: 'Could not reach that device. Same Wi-Fi? Share turned on? Firewall allowed?',
  'peer-left': 'The other device ended the session.',
  disconnected: 'Connection ended.',
  'trusted-rejected': 'Saved trust no longer works (revoked or changed on the other device). Enter its pairing code to connect again.',
};

// ---- incoming request -------------------------------------------------------------
function showIncoming(peer) {
  $('incoming-name').textContent = peer.name || 'A device';
  $('incoming-detail').textContent = `(${osLabel(peer.os)} · ${peer.ip})`;
  $('incoming-mode').textContent = state.settings.viewOnly ? 'view' : 'control';
  $('incoming-trusted').classList.toggle('hidden', !peer.trusted);
  $('incoming-modal').classList.remove('hidden');
  let left = 30;
  $('incoming-countdown').textContent = `Auto-declines in ${left}s`;
  clearInterval(incomingTimer);
  incomingTimer = setInterval(() => {
    left -= 1;
    $('incoming-countdown').textContent = left > 0 ? `Auto-declines in ${left}s` : '';
    if (left <= 0) hideIncoming();
  }, 1000);
}
function hideIncoming() {
  clearInterval(incomingTimer);
  $('incoming-modal').classList.add('hidden');
}

// ---- events from main ---------------------------------------------------------------
function bindEvents() {
  window.pairvelo.onEvent(async (e) => {
    switch (e.type) {
      case 'state':
        state = e.state;
        render();
        if (state.controller.state === 'waiting') {
          $('connect-status').textContent = 'Code accepted. Waiting for them to press Accept…';
        }
        break;
      case 'incoming-request':
        showIncoming(e.peer);
        break;
      case 'host-session-start':
        hideIncoming();
        toast(`${e.peer.name} connected${e.viewOnly ? ' (view only)' : ''}.`);
        startHostRtc();
        break;
      case 'host-session-end':
        hideIncoming();
        stopHostRtc();
        toast('Session ended. A new pairing code is showing.');
        break;
      case 'host-session-info':
        toast(e.viewOnly ? 'Now view only.' : 'Control enabled.');
        break;
      case 'controller-accepted':
        sessionInfo = { viewOnly: e.viewOnly, clipboard: e.clipboard, inputAvailable: e.inputAvailable };
        $('connect-btn').disabled = false;
        $('connect-btn').textContent = 'Connect';
        $('connect-status').textContent = '';
        $('connect-code').value = '';
        startControllerRtc(e.peer);
        break;
      case 'session-info':
        sessionInfo = { viewOnly: e.viewOnly, clipboard: e.clipboard, inputAvailable: e.inputAvailable };
        renderSessionBadges();
        toast(e.viewOnly ? 'The other device switched you to view only.' : 'Control enabled by the other device.');
        break;
      case 'controller-ended':
        $('connect-btn').disabled = false;
        $('connect-btn').textContent = 'Connect';
        if (!$('view-session').classList.contains('hidden')) {
          endControllerUi(END_REASONS[e.reason] || 'Connection ended.');
        } else {
          $('connect-status').textContent = END_REASONS[e.reason] || 'Connection ended.';
          if (e.reason === 'trusted-rejected') $('connect-code').focus();
        }
        break;
      case 'signal':
        if (e.direction === 'host') onHostSignal(e.msg);
        else onControllerSignal(e.msg);
        break;
      case 'helper-error':
        toast('Input problem on this device: ' + e.error);
        break;
      default:
        break;
    }
  });
  $('incoming-accept').addEventListener('click', async () => {
    hideIncoming();
    await window.pairvelo.respondIncoming(true);
  });
  $('incoming-decline').addEventListener('click', async () => {
    hideIncoming();
    await window.pairvelo.respondIncoming(false);
  });
  $('display-select').addEventListener('change', applyDisplaySelection);
  $('refresh-displays').addEventListener('click', loadDisplays);
}

// ---- init ---------------------------------------------------------------------------
(async function init() {
  bindSettings();
  bindSettingsPopup();
  bindSavedDevices();
  bindConnect();
  bindSessionInput();
  bindEvents();
  state = await window.pairvelo.getState();
  render();
  await loadDisplays();
  await window.pairvelo.refreshDiscovery();
})();
