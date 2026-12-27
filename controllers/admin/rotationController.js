// Bonus rotation: who is next for a bonus, per person (see utils/bonusRotation). Advice only:
// giving and removing a bonus goes through the same /bonuses endpoints as the bonus board.
const { getDb, transaction, audit } = require("../../utils/db");
const { HttpError, normTag, optionalInt, requireInt } = require("./helpers");
const { loadData, buildRotation, baseToJoin, personKey } = require("../../utils/bonusRotation");

const requireStarted = (db) => {
  if (!db.prepare("SELECT 1 FROM rotation_settings WHERE id = 1").get()) throw new HttpError(409, "Rotation has not started");
};

const readTags = (body) => {
  const tags = Array.isArray(body.tags) ? [...new Set(body.tags.map((t) => normTag(t, "player tag")).filter(Boolean))] : [];
  if (!tags.length || tags.length > 100) throw new HttpError(400, "Send 1 to 100 players");
  return tags;
};

/** Put villages in the pool (new, or coming back), level with the people already playing. */
function joinPool(db, tags) {
  const data = loadData(db);
  const { level, people, leagues } = buildRotation(data);
  const counted = new Set(leagues.map((l) => l.id));
  const players = new Map(data.players.map((p) => [p.tag, p]));
  for (const tag of tags) {
    if (!players.has(tag)) throw new HttpError(404, `Player ${tag} not found`);
    const key = personKey(tag, players.get(tag));
    const person = people.find((p) => p.key === key);
    // Another village of someone already in the rotation shares that person's count
    const earned = data.bonuses.filter((b) => b.player_tag && counted.has(b.league_id)
      && personKey(b.player_tag, players.get(b.player_tag)) === key).length;
    const base = person?.active ? 0 : Math.max(person?.base || 0, baseToJoin(level, earned));
    db.prepare(`INSERT INTO rotation_members (player_tag, base) VALUES (?, ?)
      ON CONFLICT (player_tag) DO UPDATE SET active = 1, left_at = NULL, base = MAX(base, excluded.base)`).run(tag, base);
  }
}

// GET /rotation?league_id=  — the rotation, plus the last league's players to start the pool from
const getRotation = (req, res) => {
  const data = loadData(getDb());
  const rotation = buildRotation(data, optionalInt(req.query.league_id, "league", 1, Number.MAX_SAFE_INTEGER));
  const last = data.leagues[data.leagues.length - 1];
  if (!rotation.settings && last) {
    const players = new Map(data.players.map((p) => [p.tag, p]));
    rotation.setup = {
      last_league: last,
      players: data.selections.filter((s) => s.league_id === last.id && s.player_tag).map((s) => ({
        tag: s.player_tag, name: players.get(s.player_tag)?.name || s.player_name, clan_tag: s.clan_tag,
        person: personKey(s.player_tag, players.get(s.player_tag)), owner_name: players.get(s.player_tag)?.owner_name || null,
      })),
    };
  }
  res.json(rotation);
};

// POST /rotation  { year, month, part?, tags }  — start counting from that league, everyone at 0
const startRotation = (req, res) => {
  const year = requireInt(req.body.year, "year", 2012, 2100);
  const month = requireInt(req.body.month, "month", 1, 12);
  const part = optionalInt(req.body.part, "part", 1, 3) || 1;
  const tags = readTags(req.body);
  transaction((db) => {
    if (db.prepare("SELECT 1 FROM rotation_settings WHERE id = 1").get()) throw new HttpError(409, "Rotation already started");
    db.prepare("INSERT INTO rotation_settings (id, start_year, start_month, start_part) VALUES (1, ?, ?, ?)").run(year, month, part);
    joinPool(db, tags);
  });
  audit("rotation.start", { year, month, part, players: tags.length });
  res.status(201).json({ ok: true });
};

// DELETE /rotation — forget the pool and the start; bonuses and leagues are not touched
const resetRotation = (req, res) => {
  transaction((db) => db.exec("DELETE FROM rotation_members; DELETE FROM rotation_settings;"));
  audit("rotation.reset");
  res.status(204).end();
};

// POST /rotation/members  { tags }  — new players, or players coming back
const addMembers = (req, res) => {
  const tags = readTags(req.body);
  transaction((db) => {
    requireStarted(db);
    joinPool(db, tags);
  });
  audit("rotation.join", { tags });
  res.status(201).json({ added: tags.length });
};

// DELETE /rotation/members/:tag — the player left: out of the rotation, history kept
const removeMember = (req, res) => {
  const tag = normTag(req.params.tag, "player tag");
  const { changes } = getDb().prepare("UPDATE rotation_members SET active = 0, left_at = CURRENT_TIMESTAMP WHERE player_tag = ?").run(tag);
  if (!changes) throw new HttpError(404, "Player not found");
  audit("rotation.leave", { tag });
  res.status(204).end();
};

// POST /rotation/link  { tag, same_as }  — a village with no owner belongs to same_as's owner
const linkOwner = (req, res) => {
  const tag = normTag(req.body.tag, "player tag");
  const sameAs = normTag(req.body.same_as, "player tag");
  if (!tag || !sameAs || tag === sameAs) throw new HttpError(400, "Choose two different players");
  transaction((db) => {
    const find = (t) => db.prepare("SELECT tag, name, owner_id FROM players WHERE tag = ?").get(t);
    const [village, other] = [find(tag), find(sameAs)];
    if (!village || !other) throw new HttpError(404, "Player not found");
    if (village.owner_id) throw new HttpError(409, "This village already has an owner");
    let ownerId = other.owner_id;
    if (!ownerId) {
      ownerId = db.prepare("INSERT INTO owners (name) VALUES (?)").run(other.name).lastInsertRowid;
      db.prepare("UPDATE players SET owner_id = ? WHERE tag = ?").run(ownerId, sameAs);
    }
    db.prepare("UPDATE players SET owner_id = ? WHERE tag = ?").run(ownerId, tag);
  });
  audit("rotation.link", { tag, same_as: sameAs });
  res.json({ ok: true });
};

module.exports = { getRotation, startRotation, resetRotation, addMembers, removeMember, linkOwner };
