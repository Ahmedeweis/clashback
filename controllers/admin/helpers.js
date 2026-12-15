// Shared helpers for the admin controllers: input checks and player records.

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true; // the message is safe to show to the admin
  }
}

/** "#ABC" for a player or clan tag ("abc", "#abc", "%23abc"); null when empty. */
function normTag(tag, field = "tag") {
  if (tag === undefined || tag === null || String(tag).trim() === "") return null;
  const t = `#${decodeURIComponent(String(tag)).trim().replace(/^#/, "").toUpperCase()}`;
  if (!/^#[0-9A-Z]{3,15}$/.test(t)) throw new HttpError(400, `Invalid ${field}`);
  return t;
}

function requireText(value, field, max = 100) {
  const s = String(value ?? "").trim();
  if (!s) throw new HttpError(400, `${field} is required`);
  if (s.length > max) throw new HttpError(400, `${field} is too long`);
  return s;
}

function optionalText(value, max = 500) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (s.length > max) throw new HttpError(400, "Text is too long");
  return s || null;
}

function optionalInt(value, field, min, max) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `Invalid ${field}`);
  return n;
}

function requireInt(value, field, min, max) {
  const n = optionalInt(value, field, min, max);
  if (n === null) throw new HttpError(400, `${field} is required`);
  return n;
}

/** Remember a player (by tag) and the name it had; keeps the latest name and TH. */
function upsertPlayer(conn, tag, name, th) {
  if (!tag) return;
  conn.prepare(`
    INSERT INTO players (tag, name, th) VALUES (?, ?, ?)
    ON CONFLICT (tag) DO UPDATE SET
      name = excluded.name,
      th = COALESCE(excluded.th, players.th),
      last_seen = CURRENT_TIMESTAMP
  `).run(tag, name, th ?? null);
  conn.prepare("INSERT OR IGNORE INTO player_names (tag, name) VALUES (?, ?)").run(tag, name);
}

/** The key that identifies one player across records: the tag, or the name when no tag yet. */
const playerKey = (tag, name) => tag || `name:${String(name).trim().toLowerCase()}`;

module.exports = { HttpError, normTag, requireText, optionalText, optionalInt, requireInt, upsertPlayer, playerKey };
