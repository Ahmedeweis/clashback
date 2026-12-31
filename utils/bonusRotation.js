// Bonus rotation ("دور البونص"): rounds of 0 and 1. Everyone starts a round at 0, a bonus in any
// clan makes it 1, and the people at 0 go first. It only advises; bonuses are still recorded by
// hand in the bonuses table, and the round is replayed from that table league by league, so the
// bonus board and the rotation never disagree.
//
// - The mark is per person: all villages of one owner share it (a village with no owner is its
//   own person).
// - A new round opens at the start of a league when everyone playing in it is already at 1:
//   every 1 goes back to 0. Someone resting at 0 keeps their 0 and does not hold the round back.
// - A second bonus in the same round is kept as 2 (shown as 1), so that person is still at 1 in
//   the next round.
// - Someone new (or coming back) enters at 1: they wait for the next round.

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

/**
 * Replay the leagues (oldest first) to get each person's count in the current round; sets
 * person.count and returns the round's number.
 */
function replayRounds(people, leagues, selections, keyOf) {
  let round = 1;
  for (const p of people.values()) {
    // When the person entered: their villages in the rotation agree, or the earliest one counts
    const current = p.members.some((m) => m.active) ? p.members.filter((m) => m.active) : p.members;
    const first = current.reduce((a, b) => (b.entry_order < a.entry_order ? b : a));
    p.entry = first.entry_order;
    p.count = first.base;
    p.left = p.active ? Infinity : Math.max(...p.members.map((m) => m.left_order || 0));
  }
  for (const league of leagues) {
    const at = leagueOrder(league);
    const inLeague = new Set(selections.filter((s) => s.league_id === league.id && s.player_tag).map((s) => keyOf(s.player_tag)));
    // No players recorded for the league: everyone in the rotation counts as playing.
    // Those entering in this league are not part of the round that may end here
    const before = [...people.values()].filter((p) => p.entry < at);
    const holding = before.filter((p) => at < p.left && (!inLeague.size || inLeague.has(p.key)));
    while (holding.length && holding.every((p) => p.count > 0)) {
      for (const p of before) p.count = Math.max(0, p.count - 1);
      round++;
    }
    for (const p of people.values()) {
      if (p.entry <= at) p.count += p.bonuses.filter((b) => b.league_id === league.id).length;
    }
  }
  for (const p of people.values()) { delete p.entry; delete p.left; }
  return round;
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
        active: false, villages: [], members: [], bonuses: [], count: 0, waited: 0, last_label: null,
      });
    }
    const person = people.get(key);
    person.members.push(m);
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
    if (!countedIds.has(b.league_id) || at > now) continue;
    person.bonuses.push({ id: b.id, league_id: b.league_id, clan_tag: b.clan_tag, tag: b.player_tag });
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
    p.waited = played.get(p.key)?.size || 0;
    p.last_label = leagues.find((l) => l.id === lastBonus.get(p.key)?.id)?.label || null;
    p.playing = p.active && p.villages.some((v) => v.active && v.clan);
  }

  const playing = [...people.values()].filter((p) => p.playing);
  const round = replayRounds(people, counted.filter((l) => order.get(l.id) <= now), selections, keyOf);
  for (const p of people.values()) delete p.members;

  const result = {
    settings, leagues: counted, league, round, people: [...people.values()],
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
  // A bonus given on the bonus board to someone who is neither in the pool nor in the league's list
  for (const b of bonuses.filter((x) => x.league_id === league.id && x.player_tag)) {
    if (inPool.has(b.player_tag) || result.newcomers.some((n) => n.tag === b.player_tag)) continue;
    result.newcomers.push({ selection_id: null, tag: b.player_tag, name: b.player_name, clan_tag: b.clan_tag });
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
    count: p.count,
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

/** The newest counted league's order (0: none yet). Entering and leaving are dated by it. */
const currentOrder = (data) => {
  const counted = countedLeagues(data);
  return counted.length ? leagueOrder(counted[counted.length - 1]) : 0;
};

module.exports = { loadData, buildRotation, suggest, currentOrder, personKey };
