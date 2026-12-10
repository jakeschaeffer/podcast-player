import type { Transcript } from "../api/types";

// The rules of the Ads review screen (screens/AdLabels.tsx), kept pure so they can be tested: how a transcript becomes
// the things that can be tapped, where a break's edges land when one is tapped, and how the page is cut into the show
// and its ads.

export type Span = { start_ms: number; end_ms: number };

/**
 * One thing on the page that can be tapped: a word, or a `gap`, a stretch with no words at all. Publisher text and
 * captions have no words for an ad, so there the gap is the ad; in speech recognition a gap is music or silence.
 */
export type Token = { start_ms: number; end_ms: number; text: string; gap: boolean; speaker: string | null; segment: number };

/** Silence at least this long is shown as a gap. */
export const GAP_MS = 8_000;
/**
 * A word "spoken" for longer than a gap is a word and then a gap: text aligned to the audio stretches the word before
 * an ad across it, and the ad has to be something on the page to be marked.
 */
const WORD_MS = 1_000;
/** A paragraph closes at the first sentence end past this many characters. */
const PARAGRAPH_CHARS = 420;

export function tokensOf(transcript: Transcript, durationMs: number): Token[] {
  const out: Token[] = [];
  let at = 0;
  const gapTo = (ms: number, segment: number) => {
    if (ms - at >= GAP_MS) out.push({ start_ms: at, end_ms: ms, text: "", gap: true, speaker: null, segment });
  };
  transcript.segments.forEach((seg, segment) => {
    for (const w of seg.words) {
      gapTo(w[0], segment);
      const end = w[1] - w[0] >= GAP_MS ? w[0] + WORD_MS : w[1];
      out.push({ start_ms: w[0], end_ms: end, text: w[2], gap: false, speaker: seg.spk, segment });
      at = Math.max(at, end);
    }
  });
  gapTo(durationMs, transcript.segments.length);
  return out;
}

/** Where a break opens when `tokens[i]` is its first: the token's start, or the very beginning for the first one. */
export function startAt(tokens: readonly Token[], i: number): number {
  return i <= 0 ? 0 : tokens[i]!.start_ms;
}

/**
 * Where a break closes, and "Skip ad" lands, when `tokens[i]` is its last: just before the next word, so the skip
 * never clips it. Before a gap the break closes right after the word instead (the gap is its own choice to make), and
 * after the last token it runs to the end of the recording.
 */
export function endAfter(tokens: readonly Token[], i: number, durationMs: number): number {
  const last = tokens[i]!;
  const next = tokens[i + 1];
  if (!next) return durationMs;
  if (last.gap) return Math.max(last.start_ms, next.start_ms - 100);
  if (next.gap) return Math.min(next.end_ms, last.end_ms + 300);
  return Math.max(last.end_ms, next.start_ms - 100);
}

/** In order, inside the recording, joined where they touch or overlap, empty ones dropped (the server does the same). */
export function tidy(spans: readonly Span[], durationMs: number): Span[] {
  const clean = spans
    .map((s) => ({ start_ms: Math.max(0, Math.round(s.start_ms)), end_ms: Math.min(durationMs, Math.round(s.end_ms)) }))
    .filter((s) => s.end_ms > s.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms);
  const out: Span[] = [];
  for (const s of clean) {
    const last = out[out.length - 1];
    if (last && s.start_ms <= last.end_ms) last.end_ms = Math.max(last.end_ms, s.end_ms);
    else out.push(s);
  }
  return out;
}

/** The break a moment is inside, as an index into `breaks`, or -1. A token belongs to the break its start is in. */
export function breakAt(breaks: readonly Span[], ms: number): number {
  return breaks.findIndex((b) => ms >= b.start_ms && ms < b.end_ms);
}

/**
 * A place the owner chose, by tapping a token or by stopping the audio: where a break would open there, and where it
 * would close there. For a token those differ (its start, and just before the next word); for a moment in the audio
 * they are the same.
 */
export type Point = { open_ms: number; close_ms: number };
export const pointAtToken = (tokens: readonly Token[], i: number, durationMs: number): Point => ({ open_ms: startAt(tokens, i), close_ms: endAfter(tokens, i, durationMs) });
export const pointAtMs = (ms: number): Point => ({ open_ms: Math.round(ms), close_ms: Math.round(ms) });

