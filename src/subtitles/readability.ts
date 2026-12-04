import type { Cue } from "./types";

/**
 * Gives slower readers enough time to read each subtitle.
 *
 * Many subtitle files are timed for fast readers: a line can vanish before it
 * has been read to the end. This step fixes that in two ways, and never moves a
 * subtitle's start:
 *
 *  1. A short-lived subtitle is merged with its neighbour into one two-line
 *     subtitle ("- first", "- second"), but only when keeping it longer is not
 *     possible because the next one follows too soon. The merged subtitle
 *     stays on screen for the time of both.
 *  2. A subtitle that is still too short stays on screen longer, up to just
 *     before the next subtitle starts.
 *
 * It runs on the final timings, after alignment. The aligner must see the
 * original cues, because it matches their timing against the reference.
 */

export interface ReadabilityOptions {
  /** Characters a viewer reads per second. Lower keeps subtitles up longer. */
  charsPerSecond: number;
}

export interface ReadabilityResult {
  cues: Cue[];
  /** How many subtitles were kept on screen longer. */
  extended: number;
  /** How many pairs of subtitles were merged into one. */
  merged: number;
}

/** Even a single word needs a moment to be noticed and read. */
const MIN_DISPLAY_MS = 1200;

/**
 * A short pause between two subtitles. Without it the player swaps the text in
 * place, and the eye may miss that a new subtitle has started.
 */
const GAP_BEFORE_NEXT_MS = 80;

/** The usual limit for one subtitle line. Longer lines wrap in the player. */
const MAX_LINE_CHARS = 42;

/**
 * A merged subtitle shows the second line before it is spoken. Past this
 * length that gets confusing, so such a pair is left as it is.
 */
const MAX_MERGED_DURATION_MS = 7000;

export function improveReadability(input: Cue[], options: ReadabilityOptions): ReadabilityResult {
  if (options.charsPerSecond <= 0 || input.length === 0) {
    return { cues: input, extended: 0, merged: 0 };
  }

  const sorted = [...input].sort((a, b) => a.start - b.start || a.end - b.end);
  const { cues: mergedCues, merged } = mergeShortPairs(sorted, options);
  const { cues, extended } = extendShortCues(mergedCues, options);
  return { cues, extended, merged };
}

/** The time a viewer needs to read the cue's text. */
export function readingTimeMs(text: string, options: ReadabilityOptions): number {
  const byLength = (visibleLength(text) / options.charsPerSecond) * 1000;
  return Math.max(MIN_DISPLAY_MS, Math.round(byLength));
}

function mergeShortPairs(
  cues: Cue[],
  options: ReadabilityOptions,
): { cues: Cue[]; merged: number } {
  const out: Cue[] = [];
  let merged = 0;

  let i = 0;
  while (i < cues.length) {
    const current = cues[i]!;
    const next = cues[i + 1];
    const afterNext = cues[i + 2];

    if (next && shouldMerge(current, next, afterNext, options)) {
      out.push(mergePair(current, next));
      merged++;
      // The pair is now one two-line subtitle. It is not merged again, as
      // three lines would cover too much of the picture.
      i += 2;
    } else {
      out.push(current);
      i += 1;
    }
  }
  return { cues: out, merged };
}

function shouldMerge(
  first: Cue,
  second: Cue,
  afterSecond: Cue | undefined,
  options: ReadabilityOptions,
): boolean {
  if (!canBeMerged(first) || !canBeMerged(second)) return false;

  // Overlapping cues are usually shown at the same time on purpose, for
  // example a sign and a line of dialogue.
  if (second.start < first.end) return false;
  if (second.end - first.start > MAX_MERGED_DURATION_MS) return false;

  // Merging is the fallback. When showing a subtitle longer is enough, that
  // changes less.
  const firstFits = canBeReadInTime(first, second.start, options);
  const secondFits = canBeReadInTime(second, afterSecond?.start, options);
  return !firstFits || !secondFits;
}

/** Only short, single-line cues without a screen position can be stacked. */
function canBeMerged(cue: Cue): boolean {
  if (cue.text.includes("\n")) return false;
  // "{\an8}" and similar tags place a subtitle elsewhere on screen, such as at
  // the top. Stacking it with a normal line would move one of the two.
  if (cue.text.includes("{")) return false;
  return visibleLength(cue.text) <= MAX_LINE_CHARS;
}

/** Whether the cue can stay up long enough before the next one starts. */
function canBeReadInTime(
  cue: Cue,
  nextStart: number | undefined,
  options: ReadabilityOptions,
): boolean {
  const latestEnd = latestEndBefore(cue, nextStart);
  return latestEnd - cue.start >= readingTimeMs(cue.text, options);
}

function mergePair(first: Cue, second: Cue): Cue {
  return {
    start: first.start,
    end: second.end,
    text: `${withDialogueDash(first.text)}\n${withDialogueDash(second.text)}`,
  };
}

/** Starts the line with "- ", unless it already starts with a dash. */
function withDialogueDash(line: string): string {
  // Allow formatting tags such as "<i>" in front of an existing dash.
  const startsWithDash = /^\s*(<[^>]*>\s*)*[-‐–—]/.test(line);
  return startsWithDash ? line : `- ${line}`;
}

function extendShortCues(
  cues: Cue[],
  options: ReadabilityOptions,
): { cues: Cue[]; extended: number } {
  let extended = 0;

  const out = cues.map((cue, index) => {
    const needed = readingTimeMs(cue.text, options);
    if (cue.end - cue.start >= needed) return cue;

    const nextStart = nextStartAfter(cues, index);
    const wantedEnd = cue.start + needed;
    const newEnd = Math.min(wantedEnd, latestEndBefore(cue, nextStart));
    if (newEnd <= cue.end) return cue;

    extended++;
    return { ...cue, end: newEnd };
  });

  return { cues: out, extended };
}

/**
 * The start of the next cue that begins later than this one. Cues that start
 * at the same moment are shown together, so they do not limit each other.
 */
function nextStartAfter(cues: Cue[], index: number): number | undefined {
  const start = cues[index]!.start;
  for (let j = index + 1; j < cues.length; j++) {
    if (cues[j]!.start > start) return cues[j]!.start;
  }
  return undefined;
}

/**
 * The latest the cue may end: just before the next one starts. Never earlier
 * than its current end, because this step only ever adds time.
 */
function latestEndBefore(cue: Cue, nextStart: number | undefined): number {
  if (nextStart === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(cue.end, nextStart - GAP_BEFORE_NEXT_MS);
}

/** Characters the viewer actually reads: no formatting tags, no line breaks. */
function visibleLength(text: string): number {
  return text
    .replace(/<[^>]*>/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/\s+/g, " ")
    .trim().length;
}
