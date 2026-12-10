import { describe, expect, it } from "vitest";
import type { WordTuple } from "./types.js";
import { weave } from "./weave.js";

/** Words 400 ms apart from `at`, as speech recognition hears them. */
const speak = (text: string, at = 0): WordTuple[] => text.split(/\s+/).map((w, i) => [at + i * 400, at + i * 400 + 300, w]);
const after = (words: WordTuple[]) => words[words.length - 1]![1] + 500;
const said = (parts: string[]) => {
  const out: WordTuple[] = [];
  for (const p of parts) out.push(...speak(p, out.length ? after(out) : 0));
  return out;
};
/** The woven words as runs: `T:` the publisher's, `S:` recognised speech. */
const runs = (w: ReturnType<typeof weave>) => {
  const out: string[] = [];
  w.words.forEach((x, i) => {
    const tag = w.paragraph[i]! < 0 ? "S" : "T";
    if (out.length && out[out.length - 1]!.startsWith(`${tag}:`)) out[out.length - 1] += ` ${x.text}`;
    else out.push(`${tag}: ${x.text}`);
  });
  return out;
};

const OPENING = "The Senate passed a sweeping permitting bill on Tuesday after months of negotiation between the two parties.";
const BODY = "Supporters say the measure will speed up construction of power lines and pipelines across the country.";
const AD = "This episode is brought to you by Acme. Acme makes the anvils that the best coyotes trust and you can try the new model free for thirty days at acme dot com slash anvil.";
const SURVEY = "Yesterday's survey: 1,910 readers responded to our question about tariffs with 80% saying they oppose the duties entirely.";

describe("weave", () => {
  it("keeps the publisher's wording on the speech's timings, and the speech where the text has none", () => {
    const speech = said(["Welcome back to the show everybody.", "the senate passed a sweeping permitting bill on tuesday after months of negotiation between the two parties", AD, "supporters say the measure will speed up construction of power lines and pipelines across the country"]);
    const w = weave([{ text: OPENING }, { text: BODY }], speech);
    expect(runs(w)).toEqual([`S: Welcome back to the show everybody.`, `T: ${OPENING}`, `S: ${AD}`, `T: ${BODY}`]);
    // Every word keeps the time it was spoken at.
    expect(w.words.map((x) => x.start_ms)).toEqual(speech.map((x) => x[0]));
    expect(w.stats).toEqual({ publisher_words: 33, speech_words: 6 + AD.split(" ").length, unread_words: 0 });
  });

  it("leaves out text nobody read, and does not pin its common words into an ad", () => {
    // The survey is in the text where the ad is in the audio; both have "the", "to", "you", "at".
    const speech = said(["the senate passed a sweeping permitting bill on tuesday after months of negotiation between the two parties", AD, "supporters say the measure will speed up construction of power lines and pipelines across the country"]);
    const w = weave([{ text: OPENING }, { text: SURVEY }, { text: BODY }], speech);
    expect(runs(w)).toEqual([`T: ${OPENING}`, `S: ${AD}`, `T: ${BODY}`]);
    expect(w.stats.unread_words).toBe(SURVEY.split(" ").length);
    expect(w.paragraph.filter((p) => p === 1)).toEqual([]);
  });

  it("takes the publisher's words for a passage the speech renders differently", () => {
    const speech = said(["the army detonated nearly ten thousand pounds of lead azide near the plant in iowa on wednesday morning"]);
    const w = weave([{ text: "The Army detonated nearly 10,000 pounds of lead azide near the plant in Iowa on Wednesday morning." }], speech);
    expect(w.words.map((x) => x.text).join(" ")).toBe("The Army detonated nearly 10,000 pounds of lead azide near the plant in Iowa on Wednesday morning.");
    // "10,000" spans the time "ten thousand" took.
    const number = w.words[4]!;
    expect([number.start_ms, number.end_ms]).toEqual([speech[4]![0], speech[5]![1]]);
    expect(w.stats.speech_words).toBe(0);
  });

  it("does not say the currency twice", () => {
    const speech = said(["solo founders who earned over one million dollars in the year doubled and those over five million dollars tripled which cost me ten dollars"]);
    const w = weave([{ text: "Solo founders who earned over $1 million in the year doubled and those over $5 million tripled." }], speech);
    expect(w.words.map((x) => x.text).join(" ")).toBe("Solo founders who earned over $1 million in the year doubled and those over $5 million tripled. which cost me ten dollars");
  });

  it("keeps a word the host adds and drops one the host skips", () => {
    const speech = said(["supporters say quote the measure will speed up construction of power lines and pipelines the country"]);
    const w = weave([{ text: BODY }], speech);
    expect(runs(w)).toEqual(["T: Supporters say", "S: quote", "T: the measure will speed up construction of power lines and pipelines the country."]);
  });

  it("finds a passage that is read out of the text's order", () => {
    const left = "In The Guardian, a columnist argued that a totally safe alternative was available and that the Army chose to ignore it for months on end.";
    const right = "In Townhall, a writer said the early results prove that the concerns were an overreaction driven by years of distrust in federal agencies.";
    const speech = said([OPENING, right, left, BODY].map((p) => p.toLowerCase().replace(/[.,]/g, "")));
    const w = weave([{ text: OPENING }, { text: left }, { text: right }, { text: BODY }], speech);
    expect(runs(w)).toEqual([`T: ${OPENING} ${right} ${left} ${BODY}`]);
    expect(w.paragraph.filter((p, i) => i === 0 || p !== w.paragraph[i - 1])).toEqual([0, 2, 1, 3]);
  });

  it("gives words their paragraph's speaker and leaves recognised speech without one", () => {
    const speech = said(["hello there", OPENING.toLowerCase()]);
    const w = weave([{ text: OPENING, speaker: "Quote" }], speech);
    expect(w.words.slice(0, 2).map((x) => x.speaker)).toEqual([undefined, undefined]);
    expect(new Set(w.words.slice(2).map((x) => x.speaker))).toEqual(new Set(["Quote"]));
  });

  it("is all speech when there is no text, and never loses or reorders a spoken moment", () => {
    const speech = said([AD, "— and now", BODY]);
    expect(runs(weave([], speech))).toEqual([`S: ${AD} — and now ${BODY}`]);
    const w = weave([{ text: BODY }], speech);
    expect(runs(w)).toEqual([`S: ${AD} — and now`, `T: ${BODY}`]);
    for (let i = 1; i < w.words.length; i++) expect(w.words[i]!.start_ms).toBeGreaterThanOrEqual(w.words[i - 1]!.end_ms);
  });
});
