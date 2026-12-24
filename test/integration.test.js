'use strict';
// Two peers over loopback: discovery, encrypted signaling, pairing accept,
// and validated input/clipboard/quality messages end to end.
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { SecureChannel } = require('../src/lib/crypto-channel');
const { Discovery } = require('../src/lib/discovery');
const { validateSignalMessage, validateDataMessage } = require('../src/lib/validation');
const { RateLimiter } = require('../src/lib/rate-limit');

const once = (emitter, event) => new Promise((r) => emitter.once(event, r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('discovery: announce packets populate the device list, junk is ignored', async () => {
  // Note: this VM blocks UDP sends (EPERM), so packets are fed through the
  // same handler the socket uses. The UDP transport itself is exercised on
  // real machines / CI; packet validation is covered in validation.test.js.
  const { encodePacket } = require('../src/lib/discovery');
  const ctrl = new Discovery({
    id: 'ctrl-device-1', name: 'Laptop', os: 'darwin', signalPort: 47820,
    discoveryPort: 47922, announceTargets: ['127.0.0.1:47921'],
  });
  try {
    const announce = encodePacket({
      magic: 'pairvelo', v: 1, type: 'announce', id: 'host-device-1',
      name: 'Studio PC', os: 'win32', port: 47820,
    });
    const devicesPromise = once(ctrl, 'devices');
    ctrl._onMessage(announce, { address: '192.168.1.20' });
    const devices = await devicesPromise;
    assert.equal(devices.length, 1);
    assert.equal(devices[0].name, 'Studio PC');
    assert.equal(devices[0].ip, '192.168.1.20');
    assert.equal(devices[0].port, 47820);
    // own announce and junk packets are ignored
    ctrl._onMessage(encodePacket({
      magic: 'pairvelo', v: 1, type: 'announce', id: 'ctrl-device-1',
      name: 'Laptop', os: 'darwin', port: 47820,
    }), { address: '192.168.1.21' });
    ctrl._onMessage(Buffer.from('garbage'), { address: '192.168.1.22' });
    assert.equal(ctrl.list().length, 1);
    // stale devices are pruned
    ctrl.devices.get('host-device-1').lastSeen = Date.now() - 20000;
    ctrl._prune();
    assert.equal(ctrl.list().length, 0);
  } finally {
    ctrl.close();
  }
});

test('full pairing flow: accept, offer/answer/ice, input + clipboard messages', async () => {
  const rateLimiter = new RateLimiter();
  let hostChannel;
  const server = net.createServer((socket) => {
    const ip = socket.remoteAddress;
    if (rateLimiter.isBlocked(ip)) { socket.destroy(); return; }
    hostChannel = new SecureChannel(socket, {
      role: 'host', code: '424242', selfName: 'Studio PC', selfOs: 'win32',
    });
    hostChannel.on('error', (err) => {
      if (err.message === 'auth-failed') rateLimiter.recordFailure(ip);
    });
    server.emit('host', hostChannel);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // 1) wrong code first: rejected and counted
  const badSocket = net.connect(port, '127.0.0.1');
  const badHostPromise = once(server, 'host');
  const badCtrl = new SecureChannel(badSocket, {
    role: 'controller', code: '000000', selfName: 'Attacker', selfOs: 'linux',
  });
  // Both sides fail a wrong-code attempt (neither can decrypt the other's
  // auth frame), in either order depending on scheduling — listen to both
  // immediately instead of racing whichever side errors first.
  const badCtrlError = once(badCtrl, 'error');
  const badHost = await badHostPromise;
  assert.equal((await once(badHost, 'error')).message, 'auth-failed');
  assert.equal((await badCtrlError).message, 'auth-failed');
  badCtrl.close(); badHost.close();
  await wait(50);

  // 2) right code: ready, accept flow, signaling exchange
  const socket = net.connect(port, '127.0.0.1');
  const hostPromise = once(server, 'host');
  const ctrl = new SecureChannel(socket, {
    role: 'controller', code: '424242', selfName: 'Laptop', selfOs: 'darwin',
  });
  const host = await hostPromise;
  const [hostPeer, ctrlPeer] = await Promise.all([once(host, 'ready'), once(ctrl, 'ready')]);
  assert.equal(hostPeer.name, 'Laptop');
  assert.equal(ctrlPeer.name, 'Studio PC');

  const acceptPromise = once(ctrl, 'message');
  host.send({ t: 'accept', viewOnly: false, clipboard: true, inputAvailable: true });
  assert.deepEqual(validateSignalMessage(await acceptPromise),
    { t: 'accept', viewOnly: false, clipboard: true, inputAvailable: true });

  const offerPromise = once(ctrl, 'message');
  host.send({ t: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' });
  assert.equal(validateSignalMessage(await offerPromise).t, 'offer');

  const answerPromise = once(host, 'message');
  ctrl.send({ t: 'answer', sdp: 'v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\n' });
  assert.equal(validateSignalMessage(await answerPromise).t, 'answer');

  const icePromise = once(host, 'message');
  ctrl.send({ t: 'ice', candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
  assert.equal(validateSignalMessage(await icePromise).t, 'ice');

  // 3) data-channel style messages validate and round-trip over the channel
  const dataPromise = once(host, 'message');
  ctrl.send({ t: 'mouse-button', button: 'left', down: true, x: 0.25, y: 0.75 });
  assert.deepEqual(validateDataMessage(await dataPromise),
    { t: 'mouse-button', button: 'left', down: true, x: 0.25, y: 0.75 });

  const clipPromise = once(ctrl, 'message');
  host.send({ t: 'clipboard', text: 'hello from host' });
  assert.deepEqual(validateDataMessage(await clipPromise), { t: 'clipboard', text: 'hello from host' });

  // malicious message is dropped by validation
  assert.equal(validateDataMessage({ t: 'key', code: 'F13; rm -rf', down: true }), null);
  assert.equal(validateSignalMessage({ t: 'exec', cmd: 'calc' }), null);

  ctrl.close(); host.close(); server.close();
});
