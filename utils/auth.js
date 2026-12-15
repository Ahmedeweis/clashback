// Admin login: a password plus the answer to a secret question, both checked here on the server
// (the page itself is only hidden). Settings in .env:
//   ADMIN_PASSWORD_HASH  scrypt hash of the password   (make one with: npm run admin:hash -- "...")
//   ADMIN_ANSWER_HASH    scrypt hash of the answer     (answers are compared lowercased, without spaces)
//   ADMIN_QUESTION       the question shown on the login page
//   ADMIN_TOKEN_SECRET   long random text that signs the login tokens (changing it logs everyone out)
// Without them the admin pages stay off. A login gives a signed token valid for 7 days.
const crypto = require("crypto");

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

const normalizeAnswer = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");

/** "scrypt$<salt>$<hash>" for a secret (used by the admin:hash script). */
function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(secret), salt, 32);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifySecret(secret, stored) {
  const [kind, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = crypto.scryptSync(String(secret), Buffer.from(salt, "base64url"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const config = () => ({
  passwordHash: process.env.ADMIN_PASSWORD_HASH,
  answerHash: process.env.ADMIN_ANSWER_HASH,
  question: process.env.ADMIN_QUESTION || "",
  secret: process.env.ADMIN_TOKEN_SECRET,
});
const isEnabled = () => {
  const c = config();
  return Boolean(c.passwordHash && c.answerHash && c.secret && c.secret.length >= 32);
};

const sign = (payload) =>
  crypto.createHmac("sha256", config().secret).update(payload).digest("base64url");

function issueToken() {
  const expires = Date.now() + TOKEN_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ exp: expires })).toString("base64url");
  return { token: `${payload}.${sign(payload)}`, expires };
}

function verifyToken(token) {
  if (!isEnabled() || typeof token !== "string") return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  const expected = Buffer.from(sign(payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString()).exp > Date.now();
  } catch {
    return false;
  }
}

// Failed logins per IP: after MAX_FAILS the IP is locked for LOCK_MS
const fails = new Map();
const lockedFor = (ip) => {
  const f = fails.get(ip);
  if (!f) return 0;
  if (f.until && f.until > Date.now()) return f.until - Date.now();
  if (f.until) fails.delete(ip);
  return 0;
};
const recordFail = (ip) => {
  const f = fails.get(ip) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILS) f.until = Date.now() + LOCK_MS;
  fails.set(ip, f);
};

/** Check a login attempt; returns { token, expires } or an { error, status } to send back. */
function login(ip, password, answer) {
  if (!isEnabled()) return { status: 503, error: "Admin login is not configured" };
  const wait = lockedFor(ip);
  if (wait) return { status: 429, error: "Too many attempts", retryAfterSec: Math.ceil(wait / 1000) };
  const c = config();
  // Check both even when the first fails, so the time taken does not say which one was wrong
  const passwordOk = verifySecret(String(password || ""), c.passwordHash);
  const answerOk = verifySecret(normalizeAnswer(answer), c.answerHash);
  if (!passwordOk || !answerOk) {
    recordFail(ip);
    return { status: 401, error: "Wrong password or answer" };
  }
  fails.delete(ip);
  return issueToken();
}

/** Express middleware: only requests with a valid admin token (Authorization: Bearer ...) pass. */
function requireAdmin(req, res, next) {
  const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!verifyToken(token)) return res.status(401).json({ error: "Not logged in" });
  next();
}

module.exports = { login, requireAdmin, verifyToken, hashSecret, normalizeAnswer, isEnabled, config };
