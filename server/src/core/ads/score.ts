/**
 * Score detected ad breaks against the owner's labels for one recording. Pure.
 *
 * A detected break is paired with the label it overlaps most, when the overlap covers at least half of the shorter of
 * the two; each side pairs once. A labelled break with a pair is `found`, and `exact` when both of the pair's edges
 * sit within `EDGE_TOLERANCE_MS` of the label's (a skip that lands there loses or keeps under three seconds). A label
 * with no pair is `missed`; a detection with none is `extra`, a skip offered over the show itself.
 */
export type Span = { start_ms: number; end_ms: number };

export const EDGE_TOLERANCE_MS = 3_000;

export type AdScore = {
  /** Labelled breaks. */
  labeled: number;
  found: number;
  exact: number;
  missed: number;
  extra: number;
};

export const EMPTY_SCORE: AdScore = { labeled: 0, found: 0, exact: 0, missed: 0, extra: 0 };

const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.end_ms, b.end_ms) - Math.max(a.start_ms, b.start_ms));
const length = (a: Span) => a.end_ms - a.start_ms;

export function scoreAds(labels: readonly Span[], detected: readonly Span[], toleranceMs: number = EDGE_TOLERANCE_MS): AdScore {
  const pairs: { l: number; d: number; shared: number }[] = [];
  labels.forEach((label, l) =>
    detected.forEach((found, d) => {
      const shared = overlap(label, found);
      if (shared > 0 && shared * 2 >= Math.min(length(label), length(found))) pairs.push({ l, d, shared });
    }),
  );
  // Largest overlaps first, so a detection that spans two labels goes to the one it covers most.
  pairs.sort((a, b) => b.shared - a.shared || a.l - b.l || a.d - b.d);
  const usedLabels = new Set<number>();
  const usedDetected = new Set<number>();
  let exact = 0;
  for (const p of pairs) {
    if (usedLabels.has(p.l) || usedDetected.has(p.d)) continue;
    usedLabels.add(p.l);
    usedDetected.add(p.d);
    const label = labels[p.l]!;
    const found = detected[p.d]!;
    if (Math.abs(found.start_ms - label.start_ms) <= toleranceMs && Math.abs(found.end_ms - label.end_ms) <= toleranceMs) exact++;
  }
  return { labeled: labels.length, found: usedLabels.size, exact, missed: labels.length - usedLabels.size, extra: detected.length - usedDetected.size };
}

export function addScores(a: AdScore, b: AdScore): AdScore {
  return { labeled: a.labeled + b.labeled, found: a.found + b.found, exact: a.exact + b.exact, missed: a.missed + b.missed, extra: a.extra + b.extra };
}

/**
 * Put a set of spans in order on a recording: whole milliseconds inside `[0, duration_ms]`, oldest first, with
 * touching or overlapping ones joined and empty ones dropped.
 */
export function tidySpans(spans: readonly Span[], durationMs: number): Span[] {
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
