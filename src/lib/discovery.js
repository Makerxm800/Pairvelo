'use strict';
// LAN discovery over UDP broadcast. Packets carry only a device name, id,
// OS, signaling port and whether sharing is on — no secrets. Devices
// announce even with sharing off (sharing:false) so saved devices can show
// an honest "Sharing off" status; the host server still only accepts
// connections while sharing is on. Every packet is strictly validated.
const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { MAGIC, PROTOCOL_VERSION, DISCOVERY_PORT, MAX_DISCOVERY_BYTES } = require('./constants');

function encodePacket(obj) { return Buffer.from(JSON.stringify(obj), 'utf8'); }

function decodePacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_DISCOVERY_BYTES) return null;
  let obj;
  try { obj = JSON.parse(buf.toString('utf8')); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (obj.magic !== MAGIC || obj.v !== PROTOCOL_VERSION) return null;
  if (obj.type !== 'announce' && obj.type !== 'query') return null;
  if (typeof obj.id !== 'string' || !/^[a-zA-Z0-9-]{8,64}$/.test(obj.id)) return null;
  if (obj.type === 'announce') {
    if (typeof obj.name !== 'string' || obj.name.length < 1 || obj.name.length > 40) return null;
    if (/[\u0000-\u001f\u007f]/.test(obj.name)) return null;
    if (!Number.isInteger(obj.port) || obj.port < 1024 || obj.port > 65535) return null;
    if (typeof obj.os !== 'string' || obj.os.length > 32) return null;
    if (obj.sharing !== undefined && typeof obj.sharing !== 'boolean') return null;
  }
  return obj;
}

class Discovery extends EventEmitter {
  constructor({ id, name, os, signalPort, discoveryPort = DISCOVERY_PORT, announceTargets = null }) {
    super();
    this.id = id;
    this.name = name;
    this.osName = os;
    this.signalPort = signalPort;
    this.discoveryPort = discoveryPort;
    this.announceTargets = announceTargets; // test hook: unicast targets instead of broadcast
    this.hostEnabled = false;
    this.devices = new Map(); // id -> {id,name,ip,port,os,lastSeen}
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('message', (buf, rinfo) => this._onMessage(buf, rinfo));
    this.socket.on('error', (err) => { if (this.listenerCount('error') > 0) this.emit('error', err); });
  }
  start() {
    return new Promise((resolve) => {
      this.socket.bind(this.discoveryPort, () => {
        try { this.socket.setBroadcast(true); } catch { /* no broadcast on this iface */ }
        this._announceTimer = setInterval(() => this.announce(), 3000);
        this._pruneTimer = setInterval(() => this._prune(), 2000);
        resolve();
      });
    });
  }
  setHostEnabled(enabled, name) {
    this.hostEnabled = !!enabled;
    if (name) this.name = name;
    this.announce();
  }
  _send(buf) {
    const targets = this.announceTargets || ['255.255.255.255'];
    for (const target of targets) {
      // Targets are normally plain IPs (broadcast); "ip:port" is used by
      // loopback tests where two peers share one machine.
      const match = /^([0-9.]+):([0-9]+)$/.exec(target);
      const address = match ? match[1] : target;
      const port = match ? Number(match[2]) : this.discoveryPort;
      this.socket.send(buf, port, address, () => {});
    }
  }
  announce() {
    this._send(encodePacket({
      magic: MAGIC, v: PROTOCOL_VERSION, type: 'announce',
      id: this.id, name: this.name, os: this.osName, port: this.signalPort,
      sharing: this.hostEnabled,
    }));
  }
  query() {
    this._send(encodePacket({ magic: MAGIC, v: PROTOCOL_VERSION, type: 'query', id: this.id }));
  }
  _onMessage(buf, rinfo) {
    const pkt = decodePacket(buf);
    if (!pkt || pkt.id === this.id) return;
    if (pkt.type === 'query') {
      this.announce();
      return;
    }
    const device = {
      id: pkt.id, name: pkt.name, ip: rinfo.address, port: pkt.port,
      os: pkt.os, sharing: pkt.sharing !== false, lastSeen: Date.now(),
    };
    const existing = this.devices.get(pkt.id);
    this.devices.set(pkt.id, device);
    if (!existing || existing.name !== device.name || existing.ip !== device.ip ||
        existing.port !== device.port || existing.sharing !== device.sharing) {
      this.emit('devices', this.list());
    }
  }
  _prune() {
    const cutoff = Date.now() - 10000;
    let changed = false;
    for (const [id, d] of this.devices) {
      if (d.lastSeen < cutoff) { this.devices.delete(id); changed = true; }
    }
    if (changed) this.emit('devices', this.list());
  }
  list() {
    return [...this.devices.values()]
      .map(({ id, name, ip, port, os, sharing }) => ({ id, name, ip, port, os, sharing }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  close() {
    clearInterval(this._announceTimer);
    clearInterval(this._pruneTimer);
    try { this.socket.close(); } catch { /* closed */ }
  }
}
module.exports = { Discovery, decodePacket, encodePacket };
