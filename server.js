// Load .env if present (Node 20.12+); in production env vars can also come from PM2/systemd
try { process.loadEnvFile(); } catch {}

const express = require("express");
const cors = require("cors");
const swaggerUi = require("swagger-ui-express");
const swaggerSpecs = require("./swagger");

const clanRoutes = require("./routes/clanRoutes");
const playerRoutes = require("./routes/playerRoutes");
const warRoutes = require("./routes/warRoutes");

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

app.use((req, res) => res.status(404).json({ error: "Not found" }));

// Errors thrown from controllers (Express 5 forwards async errors here)
app.use((err, req, res, next) => {
  const status = err.status || (err.name === "TimeoutError" ? 504 : 500);
  res.status(status).json({ error: "Failed to fetch data", details: err.message });
});

// Start Server
const PORT = process.env.PORT || 5000;
const HOST = process.env.HOST || "0.0.0.0"; // 127.0.0.1 in production (behind Nginx)
const server = app.listen(PORT, HOST, () => {
  console.log(`🚀 Server is running on http://${HOST}:${PORT}`);
  console.log(`📚 Swagger Docs available at http://${HOST}:${PORT}/api-docs`);
});

// CWL archive job: snapshot our clans' league groups every 3 hours, so their war tags are kept
// even if nobody opens the site before a clan starts its next regular war (see utils/cwlArchive).
// CWL_TRACKED_CLANS: comma-separated tags (defaults to the site's clans).
const { fetchData, encodeTag } = require("./utils/apiHelper");
const { saveGroup } = require("./utils/cwlArchive");
const TRACKED_CLANS = (process.env.CWL_TRACKED_CLANS ||
  "#2PYCUY8RG,#QL92PVUC,#2QGU09G0R,#2PPCCLUQV,#YLGG2J9Y,#Q0LQV9PG,#2LGV2CLQ2").split(",").map((t) => t.trim()).filter(Boolean);
const snapshotCWL = async () => {
  for (const tag of TRACKED_CLANS) {
    try {
      saveGroup(await fetchData(`/clans/${encodeTag(tag)}/currentwar/leaguegroup`));
    } catch (err) {
      if (err.status !== 404) console.error(`CWL snapshot ${tag} failed:`, err.message);
    }
  }
};
setTimeout(snapshotCWL, 30_000).unref();
setInterval(snapshotCWL, 3 * 60 * 60 * 1000).unref();

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
