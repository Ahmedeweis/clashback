// Public, read only (/api/league-log): the league log and the bonus board. Changes: adminRoutes.
const express = require("express");
const router = express.Router();
const { listLeagues, getLeague, getBoard, getSummary } = require("../controllers/leagueLogController");

router.get("/leagues", listLeagues);
router.get("/leagues/:id", getLeague);
router.get("/board", getBoard);
router.get("/summary", getSummary);

module.exports = router;
