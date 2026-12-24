'use strict';
// Saved devices (controller side) and trusted devices (host side).
//
// Trust model: after a first pairing-code session that the host accepts,
// the host issues a random per-device token over the encrypted channel.
// The controller stores the token locally; the host stores only its
// SHA-256 hash. Reconnect uses hash(token) as the handshake PSK, so the
// token itself never crosses the network. The token rotates after every
// accepted session. The host still shows Accept/Decline every time.
const crypto = require('node:crypto');
const { validateIpv4 } = require('./validation');

const MAX_SAVED_DEVICES = 50;
const MAX_TRUSTED_DEVICES = 50;
const ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

function cleanName(name) {
  if (typeof name !== 'string') return null;
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return cleaned.length >= 1 ? cleaned : null;
}
function cleanOs(os) {
  return typeof os === 'string' && os.length <= 32 && !/[\u0000-\u001f\u007f]/.test(os) ? os : '';
}
function cleanTime(t) {
  return Number.isFinite(t) && t > 0 && t <= Date.now() + 86400000 ? Math.floor(t) : 0;
}
function cleanPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 47820;
}

function sanitizeSavedDevice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const name = cleanName(raw.name);
  if (!name || !validateIpv4(raw.ip)) return null;
  return {
    id: raw.id,
    name,
    os: cleanOs(raw.os),
    ip: raw.ip,
    port: cleanPort(raw.port),
    token: typeof raw.token === 'string' && TOKEN_RE.test(raw.token) ? raw.token : '',
    customName: raw.customName === true,
    manual: raw.manual === true,
    addedAt: cleanTime(raw.addedAt),
    lastConnectedAt: cleanTime(raw.lastConnectedAt),
  };
}
function sanitizeTrustedDevice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return null;
  const name = cleanName(raw.name);
  if (!name) return null;
  if (typeof raw.tokenHash !== 'string' || !HASH_RE.test(raw.tokenHash)) return null;
  return {
    id: raw.id,
    name,
    os: cleanOs(raw.os),
    tokenHash: raw.tokenHash,
    createdAt: cleanTime(raw.createdAt),
    lastConnectedAt: cleanTime(raw.lastConnectedAt),
  };
}
function sanitizeList(raw, sanitize, cap) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = sanitize(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    out.push(clean);
    if (out.length >= cap) break;
  }
  return out;
}
const sanitizeSavedDevices = (raw) => sanitizeList(raw, sanitizeSavedDevice, MAX_SAVED_DEVICES);
const sanitizeTrustedDevices = (raw) => sanitizeList(raw, sanitizeTrustedDevice, MAX_TRUSTED_DEVICES);

function sortSaved(list) {
  // Most recently connected first; never-connected devices after, newest first.
  return [...list].sort((a, b) =>
    ((b.lastConnectedAt || 0) - (a.lastConnectedAt || 0)) ||
    ((b.addedAt || 0) - (a.addedAt || 0)));
}

// Insert or update a saved device, deduped by device ID. When a manually
// added entry (temporary id) turns out to be this device, pass replaceId
// so the manual row becomes the real one instead of a duplicate.
function upsertSavedDevice(list, device, { replaceId = '' } = {}) {
  const clean = sanitizeSavedDevice(device);
  if (!clean) return { list, error: 'That device could not be saved (bad name or address).' };
  const existingIdx = list.findIndex((d) => d.id === clean.id);
  const replaceIdx = replaceId && replaceId !== clean.id
    ? list.findIndex((d) => d.id === replaceId) : -1;
  if (existingIdx < 0 && replaceIdx < 0 && list.length >= MAX_SAVED_DEVICES) {
    return { list, error: `Saved devices is full (${MAX_SAVED_DEVICES}). Remove one first.` };
  }
  const previous = existingIdx >= 0 ? list[existingIdx]
    : replaceIdx >= 0 ? list[replaceIdx] : null;
  const merged = {
    ...clean,
    // A name the user typed/renamed wins over the host's own name.
    name: previous && previous.customName ? previous.name : clean.name,
    customName: !!(previous && previous.customName) || clean.customName,
    manual: false,
    token: clean.token || (previous ? previous.token : ''),
    addedAt: (previous && previous.addedAt) || clean.addedAt || Date.now(),
    lastConnectedAt: clean.lastConnectedAt || (previous ? previous.lastConnectedAt : 0),
  };
  const out = list.filter((d) => d.id !== clean.id && d.id !== replaceId);
  out.push(merged);
  return { list: sortSaved(out), device: merged };
}

