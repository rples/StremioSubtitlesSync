import express from "express";
import { getRouter, type AddonInterface } from "stremio-addon-sdk";
import { addonInterface, translatedInterface } from "./addon";
import { landingPage } from "./landing";
import { runWithRequest } from "./context";
import { hideConfig, log, logToFile } from "./log";
import { TRANSLATED_PATH } from "./manifest";
import { subtitleRoutes } from "./routes/subtitles";

const port = Number(process.env.PORT ?? 7000);
const app = express();

// A copy of the log that outlives the terminal. LOG_FILE=off writes nothing.
const logFile = process.env.LOG_FILE ?? "subtitle-sync.log";
if (logFile !== "off") logToFile(logFile);

// Behind a proxy, trust the forwarded headers so req.protocol is the real one.
app.set("trust proxy", true);
app.disable("x-powered-by");

// Stremio clients are not same-origin with the addon. A client on a public
// https site calling this addon on 127.0.0.1 also sends a private network
// preflight, which needs its own opt-in header.
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.headers["access-control-request-private-network"]) {
    res.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  next();
});

// One line per request. Stremio shows the same empty menu whether a request
// failed, never arrived, or was given up on, so the log has to tell them apart.
app.use((req, res, next) => {
  const started = Date.now();
  const path = hideConfig(req.path);
  let finished = false;
  res.on("finish", () => {
    finished = true;
    log.info(`${req.method} ${path} -> ${res.statusCode} in ${Date.now() - started}ms`);
  });
  res.on("close", () => {
    if (finished) return;
    log.warn(
      `${req.method} ${path} -> client closed the connection after ` +
        `${Date.now() - started}ms, before the answer was sent`,
    );
  });
  next();
});

// Carry the request origin into the subtitle handler, which the SDK calls
// without any reference to the request.
app.use((req, _res, next) => {
  runWithRequest(req, next);
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, version: addonInterface.manifest.version });
});

// getRouter serves the manifest and the resource endpoints, but not the
// install page. serveHTTP adds that, and this app does not use serveHTTP, so
// the same template is mounted here.
function addonRoutes(addon: AddonInterface, path: string): express.Router {
  const page = landingPage(addon.manifest, path);
  const servePage = (_req: express.Request, res: express.Response): void => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(page);
  };

  const router = express.Router();
  router.get("/", servePage);
  router.get("/configure", servePage);
  // An already-configured install links back to /<config>/configure.
  router.get("/:config/configure", servePage);
  router.use(getRouter(addon));
  return router;
}

// Our own file routes come first. The second addon comes before the main one,
// which would take "translated" for a config.
app.use(subtitleRoutes());
app.use(TRANSLATED_PATH, addonRoutes(translatedInterface, TRANSLATED_PATH));
app.use(addonRoutes(addonInterface, ""));

app.listen(port, () => {
  const base = process.env.BASE_URL?.replace(/\/+$/, "") ?? `http://127.0.0.1:${port}`;
  log.info(`Subtitle Sync listening on port ${port}`);
  log.info(`Manifest:  ${base}/manifest.json`);
  log.info(`Configure: ${base}/configure`);
  log.info(`Translated subtitles: ${base}${TRANSLATED_PATH}/manifest.json`);
  if (!process.env.OS_API_KEY) {
    log.warn("OS_API_KEY is not set. Users must supply their own key via /configure.");
  }
});
