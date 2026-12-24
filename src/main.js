'use strict';
const { app, BrowserWindow, ipcMain, desktopCapturer, screen, clipboard, shell, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { SIGNAL_PORT, CODE_TTL_MS, ACCEPT_TIMEOUT_MS, MAX_CLIPBOARD_CHARS } = require('./lib/constants');
const { SecureChannel } = require('./lib/crypto-channel');
const { Discovery } = require('./lib/discovery');
const { RateLimiter } = require('./lib/rate-limit');
const { validateSettings } = require('./lib/settings');
const devicesLib = require('./lib/devices');
const { validateSignalMessage, validateDataMessage, validatePairingCode, validateIpv4 } = require('./lib/validation');
const { normalizedToAbsolute } = require('./lib/coords');

const DEV = !app.isPackaged;
const SIGNAL_PORT_EFFECTIVE = DEV && process.env.PAIRVELO_SIGNAL_PORT
  ? Number(process.env.PAIRVELO_SIGNAL_PORT) : SIGNAL_PORT;
if (DEV && process.env.PAIRVELO_USER_DATA) app.setPath('userData', process.env.PAIRVELO_USER_DATA);

let mainWindow = null;
let bannerWindow = null;
let settings = null;
let discovery = null;
let hostServer = null;
let hostError = '';
let pairingCode = '';
let codeExpiresAt = 0;
let codeTimer = null;
const rateLimiter = new RateLimiter();

let hostChannel = null;        // pending or active incoming channel
let hostPeer = null;           // {name, os, ip}
let hostSessionActive = false;
let acceptTimer = null;

let controllerChannel = null;
let controllerState = 'idle';  // idle | connecting | waiting | connected
let controllerPeer = null;
let controllerTarget = null;   // {savedId, ip, port, authMode}

let selectedSourceId = '';
let selectedDisplay = null;    // {x,y,width,height} bounds for input mapping

const helper = {
  proc: null,
  available: false,
  error: '',
  lastErrorAt: 0,
  readyWaiters: [],
};

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
function loadSettings() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { raw = {}; }
  settings = validateSettings(raw);
  if (!settings.deviceId) settings.deviceId = crypto.randomUUID();
  saveSettings();
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    const tmp = settingsPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, settingsPath());
  } catch { /* settings stay in memory */ }
}
function localIps() {
  const ips = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) ips.push(iface.address);
    }
  }
  return ips;
}
function emit(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pairvelo-event', payload);
}
function publicState() {
  // Tokens and token hashes never leave the main process.
  const { savedDevices, trustedDevices, ...safeSettings } = settings;
  return {
    settings: {
      ...safeSettings,
      savedDevices: devicesLib.sortSaved(savedDevices).map(({ token, ...d }) => ({
        ...d, hasToken: !!token,
      })),
      trustedDevices: trustedDevices.map(({ tokenHash, ...d }) => d),
    },
    platform: process.platform,
    version: app.getVersion(),
    host: {
      enabled: settings.hostEnabled,
      error: hostError,
      code: settings.hostEnabled ? pairingCode : '',
      codeExpiresAt,
      port: SIGNAL_PORT_EFFECTIVE,
      ips: localIps(),
      sessionActive: hostSessionActive,
      peer: hostSessionActive ? hostPeer : null,
      inputAvailable: helper.available,
      inputError: helper.error,
    },
    devices: discovery ? discovery.list() : [],
    controller: { state: controllerState, peer: controllerPeer },
  };
}
function emitState() { emit({ type: 'state', state: publicState() }); }

// ---- pairing code -------------------------------------------------------
function rotateCode() {
  if (DEV && process.env.PAIRVELO_PAIRING_CODE && validatePairingCode(process.env.PAIRVELO_PAIRING_CODE)) {
    pairingCode = process.env.PAIRVELO_PAIRING_CODE;
  } else {
    pairingCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  }
  codeExpiresAt = Date.now() + CODE_TTL_MS;
  emitState();
}
function startCodeTimer() {
  clearInterval(codeTimer);
  codeTimer = setInterval(() => {
    if (settings.hostEnabled && Date.now() >= codeExpiresAt && !hostChannel) rotateCode();
  }, 5000);
}

