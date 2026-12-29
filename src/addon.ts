import {
  addonBuilder,
  type AddonInterface,
  type Manifest,
  type Subtitle,
} from "stremio-addon-sdk";
import { baseUrl } from "./context";
import { encodeConfig, resolveConfig, type RawUserConfig, type ResolvedConfig } from "./config";
import { probeEmbedded } from "./embedded/reference";
import { iso639_2, languageName } from "./lang";
import { log } from "./log";
import { manifest, translatedManifest } from "./manifest";
import { OpenSubtitlesClient } from "./opensubtitles/client";
import type { OsSubtitle, SearchQuery } from "./opensubtitles/types";
import {
  isMachineMade,
  pickAnchor,
  rankCandidates,
  rankTranslationSources,
  type Anchor,
} from "./picker";
import {
  directUrl,
  embeddedUrl,
  slugify,
  syncUrl,
  type FileRef,
  type VideoHint,
} from "./urls";

/**
 * Stremio's player also reads an optional `label` on each subtitle and shows
 * it as the entry's title, with the addon name below it. The SDK typings do
 * not know the field yet.
 */
type LabelledSubtitle = Subtitle & { label: string };

/**
 * The community typings for the SDK are behind the protocol: they know nothing
 * about `filename` or `config`, both of which this addon needs. Declare the
 * real shape here and cast once, at the point the handler is registered.
 */
interface SubtitlesArgs {
  type: "movie" | "series";
  id: string;
  extra: {
    videoHash?: string;
    videoSize?: string;
    filename?: string;
  };
  config?: RawUserConfig;
}

type VideoId =
  | { type: "movie"; imdbId: number }
  | { type: "episode"; imdbId: number; season: number; episode: number };

/** Stremio ids are "tt1234567" for a film and "tt1234567:1:4" for an episode. */
export function parseVideoId(id: string): VideoId | null {
  const parts = id.split(":");
  const match = /^tt(\d+)$/.exec(parts[0] ?? "");
  if (!match) return null;
  const imdbId = Number(match[1]);

  if (parts.length >= 3) {
    const season = Number(parts[1]);
    const episode = Number(parts[2]);
    if (Number.isInteger(season) && Number.isInteger(episode)) {
      return { type: "episode", imdbId, season, episode };
    }
  }
  return { type: "movie", imdbId };
}

/** How a subtitle's timing was arrived at. The user gets told which. */
type Timing = "exact" | "synced" | "synced-embedded" | "synced-weak" | "unsynced";

const TIMING_NOTE: Record<Timing, string> = {
  exact: "exact match",
  synced: "auto-synced",
  "synced-embedded": "synced to the video",
  "synced-weak": "auto-synced, weak reference",
  unsynced: "not synced",
};

/** Marks our entries in the player menu, so they stand out from other addons'. */
const TITLE_PREFIX = "[SC]";

/** The language Stremio files the subtitle under. */
function languageLabel(language: string, timing: Timing, verbose: boolean): string {
  if (!verbose) return iso639_2(language);
  return `${languageName(language)} - ${TIMING_NOTE[timing]}`;
}

/**
 * Translated subtitles go under the normal Polish entry. Stremio on Android TV
 * shows any label that is not a language code as a blank line.
 */
function translatedLabel(verbose: boolean): string {
  return verbose ? "Polish - translated" : iso639_2("pl");
}

/**
 * The entry's title in the player menu. Without it Stremio shows only the
 * language and the addon name, so every entry would look the same. The
 * release name says which upload this is.
 */
function subtitleTitle(subtitle: OsSubtitle, translated: boolean): string {
  const name = subtitle.release || subtitle.fileName || `OpenSubtitles ${subtitle.fileId}`;
  if (translated) return `${TITLE_PREFIX} Translated From ${languageName(subtitle.language)}: ${name}`;
  if (isMachineMade(subtitle)) return `${TITLE_PREFIX} AI-made: ${name}`;
  return `${TITLE_PREFIX} ${name}`;
}

/**
 * How long the player may keep a list. Short, so that a new subtitle, a changed
 * setting or an update of the addon shows up soon. Asking again is cheap,
 * because the searches behind the list are cached here.
 */
const LIST_MAX_AGE_SECONDS = 5 * 60;

/** One addon lists the subtitles as they are, the other one only translated ones. */
type Offer = "original" | "translated";

