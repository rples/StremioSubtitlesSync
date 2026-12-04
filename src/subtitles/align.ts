import type { Cue } from "./types";

/**
 * Reference-based subtitle alignment.
 *
 * Both subtitle files describe the same speech, so a line starts in both at
 * nearly the same moment. Slide the target's line starts over the reference's
 * until the most of them meet. That shift is the sync fix. Same idea as
 * ffsubsync, but the anchor is a subtitle known to match the file rather than
 * the audio track, so nothing has to touch the video.
 *
 * Why line starts, and not "someone is talking" timelines: a line starts when
 * the speech starts, in every translation. How long a line stays up is a
 * style choice. Some files keep each line up for nearly the whole gap to the
 * next one, so their timeline is "on" three quarters of the film. Laid over
 * the reference, such a file covers most of it at any shift, and the right
 * shift barely stands out. Line starts stay sharp however long lines last.
 */

/** Frame rate conversions that show up in the wild, as target/reference ratios. */
const FPS = { p23976: 24000 / 1001, p24: 24, p25: 25, p2997: 30000 / 1001, p30: 30 };
export const DEFAULT_RATIOS: number[] = [
  1,
  FPS.p23976 / FPS.p25,
  FPS.p25 / FPS.p23976,
  FPS.p23976 / FPS.p24,
  FPS.p24 / FPS.p23976,
  FPS.p24 / FPS.p25,
  FPS.p25 / FPS.p24,
  FPS.p2997 / FPS.p25,
  FPS.p25 / FPS.p2997,
];

export interface AlignOptions {
  /** Widest shift to consider, in either direction. */
  maxOffsetMs?: number;
  /** Step of the wide search. Line starts in the same bin, or the next one, meet. */
  binMs?: number;
  /** Below this peak strength the result at ratio 1 is not trusted and ratios are tried. */
  ratioSearchBelow?: number;
  /** Below this share of matched line starts the result is rejected. */
  minConfidence?: number;
  /**
   * How far the best shift must stand out from the rest, in standard
   * deviations. A high score alone is not enough to judge a match, because the
   * winner is the best of a thousand tried shifts and the best of a thousand
   * coin flips always looks impressive. This asks the different question: is
   * this peak unusual compared to every other shift we tried? A real match
   * towers over the field. A lucky one does not.
   */
  minPeakRatio?: number;
  ratios?: number[];
}

export interface AlignResult {
  /** Milliseconds added to every cue (after scaling). */
  offsetMs: number;
  /** Factor every cue time was multiplied by. 1 means no frame rate fix. */
  ratio: number;
  /**
   * Share of the reference's line starts, 0..1, that have a target line start
   * next to them at the winning shift. Translations split and join lines
   * differently, so a real match often scores well below 1.
   */
  confidence: number;
  /** How many standard deviations the winning shift stood above the rest. */
  peakRatio: number;
  /** False when the match was not convincing and the original timings were kept. */
  applied: boolean;
}

const DEFAULTS = {
  maxOffsetMs: 120_000,
  binMs: 200,
  ratioSearchBelow: 8,
  // A sanity floor. Unrelated full-length subtitles reach about 0.25 by
  // chance, and real matches 0.37 and above. It cannot do more: against a
  // reference sampled in a few windows, chance alone reaches 0.6. The peak
  // test below is what really separates a match from a lucky shift.
  minConfidence: 0.25,
  // Measured in December 2026. Real matches: 12 to 17 on a Blu-ray remux with
  // five Polish translations, 10 to 21 in the test scenarios (lowest: a
  // reference sampled in six windows). Unrelated subtitles: at most 5.7 over
  // 120 random pairs, at most 4.5 for the same film's subtitles mirrored in
  // time. This sits in the gap, nearer the unrelated side.
  minPeakRatio: 7,
  ratios: DEFAULT_RATIOS,
};

