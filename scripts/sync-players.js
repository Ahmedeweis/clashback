// Fill the players and owners tables, then link old imported names to their tags.
//   1. Owners from the WhatsApp file (owner name, number, village tags) → owners + players.owner_id
//   2. Each village's current name and TH from the game, and the current members of our clans
//   3. Participants and bonuses that have a name but no tag get the tag of the village with that name
//
// Game data is read through a ClashSystem backend's public API (/api/player, /api/clan), so it also
// works on a machine whose IP the Clash API key does not allow:
//   node scripts/sync-players.js [--file playersWhatsapp.json] [--api http://187.126.17.246]
// Defaults: the front end's src/data/playersWhatsapp.json, and this server (http://127.0.0.1:$PORT).
// Safe to run again: owners are matched by number (or name), players by tag.
try { process.loadEnvFile(); } catch {} // .env if present
const fs = require("fs");
const path = require("path");
const { transaction, audit, close } = require("../utils/db");
const { upsertPlayer } = require("../controllers/admin/helpers");
const { linkNames } = require("../utils/playerLinks");

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const FILE = arg("file", path.join(__dirname, "..", "..", "clashfront", "src", "data", "playersWhatsapp.json"));
const API = arg("api", `http://127.0.0.1:${process.env.PORT || 5000}`).replace(/\/$/, "");
const CLANS = (process.env.CWL_TRACKED_CLANS ||
  "#2PYCUY8RG,#QL92PVUC,#2QGU09G0R,#2PPCCLUQV,#YLGG2J9Y,#Q0LQV9PG,#2LGV2CLQ2").split(",").map((t) => t.trim()).filter(Boolean);

const cleanTag = (t) => {
  const s = `#${String(t || "").trim().replace(/^#/, "").toUpperCase()}`;
  return /^#[0-9A-Z]{3,15}$/.test(s) ? s : null;
};

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Run fn over items, a few at a time. */
async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

async function main() {
  const owners = JSON.parse(fs.readFileSync(FILE, "utf8"));
  console.log(`Owners file: ${owners.length} owners (${FILE})`);
  console.log(`Game data from: ${API}`);

  // Village → owner, from the file
  const villageOwner = new Map(); // tag → owner index
  owners.forEach((o, i) => (o.villages || []).forEach((v) => {
    const tag = cleanTag(v.villageId);
    if (tag) villageOwner.set(tag, i);
  }));

  // Game data: each village of the file, and our clans' current members
  const game = new Map(); // tag → { name, th }
  const failed = [];
  await inBatches([...villageOwner.keys()], 4, async (tag) => {
    try {
      const p = await getJson(`${API}/api/player/${encodeURIComponent(tag)}`);
      game.set(tag, { name: p.name, th: p.townHallLevel });
    } catch (err) {
      failed.push(`${tag} (${err.message})`);
    }
  });
  for (const clan of CLANS) {
    try {
      const c = await getJson(`${API}/api/clan/${encodeURIComponent(clan)}`);
      for (const m of c.memberList || []) game.set(m.tag, { name: m.name, th: m.townHallLevel });
    } catch (err) {
      failed.push(`clan ${clan} (${err.message})`);
    }
  }

  const summary = transaction((db) => {
    // Owners: the same name and number → the same row. Two names on one number stay two owners
    // (merging them is a decision for the admin, not this script).
    const ownerIds = owners.map((o) => {
      const name = String(o.ownerName || "").trim() || "بدون اسم";
      const whatsapp = String(o.whatsapp || "").trim() || null;
      const found = db.prepare("SELECT id FROM owners WHERE LOWER(name) = LOWER(?) AND whatsapp IS ?").get(name, whatsapp);
      if (found) return found.id;
      return Number(db.prepare("INSERT INTO owners (name, whatsapp) VALUES (?, ?)").run(name, whatsapp).lastInsertRowid);
    });

    for (const [tag, p] of game) upsertPlayer(db, tag, p.name, p.th);
    // Villages the game did not return still get a row (named by their tag) so the owner link is kept
    for (const [tag, i] of villageOwner) {
      if (!game.has(tag)) db.prepare("INSERT OR IGNORE INTO players (tag, name) VALUES (?, ?)").run(tag, tag);
      db.prepare("UPDATE players SET owner_id = ? WHERE tag = ?").run(ownerIds[i], tag);
    }
    return { owners: new Set(ownerIds).size, players: new Set([...game.keys(), ...villageOwner.keys()]).size, ...linkNames(db) };
  });
  audit("players.sync", { owners: summary.owners, players: summary.players, linked: summary.selections + summary.bonuses });

  console.log(`Owners: ${summary.owners}, villages/players saved: ${summary.players}`);
  console.log(`Linked to a tag: ${summary.selections} participants, ${summary.bonuses} bonuses`);
  if (summary.unmatched.length) console.log(`Still without a tag (${summary.unmatched.length}): ${summary.unmatched.join(" | ")}`);
  if (failed.length) console.log(`Not fetched (${failed.length}): ${failed.join(", ")}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(close);
