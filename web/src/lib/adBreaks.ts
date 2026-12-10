import type { EpisodeDetail } from "../api/types";

export type AdBreak = EpisodeDetail["ad_breaks"][number];

/** No skip is offered in the last moments before the point a skip lands: by the time the button could be pressed, playback is there. */
export const AD_SKIP_TAIL_MS = 1_500;

/**
 * A skip lands this long before the break's end, which sits just before the first word after it: the listener hears
 * the last moments of the ad and then the show's first word, and so knows nothing of the show was skipped.
 */
export const AD_SKIP_LEAD_IN_MS = 3_000;

/** Where skipping a break lands: `AD_SKIP_LEAD_IN_MS` before its end, never before its start. */
export function adSkipTarget(b: { start_ms: number; end_ms: number }): number {
  return Math.max(b.start_ms, b.end_ms - AD_SKIP_LEAD_IN_MS);
}

/**
 * The suspected ad break playing at `positionMs`, if any: the one "Skip ad" would leave. Breaks are never skipped
 * automatically; this only decides when the button shows. Past the point a skip lands (less the tail) there is
 * nothing left to skip, so a skip never shows the button again.
 */
export function adBreakAt(breaks: readonly AdBreak[] | null | undefined, positionMs: number): AdBreak | null {
  for (const b of breaks ?? []) if (positionMs >= b.start_ms && positionMs < adSkipTarget(b) - AD_SKIP_TAIL_MS) return b;
  return null;
}