/** How far apart, in bins, two line starts may be and still count as meeting. */
const TOLERANCE_BINS = 1;

/** The fine pass only pairs starts this close to each other after the wide search. */
const FINE_PAIR_MS = 400;

/** Fewer pairs than this and the fine pass keeps the wide search's offset. */
const MIN_FINE_PAIRS = 5;

/** Sorted line start times in milliseconds, after scaling. */
function lineStarts(cues: Cue[], ratio: number): number[] {
  return cues.map((c) => c.start * ratio).sort((a, b) => a - b);
}

/** Distinct bins holding at least one line start. */
function startBins(starts: number[], binMs: number): number[] {
  const bins = new Set<number>();
  for (const start of starts) bins.add(Math.round(start / binMs));
  return [...bins].sort((a, b) => a - b);
}

/**
 * Target line starts as a lookup table, widened by the tolerance on both
 * sides, so testing "is there a target start near this bin" is one read.
 */
function widenedTargetBins(bins: number[]): { hits: Uint8Array; first: number; last: number } {
  const first = bins[0]!;
  const last = bins[bins.length - 1]!;
  // Shifted by `first` so a target that starts late in the film does not need
  // a table the length of the film.
  const hits = new Uint8Array(last - first + 1 + 2 * TOLERANCE_BINS);
  for (const bin of bins) {
    for (let k = -TOLERANCE_BINS; k <= TOLERANCE_BINS; k++) {
      hits[bin - first + TOLERANCE_BINS + k] = 1;
    }
  }
  return { hits, first, last };
}

interface Search {
  shiftBins: number;
  confidence: number;
  peakRatio: number;
}

/**
 * Slides the target over the reference and returns the best match.
 *
 * The score at each shift is a *rate*: of the reference line starts that fall
 * inside the shifted target, the share that has a target line start next to
 * it. A rate rather than a count keeps scores comparable at every shift, even
 * where the target slides past one end of the reference.
 *
 * Alongside the winner it collects the mean and spread of every shift tried, so
 * the caller can tell a real peak from the best of many random ones.
 */
function bestShift(refBins: number[], targetBins: number[], minShift: number, maxShift: number): Search {
  const target = widenedTargetBins(targetBins);
  // Shifts where barely any of the reference is covered produce wild rates off
  // a handful of lines, so they are not worth judging.
  const minSupport = Math.max(10, Math.floor(refBins.length * 0.3));

  let bestRate = 0;
  let bestShiftBins = 0;
  let sum = 0;
  let sumSquares = 0;
  let tried = 0;

  for (let shift = minShift; shift <= maxShift; shift++) {
    let support = 0;
    let matched = 0;
    for (const refBin of refBins) {
      // A target start at bin t lands on reference bin t + shift.
      const targetBin = refBin - shift;
      if (targetBin < target.first - TOLERANCE_BINS || targetBin > target.last + TOLERANCE_BINS) {
        continue;
      }
      support++;
      if (target.hits[targetBin - target.first + TOLERANCE_BINS]) matched++;
    }
    if (support < minSupport) continue;

    const rate = matched / support;
    sum += rate;
    sumSquares += rate * rate;
    tried++;
    if (rate > bestRate) {
      bestRate = rate;
      bestShiftBins = shift;
    }
  }

  if (tried === 0) return { shiftBins: 0, confidence: 0, peakRatio: 0 };

  const mean = sum / tried;
  const variance = Math.max(0, sumSquares / tried - mean * mean);
  const deviation = Math.sqrt(variance);

  return {
    shiftBins: bestShiftBins,
    confidence: bestRate,
    peakRatio: deviation > 0 ? (bestRate - mean) / deviation : 0,
  };
}

