// League log and bonus board for everyone: read only. Every column is named here on purpose, so
// owners, WhatsApp numbers, notes and file names never leave the admin API (routes/adminRoutes).
const { getDb } = require("../utils/db");

const LEAGUE = "id, year, month, part, label";

// GET /leagues — newest first, with a summary per clan
const listLeagues = (req, res) => {
  const db = getDb();
  const clans = db.prepare(`
    SELECT lc.league_id, lc.clan_tag, lc.clan_name, lc.war_league, lc.bonus_slots,
      (SELECT COUNT(*) FROM selections s WHERE s.league_id = lc.league_id AND s.clan_tag = lc.clan_tag) AS players,
      (SELECT COALESCE(SUM(b.count), 0) FROM bonuses b WHERE b.league_id = lc.league_id AND b.clan_tag = lc.clan_tag) AS bonuses
    FROM league_clans lc
  `).all();
  res.json(db.prepare(`SELECT ${LEAGUE} FROM leagues ORDER BY year DESC, month DESC, part DESC`).all()
    .map((l) => ({ ...l, clans: clans.filter((c) => c.league_id === l.id) })));
};

// GET /leagues/:id — each clan's players (with their league stats) and bonuses
const getLeague = (req, res) => {
  const db = getDb();
  const league = db.prepare(`SELECT ${LEAGUE} FROM leagues WHERE id = ?`).get(Number(req.params.id) || 0);
  if (!league) return res.status(404).json({ error: "League not found" });
  const clans = db.prepare("SELECT league_id, clan_tag, clan_name, war_league, rank, bonus_slots FROM league_clans WHERE league_id = ?")
    .all(league.id);
  const selections = db.prepare(`
    SELECT s.id, s.clan_tag, s.player_tag, s.player_name, s.th, p.th AS current_th,
      st.atk_stars, st.atk_pct, st.def_stars, st.def_pct, st.score, st.per_war
    FROM selections s
      LEFT JOIN player_league_stats st ON st.selection_id = s.id
      LEFT JOIN players p ON p.tag = s.player_tag
    WHERE s.league_id = ? ORDER BY s.clan_tag, COALESCE(s.order_no, 9999), s.th DESC, s.id
  `).all(league.id).map((s) => ({ ...s, per_war: s.per_war ? JSON.parse(s.per_war) : null }));
  const bonuses = db.prepare("SELECT id, clan_tag, player_tag, player_name, count FROM bonuses WHERE league_id = ? ORDER BY id")
    .all(league.id);
  const tags = new Set([...clans, ...selections, ...bonuses].map((r) => r.clan_tag));
  res.json({
    ...league,
    clans: [...tags].map((tag) => ({
      clan_tag: tag,
      ...clans.find((c) => c.clan_tag === tag),
      selections: selections.filter((s) => s.clan_tag === tag),
      bonuses: bonuses.filter((b) => b.clan_tag === tag),
    })),
  });
};

// GET /board — the bonus board (players: only those who are on it)
const getBoard = (req, res) => {
  const db = getDb();
  res.json({
    leagues: db.prepare(`SELECT ${LEAGUE} FROM leagues ORDER BY year, month, part`).all(),
    bonuses: db.prepare("SELECT id, league_id, clan_tag, player_tag, player_name, count FROM bonuses").all(),
    selections: db.prepare("SELECT league_id, clan_tag, player_tag, player_name FROM selections").all(),
    players: db.prepare(`SELECT tag, name FROM players WHERE tag IN
      (SELECT player_tag FROM selections UNION SELECT player_tag FROM bonuses)`).all(),
    slots: db.prepare("SELECT league_id, clan_tag, bonus_slots FROM league_clans").all(),
  });
};

// GET /summary — every player's totals in every league, for the players' summary over a period.
// played: wars the player was in, null for old leagues saved as totals only.
const getSummary = (req, res) => {
  const db = getDb();
  const rows = db.prepare(`
    SELECT s.league_id, s.clan_tag, s.player_tag, COALESCE(p.name, s.player_name) AS name, COALESCE(p.th, s.th) AS th,
      st.atk_stars, st.atk_pct, st.def_stars, st.def_pct, st.per_war
    FROM selections s
      LEFT JOIN player_league_stats st ON st.selection_id = s.id
      LEFT JOIN players p ON p.tag = s.player_tag
  `).all().map(({ per_war: perWar, ...row }) => {
    const wars = perWar ? JSON.parse(perWar) : [];
    return { ...row, played: wars.length ? wars.filter((w) => w.atk || w.def).length : null };
  });
  res.json({
    leagues: db.prepare(`SELECT ${LEAGUE} FROM leagues ORDER BY year, month, part`).all(),
    rows,
    bonuses: db.prepare(`SELECT b.league_id, b.clan_tag, b.player_tag, COALESCE(p.name, b.player_name) AS name, p.th
      FROM bonuses b LEFT JOIN players p ON p.tag = b.player_tag`).all(),
  });
};

module.exports = { listLeagues, getLeague, getBoard, getSummary };