export async function getSubtitles(args: SubtitlesArgs, offer: Offer): Promise<{
  subtitles: LabelledSubtitle[];
  cacheMaxAge?: number;
  staleError?: number;
}> {
  const config = resolveConfig(args.config);

  // Stremio only sends what the stream addon told it. With no hash and no
  // filename there is nothing to find the file by, so log what arrived.
  const has = (value: unknown): string => (value ? "yes" : "no");
  log.info(
    `${args.id}: hash ${has(args.extra.videoHash)}, size ${has(args.extra.videoSize)}, ` +
      // The SDK hands over an empty object when the install URL carries no config.
      `filename ${has(args.extra.filename)}, ` +
      `install config ${has(args.config && Object.keys(args.config).length > 0)}`,
  );

  if (!config.osApiKey) {
    log.warn("request ignored: no OpenSubtitles API key in config or environment");
    return { subtitles: [], cacheMaxAge: 60 };
  }

  const video = parseVideoId(args.id);
  if (!video) {
    return { subtitles: [], cacheMaxAge: 3600 };
  }

  const filename = args.extra.filename;
  const client = new OpenSubtitlesClient({
    apiKey: config.osApiKey,
    username: config.osUsername,
    password: config.osPassword,
  });

  // One search covers everything: the languages the user wants plus the ones
  // allowed to anchor. The hash goes along so OpenSubtitles can flag the
  // subtitles that belong to this exact file.
  const query: SearchQuery = {
    type: video.type,
    imdbId: video.imdbId,
    season: video.type === "episode" ? video.season : undefined,
    episode: video.type === "episode" ? video.episode : undefined,
    moviehash: args.extra.videoHash,
    languages: [...new Set([...config.languages, ...config.anchorLanguages])],
  };
  const found = await client.search(query);

  const translated = offer === "translated";
  if (translated && !needsTranslation(found, config)) {
    return { subtitles: [], cacheMaxAge: LIST_MAX_AGE_SECONDS };
  }
  const all = translated ? await addTranslationSources(client, query, found, config) : found;

  if (all.length === 0) {
    return { subtitles: [], cacheMaxAge: 1800 };
  }

  const anchor = pickAnchor(all, config.anchorLanguages, filename);
  const hint: VideoHint = {
    videoHash: args.extra.videoHash,
    videoSize: args.extra.videoSize ? Number(args.extra.videoSize) : undefined,
    filename,
  };

  // Only worth the round trips when OpenSubtitles gave us nothing to trust.
  // A hash-matched anchor is already better than anything read from the file.
  const embedded =
    anchor?.tier === "hash" ? false : await hasEmbeddedReference(hint, config, args.id);

  log.info(
    anchor
      ? `anchor for ${args.id}: file ${anchor.subtitle.fileId} (${anchor.subtitle.language}, ${anchor.tier})`
      : embedded
        ? `no OpenSubtitles anchor for ${args.id}, using the video's own subtitles`
        : `no anchor for ${args.id}, ` +
          (config.includeUnsynced ? "serving subtitles as uploaded" : "offering nothing"),
  );

  const base = baseUrl();
  const configToken = encodeConfig(args.config);
  const slug = slugify(filename ?? args.id);
  const ext = config.format;

  const groups = translated
    ? [{ language: "pl", candidates: rankTranslationSources(all, config.translateFrom, filename) }]
    : config.languages.map((language) => ({ language, candidates: candidatesIn(language, all) }));

  const subtitles: LabelledSubtitle[] = [];
  for (const { language, candidates } of groups) {
    let offered = 0;
    for (const subtitle of candidates) {
      if (offered >= config.maxPerLang) break;

      const ref: FileRef = { fileId: subtitle.fileId, lang: subtitle.language };
      if (translated) {
        ref.translateTo = "pl";
        ref.imdbId = video.imdbId;
      }

      const entry = buildEntry(subtitle.moviehashMatch, anchor, embedded, ref, hint, {
        base,
        configToken,
        slug,
        ext,
      });

      // Skipping rather than breaking, so a droppable entry does not use up a
      // slot that a later alignable one could fill.
      if (entry.timing === "unsynced" && !config.includeUnsynced) continue;

      subtitles.push({
        id: `${translated ? "translated-" : ""}${entry.timing}-${subtitle.fileId}`,
        url: entry.url,
        lang: translated
          ? translatedLabel(config.verboseLabels)
          : languageLabel(language, entry.timing, config.verboseLabels),
        label: subtitleTitle(subtitle, translated),
      });
      offered++;
    }
  }

  log.info(`${args.id}: offering ${subtitles.length} ${offer} subtitles`);
  if (subtitles.length === 0) return { subtitles, cacheMaxAge: LIST_MAX_AGE_SECONDS };

  // While the addon does not answer, an old list is better than none.
  return { subtitles, cacheMaxAge: LIST_MAX_AGE_SECONDS, staleError: 7 * 24 * 3600 };
}

/** Hash matches need no work, so they go first and take the top slots. */
function candidatesIn(language: string, all: OsSubtitle[]): OsSubtitle[] {
  const inLanguage = all.filter((s) => s.language === language);
  const exact = rankCandidates(inLanguage.filter((s) => s.moviehashMatch));
  const rest = rankCandidates(inLanguage.filter((s) => !s.moviehashMatch));
  return [...exact, ...rest];
}

