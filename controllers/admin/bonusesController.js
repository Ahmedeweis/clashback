// Bonuses: who got a bonus in which league and clan, and the data for the bonus board
// (players × leagues, like the Excel sheet).
const { getDb, transaction, audit } = require("../../utils/db");
const { HttpError, normTag, requireText, optionalText, requireInt, upsertPlayer } = require("./helpers");

const findBonus = (id) => {
  const b = getDb().prepare("SELECT * FROM bonuses WHERE id = ?").get(Number(id));
  if (!b) throw new HttpError(404, "Bonus not found");
  return b;
};

// GET /bonuses/board — everything the board needs, in one request
const getBoard = (req, res) => {
  const db = getDb();
  res.json({
    leagues: db.prepare("SELECT id, year, month, part, label FROM leagues ORDER BY year, month, part").all(),
    bonuses: db.prepare("SELECT id, league_id, clan_tag, player_tag, player_name, count, note FROM bonuses").all(),
    selections: db.prepare("SELECT league_id, clan_tag, player_tag, player_name, th FROM selections").all(),
    players: db.prepare("SELECT tag, name, th FROM players").all(),
    slots: db.prepare("SELECT league_id, clan_tag, clan_name, bonus_slots FROM league_clans").all(),
  });
};

/** The bonus a player already has in a league (any clan): by tag, or by name when there is no tag. */
const bonusInLeague = (db, leagueId, tag, name, exceptId = 0) => (tag
  ? db.prepare("SELECT id FROM bonuses WHERE league_id = ? AND player_tag = ? AND id <> ?").get(leagueId, tag, exceptId)
  : db.prepare("SELECT id FROM bonuses WHERE league_id = ? AND player_tag IS NULL AND LOWER(TRIM(player_name)) = LOWER(TRIM(?)) AND id <> ?")
    .get(leagueId, name, exceptId));

// POST /bonuses  { league_id, clan_tag, player_tag?, player_name, note? }
// One bonus per player per league: a second one is refused (409).
const createBonus = (req, res) => {
  const leagueId = requireInt(req.body.league_id, "league", 1, Number.MAX_SAFE_INTEGER);
  if (!getDb().prepare("SELECT 1 FROM leagues WHERE id = ?").get(leagueId)) throw new HttpError(404, "League not found");
  const clanTag = normTag(req.body.clan_tag, "clan tag");
  if (!clanTag) throw new HttpError(400, "Clan is required");
  const tag = normTag(req.body.player_tag, "player tag");
  const name = requireText(req.body.player_name, "Player name");
  const note = optionalText(req.body.note);

  const id = transaction((db) => {
    if (bonusInLeague(db, leagueId, tag, name)) throw new HttpError(409, "This player already has a bonus in this league");
    upsertPlayer(db, tag, name);
    return db.prepare(`INSERT INTO bonuses (league_id, clan_tag, player_tag, player_name, count, note)
      VALUES (?, ?, ?, ?, 1, ?)`).run(leagueId, clanTag, tag, name, note).lastInsertRowid;
  });
  audit("bonus.add", { league_id: leagueId, clan: clanTag, tag, name });
  res.status(201).json(findBonus(id));
};

// PATCH /bonuses/:id  { note?, player_tag?, player_name?, clan_tag? } — the count is always 1
const updateBonus = (req, res) => {
  const b = findBonus(req.params.id);
  const tag = req.body.player_tag !== undefined ? normTag(req.body.player_tag, "player tag") : b.player_tag;
  const name = req.body.player_name !== undefined ? requireText(req.body.player_name, "Player name") : b.player_name;
  const note = req.body.note !== undefined ? optionalText(req.body.note) : b.note;
  const clanTag = req.body.clan_tag !== undefined ? normTag(req.body.clan_tag, "clan tag") || b.clan_tag : b.clan_tag;
  if (req.body.count !== undefined && Number(req.body.count) !== 1) throw new HttpError(400, "One bonus per player per league");
  transaction((db) => {
    if (bonusInLeague(db, b.league_id, tag, name, b.id)) throw new HttpError(409, "This player already has a bonus in this league");
    upsertPlayer(db, tag, name);
    db.prepare("UPDATE bonuses SET player_tag = ?, player_name = ?, count = 1, note = ?, clan_tag = ? WHERE id = ?")
      .run(tag, name, note, clanTag, b.id);
  });
  audit("bonus.update", { id: b.id, tag, name });
  res.json(findBonus(b.id));
};

// DELETE /bonuses/:id
const deleteBonus = (req, res) => {
  const b = findBonus(req.params.id);
  getDb().prepare("DELETE FROM bonuses WHERE id = ?").run(b.id);
  audit("bonus.delete", { id: b.id, name: b.player_name, league_id: b.league_id });
  res.status(204).end();
};

// GET /players?q=  — players to pick from (by name, old name or tag), plus names not linked to a tag yet
const searchPlayers = (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json([]);
  const like = `%${q.replace(/[%_]/g, "")}%`;
  const db = getDb();
  const tagged = db.prepare(`
    SELECT p.tag, p.name, p.th FROM players p
    WHERE p.tag LIKE ? OR p.name LIKE ? OR EXISTS (SELECT 1 FROM player_names n WHERE n.tag = p.tag AND n.name LIKE ?)
    ORDER BY p.last_seen DESC LIMIT 20
  `).all(like, like, like);
  const untagged = db.prepare(`
    SELECT NULL AS tag, player_name AS name, MAX(th) AS th FROM (
      SELECT player_name, th FROM selections WHERE player_tag IS NULL AND player_name LIKE ?
      UNION ALL SELECT player_name, NULL FROM bonuses WHERE player_tag IS NULL AND player_name LIKE ?
    ) GROUP BY LOWER(player_name) LIMIT 10
  `).all(like, like);
  res.json([...tagged, ...untagged]);
};

module.exports = { getBoard, createBonus, updateBonus, deleteBonus, searchPlayers };
