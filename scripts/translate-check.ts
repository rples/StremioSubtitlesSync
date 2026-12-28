/**
 * Sends a few Slovak lines to the real Gemini and prints the Polish answer.
 *
 *   npm run check:translate
 *
 * Needs GEMINI_API_KEY in .env. The lines are made up, and their verbs show who
 * speaks, so the gender in the answer can be checked by eye.
 */
import { resolveConfig } from "../src/config";
import { translateToPolish } from "../src/translate/translate";

const LINES = [
  { slovak: "Bola som unavená, tak som odišla.", expect: "a woman speaks" },
  { slovak: "Bol som unavený, tak som odišiel.", expect: "a man speaks" },
  { slovak: "- Kde si bola?\n- Čakal som na teba.", expect: "to a woman, then a man speaks" },
  { slovak: "Mohli by ste mi pomôcť, pani doktorka?", expect: "formal, to a woman" },
  { slovak: "<i>Nikdy som to nepovedala.</i>", expect: "a woman speaks, tags kept" },
];

async function main(): Promise<void> {
  const config = resolveConfig(undefined);
  if (!config.geminiApiKey) {
    console.error("GEMINI_API_KEY is not set in .env");
    process.exitCode = 1;
    return;
  }

  console.log(`model: ${config.geminiModel}\n`);
  const cues = LINES.map((line, i) => ({
    start: i * 3000,
    end: i * 3000 + 2000,
    text: line.slovak,
  }));
  const translated = await translateToPolish(cues, "sk", {
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
    parallel: config.geminiParallel,
  });

  LINES.forEach((line, i) => {
    console.log(`${line.expect}\n  sk: ${line.slovak}\n  pl: ${translated[i]!.text}\n`);
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