function searchAtRatio(
  refStarts: number[],
  target: Cue[],
  ratio: number,
  binMs: number,
  maxOffsetMs: number,
): { offsetMs: number; confidence: number; peakRatio: number } {
  const span = Math.ceil(maxOffsetMs / binMs);
  const found = bestShift(
    startBins(refStarts, binMs),
    startBins(lineStarts(target, ratio), binMs),
    -span,
    span,
  );
  return {
    offsetMs: found.shiftBins * binMs,
    confidence: found.confidence,
    peakRatio: found.peakRatio,
  };
}

/**
 * Sharpens the wide search's offset to the millisecond.
 *
 * Pairs each reference line start with the nearest target line start, and
 * moves the offset by the median gap between them. The median ignores the
 * lines that one file split or joined differently. Done twice, because the
 * first pass can recentre the pairing window.
 */
function refineOffset(refStarts: number[], targetStarts: number[], offsetMs: number): number {
  let offset = offsetMs;
  for (let pass = 0; pass < 2; pass++) {
    const gaps: number[] = [];
    for (const refStart of refStarts) {
      const nearest = nearestValue(targetStarts, refStart - offset);
      if (nearest === undefined) continue;
      const gap = refStart - (nearest + offset);
      if (Math.abs(gap) <= FINE_PAIR_MS) gaps.push(gap);
    }
    if (gaps.length < MIN_FINE_PAIRS) return offset;
    gaps.sort((a, b) => a - b);
    offset += gaps[Math.floor(gaps.length / 2)]!;
  }
  return Math.round(offset);
}

/** The value in a sorted list closest to `value`. */
function nearestValue(sorted: number[], value: number): number | undefined {
  if (sorted.length === 0) return undefined;
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  const after = sorted[lo]!;
  const before = lo > 0 ? sorted[lo - 1]! : after;
  return Math.abs(before - value) <= Math.abs(after - value) ? before : after;
}

/** Finds the shift (and frame rate fix) that maps `target` onto `reference`. */
export function align(reference: Cue[], target: Cue[], options: AlignOptions = {}): AlignResult {
  const opt = { ...DEFAULTS, ...options };
  const none: AlignResult = { offsetMs: 0, ratio: 1, confidence: 0, peakRatio: 0, applied: false };
  if (reference.length < 5 || target.length < 5) return none;

  const refStarts = lineStarts(reference, 1);

  // Most files just need a shift, so try that alone before paying for a ratio sweep.
  let best = { ratio: 1, ...searchAtRatio(refStarts, target, 1, opt.binMs, opt.maxOffsetMs) };

  if (best.peakRatio < opt.ratioSearchBelow) {
    for (const ratio of opt.ratios) {
      if (ratio === 1) continue;
      const got = searchAtRatio(refStarts, target, ratio, opt.binMs, opt.maxOffsetMs);
      if (got.peakRatio > best.peakRatio) best = { ratio, ...got };
    }
  }

  if (best.confidence < opt.minConfidence || best.peakRatio < opt.minPeakRatio) {
    // Report what was actually measured. Returning the zeroed sentinel here hid
    // the reason for every rejection behind "0.00, peak 0.0", which reads like
    // a broken comparison rather than a considered refusal.
    return {
      offsetMs: 0,
      ratio: 1,
      confidence: best.confidence,
      peakRatio: best.peakRatio,
      applied: false,
    };
  }

  return {
    offsetMs: refineOffset(refStarts, lineStarts(target, best.ratio), best.offsetMs),
    ratio: best.ratio,
    confidence: best.confidence,
    peakRatio: best.peakRatio,
    applied: true,
  };
}

/** Rewrites cue times with the result of `align`. Cues pushed before zero are dropped. */
export function applyAlignment(cues: Cue[], result: AlignResult): Cue[] {
  if (!result.applied) return cues;
  const out: Cue[] = [];
  for (const c of cues) {
    const start = Math.round(c.start * result.ratio + result.offsetMs);
    const end = Math.round(c.end * result.ratio + result.offsetMs);
    if (end <= 0) continue;
    out.push({ start: Math.max(0, start), end, text: c.text });
  }
  return out;
}
