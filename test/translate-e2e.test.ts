import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { getRouter } from "stremio-addon-sdk";
import { parseSubtitle } from "../src/subtitles/parse";
import { toSrt } from "../src/subtitles/serialize";
import type { Cue } from "../src/subtitles/types";
import { decodeRef, encodeRef } from "../src/urls";
import { resolveConfig } from "../src/config";

/**
 * Drives the addon against stubs of OpenSubtitles, Gemini and OpenAI.
 *
 * The stub Gemini "translates" by putting "PL " in front of every line, so a
 * test can see which lines went through it and that they kept their places.
 */

const ENGLISH = 100;
const SLOVAK = 200;
const CZECH = 300;
const MACHINE_MADE_SLOVAK = 400;
const POLISH = 500;
const CZECH_FOR_BAD_KEY = 600;
const CZECH_WITH_BLOCKED_LINE = 700;
const CZECH_FOR_BUSY = 800;
const CZECH_FOR_DAILY_LIMIT = 900;
const CZECH_WITH_SKIPPED_LINE = 1000;
const AI_MADE_POLISH = 1100;
const CZECH_FOR_OPENAI = 1200;
const CZECH_WITHOUT_CREDIT = 1300;
const CZECH_FOR_BAD_OPENAI_KEY = 1400;
const CZECH_WITH_NAMES = 1500;
const SHIFT_MS = 7_500;
const LINE_COUNT = 400;
/** The default GEMINI_PARALLEL: the lines are spread over that many requests. */
const REQUESTS_PER_FILE = 8;

const BLOCKED_TEXT = "blocked";
/** The stub leaves this line out, unless it is the only one asked for. */
const SKIPPED_TEXT = "skipped";

function timeline(): Cue[] {
  const cues: Cue[] = [];
  let t = 30_000;
  for (let i = 0; i < LINE_COUNT; i++) {
    const duration = 1200 + ((i * 617) % 2600);
    cues.push({ start: t, end: t + duration, text: `English line ${i}` });
    t += duration + 400 + ((i * 331) % 4000);
  }
  return cues;
}

const REFERENCE = timeline();

function shifted(text: (i: number) => string): Cue[] {
  return REFERENCE.map((cue, i) => ({
    start: cue.start + SHIFT_MS,
    end: cue.end + SHIFT_MS,
    text: text(i),
  }));
}

const FILES: Record<number, Cue[]> = {
  [ENGLISH]: REFERENCE,
  [SLOVAK]: shifted((i) => `Slovensky ${i}\n<i>druhy</i>`),
  [CZECH]: shifted((i) => `Cesky ${i}`),
  [CZECH_FOR_BAD_KEY]: shifted((i) => `Klic ${i}`),
  [CZECH_WITH_BLOCKED_LINE]: shifted((i) => (i === 5 ? BLOCKED_TEXT : `Blok ${i}`)),
  [CZECH_FOR_BUSY]: shifted((i) => `Zaneprazdneny ${i}`),
  [CZECH_WITH_SKIPPED_LINE]: shifted((i) => (i === 5 ? SKIPPED_TEXT : `Radek ${i}`)),
  [CZECH_FOR_DAILY_LIMIT]: shifted((i) => `Limit ${i}`),
  [CZECH_FOR_OPENAI]: shifted((i) => `Otevreny ${i}`),
  [CZECH_WITHOUT_CREDIT]: shifted((i) => `Kredit ${i}`),
  [CZECH_FOR_BAD_OPENAI_KEY]: shifted((i) => `Spatny ${i}`),
  [CZECH_WITH_NAMES]: shifted((i) => `Hrad Sede lebky ${i}`),
};

interface Item {
  fileId: number;
  language: string;
  hash?: boolean;
  machine?: boolean;
  ai?: boolean;
}

/** What the stub OpenSubtitles knows. A test changes it to suit. */
let catalogue: Item[] = [];
let searches: string[] = [];
let geminiCalls = 0;
let openAiCalls = 0;
let openAiHasCredit = true;
/** The titles OpenAI was asked to look up Polish names for. */
let nameLookups: string[] = [];
/** The instructions that came with each request to translate. */
let instructions = new Set<string>();
/** Every line Gemini was asked to translate, by its number. */
let askedLines = new Map<number, { text: string; max: number }>();
let geminiProblem: { status: number; times: number; details?: unknown[] } | null = null;

