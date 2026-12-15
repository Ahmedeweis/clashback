// Import of old sheets. The browser reads the Excel file and sends the rows; the server saves them
// into the league log in one transaction (all or nothing).
const { getDb, transaction, audit } = require("../../utils/db");
const { HttpError, normTag, requireText, optionalText, optionalInt, requireInt } = require("./helpers");
const { labelFor } = require("./leaguesController");
const { tagForName } = require("../../utils/playerLinks");

const num = (v, min, max) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

// One hit of a war: { stars, pct, th } or null ("-" in the sheet: no attack / not attacked)
const cleanHit = (h) => (h && typeof h === "object"
  ? { stars: num(h.stars, 0, 3), pct: num(h.pct, 0, 100), th: num(h.th, 1, 30) }
  : null);

/** The league for year/month/part, created when it does not exist yet. */
function findOrCreateLeague(db, year, month, part) {
  const label = labelFor(year, month, part);
  const found = db.prepare("SELECT * FROM leagues WHERE label = ?").get(label);
  if (found) return { league: found, created: false };
  const { lastInsertRowid } = db.prepare("INSERT INTO leagues (year, month, part, label) VALUES (?, ?, ?, ?)")
    .run(year, month, part, label);
  return { league: db.prepare("SELECT * FROM leagues WHERE id = ?").get(lastInsertRowid), created: true };
}

// POST /import/cwl-stats
// { year, month, part?, clan_tag, clan_name?, file_name?, players: [{ name, rank?, atk_stars, atk_pct,
//   def_stars, def_pct, score, wars: [{ atk: hit|null, def: hit|null }] }] }
// A player already in this clan's list (same name, or the tag the name belongs to) gets its stats
// replaced; a new name is added to the list. Nothing else in the league changes.
const importCwlStats = (req, res) => {
  const b = req.body || {};
  const year = requireInt(b.year, "year", 2012, 2100);
  const month = requireInt(b.month, "month", 1, 12);
  const part = optionalInt(b.part, "part", 1, 3) || 1;
  const clanTag = normTag(b.clan_tag, "clan tag");
  if (!clanTag) throw new HttpError(400, "clan tag is required");
  const clanName = optionalText(b.clan_name, 100);
  const fileName = optionalText(b.file_name, 200);
  const players = Array.isArray(b.players) ? b.players : [];
  if (!players.length || players.length > 60) throw new HttpError(400, "Send 1 to 60 players");

  const rows = players.map((p) => {
    const wars = Array.isArray(p.wars) ? p.wars.slice(0, 10).map((w) => ({ atk: cleanHit(w?.atk), def: cleanHit(w?.def) })) : [];
    return {
      name: requireText(p.name, "Player name"),
      rank: num(p.rank, 1, 99),
      atk_stars: num(p.atk_stars, 0, 99),
      atk_pct: num(p.atk_pct, 0, 10000),
      def_stars: num(p.def_stars, 0, 99),
      def_pct: num(p.def_pct, 0, 10000),
      score: num(p.score, -10000, 10000),
      wars,
    };
  });
  const names = new Set();
  for (const r of rows) {
    const k = r.name.toLowerCase();
    if (names.has(k)) throw new HttpError(400, `The name "${r.name}" is in the sheet twice`);
    names.add(k);
  }

  const result = transaction((db) => {
    const { league, created } = findOrCreateLeague(db, year, month, part);
    db.prepare(`INSERT INTO league_clans (league_id, clan_tag, clan_name) VALUES (?, ?, ?)
      ON CONFLICT (league_id, clan_tag) DO UPDATE SET clan_name = COALESCE(league_clans.clan_name, excluded.clan_name)`)
      .run(league.id, clanTag, clanName);

    let added = 0;
    let updated = 0;
    let linked = 0;
    for (const r of rows) {
      const tag = tagForName(db, r.name);
      let sel = db.prepare(`SELECT id FROM selections WHERE league_id = ? AND clan_tag = ?
          AND (LOWER(player_name) = LOWER(?) OR (? IS NOT NULL AND player_tag = ?))`)
        .get(league.id, clanTag, r.name, tag, tag);
      if (sel) {
        updated++;
      } else {
        const { lastInsertRowid } = db.prepare(`INSERT INTO selections
          (league_id, clan_tag, player_tag, player_name, order_no, source) VALUES (?, ?, ?, ?, ?, 'import')`)
          .run(league.id, clanTag, tag, r.name, r.rank);
        sel = { id: lastInsertRowid };
        added++;
        if (tag) linked++;
      }
      db.prepare(`INSERT INTO player_league_stats
          (selection_id, rank, wars, atk_stars, atk_pct, def_stars, def_pct, score, per_war, source, file_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?)
        ON CONFLICT (selection_id) DO UPDATE SET
          rank = excluded.rank, wars = excluded.wars, atk_stars = excluded.atk_stars, atk_pct = excluded.atk_pct,
          def_stars = excluded.def_stars, def_pct = excluded.def_pct, score = excluded.score,
          per_war = excluded.per_war, source = excluded.source, file_name = excluded.file_name,
          updated_at = CURRENT_TIMESTAMP`)
        .run(sel.id, r.rank, r.wars.length || null, r.atk_stars, r.atk_pct, r.def_stars, r.def_pct, r.score,
          JSON.stringify(r.wars), fileName);
    }
    return { league_id: league.id, label: league.label, created_league: created, added, updated, linked };
  });

  audit("import.cwl_stats", { league: result.label, clan: clanTag, file: fileName, added: result.added, updated: result.updated });
  res.status(201).json(result);
};

module.exports = { importCwlStats };
