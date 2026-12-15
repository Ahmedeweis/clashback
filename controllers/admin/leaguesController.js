// League log: leagues ("6-2026", "6II-2026"), our clans in each, who played and who got a bonus.
const { getDb, transaction, audit } = require("../../utils/db");
const {
  HttpError, normTag, requireText, optionalText, optionalInt, requireInt, upsertPlayer,
} = require("./helpers");

const PART_SUFFIX = { 1: "", 2: "II", 3: "III" };
const labelFor = (year, month, part) => `${month}${PART_SUFFIX[part]}-${year}`;

const findLeague = (id) => {
  const league = getDb().prepare("SELECT * FROM leagues WHERE id = ?").get(Number(id));
  if (!league) throw new HttpError(404, "League not found");
  return league;
};

// GET /leagues — newest first, with totals and a summary per clan
const listLeagues = (req, res) => {
  const db = getDb();
  const leagues = db.prepare("SELECT * FROM leagues ORDER BY year DESC, month DESC, part DESC").all();
  const clans = db.prepare(`
    SELECT lc.league_id, lc.clan_tag, lc.clan_name, lc.war_league, lc.bonus_slots,
      (SELECT COUNT(*) FROM selections s WHERE s.league_id = lc.league_id AND s.clan_tag = lc.clan_tag) AS players,
      (SELECT COALESCE(SUM(b.count), 0) FROM bonuses b WHERE b.league_id = lc.league_id AND b.clan_tag = lc.clan_tag) AS bonuses
    FROM league_clans lc
  `).all();
  res.json(leagues.map((l) => ({ ...l, clans: clans.filter((c) => c.league_id === l.id) })));
};

// POST /leagues  { year, month, part?, note? }
const createLeague = (req, res) => {
  const year = requireInt(req.body.year, "year", 2012, 2100);
  const month = requireInt(req.body.month, "month", 1, 12);
  const part = optionalInt(req.body.part, "part", 1, 3) || 1;
  const label = labelFor(year, month, part);
  if (getDb().prepare("SELECT 1 FROM leagues WHERE label = ?").get(label)) {
    throw new HttpError(409, `League ${label} already exists`);
  }
  const { lastInsertRowid } = getDb()
    .prepare("INSERT INTO leagues (year, month, part, label, note) VALUES (?, ?, ?, ?, ?)")
    .run(year, month, part, label, optionalText(req.body.note));
  audit("league.create", { label });
  res.status(201).json(findLeague(lastInsertRowid));
};

// PATCH /leagues/:id  { note?, api_season? }
const updateLeague = (req, res) => {
  const league = findLeague(req.params.id);
  getDb().prepare("UPDATE leagues SET note = ?, api_season = ? WHERE id = ?").run(
    req.body.note !== undefined ? optionalText(req.body.note) : league.note,
    req.body.api_season !== undefined ? optionalText(req.body.api_season, 20) : league.api_season,
    league.id,
  );
  audit("league.update", { label: league.label });
  res.json(findLeague(league.id));
};

// DELETE /leagues/:id — removes its clans, participants and bonuses too
const deleteLeague = (req, res) => {
  const league = findLeague(req.params.id);
  getDb().prepare("DELETE FROM leagues WHERE id = ?").run(league.id);
  audit("league.delete", { label: league.label });
  res.status(204).end();
};

// GET /leagues/:id — the league with every clan: settings, participants and bonuses
const getLeague = (req, res) => {
  const db = getDb();
  const league = findLeague(req.params.id);
  const clans = db.prepare("SELECT * FROM league_clans WHERE league_id = ?").all(league.id);
  // Each participant with its league stats, if any (st.per_war is JSON: one { atk, def } per war),
  // and for a linked tag: the village's TH and name today and its owner (name, WhatsApp)
  const selections = db.prepare(`
    SELECT s.*, st.rank AS stat_rank, st.wars AS stat_wars, st.atk_stars, st.atk_pct, st.def_stars, st.def_pct,
      st.score, st.per_war, st.file_name AS stat_file,
      p.th AS current_th, p.name AS current_name, o.id AS owner_id, o.name AS owner_name, o.whatsapp
    FROM selections s
      LEFT JOIN player_league_stats st ON st.selection_id = s.id
      LEFT JOIN players p ON p.tag = s.player_tag
      LEFT JOIN owners o ON o.id = p.owner_id
    WHERE s.league_id = ? ORDER BY s.clan_tag, COALESCE(s.order_no, 9999), s.th DESC, s.id
  `).all(league.id).map((s) => ({ ...s, per_war: s.per_war ? JSON.parse(s.per_war) : null }));
  const bonuses = db.prepare("SELECT * FROM bonuses WHERE league_id = ? ORDER BY id").all(league.id);
  // Clans that only have participants or bonuses (e.g. imported) are listed too
  const tags = new Set([...clans, ...selections, ...bonuses].map((r) => r.clan_tag));
  res.json({
    ...league,
    clans: [...tags].map((tag) => ({
      clan_tag: tag,
      ...(clans.find((c) => c.clan_tag === tag) || { league_id: league.id }),
      selections: selections.filter((s) => s.clan_tag === tag),
      bonuses: bonuses.filter((b) => b.clan_tag === tag),
    })),
  });
};

