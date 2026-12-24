'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const devices = require('../src/lib/devices');
const { validateSettings } = require('../src/lib/settings');
const { SecureChannel } = require('../src/lib/crypto-channel');
const { validateSignalMessage } = require('../src/lib/validation');

const once = (emitter, event) => new Promise((r) => emitter.once(event, r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKEN = 'a'.repeat(43);

test('saved devices: add manual, validate, rename, remove', () => {
  let list = [];
  let r = devices.addManualDevice(list, { name: 'Living Room PC', ip: '192.168.1.20' });
  assert.equal(r.error, undefined);
  list = r.list;
  assert.equal(list.length, 1);
  assert.equal(list[0].manual, true);
  // bad input rejected, list unchanged
  assert.ok(devices.addManualDevice(list, { name: '', ip: '192.168.1.21' }).error);
  assert.ok(devices.addManualDevice(list, { name: 'X', ip: '999.1.1.1' }).error);
  assert.ok(devices.addManualDevice(list, { name: 'Dup', ip: '192.168.1.20' }).error);
  assert.equal(list.length, 1);
  // rename keeps custom name flag
  r = devices.renameSavedDevice(list, list[0].id, 'TV PC');
  assert.equal(r.list[0].name, 'TV PC');
  assert.equal(r.list[0].customName, true);
  assert.ok(devices.renameSavedDevice(list, 'nope-nope', 'Y').error);
  // remove deletes the row (and its token with it)
  assert.equal(devices.removeSavedDevice(r.list, r.list[0].id).length, 0);
});

test('saved devices: dedupe by device ID, manual row merges, custom name kept', () => {
  const manual = devices.addManualDevice([], { name: 'My TV PC', ip: '192.168.1.20' });
  const merged = devices.upsertSavedDevice(manual.list, {
    id: 'host-device-1', name: 'Studio PC', os: 'win32',
    ip: '192.168.1.20', port: 47820, token: TOKEN, lastConnectedAt: Date.now(),
  }, { replaceId: manual.device.id });
  assert.equal(merged.list.length, 1);
  assert.equal(merged.list[0].id, 'host-device-1');
  assert.equal(merged.list[0].name, 'My TV PC'); // user's name wins
  assert.equal(merged.list[0].manual, false);
  assert.equal(merged.list[0].token, TOKEN);
  // same device again (new IP): still one row, address updated
  const again = devices.upsertSavedDevice(merged.list, {
    id: 'host-device-1', name: 'Studio PC', os: 'win32',
    ip: '192.168.1.55', port: 47820, token: 'b'.repeat(43), lastConnectedAt: Date.now(),
  });
  assert.equal(again.list.length, 1);
  assert.equal(again.list[0].ip, '192.168.1.55');
  assert.equal(again.list[0].token, 'b'.repeat(43));
});

test('saved devices: discovery match by ID updates IP automatically', () => {
  const saved = devices.upsertSavedDevice([], {
    id: 'host-device-1', name: 'Studio PC', os: 'win32',
    ip: '192.168.1.20', port: 47820, token: TOKEN, lastConnectedAt: 1000,
  }).list;
  const moved = devices.updateSavedFromDiscovery(saved, [
    { id: 'host-device-1', name: 'Studio PC', os: 'win32', ip: '192.168.1.99', port: 47820, sharing: true },
    { id: 'other-device-2', name: 'Nope', os: 'linux', ip: '192.168.1.5', port: 47820, sharing: true },
  ]);
  assert.equal(moved.changed, true);
  assert.equal(moved.list[0].ip, '192.168.1.99');
  const same = devices.updateSavedFromDiscovery(moved.list, [
    { id: 'host-device-1', name: 'Studio PC', os: 'win32', ip: '192.168.1.99', port: 47820, sharing: false },
  ]);
  assert.equal(same.changed, false);
});

test('saved devices: cap of 50 enforced, updating existing still works', () => {
  let list = [];
  for (let i = 0; i < devices.MAX_SAVED_DEVICES; i++) {
    const r = devices.addManualDevice(list, { name: 'PC ' + i, ip: `192.168.1.${i + 2}` });
    assert.equal(r.error, undefined);
    list = r.list;
  }
  assert.equal(list.length, 50);
  assert.ok(devices.addManualDevice(list, { name: 'One more', ip: '192.168.2.2' }).error);
  const update = devices.upsertSavedDevice(list, {
    id: list[0].id, name: 'Renamed by host', os: 'linux',
    ip: list[0].ip, port: 47820, token: TOKEN, lastConnectedAt: Date.now(),
  });
  assert.equal(update.error, undefined);
  assert.equal(update.list.length, 50);
});

test('settings migration: old format gains empty lists, junk is sanitized', () => {
  const old = validateSettings({ deviceName: 'My PC', quality: 'high', hostEnabled: true });
  assert.deepEqual(old.savedDevices, []);
  assert.deepEqual(old.trustedDevices, []);
  const messy = validateSettings({
    savedDevices: [
      { id: 'host-device-1', name: 'Studio', ip: '192.168.1.20', port: 47820, token: TOKEN },
      { id: 'host-device-1', name: 'Dupe', ip: '192.168.1.21' },
      { id: 'bad', name: 'Bad id', ip: '192.168.1.22' },
      { id: 'host-device-2', name: 'Bad ip', ip: 'not-an-ip' },
      { id: 'host-device-3', name: 'Bad token', ip: '192.168.1.23', token: 'short' },
      'garbage',
    ],
    trustedDevices: [
      { id: 'ctrl-device-1', name: 'Laptop', os: 'darwin', tokenHash: 'a'.repeat(64) },
      { id: 'ctrl-device-2', name: 'Bad hash', tokenHash: 'xyz' },
    ],
  });
  assert.equal(messy.savedDevices.length, 2);
  assert.equal(messy.savedDevices[1].token, ''); // invalid token dropped, row kept
  assert.equal(messy.trustedDevices.length, 1);
});

test('trusted token issue/rotate/revoke at the storage layer', () => {
  let list = [];
  const first = devices.issueTrustedToken(list, { id: 'ctrl-device-1', name: 'Laptop', os: 'darwin' });
  list = first.list;
  assert.ok(first.token.length >= 32);
  assert.equal(list[0].tokenHash, devices.hashToken(first.token));
  assert.notEqual(list[0].tokenHash, first.token); // host keeps only the hash
  assert.equal(devices.trustedPskFor(list, 'ctrl-device-1'), devices.hashToken(first.token));
  // rotation: old token no longer matches
  const second = devices.issueTrustedToken(list, { id: 'ctrl-device-1', name: 'Laptop', os: 'darwin' });
  list = second.list;
  assert.notEqual(second.token, first.token);
  assert.equal(devices.trustedPskFor(list, 'ctrl-device-1'), devices.hashToken(second.token));
  assert.notEqual(devices.trustedPskFor(list, 'ctrl-device-1'), devices.hashToken(first.token));
  // revoke: no PSK anymore
  list = devices.revokeTrusted(list, 'ctrl-device-1');
  assert.equal(devices.trustedPskFor(list, 'ctrl-device-1'), null);
});

// Host harness mirroring main.js: code PSK or trusted-hash PSK by hello.
function trustedHostServer(getTrusted) {
  const server = net.createServer((socket) => {
    const channel = new SecureChannel(socket, {
      role: 'host',
      pskResolver: ({ id, authMode }) => authMode === 'trusted'
        ? devices.trustedPskFor(getTrusted(), id)
        : '424242',
      selfName: 'Studio PC', selfOs: 'win32', selfId: 'host-device-1',
    });
    channel.errorPromise = once(channel, 'error');
    server.emit('host', channel);
  });
  return server;
}
async function attempt(server, port, opts) {
  const socket = net.connect(port, '127.0.0.1');
  const hostPromise = once(server, 'host');
  const ctrl = new SecureChannel(socket, {
    role: 'controller', selfName: 'Laptop', selfOs: 'darwin',
    selfId: 'ctrl-device-1', ...opts,
  });
  // Attach immediately, before any await: an auth error can fire on either
  // side before the test gets to await it.
  const ctrlError = once(ctrl, 'error');
  const host = await hostPromise;
  const hostError = host.errorPromise;
  return { ctrl, host, ctrlError, hostError };
}

test('trusted handshake: token accepted, wrong/revoked rejected for code fallback, rotation kills old token', async () => {
  let trusted = [];
  const issued = devices.issueTrustedToken(trusted, { id: 'ctrl-device-1', name: 'Laptop', os: 'darwin' });
  trusted = issued.list;
  const server = trustedHostServer(() => trusted);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    // 1) correct token reconnects, IDs exchanged in the handshake
    {
      const { ctrl, host } = await attempt(server, port, {
        psk: devices.hashToken(issued.token), authMode: 'trusted',
        expectedPeerId: 'host-device-1',
      });
      const [hostPeer, ctrlPeer] = await Promise.all([once(host, 'ready'), once(ctrl, 'ready')]);
      assert.equal(hostPeer.id, 'ctrl-device-1');
      assert.equal(hostPeer.authMode, 'trusted');
      assert.equal(ctrlPeer.id, 'host-device-1');
      // accept carries the rotated token and validates
      const rotated = devices.issueTrustedToken(trusted, { id: 'ctrl-device-1', name: 'Laptop', os: 'darwin' });
      trusted = rotated.list;
      const acceptPromise = once(ctrl, 'message');
      host.send({
        t: 'accept', viewOnly: false, clipboard: true, inputAvailable: true,
        deviceId: 'host-device-1', trustToken: rotated.token,
      });
      const accept = validateSignalMessage(await acceptPromise);
      assert.equal(accept.trustToken, rotated.token);
      ctrl.close(); host.close();
      await wait(50);
      var currentToken = rotated.token;
    }
    // 2) old (pre-rotation) token is rejected with the fallback signal
    {
      const { ctrl, host, ctrlError, hostError } = await attempt(server, port, {
        psk: devices.hashToken(issued.token), authMode: 'trusted',
      });
      assert.equal((await ctrlError).message, 'trusted-rejected');
      assert.equal((await hostError).message, 'auth-failed');
      ctrl.close(); host.close();
      await wait(50);
    }
    // 3) revoked: host no longer knows the device -> clean rejection
    trusted = devices.revokeTrusted(trusted, 'ctrl-device-1');
    {
      const { ctrl, host, ctrlError, hostError } = await attempt(server, port, {
        psk: devices.hashToken(currentToken), authMode: 'trusted',
      });
      assert.equal((await ctrlError).message, 'trusted-rejected');
      assert.equal((await hostError).message, 'trusted-unknown');
      ctrl.close(); host.close();
      await wait(50);
    }
    // 4) pairing code still works after revocation (the fallback path)
    {
      const { ctrl, host } = await attempt(server, port, { code: '424242' });
      const [hostPeer] = await Promise.all([once(host, 'ready'), once(ctrl, 'ready')]);
      assert.equal(hostPeer.authMode, 'code');
      ctrl.close(); host.close();
    }
  } finally {
    server.close();
  }
});
