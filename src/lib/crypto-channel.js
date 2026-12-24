'use strict';
// Encrypted signaling channel between two devices on the LAN.
//
// Handshake: both sides send an X25519 public key + nonce in the clear
// (length-prefixed JSON "hello"). Session keys are derived with HKDF over
//   IKM = X25519 shared secret || pairing code (pre-shared key)
// so a passive sniffer learns nothing and an active attacker without the
// 6-digit code cannot derive the keys. Trusted reconnect uses
// hash(per-device token) as the PSK instead of the code; the token itself
// never crosses the network. The plaintext hello carries only the device
// ID (already broadcast by discovery) and which auth mode is being used,
// so the host can pick the right PSK or cleanly reject an unknown/revoked
// trusted device before any encrypted frame. The first encrypted frame each side
// sends is an "auth" message; if the code is wrong, AES-256-GCM decryption
// fails and the connection is rejected. Every later frame is AES-256-GCM
// with a direction+counter AAD, which rejects tampering, replay and
// reordering.
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PROTOCOL_VERSION, MAX_FRAME_BYTES } = require('./constants');

const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { privateKey, publicRaw: der.subarray(der.length - 32) };
}
function importPublic(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}
function deriveKeys(sharedSecret, code, clientNonce, serverNonce) {
  const ikm = Buffer.concat([sharedSecret, Buffer.from('pairvelo-psk:' + code, 'utf8')]);
  const salt = crypto.createHash('sha256').update(clientNonce).update(serverNonce).digest();
  const c2s = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'pairvelo v1 client-to-host', 32));
  const s2c = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'pairvelo v1 host-to-client', 32));
  return { c2s, s2c };
}

