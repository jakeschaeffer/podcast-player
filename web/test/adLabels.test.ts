import { describe, expect, it } from "vitest";
import type { Transcript } from "../src/api/types";
import { addBreak, blocksOf, breakAt, endAfter, moveEdge, pointAtMs, pointAtToken, startAt, tidy, tokenAt, tokensOf } from "../src/lib/adLabels";

/** Sentences of four words, a word every 500 ms (400 ms long), starting at `at`. */
function transcript(parts: { at: number; sentences: number; spk?: string }[]): Transcript {
  const segments: Transcript["segments"] = [];
  let w0 = 0;
  for (const p of parts) {
    for (let s = 0; s < p.sentences; s++) {
      const base = p.at + s * 2_000;
      const words = [0, 1, 2, 3].map((k): [number, number, string] => [base + k * 500, base + k * 500 + 400, `w${w0 + k}`]);
      segments.push({ s: base, e: base + 1_900, spk: p.spk ?? "S1", w0, words });
      w0 += 4;
    }
  }
  return { language: "en", word_count: w0, segments, events: [] };
}

const DURATION = 120_000;
// Show from 1 s, a 20 s silence, then more show from 30 s, ending at 40 s; the recording runs on to 120 s.
const t = transcript([{ at: 1_000, sentences: 5 }, { at: 30_000, sentences: 5 }]);
const tokens = tokensOf(t, DURATION);
const at = (i: number) => pointAtToken(tokens, i, DURATION);

describe("ad label rules", () => {
  it("turns long silences into gaps, the end of the recording included", () => {
    expect(tokens.filter((x) => x.gap).map((x) => [x.start_ms, x.end_ms])).toEqual([[10_900, 30_000], [39_900, DURATION]]);
    expect(tokens).toHaveLength(42);
    expect(tokenAt(tokens, 0)).toBe(-1);
    expect(tokenAt(tokens, 1_600)).toBe(1);
    expect(tokens[tokenAt(tokens, 20_000)]!.gap).toBe(true);
  });

  it("opens a break on the tapped word, or at zero for the first", () => {
    expect(startAt(tokens, 0)).toBe(0);
    expect(startAt(tokens, 4)).toBe(3_000);
  });

  it("closes a break just before the next word, right after the word before a gap, and at the end after the last", () => {
    expect(endAfter(tokens, 3, DURATION)).toBe(2_900); // next word starts at 3000
    expect(endAfter(tokens, 19, DURATION)).toBe(11_200); // last word before the silence
    expect(endAfter(tokens, 20, DURATION)).toBe(29_900); // the silence itself, up to the next word
    expect(endAfter(tokens, 41, DURATION)).toBe(DURATION);
  });

  it("adds a break from two taps in either order and joins what overlaps", () => {
    const one = addBreak([], at(7), at(4), DURATION);
    expect(one).toEqual([{ start_ms: 3_000, end_ms: 4_900 }]);
    expect(addBreak(one, at(6), at(20), DURATION)).toEqual([{ start_ms: 3_000, end_ms: 29_900 }]);
    // Where the audio was stopped is a point too, on either side of a tapped word.
    expect(addBreak([], pointAtMs(15_250.4), at(4), DURATION)).toEqual([{ start_ms: 3_000, end_ms: 15_250 }]);
    expect(addBreak([], pointAtMs(50_000), pointAtMs(60_000), DURATION)).toEqual([{ start_ms: 50_000, end_ms: 60_000 }]);
    expect(breakAt(one, 3_000)).toBe(0);
    expect(breakAt(one, 4_900)).toBe(-1);
  });

  it("moves one edge, and refuses a tap past the other edge", () => {
    const breaks = [{ start_ms: 3_000, end_ms: 4_900 }];
    expect(moveEdge(breaks, 0, "start", at(0), DURATION)).toEqual([{ start_ms: 0, end_ms: 4_900 }]);
    expect(moveEdge(breaks, 0, "end", at(11), DURATION)).toEqual([{ start_ms: 3_000, end_ms: 6_900 }]);
    expect(moveEdge(breaks, 0, "start", at(12), DURATION)).toBeNull();
    expect(moveEdge(breaks, 0, "end", at(2), DURATION)).toBeNull();
    expect(moveEdge(breaks, 0, "end", pointAtMs(20_000), DURATION)).toEqual([{ start_ms: 3_000, end_ms: 20_000 }]);
  });

  it("tidies spans", () => {
    expect(tidy([{ start_ms: 50, end_ms: 70 }, { start_ms: -5, end_ms: 10.4 }, { start_ms: 60, end_ms: 999 }, { start_ms: 20, end_ms: 20 }], 100)).toEqual([{ start_ms: 0, end_ms: 10 }, { start_ms: 50, end_ms: 100 }]);
  });

  it("cuts the page into the show and its breaks, keeping a break no word starts in", () => {
    const breaks = [{ start_ms: 0, end_ms: 2_900 }, { start_ms: 10_900, end_ms: 29_900 }, { start_ms: 100_000, end_ms: 100_050 }];
    const blocks = blocksOf(tokens, breaks);
    expect(blocks.map((b) => b.ad)).toEqual([0, -1, 1, -1, 2]);
    expect(blocks[0]!.paragraphs).toEqual([{ from: 0, to: 4, start_ms: 1_000, speaker: "S1" }]);
    expect(blocks[1]!.paragraphs[0]).toMatchObject({ from: 4, to: 20 });
    // The silence is the whole second break, a paragraph of its own.
    expect(blocks[2]!.paragraphs).toEqual([{ from: 20, to: 21, start_ms: 10_900, speaker: null }]);
    // The last gap starts before the third break, so that break has no token of its own and still gets a block.
    expect(blocks[4]).toMatchObject({ ad: 2, start_ms: 100_000, paragraphs: [] });
    expect(blocksOf(tokens, []).map((b) => b.ad)).toEqual([-1]);
  });

  it("shows a word stretched across a silence as the word and then a gap", () => {
    // Aligned text: the word before an ad "lasts" until the show comes back.
    const stretched: Transcript = { language: "en", word_count: 3, events: [], segments: [{ s: 0, e: 60_500, spk: null, w0: 0, words: [[0, 400, "Welcome"], [500, 60_000, "back."], [60_000, 60_400, "Today"]] }] };
    expect(tokensOf(stretched, 61_000).map((x) => [x.start_ms, x.end_ms, x.gap])).toEqual([[0, 400, false], [500, 1_500, false], [1_500, 60_000, true], [60_000, 60_400, false]]);
  });

  it("starts a paragraph when the speaker changes", () => {
    const two = tokensOf(transcript([{ at: 0, sentences: 2, spk: "S1" }, { at: 4_000, sentences: 2, spk: "S2" }]), 8_000);
    expect(blocksOf(two, [])[0]!.paragraphs.map((p) => [p.from, p.to, p.speaker])).toEqual([[0, 8, "S1"], [8, 16, "S2"]]);
  });
});
