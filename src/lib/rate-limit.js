'use strict';
// Per-address failed-pairing limiter: N failures inside a window -> lockout.
class RateLimiter {
  constructor({ maxFailures = 5, windowMs = 60000, lockoutMs = 120000 } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.lockoutMs = lockoutMs;
    this.entries = new Map(); // ip -> { failures: number[], lockedUntil: number }
  }
  _entry(ip) {
    let e = this.entries.get(ip);
    if (!e) { e = { failures: [], lockedUntil: 0 }; this.entries.set(ip, e); }
    return e;
  }
  isBlocked(ip, now = Date.now()) {
    const e = this.entries.get(ip);
    return !!e && e.lockedUntil > now;
  }
  retryAfterMs(ip, now = Date.now()) {
    const e = this.entries.get(ip);
    return e ? Math.max(0, e.lockedUntil - now) : 0;
  }
  recordFailure(ip, now = Date.now()) {
    const e = this._entry(ip);
    e.failures = e.failures.filter((t) => now - t < this.windowMs);
    e.failures.push(now);
    if (e.failures.length >= this.maxFailures) {
      e.lockedUntil = now + this.lockoutMs;
      e.failures = [];
    }
    return this.isBlocked(ip, now);
  }
  recordSuccess(ip) { this.entries.delete(ip); }
}
module.exports = { RateLimiter };
