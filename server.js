// Load .env if present (Node 20.12+); in production env vars can also come from PM2/systemd
try { process.loadEnvFile(); } catch {}

const express = require("express");
const cors = require("cors");
const swaggerUi = require("swagger-ui-express");
const swaggerSpecs = require("./swagger");

const clanRoutes = require("./routes/clanRoutes");
const playerRoutes = require("./routes/playerRoutes");
const warRoutes = require("./routes/warRoutes");
const adminRoutes = require("./routes/adminRoutes");
const leagueLogRoutes = require("./routes/leagueLogRoutes");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // behind Nginx

// Middlewares
// CORS_ORIGIN: comma-separated list of allowed origins; unset = allow all
const origins = process.env.CORS_ORIGIN?.split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: origins?.length ? origins : true }));
app.use(express.json());

// Swagger UI
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpecs));

// Health check
app.get("/health", (req, res) => res.json({ status: "ok" }));

// Routes
app.use("/api/clan", clanRoutes);
app.use("/api/player", playerRoutes);
app.use("/api/cwl", warRoutes);
app.use("/api/league-log", leagueLogRoutes);
// Admin pages' data: never cached by the browser or a proxy
app.use("/api/admin", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); }, adminRoutes);

app.use((req, res) => res.status(404).json({ error: "Not found" }));

// Errors thrown from controllers (Express 5 forwards async errors here)
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
  // Admin input errors (HttpError) carry a message meant for the page
  if (err.expose && err.status) return res.status(err.status).json({ error: err.message });
  const status = err.status || (err.name === "TimeoutError" ? 504 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: "Failed to fetch data", details: err.message });
});

// Start Server
const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0"; // 127.0.0.1 in production (behind Nginx)
const server = app.listen(PORT, HOST, () => {
  console.log(`🚀 Server is running on http://${HOST}:${PORT}`);
  console.log(`📚 Swagger Docs available at http://${HOST}:${PORT}/api-docs`);
});

// CWL archive job: every 3 hours, snapshot our clans' league groups and every war in them, so a
// saved copy exists even if nobody opens the site and the API later forgets them or fails
// (see utils/cwlArchive). Ended wars already saved are skipped (their copy is final).
// CWL_TRACKED_CLANS: comma-separated tags (defaults to the site's clans).
const { fetchData, encodeTag } = require("./utils/apiHelper");
const { saveGroup, readRecord, saveWar, hasEndedWar } = require("./utils/cwlArchive");
const TRACKED_CLANS = (process.env.CWL_TRACKED_CLANS ||
  "#2PYCUY8RG,#QL92PVUC,#2QGU09G0R,#2PPCCLUQV,#YLGG2J9Y,#Q0LQV9PG,#2LGV2CLQ2").split(",").map((t) => t.trim()).filter(Boolean);
const snapshotCWL = async () => {
  const warTags = new Set();
  for (const tag of TRACKED_CLANS) {
    let group = null;
    try {
      group = await fetchData(`/clans/${encodeTag(tag)}/currentwar/leaguegroup`);
      saveGroup(group);
    } catch (err) {
      if (err.status !== 404) console.error(`CWL snapshot ${tag} failed:`, err.message);
      group = readRecord(tag)?.group; // the API dropped it: its wars may still be readable
    }
    for (const round of group?.rounds || []) {
      for (const warTag of round.warTags || []) if (warTag !== "#0") warTags.add(warTag);
    }
  }
  for (const warTag of warTags) {
    if (hasEndedWar(warTag)) continue;
    try {
      saveWar(warTag, await fetchData(`/clanwarleagues/wars/${encodeTag(warTag)}`));
    } catch (err) {
      if (err.status !== 404) console.error(`CWL war snapshot ${warTag} failed:`, err.message);
    }
  }
};
setTimeout(snapshotCWL, 30_000).unref();
setInterval(snapshotCWL, 3 * 60 * 60 * 1000).unref();

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