/** The breaks with one edge of `breaks[index]` moved to a point. Null when the point is on the wrong side of the other edge. */
export function moveEdge(breaks: readonly Span[], index: number, edge: "start" | "end", to: Point, durationMs: number): Span[] | null {
  const b = breaks[index]!;
  const next = edge === "start" ? { start_ms: to.open_ms, end_ms: b.end_ms } : { start_ms: b.start_ms, end_ms: to.close_ms };
  if (next.end_ms <= next.start_ms) return null;
  return tidy(breaks.map((x, k) => (k === index ? next : x)), durationMs);
}

/** The breaks with a new one between two points, chosen in either order. */
export function addBreak(breaks: readonly Span[], a: Point, b: Point, durationMs: number): Span[] {
  const [first, last] = a.open_ms <= b.open_ms ? [a, b] : [b, a];
  return tidy([...breaks, { start_ms: first.open_ms, end_ms: last.close_ms }], durationMs);
}

export const sameSpans = (a: readonly Span[], b: readonly Span[]) => a.length === b.length && a.every((s, i) => s.start_ms === b[i]!.start_ms && s.end_ms === b[i]!.end_ms);

/** A run of tokens read as one paragraph; `from` and `to` index `tokens` (`to` exclusive). */
export type Paragraph = { from: number; to: number; start_ms: number; speaker: string | null };
/** The page top to bottom: stretches of the show, and the breaks between them (`ad` indexes `breaks`). */
export type Block = { ad: number; start_ms: number; end_ms: number; paragraphs: Paragraph[] };

/**
 * Cut the tokens into the show and its breaks, in order. Every break gets a block even when no token starts inside
 * it, so it can always be seen and removed. Paragraphs break at a change of speaker, around a gap, and at a sentence
 * end once long enough.
 */
export function blocksOf(tokens: readonly Token[], breaks: readonly Span[]): Block[] {
  const blocks: Block[] = [];
  let nextBreak = 0;
  const open = (ad: number, start_ms: number, end_ms: number): Block => {
    const block = { ad, start_ms, end_ms, paragraphs: [] };
    blocks.push(block);
    return block;
  };
  let block: Block | null = null;
  let chars = 0;
  tokens.forEach((t, i) => {
    // Breaks that ended before this token with nothing inside them.
    while (nextBreak < breaks.length && breaks[nextBreak]!.end_ms <= t.start_ms) {
      if (block?.ad !== nextBreak) open(nextBreak, breaks[nextBreak]!.start_ms, breaks[nextBreak]!.end_ms);
      nextBreak++;
      block = null;
    }
    const ad = nextBreak < breaks.length && t.start_ms >= breaks[nextBreak]!.start_ms ? nextBreak : -1;
    if (!block || block.ad !== ad) {
      block = ad >= 0 ? open(ad, breaks[ad]!.start_ms, breaks[ad]!.end_ms) : open(-1, t.start_ms, t.end_ms);
      chars = 0;
    }
    if (ad < 0) block.end_ms = t.end_ms;
    const prev = tokens[i - 1];
    const para = block.paragraphs[block.paragraphs.length - 1];
    const sentenceEnded = prev !== undefined && prev.segment !== t.segment;
    if (!para || t.gap || prev?.gap || prev?.speaker !== t.speaker || (sentenceEnded && chars >= PARAGRAPH_CHARS)) {
      block.paragraphs.push({ from: i, to: i + 1, start_ms: t.start_ms, speaker: t.speaker });
      chars = 0;
    } else para.to = i + 1;
    chars += t.text.length + 1;
  });
  for (; nextBreak < breaks.length; nextBreak++) if (block === null || (block as Block).ad !== nextBreak) open(nextBreak, breaks[nextBreak]!.start_ms, breaks[nextBreak]!.end_ms);
  return blocks;
}

/** Index of the token playing at `ms` (the last one starting at or before it), or -1. */
export function tokenAt(tokens: readonly Token[], ms: number): number {
  let lo = 0;
  let hi = tokens.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid]!.start_ms <= ms) {
      best = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}
