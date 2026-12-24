'use strict';
module.exports = {
  APP_NAME: 'Pairvelo',
  PROTOCOL_VERSION: 1,
  SIGNAL_PORT: 47820,
  DISCOVERY_PORT: 47821,
  MAGIC: 'pairvelo',
  MAX_FRAME_BYTES: 262144,
  MAX_SDP_BYTES: 65536,
  MAX_CLIPBOARD_CHARS: 32768,
  MAX_DISCOVERY_BYTES: 512,
  CODE_TTL_MS: 5 * 60 * 1000,
  ACCEPT_TIMEOUT_MS: 30000,
  QUALITY_PRESETS: {
    low:      { label: 'Low',      maxWidth: 960,  maxHeight: 540,  maxFps: 15, maxBitrate: 800000 },
    balanced: { label: 'Balanced', maxWidth: 1280, maxHeight: 720,  maxFps: 30, maxBitrate: 2500000 },
    high:     { label: 'High',     maxWidth: 1920, maxHeight: 1080, maxFps: 30, maxBitrate: 6000000 },
    max:      { label: 'Max',      maxWidth: 3840, maxHeight: 2160, maxFps: 60, maxBitrate: 12000000 },
  },
};
