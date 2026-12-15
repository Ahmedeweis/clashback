// Linking names to player tags. Old sheets have names only; once a village's tag is known
// (from the game or the owners file) a participant or bonus with the same name gets that tag.

/**
 * The tag of the one known village with this name (current or old name); null if none or several.
 * The exact spelling wins first ("✌ارشرKING✌" and "✌ارشرking✌" are two villages), then any case.
 */
function tagForName(db, name) {
  for (const same of ["TRIM(name) = TRIM(?)", "LOWER(TRIM(name)) = LOWER(TRIM(?))"]) {
    const rows = db.prepare(`SELECT tag FROM players WHERE ${same} UNION SELECT tag FROM player_names WHERE ${same}`)
      .all(name, name);
    if (rows.length === 1) return rows[0].tag;
    if (rows.length > 1) return null;
  }
  return null;
}

/**
 * Give a tag to every participant and bonus that has none and whose name matches exactly one
 * known village. The participant's own TH is left as it was (the village's TH today may be
 * higher than in that league); pages show the current TH from the players table.
 * Returns { selections, bonuses, unmatched } (unmatched: names still without a tag).
 */
function linkNames(db) {
  let selections = 0;
  let bonuses = 0;
  const unmatched = new Set();
  for (const s of db.prepare("SELECT id, league_id, clan_tag, player_name FROM selections WHERE player_tag IS NULL").all()) {
    const tag = tagForName(db, s.player_name);
    // Skip when the same village is already in that clan's list for the league (the unique index)
    if (!tag || db.prepare("SELECT 1 FROM selections WHERE league_id = ? AND clan_tag = ? AND player_tag = ?")
      .get(s.league_id, s.clan_tag, tag)) {
      unmatched.add(s.player_name);
      continue;
    }
    db.prepare("UPDATE selections SET player_tag = ? WHERE id = ?").run(tag, s.id);
    selections++;
  }
  for (const b of db.prepare("SELECT id, league_id, player_name FROM bonuses WHERE player_tag IS NULL").all()) {
    const tag = tagForName(db, b.player_name);
    // One bonus per player per league: skip when that village already has one in this league
    if (!tag || db.prepare("SELECT 1 FROM bonuses WHERE league_id = ? AND player_tag = ?").get(b.league_id, tag)) {
      unmatched.add(b.player_name);
      continue;
    }
    db.prepare("UPDATE bonuses SET player_tag = ? WHERE id = ?").run(tag, b.id);
    bonuses++;
  }
  return { selections, bonuses, unmatched: [...unmatched] };
}

module.exports = { tagForName, linkNames };