// ---- input helper -------------------------------------------------------
function helperPath() {
  const exe = process.platform === 'win32' ? 'pairvelo-input.exe' : 'pairvelo-input';
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'helper', `${process.platform}-${process.arch}`, exe)]
    : [
        path.join(__dirname, '..', 'helper', 'dist', `${process.platform}-${process.arch}`, exe),
        path.join(__dirname, '..', 'helper', 'target', 'release', exe),
      ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}
function startHelper() {
  if (helper.proc) return;
  const bin = helperPath();
  if (!fs.existsSync(bin)) {
    helper.available = false;
    helper.error = 'Input helper is missing from this build, so control input cannot work.';
    emitState();
    return;
  }
  let proc;
  try {
    proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    helper.available = false;
    helper.error = 'Could not start the input helper: ' + err.message;
    emitState();
    return;
  }
  helper.proc = proc;
  helper.available = false;
  helper.error = '';
  let buf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event === 'ready' || msg.event === 'error') {
        helper.available = !!msg.inputAvailable;
        helper.error = msg.error || '';
        helper.readyWaiters.splice(0).forEach((resolve) => resolve(helper.available));
        emitState();
      } else if (msg.ok === false && msg.error) {
        const now = Date.now();
        if (now - helper.lastErrorAt > 3000) {
          helper.lastErrorAt = now;
          emit({ type: 'helper-error', error: String(msg.error).slice(0, 200) });
        }
      }
    }
  });
  proc.stderr.on('data', () => {});
  proc.on('error', (err) => {
    helper.available = false;
    helper.error = 'Input helper failed: ' + err.message;
    helper.proc = null;
    emitState();
  });
  proc.on('exit', () => {
    if (helper.proc === proc) {
      helper.proc = null;
      helper.available = false;
      if (!helper.error) helper.error = 'Input helper stopped.';
      emitState();
    }
  });
}
function stopHelper() {
  if (helper.proc) {
    try { helper.proc.stdin.end(); } catch { /* gone */ }
    const proc = helper.proc;
    setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 500);
    helper.proc = null;
  }
  helper.available = false;
}
function helperSend(cmd) {
  if (!helper.proc || !helper.proc.stdin.writable) return false;
  try { helper.proc.stdin.write(JSON.stringify(cmd) + '\n'); return true; } catch { return false; }
}
function waitHelperReady(timeoutMs = 2000) {
  if (helper.available) return Promise.resolve(true);
  if (!helper.proc) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(helper.available), timeoutMs);
    helper.readyWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
  });
}

