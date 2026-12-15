const { fetchData, encodeTag } = require("../utils/apiHelper");
const { saveGroup, readRecord } = require("../utils/cwlArchive");

const WARLOG_PARAMS = ["limit", "after", "before"];

const getClan = async (req, res) => {
    res.json(await fetchData(`/clans/${encodeTag(req.params.tag)}`));
};

const getClanCWL = async (req, res) => {
    try {
        const group = await fetchData(`/clans/${encodeTag(req.params.tag)}/currentwar/leaguegroup`);
        try { saveGroup(group); } catch (e) { console.error("CWL archive save failed:", e.message); }
        res.json(group);
    } catch (err) {
        // The API drops the group once the clan starts a regular war (404), or may be failing:
        // serve the saved copy if there is one
        const saved = readRecord(req.params.tag);
        if (saved) return res.json({ ...saved.group, archived: true, archivedAt: saved.savedAt });
        if (err.status !== 404) throw err;
        return res.status(404).json({ error: "Clan is not in CWL right now" });
    }
};

const getClanWarLog = async (req, res) => {
    // Forward only the query params the API supports
    const query = new URLSearchParams();
    for (const key of WARLOG_PARAMS) {
        if (req.query[key] !== undefined) query.set(key, req.query[key]);
    }
    const qs = query.toString();

    try {
        res.json(await fetchData(`/clans/${encodeTag(req.params.tag)}/warlog${qs ? `?${qs}` : ""}`));
    } catch (err) {
        if (err.status === 403) {
            return res.status(403).json({ error: "AccessDenied", message: "Clan war log is private" });
        }
        throw err;
    }
};

module.exports = { getClan, getClanCWL, getClanWarLog };