class SecureChannel extends EventEmitter {
  // role: 'host' (listening side) or 'controller' (connecting side)
  constructor(socket, { role, code, psk, pskResolver, selfName, selfOs, selfId = '',
    authMode = 'code', expectedPeerId = '', handshakeTimeoutMs = 10000 }) {
    super();
    this.socket = socket;
    this.role = role;
    this.psk = psk !== undefined ? psk : code;
    this.pskResolver = pskResolver || null; // host: (hello) -> psk string | null
    this.selfName = selfName;
    this.selfOs = selfOs;
    this.selfId = selfId;
    this.authMode = authMode;
    this.expectedPeerId = expectedPeerId;
    this.peerAuthMode = 'code';
    this.buffer = Buffer.alloc(0);
    this.helloReceived = false;
    this.ready = false;
    this.closed = false;
    this.sendCounter = 0;
    this.recvCounter = 0;
    const { privateKey, publicRaw } = generateKeyPair();
    this.privateKey = privateKey;
    this.nonce = crypto.randomBytes(16);
    this._handshakeTimer = setTimeout(() => this._fail(new Error('handshake-timeout')), handshakeTimeoutMs);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._fail(err));
    socket.on('close', () => this._onClose());
    this._writeFrame(Buffer.from(JSON.stringify({
      t: 'hello', v: PROTOCOL_VERSION,
      pub: publicRaw.toString('base64'),
      nonce: this.nonce.toString('base64'),
      id: this.selfId, auth: this.authMode,
    }), 'utf8'));
  }

  send(obj) {
    if (this.closed || !this.sendKey) return false;
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    if (plaintext.length > MAX_FRAME_BYTES - 64) return false;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, iv);
    cipher.setAAD(Buffer.from(this._sendDir + ':' + this.sendCounter, 'utf8'));
    this.sendCounter += 1;
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    this._writeFrame(Buffer.concat([iv, ct]));
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this._handshakeTimer);
    try { this.socket.destroy(); } catch { /* already gone */ }
    this.emit('close');
  }

  _writeFrame(payload) {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length, 0);
    try { this.socket.write(Buffer.concat([header, payload])); } catch { /* socket dead */ }
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_FRAME_BYTES * 2) return this._fail(new Error('frame-too-large'));
    for (;;) {
      if (this.buffer.length < 4) return;
      const len = this.buffer.readUInt32BE(0);
      if (len <= 0 || len > MAX_FRAME_BYTES) return this._fail(new Error('bad-frame-length'));
      if (this.buffer.length < 4 + len) return;
      const frame = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      if (!this.helloReceived) {
        if (!this._onHello(frame)) return;
      } else if (!this._onEncrypted(frame)) {
        return;
      }
    }
  }

  _onHello(frame) {
    let hello;
    try { hello = JSON.parse(frame.toString('utf8')); } catch { this._fail(new Error('bad-hello')); return false; }
    if (!hello || hello.t !== 'hello' || hello.v !== PROTOCOL_VERSION ||
        typeof hello.pub !== 'string' || typeof hello.nonce !== 'string') {
      this._fail(new Error('bad-hello')); return false;
    }
    const peerId = typeof hello.id === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(hello.id)
      ? hello.id : '';
    this.peerId = peerId;
    this.peerAuthMode = hello.auth === 'trusted' ? 'trusted' : 'code';
    if (this.expectedPeerId && peerId !== this.expectedPeerId) {
      this._fail(new Error('device-mismatch')); return false;
    }
    if (this.pskResolver) {
      const resolved = this.pskResolver({ id: peerId, authMode: this.peerAuthMode });
      if (typeof resolved !== 'string' || !resolved) {
        // Unknown/revoked trusted device: tell the controller plainly so
        // it can fall back to asking for the pairing code.
        this._writeFrame(Buffer.from(JSON.stringify(
          { t: 'auth-rejected', reason: 'trusted-unknown' }), 'utf8'));
        this._fail(new Error('trusted-unknown')); return false;
      }
      this.psk = resolved;
    }
    const peerPub = Buffer.from(hello.pub, 'base64');
    const peerNonce = Buffer.from(hello.nonce, 'base64');
    if (peerPub.length !== 32 || peerNonce.length !== 16) {
      this._fail(new Error('bad-hello')); return false;
    }
    let shared;
    try {
      shared = crypto.diffieHellman({ privateKey: this.privateKey, publicKey: importPublic(peerPub) });
    } catch { this._fail(new Error('bad-hello-key')); return false; }
    const clientNonce = this.role === 'controller' ? this.nonce : peerNonce;
    const serverNonce = this.role === 'host' ? this.nonce : peerNonce;
    const keys = deriveKeys(shared, this.psk, clientNonce, serverNonce);
    this.sendKey = this.role === 'controller' ? keys.c2s : keys.s2c;
    this.recvKey = this.role === 'controller' ? keys.s2c : keys.c2s;
    this._sendDir = this.role === 'controller' ? 'c' : 'h';
    this._recvDir = this.role === 'controller' ? 'h' : 'c';
    this.helloReceived = true;
    this.send({ t: 'auth', role: this.role, name: this.selfName, os: this.selfOs, id: this.selfId, v: PROTOCOL_VERSION });
    return true;
  }

  _onEncrypted(frame) {
    if (frame.length < 12 + 16 + 1) { this._fail(new Error('bad-frame')); return false; }
    const iv = frame.subarray(0, 12);
    const tag = frame.subarray(frame.length - 16);
    const ct = frame.subarray(12, frame.length - 16);
    // A plaintext auth-rejected frame can only arrive before keys exist
    // (host does not know/revoked this trusted device). It can cause a
    // fallback prompt, never access, so spoofing it is harmless.
    if (!this.ready && frame[0] === 0x7b) {
      try {
        const note = JSON.parse(frame.toString('utf8'));
        if (note && note.t === 'auth-rejected') {
          this._fail(new Error('trusted-rejected')); return false;
        }
      } catch { /* fall through to decrypt, which will fail cleanly */ }
    }
    let plaintext;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.recvKey, iv);
      decipher.setAAD(Buffer.from(this._recvDir + ':' + this.recvCounter, 'utf8'));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      // Wrong pairing code/token, tampered frame, replay or reorder.
      if (!this.ready && this.role === 'host' && this.peerAuthMode === 'trusted') {
        this._writeFrame(Buffer.from(JSON.stringify(
          { t: 'auth-rejected', reason: 'trusted-invalid' }), 'utf8'));
      }
      // Controller side, trusted mode: the host's auth frame not decrypting
      // means our token no longer matches (rotated/revoked) — same clean
      // fallback as an explicit rejection.
      const trustedMismatch = !this.ready && this.role === 'controller' &&
        this.authMode === 'trusted';
      this._fail(new Error(this.ready ? 'decrypt-failed'
        : trustedMismatch ? 'trusted-rejected' : 'auth-failed'));
      return false;
    }
    this.recvCounter += 1;
    let msg;
    try { msg = JSON.parse(plaintext.toString('utf8')); } catch { this._fail(new Error('bad-json')); return false; }
    if (!this.ready) {
      if (!msg || msg.t !== 'auth' || typeof msg.name !== 'string' || msg.name.length > 64 ||
          typeof msg.os !== 'string' || msg.os.length > 32) {
        this._fail(new Error('auth-failed')); return false;
      }
      const authId = typeof msg.id === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(msg.id)
        ? msg.id : '';
      if (this.peerId && authId && authId !== this.peerId) {
        this._fail(new Error('auth-failed')); return false;
      }
      this.ready = true;
      clearTimeout(this._handshakeTimer);
      this.peer = {
        name: msg.name, os: msg.os, role: msg.role,
        id: authId || this.peerId || '', authMode: this.peerAuthMode,
      };
      this.emit('ready', this.peer);
      return true;
    }
    this.emit('message', msg);
    return true;
  }

  _fail(err) {
    if (this.closed) return;
    this.failure = err;
    // An auth failure is a normal, attacker-triggerable outcome (wrong
    // code), and both sides of a wrong-code attempt fail: the controller
    // cannot decrypt the host's auth frame either. EventEmitter throws on
    // an 'error' event with no listener, which turned that race into a
    // crash (macOS CI) whenever the side nobody was listening to failed
    // first. Only emit when someone is listening; 'close' always fires.
    if (this.listenerCount('error') > 0) this.emit('error', err);
    this.close();
  }
  _onClose() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this._handshakeTimer);
    this.emit('close');
  }
}
module.exports = { SecureChannel, deriveKeys };
