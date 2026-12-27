// Bonus rotation: who is next for a bonus, per person (see utils/bonusRotation). Advice only:
// giving and removing a bonus goes through the same /bonuses endpoints as the bonus board.
const { getDb, transaction, audit } = require("../../utils/db");
const { HttpError, normTag, requireText, optionalInt, requireInt, upsertPlayer } = require("./helpers");
const { loadData, buildRotation, baseToJoin, personKey } = require("../../utils/bonusRotation");

const requireStarted = (db) => {
  if (!db.prepare("SELECT 1 FROM rotation_settings WHERE id = 1").get()) throw new HttpError(409, "Rotation has not started");
};

// { players: [{ tag, name?, th? }] }: with a name (read from the game) the player is saved first,
// so someone who never played one of our leagues can join too
const readPlayers = (body) => {
  const list = Array.isArray(body.players) ? body.players : [];
  if (!list.length || list.length > 200) throw new HttpError(400, "Send 1 to 200 players");
  const byTag = new Map();
  for (const p of list) {
    const tag = normTag(p?.tag, "player tag");
    if (!tag) throw new HttpError(400, "Invalid player tag");
    byTag.set(tag, { tag, name: p.name ? requireText(p.name, "Player name") : null, th: optionalInt(p.th, "TH", 1, 30) });
  }
  return [...byTag.values()];
};

/** Put villages in the pool (new, or coming back), level with the people already playing. */
function joinPool(db, newPlayers) {
  for (const p of newPlayers) if (p.name) upsertPlayer(db, p.tag, p.name, p.th);
  const data = loadData(db);
  const { level, people, leagues } = buildRotation(data);
  const counted = new Set(leagues.map((l) => l.id));
  const players = new Map(data.players.map((p) => [p.tag, p]));
  for (const { tag } of newPlayers) {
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

// GET /rotation?league_id=  — the rotation. Before the start: the last league's players as a first
// list, and the owner of every known village (to count people while choosing)
const getRotation = (req, res) => {
  const data = loadData(getDb());
  const rotation = buildRotation(data, optionalInt(req.query.league_id, "league", 1, Number.MAX_SAFE_INTEGER));
  const last = data.leagues[data.leagues.length - 1];
  if (!rotation.settings) {
    const players = new Map(data.players.map((p) => [p.tag, p]));
    rotation.setup = {
      last_league: last || null,
      players: data.selections.filter((s) => s.league_id === last?.id && s.player_tag)
        .map((s) => ({ tag: s.player_tag, name: players.get(s.player_tag)?.name || s.player_name, clan_tag: s.clan_tag })),
      owners: Object.fromEntries(data.players.filter((p) => p.owner_id)
        .map((p) => [p.tag, { person: personKey(p.tag, p), name: p.owner_name }])),
    };
  }
  res.json(rotation);
};

// POST /rotation  { year, month, part?, players }  — start counting from that league, everyone at 0
const startRotation = (req, res) => {
  const year = requireInt(req.body.year, "year", 2012, 2100);
  const month = requireInt(req.body.month, "month", 1, 12);
  const part = optionalInt(req.body.part, "part", 1, 3) || 1;
  const players = readPlayers(req.body);
  transaction((db) => {
    if (db.prepare("SELECT 1 FROM rotation_settings WHERE id = 1").get()) throw new HttpError(409, "Rotation already started");
    db.prepare("INSERT INTO rotation_settings (id, start_year, start_month, start_part) VALUES (1, ?, ?, ?)").run(year, month, part);
    joinPool(db, players);
  });
  audit("rotation.start", { year, month, part, players: players.length });
  res.status(201).json({ ok: true });
};

// DELETE /rotation — forget the pool and the start; bonuses and leagues are not touched
const resetRotation = (req, res) => {
  transaction((db) => db.exec("DELETE FROM rotation_members; DELETE FROM rotation_settings;"));
  audit("rotation.reset");
  res.status(204).end();
};

// POST /rotation/members  { players }  — new players, or players coming back
const addMembers = (req, res) => {
  const players = readPlayers(req.body);
  transaction((db) => {
    requireStarted(db);
    joinPool(db, players);
  });
  audit("rotation.join", { tags: players.map((p) => p.tag) });
  res.status(201).json({ added: players.length });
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