const WITHOUT_POLISH: Item[] = [
  { fileId: ENGLISH, language: "en", hash: true },
  { fileId: CZECH, language: "cs" },
  { fileId: SLOVAK, language: "sk" },
  { fileId: MACHINE_MADE_SLOVAK, language: "sk", machine: true },
];

function searchItem(item: Item): unknown {
  return {
    id: String(item.fileId),
    attributes: {
      language: item.language,
      release: "Test.Movie.2024-GROUP",
      download_count: 1000,
      moviehash_match: item.hash === true,
      machine_translated: item.machine === true,
      ai_translated: item.ai === true,
      files: [{ file_id: item.fileId, file_name: `file-${item.fileId}.srt` }],
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
  });
}

function sendJson(res: http.ServerResponse, value: unknown, status = 200): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(value));
}

async function answerAsGemini(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  geminiCalls++;
  if (req.headers["x-goog-api-key"] !== "gemini-test-key") {
    sendJson(res, { error: { message: "API key not valid." } }, 400);
    return;
  }
  if (geminiProblem && geminiProblem.times > 0) {
    geminiProblem.times--;
    const { status, details } = geminiProblem;
    sendJson(res, { error: { message: "try later", details } }, status);
    return;
  }

  const request = JSON.parse(await readBody(req));
  const prompt = JSON.parse(request.contents[0].parts[0].text) as {
    translate: { id: number; text: string; max: number }[];
  };
  for (const line of prompt.translate) askedLines.set(line.id, line);
  if (prompt.translate.some((line) => line.text === BLOCKED_TEXT)) {
    sendJson(res, { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } });
    return;
  }

  const lines = prompt.translate
    .filter((line) => line.text !== SKIPPED_TEXT || prompt.translate.length === 1)
    .map(({ id, text }) => ({ id, text: `PL ${text}` }));
  sendJson(res, {
    // Out of order on purpose: the ids decide, not the position.
    candidates: [
      { finishReason: "STOP", content: { parts: [{ text: JSON.stringify(lines.reverse()) }] } },
    ],
  });
}

/** Works like the stub Gemini, but marks its lines with "OA ". */
async function answerAsOpenAi(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  openAiCalls++;
  if (req.headers.authorization !== "Bearer openai-test-key") {
    const message = "Incorrect API key provided: sk-secret-part.";
    sendJson(res, { error: { code: "invalid_api_key", message } }, 401);
    return;
  }
  if (!openAiHasCredit) {
    const message = "You have no credit left.";
    sendJson(res, { error: { code: "credit_balance_exhausted", message } }, 429);
    return;
  }

  const request = JSON.parse(await readBody(req));
  assert.equal(request.store, false, "the text must not be kept by OpenAI");

  if (request.tools) {
    assert.equal(request.tools[0].type, "web_search");
    nameLookups.push(request.input);
    const names = [{ original: "Castle Grayskull", polish: "zamek Posępnego Czerepu" }];
    sendJson(res, {
      status: "completed",
      output: [
        { type: "web_search_call" },
        { type: "message", content: [{ type: "output_text", text: JSON.stringify({ names }) }] },
      ],
    });
    return;
  }

  instructions.add(request.instructions);
  const prompt = JSON.parse(request.input) as { translate: { id: number; text: string }[] };
  const lines = prompt.translate.map(({ id, text }) => ({ id, text: `OA ${text}` }));
  sendJson(res, {
    status: "completed",
    output: [
      { type: "reasoning" },
      { type: "message", content: [{ type: "output_text", text: JSON.stringify({ lines }) }] },
    ],
  });
}

let stub: http.Server;
let addon: http.Server;
let addonUrl = "";

