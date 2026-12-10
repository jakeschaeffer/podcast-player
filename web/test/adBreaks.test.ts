import { describe, expect, it } from "vitest";
import { AD_SKIP_LEAD_IN_MS, AD_SKIP_TAIL_MS, adBreakAt, adSkipTarget, type AdBreak } from "../src/lib/adBreaks";

const ad = (start_ms: number, end_ms: number): AdBreak => ({ start_ms, end_ms, confidence: "high", sources: ["publisher_gap"], cue: null });

describe("adBreakAt", () => {
  const breaks = [ad(0, 30_000), ad(600_000, 660_000)];

  it("lands a skip a few seconds before the break's end, never before its start", () => {
    expect(adSkipTarget(breaks[1]!)).toBe(660_000 - AD_SKIP_LEAD_IN_MS);
    expect(adSkipTarget(ad(10_000, 11_000))).toBe(10_000);
  });

  it("offers a skip from a break's first moment until just before the point a skip lands", () => {
    const lands = 30_000 - AD_SKIP_LEAD_IN_MS;
    expect(adBreakAt(breaks, 0)).toBe(breaks[0]);
    expect(adBreakAt(breaks, lands - AD_SKIP_TAIL_MS - 1)).toBe(breaks[0]);
    expect(adBreakAt(breaks, lands - AD_SKIP_TAIL_MS)).toBeNull();
    // Where a skip lands, nothing is offered again.
    expect(adBreakAt(breaks, lands)).toBeNull();
    expect(adBreakAt(breaks, adSkipTarget(breaks[1]!))).toBeNull();
    expect(adBreakAt(breaks, 599_999)).toBeNull();
    expect(adBreakAt(breaks, 630_000)).toBe(breaks[1]);
    expect(adBreakAt(breaks, 660_000)).toBeNull();
  });

  it("offers nothing without breaks", () => {
    expect(adBreakAt(undefined, 10_000)).toBeNull();
    expect(adBreakAt([], 10_000)).toBeNull();
  });
});
