'use strict';
const { MAX_SDP_BYTES, MAX_CLIPBOARD_CHARS, QUALITY_PRESETS } = require('./constants');
const { isValidKeyCode } = require('./keymap');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isNum = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const isBool = (v) => typeof v === 'boolean';

// Messages over the encrypted signaling channel.
function validateSignalMessage(msg) {
  if (!isObj(msg) || typeof msg.t !== 'string') return null;
  switch (msg.t) {
    case 'offer':
    case 'answer':
      return isStr(msg.sdp, MAX_SDP_BYTES) && msg.sdp.length > 0 ? { t: msg.t, sdp: msg.sdp } : null;
    case 'ice': {
      if (msg.candidate === null) return { t: 'ice', candidate: null };
      const c = msg.candidate;
      if (!isObj(c) || !isStr(c.candidate, 1024)) return null;
      const out = { candidate: c.candidate };
      if (c.sdpMid !== undefined && c.sdpMid !== null) {
        if (!isStr(c.sdpMid, 64)) return null;
        out.sdpMid = c.sdpMid;
      }
      if (c.sdpMLineIndex !== undefined && c.sdpMLineIndex !== null) {
        if (!Number.isInteger(c.sdpMLineIndex) || c.sdpMLineIndex < 0 || c.sdpMLineIndex > 16) return null;
        out.sdpMLineIndex = c.sdpMLineIndex;
      }
      return { t: 'ice', candidate: out };
    }
    case 'accept': {
      if (!(isBool(msg.viewOnly) && isBool(msg.clipboard) && isBool(msg.inputAvailable))) return null;
      const out = {
        t: 'accept', viewOnly: msg.viewOnly, clipboard: msg.clipboard,
        inputAvailable: msg.inputAvailable,
      };
      // Optional trusted-token issue/rotation, sent once over the
      // encrypted channel after the host accepts.
      if (msg.trustToken !== undefined) {
        if (typeof msg.trustToken !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(msg.trustToken)) return null;
        out.trustToken = msg.trustToken;
      }
      if (msg.deviceId !== undefined) {
        if (typeof msg.deviceId !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(msg.deviceId)) return null;
        out.deviceId = msg.deviceId;
      }
      return out;
    }
    case 'decline': return { t: 'decline' };
    case 'busy': return { t: 'busy' };
    case 'bye': return { t: 'bye' };
    case 'session-info':
      return isBool(msg.viewOnly) && isBool(msg.clipboard) && isBool(msg.inputAvailable)
        ? { t: 'session-info', viewOnly: msg.viewOnly, clipboard: msg.clipboard, inputAvailable: msg.inputAvailable }
        : null;
    case 'error':
      return isStr(msg.code, 48) ? { t: 'error', code: msg.code } : null;
    default: return null;
  }
}

// Messages over the WebRTC data channel (input + clipboard + control).
function validateDataMessage(msg) {
  if (!isObj(msg) || typeof msg.t !== 'string') return null;
  switch (msg.t) {
    case 'mouse-move':
      return isNum(msg.x, 0, 1) && isNum(msg.y, 0, 1) ? { t: msg.t, x: msg.x, y: msg.y } : null;
    case 'mouse-button':
      return ['left', 'right', 'middle'].includes(msg.button) && isBool(msg.down) &&
        isNum(msg.x, 0, 1) && isNum(msg.y, 0, 1)
        ? { t: msg.t, button: msg.button, down: msg.down, x: msg.x, y: msg.y } : null;
    case 'wheel':
      return isNum(msg.dx, -2400, 2400) && isNum(msg.dy, -2400, 2400) &&
        isNum(msg.x, 0, 1) && isNum(msg.y, 0, 1)
        ? { t: msg.t, dx: msg.dx, dy: msg.dy, x: msg.x, y: msg.y } : null;
    case 'key':
      return isValidKeyCode(msg.code) && isBool(msg.down)
        ? { t: msg.t, code: msg.code, down: msg.down } : null;
    case 'release-all': return { t: msg.t };
    case 'clipboard':
      return isStr(msg.text, MAX_CLIPBOARD_CHARS) ? { t: msg.t, text: msg.text } : null;
    case 'quality':
      return typeof msg.preset === 'string' && QUALITY_PRESETS[msg.preset]
        ? { t: msg.t, preset: msg.preset } : null;
    case 'quality-applied':
      return typeof msg.preset === 'string' && QUALITY_PRESETS[msg.preset]
        ? { t: msg.t, preset: msg.preset } : null;
    case 'ping':
      return isNum(msg.id, 0, Number.MAX_SAFE_INTEGER) ? { t: msg.t, id: msg.id } : null;
    case 'pong':
      return isNum(msg.id, 0, Number.MAX_SAFE_INTEGER) ? { t: msg.t, id: msg.id } : null;
    default: return null;
  }
}

function validatePairingCode(code) {
  return typeof code === 'string' && /^[0-9]{6}$/.test(code);
}
function validateIpv4(ip) {
  if (typeof ip !== 'string' || ip.length > 15) return false;
  const parts = ip.split('.');
  return parts.length === 4 && parts.every((p) => /^[0-9]{1,3}$/.test(p) && Number(p) <= 255);
}
module.exports = { validateSignalMessage, validateDataMessage, validatePairingCode, validateIpv4 };
