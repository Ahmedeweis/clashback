// Admin API (/api/admin): league log and bonuses. Everything except the login needs the token.
const express = require("express");
const router = express.Router();
const { login, requireAdmin, isEnabled, config } = require("../utils/auth");
const leagues = require("../controllers/admin/leaguesController");
const bonuses = require("../controllers/admin/bonusesController");
const rotation = require("../controllers/admin/rotationController");
const imports = require("../controllers/admin/importController");
const { saveDistribution } = require("../controllers/admin/distributionController");
const { getDb, transaction, audit } = require("../utils/db");
const { linkNames } = require("../utils/playerLinks");

// The login page asks for this question (empty when admin login is not set up)
router.get("/question", (req, res) => res.json({ enabled: isEnabled(), question: isEnabled() ? config().question : "" }));

router.post("/login", (req, res) => {
  const result = login(req.ip, req.body?.password, req.body?.answer);
  if (result.error) {
    if (result.retryAfterSec) res.set("Retry-After", String(result.retryAfterSec));
    return res.status(result.status).json({ error: result.error, retryAfterSec: result.retryAfterSec });
  }
  res.json(result);
});

router.use(requireAdmin);

router.get("/me", (req, res) => res.json({ ok: true }));

router.get("/leagues", leagues.listLeagues);
router.post("/leagues", leagues.createLeague);
router.get("/leagues/:id", leagues.getLeague);
router.patch("/leagues/:id", leagues.updateLeague);
router.delete("/leagues/:id", leagues.deleteLeague);
router.put("/leagues/:id/clans/:clanTag", leagues.upsertLeagueClan);
router.delete("/leagues/:id/clans/:clanTag", leagues.deleteLeagueClan);
router.post("/leagues/:id/clans/:clanTag/selections", leagues.addSelections);
router.patch("/selections/:id", leagues.updateSelection);
router.delete("/selections/:id", leagues.deleteSelection);

router.post("/distribution", saveDistribution);

router.get("/bonuses/board", bonuses.getBoard);
router.post("/bonuses", bonuses.createBonus);
router.patch("/bonuses/:id", bonuses.updateBonus);
router.delete("/bonuses/:id", bonuses.deleteBonus);

router.get("/rotation", rotation.getRotation);
router.post("/rotation", rotation.startRotation);
router.delete("/rotation", rotation.resetRotation);
router.post("/rotation/members", rotation.addMembers);
router.delete("/rotation/members/:tag", rotation.removeMember);
router.post("/rotation/link", rotation.linkOwner);

// Village tag → its owner's name and WhatsApp, for the exports (never sent without a login)
router.get("/owners", (req, res) => res.json(Object.fromEntries(getDb().prepare(
  "SELECT p.tag, o.name, TRIM(o.whatsapp) AS whatsapp FROM players p JOIN owners o ON o.id = p.owner_id",
).all().map(({ tag, ...owner }) => [tag, owner]))));

router.get("/players", bonuses.searchPlayers);
// Link names without a tag (old imports) to the one known village with that name
router.post("/players/link-names", (req, res) => {
  const result = transaction((db) => linkNames(db));
  audit("players.link_names", { selections: result.selections, bonuses: result.bonuses });
  res.json(result);
});

router.post("/import/cwl-stats", imports.importCwlStats);

module.exports = router;
