'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { validateSignalMessage, validateDataMessage, validatePairingCode, validateIpv4 } = require('../src/lib/validation');
const { decodePacket } = require('../src/lib/discovery');
const { pointerToNormalized, normalizedToAbsolute } = require('../src/lib/coords');
const { isValidKeyCode } = require('../src/lib/keymap');
const { validateSettings } = require('../src/lib/settings');
const { RateLimiter } = require('../src/lib/rate-limit');

test('signal validation accepts good, rejects bad', () => {
  assert.ok(validateSignalMessage({ t: 'offer', sdp: 'v=0' }));
  assert.equal(validateSignalMessage({ t: 'offer', sdp: 'x'.repeat(70000) }), null);
  assert.equal(validateSignalMessage({ t: 'offer', sdp: 42 }), null);
  assert.ok(validateSignalMessage({ t: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } }));
  assert.equal(validateSignalMessage({ t: 'ice', candidate: { candidate: 'x', sdpMLineIndex: -1 } }), null);
  assert.equal(validateSignalMessage({ t: 'run-shell', cmd: 'rm -rf /' }), null);
  assert.equal(validateSignalMessage(null), null);
  assert.equal(validateSignalMessage('offer'), null);
});

test('data validation bounds input', () => {
  assert.ok(validateDataMessage({ t: 'mouse-move', x: 0.5, y: 1 }));
  assert.equal(validateDataMessage({ t: 'mouse-move', x: 1.5, y: 0 }), null);
  assert.equal(validateDataMessage({ t: 'mouse-move', x: NaN, y: 0 }), null);
  assert.ok(validateDataMessage({ t: 'mouse-button', button: 'right', down: true, x: 0, y: 0 }));
  assert.equal(validateDataMessage({ t: 'mouse-button', button: 'sideways', down: true, x: 0, y: 0 }), null);
  assert.ok(validateDataMessage({ t: 'key', code: 'KeyA', down: true }));
  assert.equal(validateDataMessage({ t: 'key', code: 'LaunchCalculator', down: true }), null);
  assert.ok(validateDataMessage({ t: 'clipboard', text: 'hello' }));
  assert.equal(validateDataMessage({ t: 'clipboard', text: 'x'.repeat(40000) }), null);
  assert.ok(validateDataMessage({ t: 'quality', preset: 'high' }));
  assert.equal(validateDataMessage({ t: 'quality', preset: 'ultra-8k' }), null);
  assert.equal(validateDataMessage({ t: 'wheel', dx: 0, dy: 99999, x: 0, y: 0 }), null);
});

test('pairing code and IP validation', () => {
  assert.ok(validatePairingCode('012345'));
  assert.equal(validatePairingCode('12345'), false);
  assert.equal(validatePairingCode('12345a'), false);
  assert.ok(validateIpv4('192.168.1.20'));
  assert.equal(validateIpv4('999.1.1.1'), false);
  assert.equal(validateIpv4('example.com'), false);
});

test('discovery packet validation', () => {
  const good = Buffer.from(JSON.stringify({ magic: 'pairvelo', v: 1, type: 'announce', id: 'abcd1234-ef', name: 'Studio PC', os: 'win32', port: 47820 }));
  assert.ok(decodePacket(good));
  assert.equal(decodePacket(Buffer.from('not json')), null);
  assert.equal(decodePacket(Buffer.from(JSON.stringify({ magic: 'other', v: 1, type: 'announce', id: 'abcd1234', name: 'X', os: 'linux', port: 1 }))), null);
  assert.equal(decodePacket(Buffer.from(JSON.stringify({ magic: 'pairvelo', v: 1, type: 'announce', id: 'abcd1234', name: 'bad\u0001name', os: 'linux', port: 47820 }))), null);
  assert.equal(decodePacket(Buffer.alloc(600, 65)), null);
});

test('coordinate mapping with letterbox', () => {
  const rect = { left: 0, top: 0, width: 1000, height: 1000 };
  // 16:9 video in square element: bars top/bottom
  assert.equal(pointerToNormalized(500, 10, rect, 1920, 1080), null);
  const center = pointerToNormalized(500, 500, rect, 1920, 1080);
  assert.ok(Math.abs(center.x - 0.5) < 0.001 && Math.abs(center.y - 0.5) < 0.001);
  const corner = pointerToNormalized(0, 219, rect, 1920, 1080);
  assert.ok(corner && corner.x < 0.001 && corner.y < 0.01);
  assert.deepEqual(normalizedToAbsolute(0, 0, { x: 1920, y: 0, width: 1920, height: 1080 }), { x: 1920, y: 0 });
  assert.deepEqual(normalizedToAbsolute(1, 1, { x: 1920, y: 0, width: 1920, height: 1080 }), { x: 3839, y: 1079 });
});

test('keymap whitelist', () => {
  assert.ok(isValidKeyCode('ControlLeft'));
  assert.ok(isValidKeyCode('F12'));
  assert.equal(isValidKeyCode('BrowserBack'), false);
  assert.equal(isValidKeyCode(''), false);
});

test('settings validation clamps bad input', () => {
  const s = validateSettings({ deviceName: '  My PC\u0007 ', quality: 'nope', viewOnly: 'yes', hostEnabled: false });
  assert.equal(s.deviceName, 'My PC');
  assert.equal(s.quality, 'balanced');
  assert.equal(s.viewOnly, false);
  assert.equal(s.hostEnabled, false);
  assert.equal(validateSettings(null).hostEnabled, true);
  assert.equal(validateSettings({ deviceName: '' }).deviceName.length > 0, true);
});

test('rate limiter locks out after repeated failures', () => {
  const rl = new RateLimiter({ maxFailures: 5, windowMs: 60000, lockoutMs: 120000 });
  const t0 = 1000000;
  for (let i = 0; i < 4; i++) assert.equal(rl.recordFailure('1.2.3.4', t0 + i), false);
  assert.equal(rl.recordFailure('1.2.3.4', t0 + 10), true);
  assert.ok(rl.isBlocked('1.2.3.4', t0 + 60000));
  assert.equal(rl.isBlocked('1.2.3.4', t0 + 130000), false);
  assert.equal(rl.isBlocked('5.6.7.8', t0), false);
  rl.recordFailure('5.6.7.8', t0);
  rl.recordSuccess('5.6.7.8');
  assert.equal(rl.isBlocked('5.6.7.8', t0), false);
});
