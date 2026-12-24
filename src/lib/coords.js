'use strict';
// Map a pointer position inside a <video> element (object-fit: contain)
// to normalized 0..1 coordinates inside the actual video picture.
// Returns null when the pointer is on the letterbox bars.
function pointerToNormalized(px, py, rect, videoWidth, videoHeight) {
  if (![px, py, rect.width, rect.height, videoWidth, videoHeight].every(Number.isFinite)) return null;
  if (rect.width <= 0 || rect.height <= 0 || videoWidth <= 0 || videoHeight <= 0) return null;
  const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight);
  const dispW = videoWidth * scale;
  const dispH = videoHeight * scale;
  const offX = (rect.width - dispW) / 2;
  const offY = (rect.height - dispH) / 2;
  const x = (px - rect.left - offX) / dispW;
  const y = (py - rect.top - offY) / dispH;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}
function normalizedToAbsolute(nx, ny, display) {
  const x = Math.round(display.x + nx * (display.width - 1));
  const y = Math.round(display.y + ny * (display.height - 1));
  return {
    x: Math.min(display.x + display.width - 1, Math.max(display.x, x)),
    y: Math.min(display.y + display.height - 1, Math.max(display.y, y)),
  };
}
module.exports = { pointerToNormalized, normalizedToAbsolute };