// PUT /leagues/:id/clans/:clanTag  { clan_name?, war_league?, rank?, bonus_slots?, note? }
// Fields left out keep their saved value.
const upsertLeagueClan = (req, res) => {
  const league = findLeague(req.params.id);
  const clanTag = normTag(req.params.clanTag, "clan tag");
  const saved = getDb().prepare("SELECT * FROM league_clans WHERE league_id = ? AND clan_tag = ?").get(league.id, clanTag) || {};
  const b = Object.fromEntries(
    ["clan_name", "war_league", "rank", "bonus_slots", "note"].map((k) => [k, req.body[k] !== undefined ? req.body[k] : saved[k]]),
  );
  getDb().prepare(`
    INSERT INTO league_clans (league_id, clan_tag, clan_name, war_league, rank, bonus_slots, note)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (league_id, clan_tag) DO UPDATE SET
      clan_name = excluded.clan_name, war_league = excluded.war_league, rank = excluded.rank,
      bonus_slots = excluded.bonus_slots, note = excluded.note
  `).run(
    league.id, clanTag, optionalText(b.clan_name, 100), optionalText(b.war_league, 50),
    optionalInt(b.rank, "rank", 1, 8), optionalInt(b.bonus_slots, "bonus count", 0, 50), optionalText(b.note),
  );
  audit("league.clan.save", { league: league.label, clan: clanTag });
  res.json(getDb().prepare("SELECT * FROM league_clans WHERE league_id = ? AND clan_tag = ?").get(league.id, clanTag));
};

// DELETE /leagues/:id/clans/:clanTag — the clan with its participants and bonuses in this league
const deleteLeagueClan = (req, res) => {
  const league = findLeague(req.params.id);
  const clanTag = normTag(req.params.clanTag, "clan tag");
  transaction((db) => {
    for (const table of ["league_clans", "selections", "bonuses"]) {
      db.prepare(`DELETE FROM ${table} WHERE league_id = ? AND clan_tag = ?`).run(league.id, clanTag);
    }
  });
  audit("league.clan.delete", { league: league.label, clan: clanTag });
  res.status(204).end();
};

// POST /leagues/:id/clans/:clanTag/selections  { players: [{ tag?, name, th? }] }
// Adds participants; a player already in this clan's list (same tag, or same name without tag) is skipped.
const addSelections = (req, res) => {
  const league = findLeague(req.params.id);
  const clanTag = normTag(req.params.clanTag, "clan tag");
  const players = Array.isArray(req.body.players) ? req.body.players : [];
  if (!players.length || players.length > 60) throw new HttpError(400, "Send 1 to 60 players");
  const rows = players.map((p) => ({
    tag: normTag(p.tag, "player tag"),
    name: requireText(p.name, "Player name"),
    th: optionalInt(p.th, "TH", 1, 30),
  }));
  const added = transaction((db) => {
    let count = 0;
    let order = db.prepare("SELECT COALESCE(MAX(order_no), 0) AS n FROM selections WHERE league_id = ? AND clan_tag = ?")
      .get(league.id, clanTag).n;
    for (const p of rows) {
      const exists = p.tag
        ? db.prepare("SELECT 1 FROM selections WHERE league_id = ? AND clan_tag = ? AND player_tag = ?").get(league.id, clanTag, p.tag)
        : db.prepare("SELECT 1 FROM selections WHERE league_id = ? AND clan_tag = ? AND player_tag IS NULL AND LOWER(player_name) = LOWER(?)")
          .get(league.id, clanTag, p.name);
      if (exists) continue;
      upsertPlayer(db, p.tag, p.name, p.th);
      db.prepare(`INSERT INTO selections (league_id, clan_tag, player_tag, player_name, th, order_no)
        VALUES (?, ?, ?, ?, ?, ?)`).run(league.id, clanTag, p.tag, p.name, p.th, ++order);
      count++;
    }
    return count;
  });
  audit("selection.add", { league: league.label, clan: clanTag, added });
  res.status(201).json({ added });
};

