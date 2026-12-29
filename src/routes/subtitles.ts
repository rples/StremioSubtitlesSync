import fs from "node:fs";
import path from "node:path";
import { Router, type Request, type Response } from "express";
import { TtlCache } from "../cache";
import { decodeConfig, resolveConfig, type ResolvedConfig } from "../config";
import { log } from "../log";
import { OpenSubtitlesClient } from "../opensubtitles/client";
import { OpenSubtitlesError } from "../opensubtitles/types";
import { align, applyAlignment } from "../subtitles/align";
import { parseSubtitle } from "../subtitles/parse";
import { improveReadability } from "../subtitles/readability";
import { toSrt, toVtt } from "../subtitles/serialize";
import type { Cue } from "../subtitles/types";
import { decodeHint, decodeRef, encodeRef, type FileRef } from "../urls";
import { RateLimitedError } from "../embedded/ffprobe";
import { embeddedReference } from "../embedded/reference";
import { workFor } from "../translate/names";
import { TranslationError } from "../translate/request";
import { translateToPolish } from "../translate/translate";

/** Aligning is not expensive, but a player may refetch, and seeking does too. */
const outputCache = new TtlCache<string>(6 * 60 * 60_000, 200);

const CONTENT_TYPE: Record<string, string> = {
  srt: "application/x-subrip; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
};

function extensionOf(name: string | undefined): "srt" | "vtt" {
  return name?.toLowerCase().endsWith(".vtt") ? "vtt" : "srt";
}

/**
 * Turns the final cues into the file the player gets. Every route ends here,
 * so the reading time fix applies to every subtitle served, after alignment.
 */
function render(cues: Cue[], ext: "srt" | "vtt", config: ResolvedConfig): string {
  const readable = improveReadability(cues, { charsPerSecond: config.readingSpeed });
  if (readable.extended > 0 || readable.merged > 0) {
    log.debug(
      `reading time: ${readable.extended} of ${cues.length} subtitles kept longer, ` +
        `${readable.merged} pairs merged`,
    );
  }
  return ext === "vtt" ? toVtt(readable.cues) : toSrt(readable.cues);
}

function configFor(req: Request): ResolvedConfig {
  return resolveConfig(decodeConfig(req.params["cfg"]));
}

function clientFor(req: Request): OpenSubtitlesClient {
  const config = configFor(req);
  if (!config.osApiKey) {
    throw new OpenSubtitlesError("No OpenSubtitles API key for this request", 400);
  }
  return new OpenSubtitlesClient({
    apiKey: config.osApiKey,
    username: config.osUsername,
    password: config.osPassword,
  });
}

function send(res: Response, ext: "srt" | "vtt", body: string, cacheable = true): void {
  res.setHeader("Content-Type", CONTENT_TYPE[ext]!);
  // A fallback served because something failed must not outlive the failure.
  res.setHeader("Cache-Control", cacheable ? "public, max-age=21600" : "no-store");
  res.send(body);
}

function fail(res: Response, error: unknown, what: string): void {
  const status = statusOf(error);
  const message = error instanceof Error ? error.message : String(error);
  log.error(`${what} failed: ${message}`);
  // The video host or the translation service was only busy. The failure is not cached, so a
  // retry can succeed.
  const wasBusy =
    error instanceof RateLimitedError || (error instanceof TranslationError && status === 503);
  if (wasBusy) res.setHeader("Retry-After", "60");
  res.status(status >= 400 && status < 600 ? status : 502).type("text/plain").send(message);
}

function statusOf(error: unknown): number {
  if (error instanceof OpenSubtitlesError) return error.status ?? 502;
  if (error instanceof TranslationError) return error.status;
  if (error instanceof RateLimitedError) return 503;
  return 502;
}

/** Translates the text when the URL asks for it. The timing stays the same. */
async function translateIfAsked(
  req: Request,
  cues: Cue[],
  file: FileRef,
  config: ResolvedConfig,
): Promise<Cue[]> {
  if (!file.translateTo) return cues;
  if (!config.translator) {
    throw new TranslationError("No API key for a translation service", 400);
  }

  const { imdbId } = file;
  const work = imdbId
    ? await workFor(imdbId, () => clientFor(req).title(imdbId), config.translator)
    : undefined;
  return translateToPolish(cues, file.lang, config.translator, work);
}