before(async () => {
  let stubUrl = "";
  stub = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");

    if (url.pathname === "/os/subtitles") {
      const languages = (url.searchParams.get("languages") ?? "").split(",");
      searches.push(languages.join(","));
      const hits = catalogue.filter((item) => languages.includes(item.language));
      sendJson(res, { data: hits.map(searchItem) });
      return;
    }
    if (url.pathname === "/os/features") {
      const attributes = { original_title: "He-Man", feature_type: "Tvshow", year: "1983" };
      sendJson(res, { data: [{ attributes }] });
      return;
    }
    if (url.pathname === "/os/download") {
      const fileId = JSON.parse(await readBody(req)).file_id;
      sendJson(res, { link: `${stubUrl}/files/${fileId}` });
      return;
    }
    if (url.pathname.startsWith("/files/")) {
      res.end(toSrt(FILES[Number(url.pathname.slice("/files/".length))]!));
      return;
    }
    if (url.pathname.startsWith("/gemini/models/")) {
      await answerAsGemini(req, res);
      return;
    }
    if (url.pathname === "/openai/responses") {
      await answerAsOpenAi(req, res);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

  // Must be in place before the addon modules are loaded.
  process.env.OS_API_BASE = `${stubUrl}/os`;
  process.env.GEMINI_API_BASE = `${stubUrl}/gemini`;
  process.env.OPENAI_API_BASE = `${stubUrl}/openai`;
  process.env.OS_API_KEY = "test-key";
  process.env.LANGUAGES = "pl,en";
  process.env.ANCHOR_LANGUAGES = "en";
  process.env.READING_SPEED = "0";
  process.env.TRANSLATIONS_DIR = "";
  delete process.env.BASE_URL;
  delete process.env.LABELS;
  delete process.env.GEMINI_PARALLEL;
  delete process.env.OPENAI_PARALLEL;
  delete process.env.TRANSLATE_FROM;

  const { addonInterface, translatedInterface } = await import("../src/addon.js");
  const { runWithRequest } = await import("../src/context.js");
  const { subtitleRoutes } = await import("../src/routes/subtitles.js");

  const app = express();
  app.use((req, _res, next) => runWithRequest(req, next));
  app.use(subtitleRoutes());
  app.use("/translated", getRouter(translatedInterface));
  app.use(getRouter(addonInterface));
  addon = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => addon.on("listening", resolve));
  addonUrl = `http://127.0.0.1:${(addon.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => addon.close(() => resolve()));
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

beforeEach(() => {
  process.env.GEMINI_API_KEY = "gemini-test-key";
  delete process.env.OPENAI_API_KEY;
  delete process.env.TRANSLATE_WITH;
  openAiCalls = 0;
  openAiHasCredit = true;
  nameLookups = [];
  instructions = new Set();
  catalogue = WITHOUT_POLISH;
  searches = [];
  geminiCalls = 0;
  askedLines = new Map();
  geminiProblem = null;
});

interface SubtitleEntry {
  id: string;
  url: string;
  lang: string;
  label: string;
}

let nextImdbId = 1_000_000;

/** A new video every time, so no test sees another one's cached search. */
async function requestSubtitles(addonPath = "", imdbId = nextImdbId++): Promise<SubtitleEntry[]> {
  const extra = "videoHash=8e245d9679d31e12&videoSize=1632335363&filename=Test.Movie.2024-GROUP.mkv";
  const response = await fetch(`${addonUrl}${addonPath}/subtitles/movie/tt${imdbId}/${extra}.json`);
  assert.equal(response.status, 200);
  return ((await response.json()) as { subtitles: SubtitleEntry[] }).subtitles;
}

/** What the second addon lists. */
function requestTranslated(imdbId?: number): Promise<SubtitleEntry[]> {
  return requestSubtitles("/translated", imdbId);
}

test("without Polish subtitles, the second addon lists translated ones", async () => {
  const translated = await requestTranslated();

  // Slovak before Czech, and no machine-made source.
  assert.deepEqual(
    translated.map((s) => [s.id, s.lang, s.label]),
    [
      [`translated-synced-${SLOVAK}`, "pol", "[SC] Translated From Slovak: Test.Movie.2024-GROUP"],
      [`translated-synced-${CZECH}`, "pol", "[SC] Translated From Czech: Test.Movie.2024-GROUP"],
    ],
  );
  assert.equal(geminiCalls, 0, "nothing is translated before the user picks it");
});

test("the player does not keep a list for long", async () => {
  // Otherwise the TV goes on showing a list from before an update.
  const response = await fetch(`${addonUrl}/subtitles/movie/tt0111161.json`);
  const header = response.headers.get("cache-control") ?? "";
  const seconds = Number(/max-age=(\d+)/.exec(header)?.[1]);
  assert.ok(seconds > 0 && seconds <= 600, header);
  assert.doesNotMatch(header, /stale-while-revalidate/);
});

test("with Polish subtitles, nothing is translated or searched for", async () => {
  catalogue = [...WITHOUT_POLISH, { fileId: POLISH, language: "pl" }];
  assert.deepEqual(await requestTranslated(), []);
  assert.deepEqual(searches, ["en,pl"]);
});

test("each addon lists only its own Polish subtitles", async () => {
  catalogue = [...WITHOUT_POLISH, { fileId: AI_MADE_POLISH, language: "pl", ai: true }];
  const video = nextImdbId++;
  // Stremio asks both addons at the same time.
  const [original, translated] = await Promise.all([
    requestSubtitles("", video),
    requestTranslated(video),
  ]);

  assert.deepEqual(
    original.map((s) => [s.lang, s.label]),
    [
      ["pol", "[SC] AI-made: Test.Movie.2024-GROUP"],
      ["eng", "[SC] Test.Movie.2024-GROUP"],
    ],
  );
  assert.deepEqual(
    translated.map((s) => s.label),
    [
      "[SC] Translated From Slovak: Test.Movie.2024-GROUP",
      "[SC] Translated From Czech: Test.Movie.2024-GROUP",
    ],
  );
  assert.equal(searches.filter((s) => s === "en,pl").length, 1, "they share one search");
});

test("the two addons have different ids and names", async () => {
  const manifestAt = async (path: string): Promise<{ id: string; name: string }> =>
    (await fetch(`${addonUrl}${path}/manifest.json`)).json() as Promise<{ id: string; name: string }>;
  const [main, translated] = await Promise.all([manifestAt(""), manifestAt("/translated")]);
  assert.equal(main.name, "Subtitle Sync");
  // Android TV shows only this name, so it has to say what the subtitles are.
  assert.equal(translated.name, "[SC] Translated");
  assert.notEqual(main.id, translated.id);
});

test("with verbose labels, translated ones get an entry of their own", async () => {
  process.env.LABELS = "verbose";
  try {
    const translated = await requestTranslated();
    assert.deepEqual(translated.map((s) => s.lang), ["Polish - translated", "Polish - translated"]);
  } finally {
    delete process.env.LABELS;
  }
});

test("without a key, nothing is translated", async () => {
  delete process.env.GEMINI_API_KEY;
  assert.deepEqual(await requestTranslated(), []);
  assert.deepEqual(searches, ["en,pl"]);
});

test("a picked translation is in Polish, in order and in sync", async () => {
  const [slovak] = await requestTranslated();
  const response = await fetch(slovak!.url);
  assert.equal(response.status, 200);

  const cues = parseSubtitle(await response.text());
  assert.equal(cues.length, LINE_COUNT);
  cues.forEach((cue, i) => {
    assert.equal(cue.text, `PL Slovensky ${i}\n<i>druhy</i>`);
    assert.ok(Math.abs(cue.start - REFERENCE[i]!.start) <= 40, `cue ${i} is out of sync`);
  });
  assert.equal(geminiCalls, REQUESTS_PER_FILE);

  // As WebVTT it is a different file, but the translation is not paid for twice.
  const again = await fetch(slovak!.url.replace(/\.srt$/, ".vtt"));
  assert.equal(again.status, 200);
  assert.equal(geminiCalls, REQUESTS_PER_FILE);
});

test("the model is told how many characters fit in the time of each line", async () => {
  const response = await fetch(`${addonUrl}/_/s/${CZECH}.cs.pl/test.srt`);
  assert.equal(response.status, 200);

  assert.equal(askedLines.size, LINE_COUNT);
  REFERENCE.forEach((cue, i) => {
    const seconds = (cue.end - cue.start) / 1000;
    assert.equal(askedLines.get(i + 1)!.max, Math.round(seconds * 17), `line ${i + 1}`);
  });
});

test("the same file without translation keeps its own text", async () => {
  const response = await fetch(`${addonUrl}/_/x/${ENGLISH}.en/${SLOVAK}.sk/test.srt`);
  assert.equal(parseSubtitle(await response.text())[0]!.text, "Slovensky 0\n<i>druhy</i>");
});

test("a blocked line costs only the few lines around it", async () => {
  const response = await fetch(`${addonUrl}/_/s/${CZECH_WITH_BLOCKED_LINE}.cs.pl/test.srt`);
  assert.equal(response.status, 200);

  const cues = parseSubtitle(await response.text());
  const untranslated = cues.filter((cue) => !cue.text.startsWith("PL "));
  assert.equal(cues.length, LINE_COUNT);
  assert.ok(untranslated.some((cue) => cue.text === BLOCKED_TEXT));
  assert.ok(untranslated.length <= 10, `${untranslated.length} lines left untranslated`);
});

test("only a skipped line is asked for again", async () => {
  const response = await fetch(`${addonUrl}/_/s/${CZECH_WITH_SKIPPED_LINE}.cs.pl/test.srt`);
  const cues = parseSubtitle(await response.text());
  assert.equal(cues[5]!.text, `PL ${SKIPPED_TEXT}`);
  assert.equal(cues[6]!.text, "PL Radek 6");
  assert.equal(geminiCalls, REQUESTS_PER_FILE + 1);
});

test("a busy Gemini is asked again, after the pause it asked for", async () => {
  geminiProblem = { status: 429, times: 1, details: [{ retryDelay: "3s" }] };
  const started = Date.now();
  const response = await fetch(`${addonUrl}/_/s/${CZECH_FOR_BUSY}.cs.pl/test.srt`);
  assert.equal(response.status, 200);
  assert.equal(parseSubtitle(await response.text())[0]!.text, "PL Zaneprazdneny 0");
  // Without a pause of its own, Gemini would be asked again after 2 seconds.
  assert.ok(Date.now() - started >= 2900);
});

test("a spent daily quota is reported at once", async () => {
  const violation = {
    quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    description: "Requests per day limit exceeded.",
    quotaValue: "20",
  };
  geminiProblem = { status: 429, times: 100, details: [{ violations: [violation] }] };
  const response = await fetch(`${addonUrl}/_/s/${CZECH_FOR_DAILY_LIMIT}.cs.pl/test.srt`);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /Requests per day limit exceeded\. \(limit 20\)/);
  assert.ok(geminiCalls <= REQUESTS_PER_FILE, "no request was repeated");
});

test("a rejected key fails at once and is not shown", async () => {
  process.env.GEMINI_API_KEY = "wrong-key";
  const response = await fetch(`${addonUrl}/_/x/${ENGLISH}.en/${CZECH_FOR_BAD_KEY}.cs.pl/test.srt`);
  const body = await response.text();

  // Not the untranslated subtitle, which the user did not ask for.
  assert.equal(response.status, 502);
  assert.match(body, /API key not valid/);
  assert.doesNotMatch(body, /wrong-key/);
});

test("with an OpenAI key, OpenAI translates", async () => {
  process.env.OPENAI_API_KEY = "openai-test-key";
  const response = await fetch(`${addonUrl}/_/s/${CZECH_FOR_OPENAI}.cs.pl/test.srt`);
  assert.equal(response.status, 200);

  const cues = parseSubtitle(await response.text());
  assert.equal(cues.length, LINE_COUNT);
  cues.forEach((cue, i) => assert.equal(cue.text, `OA Otevreny ${i}`));
  assert.equal(geminiCalls, 0);
});

test("the Polish names are looked up once and sent with every piece", async () => {
  process.env.OPENAI_API_KEY = "openai-test-key";
  process.env.TRANSLATIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "names-"));
  const url = `${addonUrl}/_/s/${CZECH_WITH_NAMES}.cs.pl.tt85033/test`;
  const file = path.join(process.env.TRANSLATIONS_DIR, "names", "tt85033.json");
  try {
    // A player often asks twice at the same time.
    const answers = await Promise.all([fetch(`${url}.srt`), fetch(`${url}.vtt`)]);
    assert.deepEqual(answers.map((answer) => answer.status), [200, 200]);
    assert.deepEqual(nameLookups, ["He-Man (series, 1983)"]);
    assert.equal(instructions.size, 1);
    const [text] = [...instructions];
    assert.match(text!, /belong to He-Man \(series, 1983\)/);
    assert.match(text!, /Castle Grayskull = zamek Posępnego Czerepu/);

    // A correction by hand means a new translation, with the corrected name.
    const work = JSON.parse(fs.readFileSync(file, "utf8"));
    work.names["Castle Grayskull"] = "Posępny Czerep";
    fs.writeFileSync(file, JSON.stringify(work));
    instructions.clear();
    assert.equal((await fetch(`${url}.srt`)).status, 200);
    assert.match([...instructions].join(), /Castle Grayskull = Posępny Czerep/);

    // A typing mistake is reported. It must not cost money or the corrections.
    fs.writeFileSync(file, '{"title": "He-Man", "names": {');
    const callsBefore = openAiCalls;
    const broken = await fetch(`${url}.srt`);
    assert.equal(broken.status, 502);
    assert.match(await broken.text(), /tt85033\.json is damaged/);
    assert.equal(openAiCalls, callsBefore);
    assert.equal(nameLookups.length, 1);
  } finally {
    fs.rmSync(process.env.TRANSLATIONS_DIR, { recursive: true, force: true });
    process.env.TRANSLATIONS_DIR = "";
  }
});

test("the link to a translation says which film or series it is", async () => {
  const [slovak] = await requestTranslated();
  assert.match(slovak!.url, new RegExp(`/${SLOVAK}\\.sk\\.pl\\.tt${nextImdbId - 1}/`));
});

test("without OpenAI credit, the request is not repeated", async () => {
  process.env.OPENAI_API_KEY = "openai-test-key";
  openAiHasCredit = false;
  const started = Date.now();
  const response = await fetch(`${addonUrl}/_/s/${CZECH_WITHOUT_CREDIT}.cs.pl/test.srt`);
  assert.equal(response.status, 502);
  assert.match(await response.text(), /OpenAI returned 429: .*credit_balance_exhausted/);
  // The first retry would come after 2 seconds.
  assert.ok(Date.now() - started < 1900);
});

test("a rejected OpenAI key is not shown, not even in part", async () => {
  process.env.OPENAI_API_KEY = "wrong-key";
  const response = await fetch(`${addonUrl}/_/s/${CZECH_FOR_BAD_OPENAI_KEY}.cs.pl/test.srt`);
  const body = await response.text();
  assert.equal(response.status, 502);
  assert.match(body, /Incorrect API key/);
  assert.doesNotMatch(body, /secret-part|wrong-key/);
});

test("the settings decide which service translates", () => {
  const service = (install?: { geminiApiKey: string }): string | undefined =>
    resolveConfig(install).translator?.service;

  assert.equal(service(), "gemini");
  process.env.OPENAI_API_KEY = "openai-test-key";
  assert.equal(service(), "openai");
  // The user of this install chose Gemini by giving a key for it.
  assert.equal(service({ geminiApiKey: "own-key" }), "gemini");
  process.env.TRANSLATE_WITH = "gemini";
  assert.equal(service(), "gemini");
  delete process.env.GEMINI_API_KEY;
  assert.equal(service(), "openai", "the only key left");
  delete process.env.OPENAI_API_KEY;
  assert.equal(service(), undefined);
});

test("a translated reference survives the URL, an unknown target does not", () => {
  const ref = { fileId: 12, lang: "sk", translateTo: "pl" } as const;
  assert.deepEqual(decodeRef(encodeRef(ref)), ref);
  assert.deepEqual(decodeRef(encodeRef({ ...ref, imdbId: 85033 })), { ...ref, imdbId: 85033 });
  assert.deepEqual(decodeRef("12.sk.pl.nonsense"), ref);
  assert.equal(decodeRef("12.sk.de"), null);
});

test("only languages that show gender like Polish can be translated from", () => {
  process.env.TRANSLATE_FROM = "ru,en,sk";
  try {
    assert.deepEqual(resolveConfig(undefined).translateFrom, ["ru", "sk"]);
  } finally {
    delete process.env.TRANSLATE_FROM;
  }
});
