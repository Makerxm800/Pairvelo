'use strict';
// Whitelist of KeyboardEvent.code values the controller may send.
// The Rust helper maps these codes to real keys; anything else is rejected
// on both sides so network input can never reach arbitrary key injection.
const KEY_CODES = new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c) => 'Key' + c),
  ...'0123456789'.split('').map((c) => 'Digit' + c),
  'F1','F2','F3','F4','F5','F6','F7','F8','F9','F10','F11','F12',
  'Escape','Tab','CapsLock','Space','Enter','Backspace','Delete','Insert',
  'Home','End','PageUp','PageDown',
  'ArrowUp','ArrowDown','ArrowLeft','ArrowRight',
  'ShiftLeft','ShiftRight','ControlLeft','ControlRight',
  'AltLeft','AltRight','MetaLeft','MetaRight','ContextMenu',
  'Minus','Equal','BracketLeft','BracketRight','Backslash','Semicolon',
  'Quote','Backquote','Comma','Period','Slash','IntlBackslash',
  'Numpad0','Numpad1','Numpad2','Numpad3','Numpad4','Numpad5','Numpad6',
  'Numpad7','Numpad8','Numpad9','NumpadAdd','NumpadSubtract','NumpadMultiply',
  'NumpadDivide','NumpadDecimal','NumpadEnter','NumLock',
  'PrintScreen','ScrollLock','Pause',
  'MediaPlayPause','MediaTrackNext','MediaTrackPrevious',
  'AudioVolumeUp','AudioVolumeDown','AudioVolumeMute',
]);
function isValidKeyCode(code) { return typeof code === 'string' && KEY_CODES.has(code); }
module.exports = { KEY_CODES, isValidKeyCode };
