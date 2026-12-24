'use strict';
const { QUALITY_PRESETS } = require('./constants');
const { sanitizeSavedDevices, sanitizeTrustedDevices } = require('./devices');
const os = require('node:os');

function defaultSettings() {
  return {
    deviceId: '',
    deviceName: (os.hostname() || 'My computer').slice(0, 40),
    hostEnabled: true,
    viewOnly: false,
    clipboardEnabled: true,
    quality: 'balanced',
    displayId: '',
    savedDevices: [],
    trustedDevices: [],
  };
}
function cleanDeviceName(name) {
  if (typeof name !== 'string') return null;
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return cleaned.length >= 1 ? cleaned : null;
}
// Merge untrusted input over defaults, rejecting anything invalid.
function validateSettings(input) {
  const out = defaultSettings();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  if (typeof input.deviceId === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(input.deviceId)) out.deviceId = input.deviceId;
  const name = cleanDeviceName(input.deviceName);
  if (name) out.deviceName = name;
  for (const key of ['hostEnabled', 'viewOnly', 'clipboardEnabled']) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  if (typeof input.quality === 'string' && QUALITY_PRESETS[input.quality]) out.quality = input.quality;
  if (typeof input.displayId === 'string' && input.displayId.length <= 128) out.displayId = input.displayId;
  // Migration: settings files from before saved/trusted devices simply
  // have no such fields and get empty lists.
  out.savedDevices = sanitizeSavedDevices(input.savedDevices);
  out.trustedDevices = sanitizeTrustedDevices(input.trustedDevices);
  return out;
}
module.exports = { defaultSettings, validateSettings, cleanDeviceName };