function addManualDevice(list, { name, ip } = {}) {
  const cleanNameValue = cleanName(name);
  if (!cleanNameValue) return { list, error: 'Give the device a name.' };
  if (!validateIpv4(ip)) return { list, error: 'Enter a valid local IP address, like 192.168.1.20.' };
  const existing = list.find((d) => d.ip === ip && d.manual);
  if (existing) return { list, device: existing, error: 'That address is already saved.' };
  if (list.length >= MAX_SAVED_DEVICES) {
    return { list, error: `Saved devices is full (${MAX_SAVED_DEVICES}). Remove one first.` };
  }
  const device = {
    id: 'manual-' + crypto.randomUUID(),
    name: cleanNameValue, os: '', ip, port: 47820, token: '',
    customName: true, manual: true, addedAt: Date.now(), lastConnectedAt: 0,
  };
  return { list: sortSaved([...list, device]), device };
}

function renameSavedDevice(list, id, name) {
  const clean = cleanName(name);
  if (!clean) return { list, error: 'Give the device a name.' };
  let found = false;
  const out = list.map((d) => {
    if (d.id !== id) return d;
    found = true;
    return { ...d, name: clean, customName: true };
  });
  return found ? { list: out } : { list, error: 'That saved device is gone.' };
}

function removeSavedDevice(list, id) {
  return list.filter((d) => d.id !== id);
}

// Discovery matched a saved device by ID: follow its new address.
function updateSavedFromDiscovery(list, discovered) {
  let changed = false;
  const byId = new Map((discovered || []).map((d) => [d.id, d]));
  const out = list.map((saved) => {
    const seen = byId.get(saved.id);
    if (!seen) return saved;
    const next = {
      ...saved,
      ip: validateIpv4(seen.ip) ? seen.ip : saved.ip,
      port: cleanPort(seen.port),
      os: cleanOs(seen.os) || saved.os,
      name: saved.customName ? saved.name : (cleanName(seen.name) || saved.name),
    };
    if (next.ip !== saved.ip || next.port !== saved.port ||
        next.os !== saved.os || next.name !== saved.name) changed = true;
    return next;
  });
  return { list: out, changed };
}

function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}
function hashToken(token) {
  return crypto.createHash('sha256').update('pairvelo-trust:' + token, 'utf8').digest('hex');
}

// Host side: issue (or rotate) the token for a controller. Returns the
// plaintext token to send once over the encrypted channel; only its hash
// is kept in the trusted list. Any previous token stops working.
function issueTrustedToken(list, { id, name, os } = {}) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return { list, token: '' };
  const token = generateToken();
  const existing = list.find((d) => d.id === id);
  if (!existing && list.length >= MAX_TRUSTED_DEVICES) return { list, token: '' };
  const record = {
    id,
    name: cleanName(name) || (existing && existing.name) || 'Device',
    os: cleanOs(os) || (existing && existing.os) || '',
    tokenHash: hashToken(token),
    createdAt: (existing && existing.createdAt) || Date.now(),
    lastConnectedAt: Date.now(),
  };
  return { list: [...list.filter((d) => d.id !== id), record], token };
}

function trustedPskFor(list, controllerId) {
  const record = (list || []).find((d) => d.id === controllerId);
  return record ? record.tokenHash : null;
}
function revokeTrusted(list, id) {
  return list.filter((d) => d.id !== id);
}

module.exports = {
  MAX_SAVED_DEVICES, MAX_TRUSTED_DEVICES, ID_RE, TOKEN_RE,
  sanitizeSavedDevices, sanitizeTrustedDevices, sortSaved,
  upsertSavedDevice, addManualDevice, renameSavedDevice, removeSavedDevice,
  updateSavedFromDiscovery, generateToken, hashToken,
  issueTrustedToken, trustedPskFor, revokeTrusted,
};
