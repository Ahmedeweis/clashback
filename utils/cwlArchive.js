// CWL archive: the Clash of Clans API only returns a clan's league group (and so its war tags)
// until the clan starts its next regular war, and a war read by its war tag comes back empty
// ("notInWar") a few weeks after it ended. So we keep:
//   - the last group we saw for every clan in it (data/cwl/<CLAN>.json)
//   - the latest copy of every war, final once it has ended (data/cwl/wars/<WAR>.json)
// and serve them when the API stops returning them, or fails (down, timeout, key problem).
// Nothing expires with time: the previous league is deleted only once a newer one has been
// saved (see prune), so there is always a saved copy of the last league.
const fs = require("fs");
const path = require("path");

const DIR = process.env.CWL_ARCHIVE_DIR || path.join(__dirname, "..", "data", "cwl");
const WAR_DIR = path.join(DIR, "wars");

const cleanTag = (tag) => decodeURIComponent(String(tag)).trim().replace(/^#/, "").toUpperCase();
const pathFor = (dir, tag) => {
    const t = cleanTag(tag);
    if (!/^[0-9A-Z]{3,15}$/.test(t)) return null; // tags only: never build other paths
    return path.join(dir, `${t}.json`);
};

// The league month: seasons look like "2026-12-01" (sometimes "2026-12-02" for the same month);
// war times look like "20261202T204550.000Z"
const seasonMonth = (season) => String(season || "").slice(0, 7);
const warMonth = (war) => {
    const m = /^(\d{4})(\d{2})/.exec(war?.preparationStartTime || war?.startTime || "");
    return m ? `${m[1]}-${m[2]}` : "";
};

function readJson(file) {
    if (!file) return null;
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return null;
    }
}

function writeAtomic(file, body) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
}

const jsonFiles = (dir) => {
    try {
        return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => path.join(dir, n));
    } catch {
        return [];
    }
};

/** The saved group of a clan. */
function readRecord(tag) {
    return readJson(pathFor(DIR, tag));
}

/** Save a league group under every clan in it (skips a file holding a newer season). */
function saveGroup(group) {
    if (!group?.season || !Array.isArray(group.clans) || group.clans.length === 0) return;
    fs.mkdirSync(DIR, { recursive: true });
    const groupJson = JSON.stringify(group);
    let changed = false;
    for (const clan of group.clans) {
        const file = pathFor(DIR, clan.tag);
        if (!file) continue;
        const old = readJson(file);
        if (old?.group?.season > group.season) continue;
        if (old && JSON.stringify(old.group) === groupJson) continue; // unchanged
        writeAtomic(file, JSON.stringify({ savedAt: new Date().toISOString(), group }));
        changed = true;
    }
    if (changed) prune();
}

/** The saved copy of a war. */
function readWar(warTag) {
    return readJson(pathFor(WAR_DIR, warTag));
}

/** True once the saved copy of a war is final (the war had ended when it was saved). */
const hasEndedWar = (warTag) => readWar(warTag)?.war?.state === "warEnded";

/** Save the latest copy of a war (preparation, in war or ended); an ended copy is final. */
function saveWar(warTag, war) {
    if (!war?.teamSize || war.state === "notInWar") return; // empty: the API forgot the war
    const file = pathFor(WAR_DIR, warTag);
    if (!file) return;
    const old = readJson(file);
    if (old?.war?.state === "warEnded") return;
    if (old && JSON.stringify(old.war) === JSON.stringify(war)) return; // unchanged
    fs.mkdirSync(WAR_DIR, { recursive: true });
    writeAtomic(file, JSON.stringify({ savedAt: new Date().toISOString(), war }));
}

/**
 * When a newer league has been saved, delete the older one: groups of an older month, and wars
 * of an older month that no kept group lists. Until then nothing is deleted.
 */
function prune() {
    const groups = jsonFiles(DIR).map((file) => ({ file, record: readJson(file) }))
        .filter((g) => g.record?.group?.season);
    const newest = groups.reduce((max, g) => {
        const month = seasonMonth(g.record.group.season);
        return month > max ? month : max;
    }, "");
    if (!newest) return;

    const keptWars = new Set();
    for (const { file, record } of groups) {
        if (seasonMonth(record.group.season) < newest) {
            fs.rmSync(file, { force: true });
            continue;
        }
        for (const round of record.group.rounds || []) {
            for (const tag of round.warTags || []) keptWars.add(cleanTag(tag));
        }
    }
    for (const file of jsonFiles(WAR_DIR)) {
        if (keptWars.has(path.basename(file, ".json"))) continue;
        const month = warMonth(readJson(file)?.war);
        if (month && month < newest) fs.rmSync(file, { force: true });
    }
}

module.exports = { saveGroup, readRecord, saveWar, readWar, hasEndedWar, prune };
