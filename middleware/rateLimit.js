/**
 * In-memory sliding-window rate limiter for login attempts.
 * Tracks failed attempts per IP + email key to protect against brute-force logins.
 */

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_ATTEMPTS = 5;

const attemptStore = new Map();

function buildKey(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const email = String(req.body?.email || '').trim().toLowerCase();
  return `${ip}:${email}`;
}

function pruneOldAttempts(timestamps, now) {
  return timestamps.filter((ts) => now - ts < WINDOW_MS);
}

function loginRateLimit(req, res, next) {
  const key = buildKey(req);
  const now = Date.now();
  const recent = pruneOldAttempts(attemptStore.get(key) || [], now);

  if (recent.length >= MAX_ATTEMPTS) {
    const oldest = recent[0];
    const retryAfterSeconds = Math.max(1, Math.ceil((WINDOW_MS - (now - oldest)) / 1000));
    res.set('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({
      error: `Too many failed login attempts. Please wait ${Math.ceil(retryAfterSeconds / 60)} minute(s) before trying again.`
    });
  }

  attemptStore.set(key, recent);
  req.rateLimitKey = key;
  return next();
}

function recordFailedLogin(key) {
  if (!key) return;
  const now = Date.now();
  const recent = pruneOldAttempts(attemptStore.get(key) || [], now);
  recent.push(now);
  attemptStore.set(key, recent);
}

function clearLoginAttempts(key) {
  if (!key) return;
  attemptStore.delete(key);
}

module.exports = {
  loginRateLimit,
  recordFailedLogin,
  clearLoginAttempts
};
