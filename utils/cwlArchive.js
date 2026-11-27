// CWL archive: the Clash of Clans API only returns a clan's league group (and so its war tags)
// until the clan starts its next regular war. Wars themselves stay readable by war tag, so we
// keep the last group we saw for every clan in it, and serve it once the API stops returning it.
const fs = require("fs");
const path = require("path");

const DIR = process.env.CWL_ARCHIVE_DIR || path.join(__dirname, "..", "data", "cwl");

const cleanTag = (tag) => decodeURIComponent(String(tag)).trim().replace(/^#/, "").toUpperCase();
const fileFor = (tag) => {
    const t = cleanTag(tag);
    if (!/^[0-9A-Z]{3,15}$/.test(t)) return null; // tags only: never build other paths
    return path.join(DIR, `${t}.json`);
};

function readRecord(tag) {
    const file = fileFor(tag);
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

/** Save a league group under every clan in it (skips a file holding a newer season). */
function saveGroup(group) {
    if (!group?.season || !Array.isArray(group.clans) || group.clans.length === 0) return;
    fs.mkdirSync(DIR, { recursive: true });
    const groupJson = JSON.stringify(group);
    for (const clan of group.clans) {
        const file = fileFor(clan.tag);
        if (!file) continue;
        const old = readRecord(clan.tag);
        if (old?.group?.season > group.season) continue;
        if (old && JSON.stringify(old.group) === groupJson) continue; // unchanged
        writeAtomic(file, JSON.stringify({ savedAt: new Date().toISOString(), group }));
    }
}

module.exports = { saveGroup, readRecord };