/**
 * Only when the user wants Polish, and OpenSubtitles has none made by a person.
 * Machine-made ones do not count, because they often get the gender wrong.
 */
function needsTranslation(found: OsSubtitle[], config: ResolvedConfig): boolean {
  if (!config.translator) return false;
  if (!config.languages.includes("pl")) return false;
  return !found.some((s) => s.language === "pl" && !isMachineMade(s));
}

/**
 * Adds the subtitles that can be translated into Polish.
 *
 * This is a search of its own, because OpenSubtitles returns results in pages.
 * With eight more languages in the first search, the ones the user asked for
 * could be pushed off the page. A failure here only means no translations.
 */
async function addTranslationSources(
  client: OpenSubtitlesClient,
  query: SearchQuery,
  found: OsSubtitle[],
  config: ResolvedConfig,
): Promise<OsSubtitle[]> {
  const languages = config.translateFrom.filter((l) => !query.languages.includes(l));
  if (languages.length === 0) return found;

  try {
    const sources = await client.search({ ...query, languages });
    log.info(
      `no Polish subtitles made by a person, found ${sources.length} in languages close to Polish`,
    );
    return [...found, ...sources];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`search for subtitles to translate failed: ${message}`);
    return found;
  }
}

/**
 * Chooses how to serve one candidate, best evidence first.
 *
 * A hash match needs nothing done to it. Failing that, a hash-matched anchor is
 * the strongest reference. The video's own subtitles come next: reading them is
 * slow, but the file was confirmed by hash, so the reference is certain. A
 * release-name anchor is only a guess, so it ranks last.
 */
function buildEntry(
  isExact: boolean,
  anchor: Anchor | null,
  embedded: boolean,
  ref: FileRef,
  hint: VideoHint,
  url: { base: string; configToken: string; slug: string; ext: string },
): { timing: Timing; url: string } {
  if (isExact) {
    return {
      timing: "exact",
      url: directUrl(url.base, url.configToken, ref, url.slug, url.ext),
    };
  }

  // Aligning a file to itself would be pointless, and would also spend the
  // anchor's download quota a second time.
  const usableAnchor = anchor && anchor.subtitle.fileId !== ref.fileId ? anchor : null;

  if (usableAnchor?.tier === "hash") {
    const anchorRef = {
      fileId: usableAnchor.subtitle.fileId,
      lang: usableAnchor.subtitle.language,
    };
    return {
      timing: "synced",
      url: syncUrl(url.base, url.configToken, anchorRef, ref, url.slug, url.ext),
    };
  }

  if (embedded) {
    return {
      timing: "synced-embedded",
      url: embeddedUrl(url.base, url.configToken, hint, ref, url.slug, url.ext),
    };
  }

  if (usableAnchor) {
    const anchorRef = {
      fileId: usableAnchor.subtitle.fileId,
      lang: usableAnchor.subtitle.language,
    };
    return {
      timing: "synced-weak",
      url: syncUrl(url.base, url.configToken, anchorRef, ref, url.slug, url.ext),
    };
  }

  // The best release name match is the weak reference itself. Its timing is as
  // good a guess as that of everything aligned to it, so use it as it is.
  if (ref.translateTo && anchor?.subtitle.fileId === ref.fileId) {
    return {
      timing: "synced-weak",
      url: directUrl(url.base, url.configToken, ref, url.slug, url.ext),
    };
  }

  return {
    timing: "unsynced",
    url: directUrl(url.base, url.configToken, ref, url.slug, url.ext),
  };
}

/**
 * Checks whether the video's own subtitles can act as a reference.
 *
 * Deliberately swallows every failure: no TorBox key, no matching file, no
 * subtitle track, network trouble. All of them mean the same thing here, which
 * is that this route is unavailable, and none of them should stop the
 * OpenSubtitles path from answering.
 */
async function hasEmbeddedReference(
  hint: VideoHint,
  config: ResolvedConfig,
  id: string,
): Promise<boolean> {
  if (!config.torboxApiKey) return false;
  try {
    return (await probeEmbedded(hint, config)) !== null;
  } catch (error) {
    log.warn(`embedded probe failed for ${id}: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}

function buildAddon(addonManifest: Manifest, offer: Offer): AddonInterface {
  const builder = new addonBuilder(addonManifest);
  const handler = (args: SubtitlesArgs) => getSubtitles(args, offer);
  builder.defineSubtitlesHandler(
    handler as unknown as Parameters<typeof builder.defineSubtitlesHandler>[0],
  );
  return builder.getInterface();
}

export const addonInterface = buildAddon(manifest, "original");
export const translatedInterface = buildAddon(translatedManifest, "translated");
