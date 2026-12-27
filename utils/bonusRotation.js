// Bonus rotation ("دور البونص"): everyone in the pool should end up with the same number of
// bonuses. It only advises; bonuses are still recorded by hand in the bonuses table, and every
// count here is computed from that table, so the bonus board and the rotation never disagree.
//
// - The count is per person: all villages of one owner share it (a village with no owner is its
//   own person).
// - Only leagues from the chosen start on are counted. There is no reset: the lowest count goes
//   first, so a bonus given early in a new round is not forgotten.
// - base: the credit a person starts with when joining late or coming back, so that they start
//   level with the others instead of collecting every bonus they were not there for.

const leagueOrder = (l) => l.year * 10000 + l.month * 100 + l.part;
const personKey = (tag, player) => (player?.owner_id ? `o${player.owner_id}` : tag);

function loadData(db) {
  return {
    settings: db.prepare("SELECT * FROM rotation_settings WHERE id = 1").get() || null,
    members: db.prepare("SELECT * FROM rotation_members").all(),
    leagues: db.prepare("SELECT id, year, month, part, label FROM leagues ORDER BY year, month, part").all(),
    clans: db.prepare("SELECT league_id, clan_tag, clan_name, bonus_slots FROM league_clans").all(),
    selections: db.prepare("SELECT id, league_id, clan_tag, player_tag, player_name FROM selections").all(),
    bonuses: db.prepare("SELECT id, league_id, clan_tag, player_tag, player_name FROM bonuses").all(),
    players: db.prepare(`SELECT p.tag, p.name, p.th, p.owner_id, o.name AS owner_name
      FROM players p LEFT JOIN owners o ON o.id = p.owner_id`).all(),
  };
}

/** Leagues counted by the rotation, oldest first. */
const countedLeagues = ({ settings, leagues }) => (settings
  ? leagues.filter((l) => leagueOrder(l) >= leagueOrder({
    year: settings.start_year, month: settings.start_month, part: settings.start_part,
  }))
  : []);

/**
 * Share the free slots of each clan: the person with the lowest count first, then whoever has
 * waited longest. A person with villages in two clans is moved to the other clan when that lets
 * someone else in. Someone gets a second bonus (on another village) only when their count is
 * still the lowest.
 * people: [{ key, count, waited, villages: [{ tag, clan }] }] (villages that can still get one)
 * free: { clan: number }. Returns [{ key, tag, clan, count }] (count: before this bonus).
 */
function suggest(people, free) {
  const left = { ...free };
  const picks = [];
  const queue = people.map((p) => ({ ...p }));
  const isUsed = (tag) => picks.some((x) => x.tag === tag);

  // Make one place in a clan, moving people already picked there to their other village if needed
  const makeRoom = (clan, seen) => {
    if (left[clan] > 0) return true;
    if (seen.has(clan)) return false;
    seen.add(clan);
    for (const pick of picks.filter((x) => x.clan === clan)) {
      const others = people.find((p) => p.key === pick.key).villages.filter((v) => v.clan !== clan && !isUsed(v.tag));
      for (const v of others) {
        if (!makeRoom(v.clan, seen)) continue;
        left[v.clan]--;
        left[clan]++;
        Object.assign(pick, { tag: v.tag, clan: v.clan });
        return true;
      }
    }
    return false;
  };

  while (queue.length) {
    queue.sort((a, b) => a.count - b.count || b.waited - a.waited || a.key.localeCompare(b.key));
    const person = queue[0];
    const village = person.villages.find((v) => !isUsed(v.tag) && makeRoom(v.clan, new Set()));
    if (!village) {
      queue.shift();
      continue;
    }
    left[village.clan]--;
    picks.push({ key: person.key, tag: village.tag, clan: village.clan, count: person.count });
    person.count++;
    person.waited = 0;
  }
  return picks;
}

