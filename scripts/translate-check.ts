/**
 * Sends a few Slovak lines to the real translation service and prints the Polish answer.
 *
 *   npm run check:translate
 *
 * Needs OPENAI_API_KEY or GEMINI_API_KEY in .env. The lines are made up, and their verbs show who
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
  // A stored translation would hide whether the service answers.
  process.env.TRANSLATIONS_DIR = "";
  const config = resolveConfig(undefined);
  if (!config.translator) {
    console.error("Neither OPENAI_API_KEY nor GEMINI_API_KEY is set in .env");
    process.exitCode = 1;
    return;
  }

  console.log(`model: ${config.translator.model}\n`);
  const cues = LINES.map((line, i) => ({
    start: i * 3000,
    end: i * 3000 + 2000,
    text: line.slovak,
  }));
  const translated = await translateToPolish(cues, "sk", config.translator);

  LINES.forEach((line, i) => {
    console.log(`${line.expect}\n  sk: ${line.slovak}\n  pl: ${translated[i]!.text}\n`);
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