// ---- host (being controlled) --------------------------------------------
function startHostServer() {
  if (hostServer) return;
  hostError = '';
  hostServer = net.createServer((socket) => onIncomingSocket(socket));
  hostServer.on('error', (err) => {
    hostError = err.code === 'EADDRINUSE'
      ? `Port ${SIGNAL_PORT_EFFECTIVE} is already in use — is Pairvelo already running?`
      : 'Could not listen for connections: ' + err.message;
    hostServer = null;
    emitState();
  });
  hostServer.listen(SIGNAL_PORT_EFFECTIVE, '0.0.0.0', () => { hostError = ''; emitState(); });
}
function stopHostServer() {
  endHostSession('host-disabled');
  if (hostServer) { hostServer.close(); hostServer = null; }
}
function onIncomingSocket(socket) {
  const ip = (socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (rateLimiter.isBlocked(ip)) { socket.destroy(); return; }
  if (hostChannel) { socket.destroy(); return; } // one controller at a time
  const channel = new SecureChannel(socket, {
    role: 'host',
    // Code pairing uses the rotating 6-digit code; trusted reconnect
    // uses hash(token) for that saved controller. Unknown/revoked
    // trusted devices are rejected cleanly for code fallback.
    pskResolver: ({ id, authMode }) => authMode === 'trusted'
      ? devicesLib.trustedPskFor(settings.trustedDevices, id)
      : pairingCode,
    selfName: settings.deviceName, selfOs: process.platform,
    selfId: settings.deviceId,
  });
  hostChannel = channel;
  hostPeer = { name: '', os: '', ip, id: '', trusted: false };
  channel.on('ready', (peer) => {
    rateLimiter.recordSuccess(ip);
    hostPeer = {
      name: peer.name.slice(0, 40), os: peer.os, ip,
      id: peer.id || '', trusted: peer.authMode === 'trusted',
    };
    if (controllerState !== 'idle') {
      channel.send({ t: 'busy' });
      cleanupHostChannel();
      return;
    }
    emit({ type: 'incoming-request', peer: hostPeer });
    emitState();
    acceptTimer = setTimeout(() => respondIncoming(false), ACCEPT_TIMEOUT_MS);
    if (DEV && process.env.PAIRVELO_AUTO_ACCEPT === '1') {
      setTimeout(() => respondIncoming(true), 300);
    }
  });
  channel.on('message', (raw) => {
    const msg = validateSignalMessage(raw);
    if (!msg) return;
    if (msg.t === 'bye') { endHostSession('peer-left'); return; }
    if (hostSessionActive) emit({ type: 'signal', direction: 'host', msg });
  });
  channel.on('error', (err) => {
    if (err.message === 'auth-failed') rateLimiter.recordFailure(ip);
  });
  channel.on('close', () => {
    if (hostChannel === channel) {
      const wasActive = hostSessionActive;
      cleanupHostChannel();
      if (wasActive) emit({ type: 'host-session-end', reason: 'disconnected' });
      emitState();
    }
  });
}
async function respondIncoming(accept) {
  clearTimeout(acceptTimer);
  if (!hostChannel || hostSessionActive) return { ok: false };
  if (!accept) {
    hostChannel.send({ t: 'decline' });
    setTimeout(() => cleanupHostChannel(), 150);
    emitState();
    return { ok: true };
  }
  startHelper();
  const inputAvailable = await waitHelperReady();
  if (!hostChannel) return { ok: false };
  hostSessionActive = true;
  // Issue a fresh trusted token (rotates any previous one) and send it
  // once over the encrypted channel. Only its hash is kept here.
  let trustToken = '';
  if (hostPeer && hostPeer.id) {
    const issued = devicesLib.issueTrustedToken(settings.trustedDevices, {
      id: hostPeer.id, name: hostPeer.name, os: hostPeer.os,
    });
    settings.trustedDevices = issued.list;
    trustToken = issued.token;
    if (trustToken) saveSettings();
  }
  hostChannel.send({
    t: 'accept',
    viewOnly: settings.viewOnly,
    clipboard: settings.clipboardEnabled,
    inputAvailable,
    deviceId: settings.deviceId,
    ...(trustToken ? { trustToken } : {}),
  });
  rotateCode(); // the used code can never be reused
  showBanner(hostPeer ? hostPeer.name : 'Someone');
  emit({ type: 'host-session-start', peer: hostPeer, viewOnly: settings.viewOnly, inputAvailable });
  emitState();
  return { ok: true };
}
function cleanupHostChannel() {
  clearTimeout(acceptTimer);
  if (hostChannel) { const ch = hostChannel; hostChannel = null; ch.close(); }
  hostPeer = null;
  hostSessionActive = false;
  hideBanner();
}
function endHostSession(reason) {
  if (!hostChannel && !hostSessionActive) return;
  if (hostChannel && hostSessionActive) hostChannel.send({ t: 'bye' });
  helperSend({ cmd: 'release-all' });
  const wasActive = hostSessionActive;
  cleanupHostChannel();
  if (wasActive) {
    rotateCode();
    emit({ type: 'host-session-end', reason });
  }
  emitState();
}

// ---- controller (controlling another device) ----------------------------
function connectController({ ip, port, code, savedId = '', trustedToken = '' }) {
  if (controllerState !== 'idle') return { ok: false, error: 'Already connecting or connected.' };
  if (hostSessionActive || hostChannel) return { ok: false, error: 'This device is in a session already.' };
  if (!validateIpv4(ip)) return { ok: false, error: 'Enter a valid local IP address, like 192.168.1.20.' };
  const useTrusted = typeof trustedToken === 'string' && trustedToken.length > 0;
  if (!useTrusted && !validatePairingCode(code)) {
    return { ok: false, error: 'Enter the 6-digit pairing code shown on the other device.' };
  }
  const saved = savedId
    ? settings.savedDevices.find((d) => d.id === savedId) : null;
  const expectedPeerId = saved && !saved.manual ? saved.id : '';
  const targetPort = Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : SIGNAL_PORT;
  controllerState = 'connecting';
  controllerPeer = { name: saved ? saved.name : '', os: saved ? saved.os : '', ip };
  controllerTarget = {
    savedId: saved ? saved.id : '', ip, port: targetPort,
    authMode: useTrusted ? 'trusted' : 'code',
  };
  emitState();
  const socket = net.connect(targetPort, ip);
  socket.setTimeout(8000, () => socket.destroy(new Error('connect-timeout')));
  socket.once('connect', () => socket.setTimeout(0));
  const channel = new SecureChannel(socket, {
    role: 'controller',
    psk: useTrusted ? devicesLib.hashToken(trustedToken) : code,
    authMode: useTrusted ? 'trusted' : 'code',
    expectedPeerId,
    selfName: settings.deviceName, selfOs: process.platform,
    selfId: settings.deviceId,
  });
  controllerChannel = channel;
  let settled = false;
  const fail = (reason) => {
    if (settled) return;
    settled = true;
    controllerState = 'idle';
    controllerPeer = null;
    controllerTarget = null;
    if (controllerChannel === channel) controllerChannel = null;
    channel.close();
    emit({ type: 'controller-ended', reason });
    emitState();
  };
  channel.on('ready', (peer) => {
    controllerPeer = {
      name: peer.name.slice(0, 40), os: peer.os, ip, id: peer.id || '',
    };
    controllerState = 'waiting';
    emitState();
  });
  channel.on('message', (raw) => {
    const msg = validateSignalMessage(raw);
    if (!msg) return;
    if (msg.t === 'accept') {
      controllerState = 'connected';
      // Auto-save (or refresh) this device with its rotated token.
      const hostId = msg.deviceId || (controllerPeer && controllerPeer.id) || '';
      if (hostId && controllerTarget) {
        const result = devicesLib.upsertSavedDevice(settings.savedDevices, {
          id: hostId,
          name: controllerPeer.name || 'Device',
          os: controllerPeer.os || '',
          ip: controllerTarget.ip,
          port: controllerTarget.port,
          token: msg.trustToken || '',
          lastConnectedAt: Date.now(),
        }, { replaceId: controllerTarget.savedId });
        if (!result.error) {
          settings.savedDevices = result.list;
          saveSettings();
        }
      }
      emit({ type: 'controller-accepted', peer: controllerPeer, viewOnly: msg.viewOnly, clipboard: msg.clipboard, inputAvailable: msg.inputAvailable });
      emitState();
    } else if (msg.t === 'decline') fail('declined');
    else if (msg.t === 'busy') fail('busy');
    else if (msg.t === 'bye') fail('peer-left');
    else if (msg.t === 'session-info') emit({ type: 'session-info', ...msg });
    else emit({ type: 'signal', direction: 'controller', msg });
  });
  channel.on('error', (err) => {
    if (!settled && controllerState !== 'connected') {
      if (err.message === 'trusted-rejected' || err.message === 'device-mismatch') {
        // Trust revoked/rotated or a different device at that address:
        // drop the stored token, keep the saved row, ask for the code.
        if (controllerTarget && controllerTarget.savedId) {
          settings.savedDevices = settings.savedDevices.map((d) =>
            d.id === controllerTarget.savedId ? { ...d, token: '' } : d);
          saveSettings();
        }
        fail('trusted-rejected');
      } else {
        fail(err.message === 'auth-failed' ? 'wrong-code' : 'unreachable');
      }
    }
  });
  channel.on('close', () => {
    if (controllerChannel === channel && controllerState !== 'idle') fail('disconnected');
  });
  return { ok: true };
}
function disconnectController() {
  if (controllerChannel) {
    controllerChannel.send({ t: 'bye' });
    const ch = controllerChannel;
    controllerChannel = null;
    setTimeout(() => ch.close(), 100);
  }
  controllerState = 'idle';
  controllerPeer = null;
  controllerTarget = null;
  emitState();
  return { ok: true };
}
function connectSavedDevice(id) {
  const saved = settings.savedDevices.find((d) => d.id === id);
  if (!saved) return { ok: false, error: 'That saved device is gone.' };
  // Prefer the live discovered address for this device ID.
  const seen = discovery ? discovery.list().find((d) => d.id === saved.id) : null;
  const ip = seen ? seen.ip : saved.ip;
  const port = seen ? seen.port : saved.port;
  if (seen && seen.sharing === false) {
    return { ok: false, error: `${saved.name} is on the network but sharing is off there.` };
  }
  if (!saved.token) {
    return { ok: false, needsCode: true, ip, port, name: saved.name,
      error: `Enter the pairing code shown on ${saved.name} to connect the first time.` };
  }
  return connectController({ ip, port, savedId: saved.id, trustedToken: saved.token });
}

// ---- banner window --------------------------------------------------------
function showBanner(peerName) {
  hideBanner();
  const display = screen.getPrimaryDisplay();
  bannerWindow = new BrowserWindow({
    width: 400, height: 72, frame: false, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, focusable: true,
    x: Math.round(display.workArea.x + (display.workArea.width - 400) / 2),
    y: display.workArea.y + 12,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  bannerWindow.setAlwaysOnTop(true, 'screen-saver');
  bannerWindow.loadFile(path.join(__dirname, 'renderer', 'banner.html'));
  bannerWindow.webContents.once('did-finish-load', () => {
    if (bannerWindow && !bannerWindow.isDestroyed()) {
      bannerWindow.webContents.send('pairvelo-event', { type: 'banner', peerName });
    }
  });
  bannerWindow.on('closed', () => { bannerWindow = null; });
}
function hideBanner() {
  if (bannerWindow && !bannerWindow.isDestroyed()) bannerWindow.close();
  bannerWindow = null;
}

// ---- input from controller -> helper --------------------------------------
function handleInput(raw) {
  if (!hostSessionActive || settings.viewOnly) return { ok: false };
  const msg = validateDataMessage(raw);
  if (!msg) return { ok: false };
  const display = selectedDisplay || screen.getPrimaryDisplay().bounds;
  switch (msg.t) {
    case 'mouse-move': {
      const p = normalizedToAbsolute(msg.x, msg.y, display);
      helperSend({ cmd: 'move', x: p.x, y: p.y });
      break;
    }
    case 'mouse-button': {
      const p = normalizedToAbsolute(msg.x, msg.y, display);
      helperSend({ cmd: 'move', x: p.x, y: p.y });
      helperSend({ cmd: 'button', button: msg.button, down: msg.down });
      break;
    }
    case 'wheel': {
      const p = normalizedToAbsolute(msg.x, msg.y, display);
      helperSend({ cmd: 'move', x: p.x, y: p.y });
      helperSend({ cmd: 'scroll', dx: Math.round(msg.dx), dy: Math.round(msg.dy) });
      break;
    }
    case 'key':
      helperSend({ cmd: 'key', code: msg.code, down: msg.down });
      break;
    case 'release-all':
      helperSend({ cmd: 'release-all' });
      break;
    default:
      return { ok: false };
  }
  return { ok: true };
}

// ---- IPC ------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('get-state', () => publicState());
  ipcMain.handle('update-settings', (_e, partial) => {
    const before = settings;
    const cleanPartial = partial && typeof partial === 'object' ? { ...partial } : {};
    delete cleanPartial.savedDevices;
    delete cleanPartial.trustedDevices;
    delete cleanPartial.deviceId;
    settings = validateSettings({ ...settings, ...cleanPartial });
    saveSettings();
    if (settings.hostEnabled !== before.hostEnabled) {
      if (settings.hostEnabled) { startHostServer(); startHelper(); }
      else { stopHostServer(); stopHelper(); }
    }
    if (discovery) discovery.setHostEnabled(settings.hostEnabled, settings.deviceName);
    // Live-apply view-only / clipboard changes to an active session.
    if (hostSessionActive && hostChannel &&
        (settings.viewOnly !== before.viewOnly || settings.clipboardEnabled !== before.clipboardEnabled)) {
      hostChannel.send({
        t: 'session-info', viewOnly: settings.viewOnly,
        clipboard: settings.clipboardEnabled, inputAvailable: helper.available,
      });
      emit({ type: 'host-session-info', viewOnly: settings.viewOnly });
    }
    emitState();
    return publicState();
  });
  ipcMain.handle('rotate-code', () => { rotateCode(); return publicState(); });
  ipcMain.handle('list-displays', async () => {
    const displays = screen.getAllDisplays();
    const primaryId = screen.getPrimaryDisplay().id;
    let sources = [];
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen'], thumbnailSize: { width: 320, height: 200 },
      });
    } catch { sources = []; }
    return sources.map((source, i) => {
      const display = displays.find((d) => String(d.id) === String(source.display_id)) || displays[i] || displays[0];
      return {
        sourceId: source.id,
        displayId: display ? String(display.id) : '',
        name: source.name || `Display ${i + 1}`,
        primary: display ? display.id === primaryId : i === 0,
        bounds: display ? display.bounds : null,
        scaleFactor: display ? display.scaleFactor : 1,
        thumbnail: source.thumbnail && !source.thumbnail.isEmpty()
          ? source.thumbnail.toDataURL() : '',
      };
    });
  });
  ipcMain.handle('set-display', (_e, { sourceId, displayId }) => {
    selectedSourceId = typeof sourceId === 'string' ? sourceId.slice(0, 128) : '';
    const display = screen.getAllDisplays().find((d) => String(d.id) === String(displayId));
    selectedDisplay = display ? display.bounds : null;
    settings.displayId = typeof displayId === 'string' ? displayId.slice(0, 128) : '';
    saveSettings();
    return { ok: true };
  });
  ipcMain.handle('respond-incoming', (_e, accept) => respondIncoming(accept === true));
  ipcMain.handle('stop-host-session', () => { endHostSession('stopped-by-host'); return { ok: true }; });
  ipcMain.handle('connect', (_e, target) => connectController(target && typeof target === 'object' ? target : {}));
  ipcMain.handle('connect-saved', (_e, id) => connectSavedDevice(typeof id === 'string' ? id : ''));
  ipcMain.handle('add-saved-device', (_e, input) => {
    const result = devicesLib.addManualDevice(settings.savedDevices,
      input && typeof input === 'object' ? input : {});
    if (!result.error) { settings.savedDevices = result.list; saveSettings(); emitState(); }
    return { ok: !result.error, error: result.error || '', state: publicState() };
  });
  ipcMain.handle('rename-saved-device', (_e, { id, name } = {}) => {
    const result = devicesLib.renameSavedDevice(settings.savedDevices, id, name);
    if (!result.error) { settings.savedDevices = result.list; saveSettings(); emitState(); }
    return { ok: !result.error, error: result.error || '', state: publicState() };
  });
  ipcMain.handle('remove-saved-device', (_e, id) => {
    settings.savedDevices = devicesLib.removeSavedDevice(settings.savedDevices, id);
    saveSettings(); emitState();
    return { ok: true, state: publicState() };
  });
  ipcMain.handle('revoke-trusted-device', (_e, id) => {
    settings.trustedDevices = devicesLib.revokeTrusted(settings.trustedDevices, id);
    saveSettings(); emitState();
    return { ok: true, state: publicState() };
  });
  ipcMain.handle('disconnect-controller', () => disconnectController());
  ipcMain.handle('send-signal', (_e, { direction, msg }) => {
    const valid = validateSignalMessage(msg);
    if (!valid) return { ok: false };
    if (direction === 'host' && hostChannel && hostSessionActive) return { ok: hostChannel.send(valid) };
    if (direction === 'controller' && controllerChannel &&
        (controllerState === 'waiting' || controllerState === 'connected')) {
      return { ok: controllerChannel.send(valid) };
    }
    return { ok: false };
  });
  ipcMain.handle('send-input', (_e, msg) => handleInput(msg));
  ipcMain.handle('clipboard-read', () => {
    const text = clipboard.readText() || '';
    if (text.length > MAX_CLIPBOARD_CHARS) return { ok: false, error: 'Clipboard text is too large to send (32 KB max).' };
    return { ok: true, text };
  });
  ipcMain.handle('clipboard-write', (_e, text) => {
    if (typeof text !== 'string' || text.length > MAX_CLIPBOARD_CHARS) return { ok: false };
    clipboard.writeText(text);
    return { ok: true };
  });
  ipcMain.handle('refresh-discovery', () => {
    if (discovery) { discovery.query(); discovery.announce(); }
    return discovery ? discovery.list() : [];
  });
  ipcMain.handle('open-permission-settings', (_e, kind) => {
    const urls = {
      'darwin:screen': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      'darwin:accessibility': 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
      'win32:firewall': 'ms-settings:windowsdefender-firewall',
    };
    const url = urls[`${process.platform}:${kind}`];
    if (!url) return { ok: false };
    shell.openExternal(url);
    return { ok: true };
  });
}