/** The whole rotation as seen in one league (default: the newest counted league). */
function buildRotation(data, leagueId) {
  const { settings, members, leagues, selections, bonuses } = data;
  const players = new Map(data.players.map((p) => [p.tag, p]));
  const keyOf = (tag) => personKey(tag, players.get(tag));
  const counted = countedLeagues(data);
  const league = counted.find((l) => l.id === leagueId) || counted[counted.length - 1] || null;
  const order = new Map(leagues.map((l) => [l.id, leagueOrder(l)]));
  const countedIds = new Set(counted.map((l) => l.id));

  // People, from the pool's villages
  const people = new Map();
  for (const m of members) {
    const p = players.get(m.player_tag);
    const key = keyOf(m.player_tag);
    if (!people.has(key)) {
      people.set(key, {
        key, owner_id: p?.owner_id || null, name: p?.owner_name || p?.name || m.player_tag,
        base: 0, active: false, villages: [], bonuses: [], total: 0, before: 0, waited: 0, last_label: null,
      });
    }
    const person = people.get(key);
    person.base = Math.max(person.base, m.base);
    person.active ||= Boolean(m.active);
    person.villages.push({ tag: m.player_tag, name: p?.name || m.player_tag, th: p?.th ?? null, active: Boolean(m.active), clan: null });
  }

  // What each person got and played, on any of their villages
  const now = league ? order.get(league.id) : Infinity;
  const lastBonus = new Map();
  for (const b of bonuses) {
    const person = b.player_tag && people.get(keyOf(b.player_tag));
    if (!person) continue;
    const at = order.get(b.league_id);
    if (at < now && at > (lastBonus.get(person.key)?.at || 0)) lastBonus.set(person.key, { at, id: b.league_id });
    if (!countedIds.has(b.league_id)) continue;
    person.bonuses.push({ id: b.id, league_id: b.league_id, clan_tag: b.clan_tag, tag: b.player_tag });
    if (at < now) person.before++;
  }
  const played = new Map(); // person → leagues played since the last bonus, before this league
  for (const s of selections) {
    const key = s.player_tag && keyOf(s.player_tag);
    if (!people.has(key)) continue;
    const at = order.get(s.league_id);
    if (at < now && at > (lastBonus.get(key)?.at || 0)) {
      if (!played.has(key)) played.set(key, new Set());
      played.get(key).add(s.league_id);
    }
    if (league && s.league_id === league.id) {
      const village = people.get(key).villages.find((v) => v.tag === s.player_tag);
      if (village) village.clan = s.clan_tag;
    }
  }
  for (const p of people.values()) {
    p.total = p.base + p.bonuses.length;
    p.before += p.base;
    p.waited = played.get(p.key)?.size || 0;
    p.last_label = leagues.find((l) => l.id === lastBonus.get(p.key)?.id)?.label || null;
    p.playing = p.active && p.villages.some((v) => v.active && v.clan);
  }

  // The level everyone is brought up to: the lowest count among those playing. Someone resting
  // keeps their place but does not hold the round back for the others.
  const active = [...people.values()].filter((p) => p.active);
  const playing = active.filter((p) => p.playing);
  const reference = playing.length ? playing : active;
  const level = reference.length ? Math.min(...reference.map((p) => p.total)) : 0;

  const result = {
    settings, leagues: counted, league, level, people: [...people.values()],
    clans: [], swaps: [], newcomers: [], untagged_players: [], untagged_bonuses: [],
  };
  result.untagged_bonuses = bonuses.filter((b) => !b.player_tag && countedIds.has(b.league_id))
    .map((b) => ({ ...b, league: leagues.find((l) => l.id === b.league_id).label }));
  if (!league) return result;

  // This league: who plays but is not in the pool yet, and who has no tag (cannot be counted)
  const inPool = new Set(members.map((m) => m.player_tag));
  for (const s of selections.filter((x) => x.league_id === league.id)) {
    const row = { selection_id: s.id, tag: s.player_tag, name: s.player_name, clan_tag: s.clan_tag };
    if (!s.player_tag) result.untagged_players.push(row);
    else if (!inPool.has(s.player_tag)) result.newcomers.push(row);
  }

  // Suggestions for the bonuses not given yet
  const given = bonuses.filter((b) => b.league_id === league.id);
  const givenTags = new Set(given.map((b) => b.player_tag));
  const clanTags = [...new Set(selections.filter((s) => s.league_id === league.id).map((s) => s.clan_tag)
    .concat(data.clans.filter((c) => c.league_id === league.id).map((c) => c.clan_tag)))];
  const free = {};
  for (const tag of clanTags) {
    const row = data.clans.find((c) => c.league_id === league.id && c.clan_tag === tag);
    const clanGiven = given.filter((b) => b.clan_tag === tag);
    free[tag] = Math.max(0, (row?.bonus_slots || 0) - clanGiven.length);
    result.clans.push({ clan_tag: tag, clan_name: row?.clan_name || null, bonus_slots: row?.bonus_slots ?? null, given: clanGiven, suggested: [] });
  }
  const candidates = playing.map((p) => ({
    key: p.key,
    count: p.before + p.bonuses.filter((b) => b.league_id === league.id).length,
    waited: p.bonuses.some((b) => b.league_id === league.id) ? 0 : p.waited,
    villages: p.villages.filter((v) => v.active && v.clan && !givenTags.has(v.tag)).map((v) => ({ tag: v.tag, clan: v.clan })),
  }));
  const picks = suggest(candidates, free);
  for (const pick of picks) result.clans.find((c) => c.clan_tag === pick.clan).suggested.push(pick);

  // Unfair leftovers: someone gets a bonus in one clan while a person with a lower count in another
  // clan gets none (that clan ran out). Swapping the two before the league starts fixes it.
  const pickedKeys = new Set(picks.map((x) => x.key));
  const missed = candidates.filter((c) => !pickedKeys.has(c.key) && c.villages.length).sort((a, b) => a.count - b.count);
  const ahead = [...picks].sort((a, b) => b.count - a.count);
  for (const m of missed) {
    const i = ahead.findIndex((x) => x.count > m.count && !m.villages.some((v) => v.clan === x.clan));
    if (i === -1) continue;
    const [other] = ahead.splice(i, 1);
    result.swaps.push({ behind: { key: m.key, ...m.villages[0], count: m.count }, ahead: other });
  }
  return result;
}

/** The base that puts a person who earned `earned` counted bonuses level with the others now. */
const baseToJoin = (level, earned) => Math.max(0, level - earned);

module.exports = { loadData, buildRotation, suggest, baseToJoin, personKey };
