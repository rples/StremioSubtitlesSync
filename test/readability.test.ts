import { test } from "node:test";
import assert from "node:assert/strict";
import { improveReadability, readingTimeMs } from "../src/subtitles/readability";
import type { Cue } from "../src/subtitles/types";

const SLOW = { charsPerSecond: 12 };

/** 24 visible characters: 2 seconds at 12 characters per second. */
const TWO_SECOND_LINE = "This line takes 2 secs!!";

test("reading time follows the text length, with a floor for short lines", () => {
  assert.equal(TWO_SECOND_LINE.length, 24);
  assert.equal(readingTimeMs(TWO_SECOND_LINE, SLOW), 2000);
  assert.equal(readingTimeMs("Hi", SLOW), 1200);
  // Tags and line breaks are not read.
  assert.equal(readingTimeMs("<i>This line takes</i>\n2 secs!!", SLOW), 2000);
});

test("a subtitle that is too short stays on screen longer", () => {
  const cues: Cue[] = [
    { start: 0, end: 1000, text: TWO_SECOND_LINE },
    { start: 10_000, end: 13_000, text: TWO_SECOND_LINE },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.cues[0]!.end, 2000);
  assert.equal(result.extended, 1);
  assert.equal(result.merged, 0);
});

test("a longer subtitle never runs into the next one", () => {
  const cues: Cue[] = [
    { start: 0, end: 1000, text: "First of two subtitles, it is a long one" },
    { start: 1500, end: 3500, text: "Second subtitle\nwith two lines" },
  ];
  const result = improveReadability(cues, SLOW);
  // Stops a short pause before the next start.
  assert.equal(result.cues[0]!.end, 1420);
  assert.equal(result.cues[0]!.start, 0);
});

test("a subtitle that already has enough time is left alone", () => {
  const cues: Cue[] = [{ start: 0, end: 5000, text: TWO_SECOND_LINE }];
  const result = improveReadability(cues, SLOW);
  assert.deepEqual(result.cues, cues);
  assert.equal(result.extended, 0);
});

test("two short lines with no room between them merge into one subtitle", () => {
  const cues: Cue[] = [
    { start: 0, end: 900, text: "Where are you going?" },
    { start: 1000, end: 1900, text: "Home." },
    { start: 6000, end: 9000, text: "Later on" },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.merged, 1);
  // Both lines with their dashes are 30 characters: 2.5 seconds to read.
  assert.deepEqual(result.cues[0], {
    start: 0,
    end: 2500,
    text: "- Where are you going?\n- Home.",
  });
  assert.equal(result.cues[1]!.text, "Later on");
});

test("the merged subtitle also gets more time when it needs it", () => {
  const cues: Cue[] = [
    { start: 0, end: 800, text: "Where are you going?" },
    { start: 900, end: 1500, text: "Home, I am tired." },
    { start: 9000, end: 11_000, text: "Later on" },
  ];
  const result = improveReadability(cues, SLOW);
  // 42 characters with the dashes: 3.5 seconds at 12 per second.
  assert.equal(result.cues[0]!.end, 3500);
});

test("an existing dialogue dash is not doubled", () => {
  const cues: Cue[] = [
    { start: 0, end: 900, text: "- Where are you going?" },
    { start: 1000, end: 1900, text: "<i>-Home.</i>" },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.cues[0]!.text, "- Where are you going?\n<i>-Home.</i>");
});

test("lines with room to stay longer are not merged", () => {
  const cues: Cue[] = [
    { start: 0, end: 900, text: "Where are you going?" },
    { start: 3000, end: 5000, text: "Home." },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.merged, 0);
  assert.equal(result.cues.length, 2);
  // 20 characters: 1.67 seconds, which fits before the next one.
  assert.equal(result.cues[0]!.end, 1667);
});

test("subtitles with two lines or a screen position are never merged", () => {
  const twoLines: Cue[] = [
    { start: 0, end: 900, text: "Where are you\ngoing?" },
    { start: 1000, end: 1900, text: "Home." },
  ];
  assert.equal(improveReadability(twoLines, SLOW).merged, 0);

  const positioned: Cue[] = [
    { start: 0, end: 900, text: "{\\an8}Where are you going?" },
    { start: 1000, end: 1900, text: "Home." },
  ];
  assert.equal(improveReadability(positioned, SLOW).merged, 0);
});

test("three short lines in a row merge only the first two", () => {
  const cues: Cue[] = [
    { start: 0, end: 900, text: "One more time." },
    { start: 1000, end: 1900, text: "No." },
    { start: 2000, end: 2900, text: "Please, just once." },
    { start: 8000, end: 10_000, text: "Later on" },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.merged, 1);
  assert.equal(result.cues.length, 3);
  assert.equal(result.cues[0]!.text, "- One more time.\n- No.");
  assert.equal(result.cues[1]!.text, "Please, just once.");
});

test("overlapping subtitles are not merged or stretched", () => {
  const cues: Cue[] = [
    { start: 0, end: 1000, text: "A sign on the wall" },
    { start: 500, end: 1500, text: "Look at that." },
  ];
  const result = improveReadability(cues, SLOW);
  assert.equal(result.merged, 0);
  assert.equal(result.cues[0]!.end, 1000);
});

test("a reading speed of 0 leaves the timing as it was", () => {
  const cues: Cue[] = [
    { start: 0, end: 900, text: "Where are you going?" },
    { start: 1000, end: 1900, text: "Home." },
  ];
  const result = improveReadability(cues, { charsPerSecond: 0 });
  assert.deepEqual(result.cues, cues);
});
