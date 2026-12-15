const { fetchData, encodeTag } = require("../utils/apiHelper");
const { saveWar, readWar } = require("../utils/cwlArchive");

// A war read from the API is saved (see utils/cwlArchive). When the API has forgotten it
// (empty "notInWar" answer or 404) or fails, the saved copy is served with archived: true.
const getWar = async (req, res) => {
    const archived = () => {
        const saved = readWar(req.params.warTag);
        return saved && { ...saved.war, archived: true, archivedAt: saved.savedAt };
    };
    let war;
    try {
        war = await fetchData(`/clanwarleagues/wars/${encodeTag(req.params.warTag)}`);
    } catch (err) {
        const saved = archived();
        if (saved) return res.json(saved);
        if (err.status === 404) return res.status(404).json({ error: "War not found" });
        throw err;
    }
    if (!war?.teamSize || war.state === "notInWar") return res.json(archived() || war);
    try { saveWar(req.params.warTag, war); } catch (e) { console.error("CWL war save failed:", e.message); }
    res.json(war);
};

module.exports = { getWar };