export function subtitleRoutes(): Router {
  const router = Router();

  /** Serve one OpenSubtitles file unchanged, other than a clean UTF-8 re-encode. */
  router.get("/:cfg/s/:file/:name", async (req, res) => {
    const ext = extensionOf(req.params["name"]);
    const file = decodeRef(req.params["file"]);
    if (!file) {
      res.status(400).type("text/plain").send("Bad subtitle reference");
      return;
    }

    try {
      const config = configFor(req);
      const cues = parseSubtitle(await clientFor(req).fetchFile(file.fileId, file.lang));
      send(res, ext, render(await translateIfAsked(req, cues, file, config), ext, config));
    } catch (error) {
      fail(res, error, `serving file ${file.fileId}`);
    }
  });

  /**
   * Serve one file aligned to another.
   *
   * The anchor is a subtitle OpenSubtitles matched to this exact video, so its
   * timing is right by construction. Aligning to it fixes the target's timing
   * without the video ever being read.
   */
  router.get("/:cfg/x/:anchor/:file/:name", async (req, res) => {
    const ext = extensionOf(req.params["name"]);
    const anchor = decodeRef(req.params["anchor"]);
    const file = decodeRef(req.params["file"]);
    if (!anchor || !file) {
      res.status(400).type("text/plain").send("Bad subtitle reference");
      return;
    }

    const config = configFor(req);
    // The reading speed changes the output, so installs with different speeds
    // must not share a cached file.
    const cacheKey = `${anchor.fileId}->${encodeRef(file)}.${ext}@${config.readingSpeed}`;
    const cached = outputCache.get(cacheKey);
    if (cached !== undefined) {
      res.setHeader("X-Subtitle-Sync", "cached");
      send(res, ext, cached);
      return;
    }

    let target: Cue[];
    try {
      target = await translateIfAsked(req, await fetchCues(req, file), file, config);
    } catch (error) {
      fail(res, error, `serving file ${file.fileId}`);
      return;
    }

    try {
      const reference = await fetchCues(req, anchor);
      const result = align(reference, target);
      const body = render(applyAlignment(target, result), ext, config);

      res.setHeader(
        "X-Subtitle-Sync",
        result.applied
          ? `offset=${result.offsetMs}ms ratio=${result.ratio.toFixed(5)} ` +
            `confidence=${result.confidence.toFixed(3)} peak=${result.peakRatio.toFixed(1)}`
          : `skipped confidence=${result.confidence.toFixed(3)} peak=${result.peakRatio.toFixed(1)}`,
      );
      log.info(
        `sync ${file.fileId} to ${anchor.fileId}: ` +
          (result.applied
            ? `offset ${result.offsetMs}ms, ratio ${result.ratio.toFixed(5)}, confidence ${result.confidence.toFixed(2)}`
            : `left alone, confidence ${result.confidence.toFixed(2)} too low`),
      );

      outputCache.set(cacheKey, body);
      send(res, ext, body);
    } catch (error) {
      // The anchor failed, but the subtitle the user asked for is already in
      // hand. Hand it over unaligned rather than showing them nothing.
      const message = error instanceof Error ? error.message : String(error);
      log.warn(`anchor ${anchor.fileId} unavailable (${message}), serving unaligned`);
      res.setHeader("X-Subtitle-Sync", "anchor-unavailable");
      send(res, ext, render(target, ext, config), false);
    }
  });

  /**
   * Serve one file aligned to the video's own subtitle track.
   *
   * This is the slow path. It finds the file on the configured stream source,
   * confirms it by hash, and reads a few short windows out of it. That can take
   * tens of seconds the first time, so the result is cached hard.
   */
  router.get("/:cfg/f/:hint/:file/:name", async (req, res) => {
    const ext = extensionOf(req.params["name"]);
    const hint = decodeHint(req.params["hint"]);
    const file = decodeRef(req.params["file"]);
    if (!hint || !file) {
      res.status(400).type("text/plain").send("Bad subtitle reference");
      return;
    }

    const config = configFor(req);

    let target: Cue[];
    try {
      target = await fetchCues(req, file);
    } catch (error) {
      fail(res, error, `serving file ${file.fileId}`);
      return;
    }

    try {
      const reference = await embeddedReference(hint, config);
      if (!reference) {
        throw new OpenSubtitlesError("The video's own subtitles could not be read", 503);
      }

      // The reference is only a handful of sampled windows. The aligner's peak
      // test is what keeps that honest: a sparse reference lines up with almost
      // anything somewhere, so the best score alone would happily match the wrong film.
      const result = align(reference, target);
      if (!result.applied && process.env.EMBEDDED_DUMP_DIR) {
        dumpTarget(hint, target);
      }
      if (!result.applied) {
        throw new OpenSubtitlesError(
          `No confident alignment against the video ` +
            `(matched line starts ${result.confidence.toFixed(2)}, peak ${result.peakRatio.toFixed(1)}, ` +
            `${reference.length} reference cues vs ${target.length} subtitle cues)`,
          503,
        );
      }

      // Only now, so that a subtitle that cannot be aligned costs no translation.
      const aligned = applyAlignment(target, result);
      const body = render(await translateIfAsked(req, aligned, file, config), ext, config);
      res.setHeader(
        "X-Subtitle-Sync",
        `embedded offset=${result.offsetMs}ms ratio=${result.ratio.toFixed(5)} ` +
          `confidence=${result.confidence.toFixed(3)} peak=${result.peakRatio.toFixed(1)}`,
      );
      log.info(
        `sync ${file.fileId} to the video: offset ${result.offsetMs}ms, ` +
          `ratio ${result.ratio.toFixed(5)}, confidence ${result.confidence.toFixed(2)}`,
      );
      send(res, ext, body);
    } catch (error) {
      fail(res, error, `syncing file ${file.fileId} to the video`);
    }
  });

  return router;
}

/** Saves the subtitle that failed to align, next to the reference dump. */
function dumpTarget(hint: { videoHash?: string | undefined }, cues: Cue[]): void {
  const dir = process.env.EMBEDDED_DUMP_DIR;
  if (!dir) return;
  try {
    const name = `${(hint.videoHash ?? "nohash").replace(/[^a-z0-9]/gi, "")}-target.json`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ cues }, null, 1), "utf8");
    log.info(`wrote the unaligned subtitle to ${path.join(dir, name)}`);
  } catch {
    // Diagnostics must never break the response.
  }
}

async function fetchCues(req: Request, ref: FileRef): Promise<Cue[]> {
  const text = await clientFor(req).fetchFile(ref.fileId, ref.lang);
  const cues = parseSubtitle(text);
  if (cues.length === 0) {
    throw new OpenSubtitlesError(`File ${ref.fileId} parsed to zero cues`);
  }
  return cues;
}
