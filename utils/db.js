// SQLite database (Node's built-in node:sqlite, no extra package): league history, bonuses,
// players and owners. One file, data/clash.db, next to the CWL archive, so moving the server is
// copying the data/ folder. Everything else talks to the database through this module.
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, "clash.db");

// Schema changes: append a new entry, never edit an old one (old databases replay only the new ones)
const MIGRATIONS = [
  // 1: owners, players, leagues, participants and bonuses
  `
  CREATE TABLE owners (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    whatsapp TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE players (
    tag TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    th INTEGER,
    owner_id INTEGER REFERENCES owners(id) ON DELETE SET NULL,
    first_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE player_names (
    tag TEXT NOT NULL REFERENCES players(tag) ON DELETE CASCADE,
    name TEXT NOT NULL,
    seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (tag, name)
  );
  -- A league: "6-2026", or "6II-2026" for a second league in the same month (part 2)
  CREATE TABLE leagues (
    id INTEGER PRIMARY KEY,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
    part INTEGER NOT NULL DEFAULT 1 CHECK (part BETWEEN 1 AND 3),
    label TEXT NOT NULL UNIQUE,
    api_season TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (year, month, part)
  );
  -- One of our clans in a league: its war league, final rank and how many bonuses it had
  CREATE TABLE league_clans (
    league_id INTEGER NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    clan_tag TEXT NOT NULL,
    clan_name TEXT,
    war_league TEXT,
    rank INTEGER,
    bonus_slots INTEGER,
    note TEXT,
    PRIMARY KEY (league_id, clan_tag)
  );
  -- Who played for a clan in a league. player_tag is empty for old imported names not linked yet
  CREATE TABLE selections (
    id INTEGER PRIMARY KEY,
    league_id INTEGER NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    clan_tag TEXT NOT NULL,
    player_tag TEXT,
    player_name TEXT NOT NULL,
    th INTEGER,
    order_no INTEGER,
    source TEXT NOT NULL DEFAULT 'site',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX selections_league ON selections (league_id, clan_tag);
  CREATE INDEX selections_player ON selections (player_tag);
  CREATE UNIQUE INDEX selections_unique_tag ON selections (league_id, clan_tag, player_tag)
    WHERE player_tag IS NOT NULL;
  -- A bonus given to a player in a league (count > 1 for more than one in the same league)
  CREATE TABLE bonuses (
    id INTEGER PRIMARY KEY,
    league_id INTEGER NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
    clan_tag TEXT NOT NULL,
    player_tag TEXT,
    player_name TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1),
    note TEXT,
    source TEXT NOT NULL DEFAULT 'site',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX bonuses_league ON bonuses (league_id, clan_tag);
  CREATE INDEX bonuses_player ON bonuses (player_tag);
  -- Every change made from the admin pages
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    action TEXT NOT NULL,
    details TEXT
  );
  `,
  // 2: a participant's CWL stats in a league (from an imported stats sheet, later from the game API).
  // One row per participant; removing the participant removes its stats.
  `
  CREATE TABLE player_league_stats (
    selection_id INTEGER PRIMARY KEY REFERENCES selections(id) ON DELETE CASCADE,
    rank INTEGER,
    wars INTEGER,
    atk_stars INTEGER,
    atk_pct REAL,
    def_stars INTEGER,
    def_pct REAL,
    score REAL,
    per_war TEXT,
    source TEXT NOT NULL DEFAULT 'import',
    file_name TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  `,
  // 3: one bonus per player per league (never two, not even in two clans). Extra copies are
  // removed (the first one stays), counts go back to 1, and unique indexes keep it that way.
  `
  UPDATE bonuses SET count = 1 WHERE count <> 1;
  DELETE FROM bonuses WHERE player_tag IS NOT NULL AND id NOT IN
    (SELECT MIN(id) FROM bonuses WHERE player_tag IS NOT NULL GROUP BY league_id, player_tag);
  DELETE FROM bonuses WHERE player_tag IS NULL AND id NOT IN
    (SELECT MIN(id) FROM bonuses WHERE player_tag IS NULL GROUP BY league_id, LOWER(TRIM(player_name)));
  CREATE UNIQUE INDEX bonuses_one_per_league_tag ON bonuses (league_id, player_tag) WHERE player_tag IS NOT NULL;
  CREATE UNIQUE INDEX bonuses_one_per_league_name ON bonuses (league_id, LOWER(TRIM(player_name))) WHERE player_tag IS NULL;
  `,
  // 4: bonus rotation (utils/bonusRotation): the league it starts from, and the villages in it.
  // Counts are not stored: they come from the bonuses table. base = credit given on joining late.
  `
  CREATE TABLE rotation_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    start_year INTEGER NOT NULL,
    start_month INTEGER NOT NULL CHECK (start_month BETWEEN 1 AND 12),
    start_part INTEGER NOT NULL DEFAULT 1 CHECK (start_part BETWEEN 1 AND 3),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE rotation_members (
    player_tag TEXT PRIMARY KEY REFERENCES players(tag) ON DELETE CASCADE,
    base INTEGER NOT NULL DEFAULT 0 CHECK (base >= 0),
    active INTEGER NOT NULL DEFAULT 1,
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    left_at TEXT
  );
  `,
  // 5: rotation in rounds of 0 and 1: the league (year*10000 + month*100 + part) a village entered
  // or left in, 0 = before the first counted one. base is now the count it entered with (0 or 1).
  `
  ALTER TABLE rotation_members ADD COLUMN entry_order INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE rotation_members ADD COLUMN left_order INTEGER;
  `,
];

let db = null;

function migrate(conn) {
  conn.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const current = conn.prepare("SELECT MAX(version) AS v FROM schema_version").get().v || 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    conn.exec("BEGIN");
    try {
      conn.exec(MIGRATIONS[i]);
      conn.prepare("INSERT INTO schema_version (version) VALUES (?)").run(i + 1);
      conn.exec("COMMIT");
    } catch (err) {
      conn.exec("ROLLBACK");
      throw err;
    }
  }
}

/** The open database (opened and migrated on first use). */
function getDb() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

/** Run fn inside one transaction: all its writes are saved together, or none on error. */
function transaction(fn) {
  const conn = getDb();
  conn.exec("BEGIN");
  try {
    const result = fn(conn);
    conn.exec("COMMIT");
    return result;
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

/** Record an admin change in the audit log. */
function audit(action, details) {
  getDb().prepare("INSERT INTO audit_log (action, details) VALUES (?, ?)")
    .run(action, details === undefined ? null : JSON.stringify(details));
}

function close() {
  if (db) db.close();
  db = null;
}

module.exports = { getDb, transaction, audit, close, DATA_DIR, DB_FILE };
