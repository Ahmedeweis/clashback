// The league's distribution ("التوزيعة"): which village goes to which of our clans. It is the same
// list of participants the league log shows (selections), saved here for all clans in one step.
const { getDb, transaction, audit } = require("../../utils/db");
const { HttpError, normTag, requireText, optionalText, optionalInt, requireInt, upsertPlayer } = require("./helpers");
const { labelFor } = require("./leaguesController");

const readClans = (body) => {
  const list = Array.isArray(body.clans) ? body.clans : [];
  if (!list.length || list.length > 20) throw new HttpError(400, "Send 1 to 20 clans");
  const seen = new Set();
  return list.map((c) => {
    const players = Array.isArray(c?.players) ? c.players : [];
    if (!players.length || players.length > 60) throw new HttpError(400, "Send 1 to 60 players");
    const clanTag = normTag(c.clan_tag, "clan tag");
    if (!clanTag) throw new HttpError(400, "clan tag is required");
    return {
      clan_tag: clanTag,
      clan_name: optionalText(c.clan_name, 100),
      players: players.map((p) => {
        const tag = normTag(p?.tag, "player tag");
        if (!tag) throw new HttpError(400, "Invalid player tag");
        if (seen.has(tag)) throw new HttpError(400, `Player ${tag} is sent twice`);
        seen.add(tag);
        return { tag, name: requireText(p.name, "Player name"), th: optionalInt(p.th, "TH", 1, 30) };
      }),
    };
  });
};

// POST /distribution  { year, month, part?, clans: [{ clan_tag, clan_name?, players: [{ tag, name, th? }] }],
//                       dry_run?, remove_missing? }
// The league is created when it is new. A village already in the league under another clan is moved;
// one with stats or a bonus there really played there, so it is left as it is and reported (locked).
// Villages in the league that are not sent stay, unless remove_missing (never the locked ones).
// dry_run: only report what would change.
const saveDistribution = (req, res) => {
  const year = requireInt(req.body.year, "year", 2012, 2100);
  const month = requireInt(req.body.month, "month", 1, 12);
  const part = optionalInt(req.body.part, "part", 1, 3) || 1;
  const label = labelFor(year, month, part);
  const clans = readClans(req.body);
  const dryRun = req.body.dry_run === true;
  const removeMissing = req.body.remove_missing === true;

  const result = transaction((db) => {
    let league = db.prepare("SELECT id FROM leagues WHERE label = ?").get(label);
    const saved = league ? db.prepare(`
      SELECT s.id, s.clan_tag, s.player_tag, s.player_name,
        EXISTS (SELECT 1 FROM player_league_stats st WHERE st.selection_id = s.id)
        OR EXISTS (SELECT 1 FROM bonuses b WHERE b.league_id = s.league_id AND b.clan_tag = s.clan_tag AND b.player_tag = s.player_tag) AS locked
      FROM selections s WHERE s.league_id = ? AND s.player_tag IS NOT NULL
    `).all(league.id) : [];

    const plan = { add: [], move: [], same: 0, locked: [], missing: [] };
    const sent = new Set();
    for (const c of clans) {
      for (const p of c.players) {
        sent.add(p.tag);
        const rows = saved.filter((s) => s.player_tag === p.tag);
        const row = rows.find((s) => !s.locked);
        if (rows.some((s) => s.clan_tag === c.clan_tag)) plan.same++;
        else if (row) plan.move.push({ id: row.id, ...p, from: row.clan_tag, clan_tag: c.clan_tag });
        else if (rows.length) plan.locked.push({ tag: p.tag, name: p.name, clan_tag: rows[0].clan_tag });
        else plan.add.push({ ...p, clan_tag: c.clan_tag });
      }
    }
    plan.missing = saved.filter((s) => !s.locked && !sent.has(s.player_tag))
      .map((s) => ({ id: s.id, tag: s.player_tag, name: s.player_name, clan_tag: s.clan_tag }));
    const report = { label, league_id: league?.id || null, is_new: !league, ...plan };
    if (dryRun) return report;

    if (!league) {
      const { lastInsertRowid } = db.prepare("INSERT INTO leagues (year, month, part, label) VALUES (?, ?, ?, ?)").run(year, month, part, label);
      league = { id: Number(lastInsertRowid) };
    }
    for (const c of clans) {
      db.prepare("INSERT OR IGNORE INTO league_clans (league_id, clan_tag, clan_name) VALUES (?, ?, ?)").run(league.id, c.clan_tag, c.clan_name);
      for (const p of c.players) upsertPlayer(db, p.tag, p.name, p.th);
    }
    if (removeMissing) for (const s of plan.missing) db.prepare("DELETE FROM selections WHERE id = ?").run(s.id);
    const nextOrder = (clanTag) => db.prepare("SELECT COALESCE(MAX(order_no), 0) + 1 AS n FROM selections WHERE league_id = ? AND clan_tag = ?")
      .get(league.id, clanTag).n;
    for (const p of plan.move) {
      db.prepare("UPDATE selections SET clan_tag = ?, order_no = ? WHERE id = ?").run(p.clan_tag, nextOrder(p.clan_tag), p.id);
    }
    for (const p of plan.add) {
      db.prepare(`INSERT INTO selections (league_id, clan_tag, player_tag, player_name, th, order_no)
        VALUES (?, ?, ?, ?, ?, ?)`).run(league.id, p.clan_tag, p.tag, p.name, p.th, nextOrder(p.clan_tag));
    }
    return { ...report, league_id: league.id };
  });
  if (!dryRun) {
    audit("distribution.save", {
      label, added: result.add.length, moved: result.move.length, removed: removeMissing ? result.missing.length : 0,
    });
  }
  res.status(dryRun ? 200 : 201).json(result);
};

module.exports = { saveDistribution };
