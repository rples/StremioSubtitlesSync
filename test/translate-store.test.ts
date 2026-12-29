import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { promisify } from "node:util";

/**
 * Finished translations must survive a restart of the addon. So every
 * translation here runs in a process of its own, against a stub OpenAI that
 * puts "PL " in front of every line and counts how often it is asked.
 */

const LINES = ["Bola som doma.", "Nikto\nneprišiel.", "Dobrú noc."];

let stub: http.Server;
let stubUrl = "";
let dir = "";
let calls = 0;
let leaveOut: string | undefined;

before(async () => {
  stub = http.createServer(async (req, res) => {
    calls++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { input } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { input: string };
    const prompt = JSON.parse(input) as { translate: { id: number; text: string }[] };
    const lines = prompt.translate
      .filter((line) => line.text !== leaveOut)
      .map(({ id, text }) => ({ id, text: `PL ${text}` }));

    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: JSON.stringify({ lines }) }] },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "translations-"));
  calls = 0;
  leaveOut = undefined;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Job {
  lines?: string[];
  model?: string;
  /** How long each line is on screen. */
  seconds?: number;
  storage?: string;
}

/** Translates in a new process, like the addon does after a restart. */
async function translateAfterRestart(job: Job = {}): Promise<string[]> {
  const { lines = LINES, model = "model-a", seconds = 2, storage = dir } = job;
  const cues = lines.map((text, i) => ({ start: i * 10_000, end: i * 10_000 + seconds * 1000, text }));
  const translator = { service: "openai", apiKey: "key", model, parallel: 4 };
  const code = `
    const { translateToPolish } = require("./src/translate/translate.ts");
    translateToPolish(${JSON.stringify(cues)}, "sk", ${JSON.stringify(translator)})
      .then((cues) => console.log("RESULT" + JSON.stringify(cues.map((cue) => cue.text))));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "-e", code], {
    env: { ...process.env, OPENAI_API_BASE: stubUrl, TRANSLATIONS_DIR: storage },
  });
  const result = stdout.split("\n").find((line) => line.startsWith("RESULT"));
  return JSON.parse(result!.slice("RESULT".length));
}

const TRANSLATED = LINES.map((line) => `PL ${line}`);

test("a finished translation survives a restart and is not paid for again", async () => {
  assert.deepEqual(await translateAfterRestart(), TRANSLATED);
  assert.equal(calls, 1);
  assert.deepEqual(await translateAfterRestart(), TRANSLATED);
  assert.equal(calls, 1);
  // Another version of the video can have slightly different timing.
  assert.deepEqual(await translateAfterRestart({ seconds: 3 }), TRANSLATED);
  assert.equal(calls, 1);
  assert.equal(fs.readdirSync(dir).length, 1, "no unfinished files are left behind");
});

test("another model translates again", async () => {
  await translateAfterRestart();
  await translateAfterRestart({ model: "model-b" });
  assert.equal(calls, 2);
});

test("a damaged file is translated again and repaired", async () => {
  await translateAfterRestart();
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  fs.writeFileSync(file, '["PL Bola');
  assert.deepEqual(await translateAfterRestart(), TRANSLATED);
  assert.equal(calls, 2);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), TRANSLATED);
});

test("an incomplete translation is not stored", async () => {
  // One line in twelve is still served, but it should get another chance.
  const lines = Array.from({ length: 12 }, (_, i) => `Riadok ${i}`);
  leaveOut = "Riadok 5";
  const texts = await translateAfterRestart({ lines });
  assert.equal(texts[5], "Riadok 5");
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a folder that cannot be written does not stop the translation", async () => {
  const notAFolder = path.join(dir, "file");
  fs.writeFileSync(notAFolder, "");
  assert.deepEqual(await translateAfterRestart({ storage: notAFolder }), TRANSLATED);
});

test("an empty setting switches the storage off", async () => {
  assert.deepEqual(await translateAfterRestart({ storage: "" }), TRANSLATED);
  assert.deepEqual(await translateAfterRestart({ storage: "" }), TRANSLATED);
  assert.equal(calls, 2);
});
