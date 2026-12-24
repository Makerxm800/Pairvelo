'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const { SecureChannel } = require('../src/lib/crypto-channel');

async function makePair(hostCode, controllerCode) {
  let hostRef;
  const server = net.createServer((socket) => {
    hostRef = new SecureChannel(socket, { role: 'host', code: hostCode, selfName: 'HostPC', selfOs: 'linux' });
    // Capture errors from birth: a wrong-code attempt fails BOTH sides in
    // either order, and an unlistened 'error' event throws.
    hostRef.errorPromise = once(hostRef, 'error');
    server.emit('host', hostRef);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hostPromise = new Promise((r) => server.once('host', r));
  const socket = net.connect(server.address().port, '127.0.0.1');
  const controller = new SecureChannel(socket, { role: 'controller', code: controllerCode, selfName: 'CtrlPC', selfOs: 'win32' });
  controller.errorPromise = once(controller, 'error');
  const host = await hostPromise;
  return { server, host, controller };
}
const once = (emitter, event) => new Promise((r) => emitter.once(event, r));

test('handshake with correct code: ready both sides, messages flow encrypted', async () => {
  const { server, host, controller } = await makePair('123456', '123456');
  const [hostPeer, ctrlPeer] = await Promise.all([once(host, 'ready'), once(controller, 'ready')]);
  assert.equal(hostPeer.name, 'CtrlPC');
  assert.equal(ctrlPeer.name, 'HostPC');
  const got = once(host, 'message');
  controller.send({ t: 'offer', sdp: 'v=0 secret-sdp' });
  assert.deepEqual(await got, { t: 'offer', sdp: 'v=0 secret-sdp' });
  const got2 = once(controller, 'message');
  host.send({ t: 'accept', viewOnly: false, clipboard: true, inputAvailable: true });
  assert.equal((await got2).t, 'accept');
  host.close(); controller.close(); server.close();
});

test('wrong pairing code is rejected with auth-failed', async () => {
  const { server, host, controller } = await makePair('123456', '999999');
  assert.equal((await host.errorPromise).message, 'auth-failed');
  assert.equal((await controller.errorPromise).message, 'auth-failed');
  host.close(); controller.close(); server.close();
});

test('tampered frame is rejected', async () => {
  // MITM proxy that flips a byte in the first encrypted frame host->controller
  let hostRef;
  const server = net.createServer((socket) => {
    hostRef = new SecureChannel(socket, { role: 'host', code: '123456', selfName: 'H', selfOs: 'linux' });
    hostRef.on('error', () => {}); // host side may also fail; never unlistened
    server.emit('host', hostRef);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const proxySockets = [];
  const proxy = net.createServer((clientSock) => {
    const upstream = net.connect(server.address().port, '127.0.0.1');
    proxySockets.push(clientSock, upstream);
    let frames = 0; let buf = Buffer.alloc(0);
    upstream.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        const frame = Buffer.from(buf.subarray(0, 4 + len));
        buf = buf.subarray(4 + len);
        frames += 1;
        if (frames === 2) frame[frame.length - 1] ^= 0xff; // corrupt auth tag
        clientSock.write(frame);
      }
    });
    clientSock.on('data', (chunk) => upstream.write(chunk));
    clientSock.on('error', () => upstream.destroy());
    upstream.on('error', () => clientSock.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const socket = net.connect(proxy.address().port, '127.0.0.1');
  const controller = new SecureChannel(socket, { role: 'controller', code: '123456', selfName: 'C', selfOs: 'win32' });
  const err = await once(controller, 'error');
  assert.equal(err.message, 'auth-failed');
  controller.close(); if (hostRef) hostRef.close();
  proxySockets.forEach((s) => s.destroy()); proxy.close(); server.close();
});

test('oversized frame header is rejected', async () => {
  const server = net.createServer((socket) => {
    const host = new SecureChannel(socket, { role: 'host', code: '123456', selfName: 'H', selfOs: 'linux' });
    server.emit('host', host);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hostPromise = once(server, 'host');
  const raw = net.connect(server.address().port, '127.0.0.1');
  const host = await hostPromise;
  const errPromise = once(host, 'error');
  const header = Buffer.alloc(4); header.writeUInt32BE(99999999, 0);
  raw.write(header);
  assert.equal((await errPromise).message, 'bad-frame-length');
  raw.destroy(); host.close(); server.close();
});