const findSelection = (id) => {
  const s = getDb().prepare("SELECT * FROM selections WHERE id = ?").get(Number(id));
  if (!s) throw new HttpError(404, "Participant not found");
  return s;
};

/**
 * Save the WhatsApp number of a village's owner.
 * - An owner who already has this number: the village is linked to that owner.
 * - Otherwise the village's own owner gets the number when the village is his only one;
 *   if he has other villages (or there is no owner yet) a new owner is made, named after the player.
 * An empty number leaves everything as it is.
 */
function saveWhatsapp(db, tag, whatsapp, playerName) {
  if (!tag || !whatsapp) return;
  const byNumber = db.prepare("SELECT id FROM owners WHERE TRIM(whatsapp) = ?").get(whatsapp);
  if (byNumber) {
    db.prepare("UPDATE players SET owner_id = ? WHERE tag = ?").run(byNumber.id, tag);
    return;
  }
  const ownerId = db.prepare("SELECT owner_id FROM players WHERE tag = ?").get(tag)?.owner_id;
  const villages = ownerId ? db.prepare("SELECT COUNT(*) AS n FROM players WHERE owner_id = ?").get(ownerId).n : 0;
  if (ownerId && villages === 1) {
    db.prepare("UPDATE owners SET whatsapp = ? WHERE id = ?").run(whatsapp, ownerId);
  } else {
    const { lastInsertRowid } = db.prepare("INSERT INTO owners (name, whatsapp) VALUES (?, ?)").run(playerName, whatsapp);
    db.prepare("UPDATE players SET owner_id = ? WHERE tag = ?").run(lastInsertRowid, tag);
  }
}

// PATCH /selections/:id  { player_tag?, player_name?, th?, whatsapp?, game?: { name, th } }
// Fix a name, link it to a tag, and save the owner's WhatsApp. game: the village as the game shows it
// today (the page reads it when a tag is entered), so the player's current name and TH are kept and
// the league's old name is remembered as one of its names.
const updateSelection = (req, res) => {
  const s = findSelection(req.params.id);
  const tag = req.body.player_tag !== undefined ? normTag(req.body.player_tag, "player tag") : s.player_tag;
  const name = req.body.player_name !== undefined ? requireText(req.body.player_name, "Player name") : s.player_name;
  const th = req.body.th !== undefined ? optionalInt(req.body.th, "TH", 1, 30) : s.th;
  const whatsapp = optionalText(req.body.whatsapp, 40);
  const game = req.body.game && typeof req.body.game === "object" ? req.body.game : null;
  if (tag && tag !== s.player_tag && getDb().prepare(
    "SELECT 1 FROM selections WHERE league_id = ? AND clan_tag = ? AND player_tag = ? AND id <> ?",
  ).get(s.league_id, s.clan_tag, tag, s.id)) {
    throw new HttpError(409, "This tag is already in this clan's list");
  }
  transaction((db) => {
    if (tag) {
      const known = db.prepare("SELECT 1 FROM players WHERE tag = ?").get(tag);
      if (game?.name) upsertPlayer(db, tag, requireText(game.name, "Player name"), optionalInt(game.th, "TH", 1, 30));
      else if (!known) upsertPlayer(db, tag, name, th);
      // The name in this league is one of the village's names (it may have changed since)
      db.prepare("INSERT OR IGNORE INTO player_names (tag, name) VALUES (?, ?)").run(tag, name);
    }
    db.prepare("UPDATE selections SET player_tag = ?, player_name = ?, th = ? WHERE id = ?").run(tag, name, th, s.id);
    saveWhatsapp(db, tag, whatsapp, name);
  });
  audit("selection.update", { id: s.id, tag, name, whatsapp: whatsapp ? "set" : undefined });
  res.json(findSelection(s.id));
};

// DELETE /selections/:id
const deleteSelection = (req, res) => {
  const s = findSelection(req.params.id);
  getDb().prepare("DELETE FROM selections WHERE id = ?").run(s.id);
  audit("selection.delete", { id: s.id, name: s.player_name });
  res.status(204).end();
};

module.exports = {
  labelFor, listLeagues, createLeague, updateLeague, deleteLeague, getLeague,
  upsertLeagueClan, deleteLeagueClan, addSelections, updateSelection, deleteSelection,
};
