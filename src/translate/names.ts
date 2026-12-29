import fs from "node:fs/promises";
import path from "node:path";
import { TtlCache } from "../cache";
import { log } from "../log";
import { askOpenAiForJson } from "./openai";
import { TranslationError, UnusableAnswerError, type Translator } from "./request";
import { storageFolder, writeStoredFile } from "./store";

/**
 * The names that Polish viewers already know from a film or series, such as
 * "Castle Grayskull" = "zamek Posępnego Czerepu".
 *
 * They are looked up once per film or series, before the translation, for two
 * reasons. From memory the model gets some of them wrong, so it has to search
 * the web. And the text is translated in many separate pieces, which would
 * otherwise not agree on a name.
 *
 * The list is a readable file next to the stored translations, so a name can be
 * corrected by hand.
 */

/** The film or series that the subtitles belong to. */
export interface Work {
  /** Such as "Game of Thrones (series, 2011)". */
  title: string;
  /** English name to Polish name. */
  names: Record<string, string>;
}

const MAX_NAMES = 40;
const MAX_NAME_LENGTH = 100;

/** Enough for all names on the list. Every search costs extra. */
const MAX_SEARCHES = 4;

/** Shares one lookup between requests, and keeps it when there is no storage. */
const workCache = new TtlCache<Work>(7 * 24 * 60 * 60_000, 200);

const NAMES_SCHEMA = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: {
        type: "object",
        properties: {
          original: { type: "string" },
          polish: { type: "string" },
        },
        required: ["original", "polish"],
        additionalProperties: false,
      },
    },
  },
  required: ["names"],
  additionalProperties: false,
};

const INSTRUCTIONS = [
  "You prepare a list of names for a translator of film and TV subtitles into Polish.",
  "The user names a film or a series. List what has an established Polish version in it, or in " +
    "the series and books it belongs to: characters, nicknames, groups, places, objects, " +
    "creatures, events, special terms and catchphrases.",
  "- Look the Polish versions up on the web first: Polish Wikipedia, dubbing databases, fan " +
    "wikis, book and film pages. Search in Polish.",
  "- Search at least twice: once for the characters, and once for the words that belong to the " +
    "world of the story, such as its creatures, groups, ranks, places, events and objects. Those " +
    "words matter most, because every translator would choose a different one.",
  "- Only list a Polish version that you found in a source. Leave out what you could not " +
    "confirm. A short list is better than a wrong one. An empty list is fine.",
  '- "original" is the English name. "polish" is the form that Polish viewers and readers know, ' +
    "in the basic form.",
  "- When dubbing, subtitles and book differ, choose the best known form, one only.",
  "- Leave out names that stay the same in Polish, unless a translator could wrongly translate them.",
  `- At most ${MAX_NAMES} items, the most important first.`,
].join("\n");

/**
 * Finds the names for a title. Only OpenAI looks them up. For Gemini the list
 * stays empty, unless there is a stored one.
 */
export async function workFor(
  imdbId: number,
  findTitle: () => Promise<string | undefined>,
  translator: Translator,
): Promise<Work | undefined> {
  // Read every time, so that a correction by hand counts at once.
  const stored = await loadWork(imdbId);
  if (stored) return stored;

  const title = await findTitle();
  if (!title) return undefined;
  if (translator.service !== "openai") return { title, names: {} };

  return workCache.wrap(String(imdbId), async () => {
    const work = { title, names: await lookUpNames(title, translator) };
    await writeStoredFile(fileFor(imdbId), JSON.stringify(work, null, 2));
    return work;
  });
}

async function lookUpNames(title: string, translator: Translator): Promise<Record<string, string>> {
  const started = Date.now();
  let answer: unknown;
  try {
    answer = await askOpenAiForJson(translator, {
      instructions: INSTRUCTIONS,
      input: title,
      schema: NAMES_SCHEMA,
      maxSearches: MAX_SEARCHES,
    });
  } catch (error) {
    if (!(error instanceof UnusableAnswerError)) throw error;
    // The translation works without the names too.
    log.warn(`no Polish names for ${title}: ${error.message}`);
    return {};
  }

  const names = readNames(answer);
  log.info(
    `found ${Object.keys(names).length} Polish names for ${title} in ${Date.now() - started}ms`,
  );
  return names;
}

function readNames(answer: unknown): Record<string, string> {
  const list = (answer as { names?: { original?: unknown; polish?: unknown }[] } | null)?.names;
  const pairs = (list ?? [])
    .map((item) => [cleanName(item.original), cleanName(item.polish)] as const)
    .filter(([original, polish]) => original !== "" && polish !== "");
  return Object.fromEntries(pairs.slice(0, MAX_NAMES));
}

/** The names come from web pages, so they are kept short and on one line. */
function cleanName(value: unknown): string {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return name.length <= MAX_NAME_LENGTH ? name : "";
}

function fileFor(imdbId: number): string {
  return path.join("names", `tt${imdbId}.json`);
}

async function loadWork(imdbId: number): Promise<Work | undefined> {
  const dir = storageFolder();
  if (!dir) return undefined;

  const file = fileFor(imdbId);
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, file), "utf8");
  } catch {
    return undefined;
  }

  try {
    const work = JSON.parse(text.replace(/^\uFEFF/, "")) as Work;
    const names = Object.values(work.names);
    if (typeof work.title === "string" && names.every((name) => typeof name === "string")) {
      return work;
    }
  } catch {
    // Reported below.
  }
  // Someone probably made a typing mistake. A new list would overwrite their
  // corrections, and going on without it would pay for a worse translation.
  throw new TranslationError(`The list of names in ${file} is damaged. Correct it or delete it.`);
}