// ---- window / app -----------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180, height: 820, minWidth: 920, minHeight: 640,
    title: 'Pairvelo',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    backgroundColor: '#0b1020',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
  return mainWindow;
}

const gotLock = DEV && process.env.PAIRVELO_ALLOW_MULTI === '1' ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
  app.whenReady().then(() => {
    loadSettings();
    registerIpc();
    // Screen capture: hand the renderer the display the user picked.
    // On Wayland the system picker is required by the compositor.
    const isWayland = process.platform === 'linux' && !!process.env.WAYLAND_DISPLAY;
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        const source = sources.find((s) => s.id === selectedSourceId) || sources[0];
        callback(source ? { video: source } : {});
      }).catch(() => callback({}));
    }, { useSystemPicker: isWayland });
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
      cb(permission === 'media' || permission === 'display-capture');
    });

    discovery = new Discovery({
      id: settings.deviceId, name: settings.deviceName,
      os: process.platform, signalPort: SIGNAL_PORT_EFFECTIVE,
    });
    discovery.on('devices', (devices) => {
      const updated = devicesLib.updateSavedFromDiscovery(settings.savedDevices, devices);
      if (updated.changed) {
        settings.savedDevices = updated.list;
        saveSettings();
      }
      emitState();
    });
    discovery.on('error', () => {});
    discovery.start().then(() => {
      discovery.setHostEnabled(settings.hostEnabled, settings.deviceName);
      discovery.query();
    });

    rotateCode();
    startCodeTimer();
    if (settings.hostEnabled) { startHostServer(); startHelper(); }
    createWindow();
    if (DEV) require('./test-hooks').maybeRun({ app, getWindow: () => mainWindow, connectController });
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => {
    endHostSession('app-closed');
    disconnectController();
    stopHelper();
    if (discovery) discovery.close();
    if (process.platform !== 'darwin') app.quit();
  });
}
