/**
 * Weave a publisher's text into the speech-recognition transcript of the same recording: the speech gives every word
 * its time, and wherever the two agree the publisher's own wording replaces what was recognised (names spelled right,
 * the article's punctuation). Speech the text does not have (ads, the host's asides, the sign-off) keeps the
 * recognised words, and text that was never read aloud (a survey, a partner blurb) is left out. Pure and deterministic.
 *
 * Forced alignment alone cannot do this: it must place every word of the text somewhere, so unread passages land on
 * top of whatever audio is there, and an ad has no words at all.
 */
import { alignTokens } from "./align.js";
import { normalizeToken } from "./tokens.js";
import type { RawWord, WordTuple } from "./types.js";

export type WeaveParagraph = { text: string; speaker?: string | null };

export type WeaveOptions = {
  /**
   * Between two agreeing stretches, a difference of at most this many publisher words against at most
   * `reword_max_spoken` spoken ones is the same passage worded differently. Writing is the shorter: "$36.5" is four
   * words aloud, "(D-NY)" five.
   */
  reword_max_words: number;
  reword_max_spoken: number;
  /** A stretch with fewer agreeing words than this, between two large differences, is chance ("the", "and" in an ad). */
  min_stretch_words: number;
  /** ...and so is one where less than this share of the words agree. */
  min_stretch_share: number;
  /** A passage read out of the text's order is looked for when both it and a run of unexplained speech have this many words. */
  min_moved_words: number;
  /** ...and it is taken as found when this share of its three-word sequences is in that speech. */
  min_moved_share: number;
};

export const DEFAULT_WEAVE_OPTIONS: WeaveOptions = { reword_max_words: 4, reword_max_spoken: 8, min_stretch_words: 5, min_stretch_share: 0.6, min_moved_words: 15, min_moved_share: 0.3 };

export type Woven = {
  words: RawWord[];
  /** For each word, the paragraph it came from, or -1 for recognised speech. */
  paragraph: number[];
  /** How many words are the publisher's, how many are recognised speech, and how many publisher words were not heard. */
  stats: { publisher_words: number; speech_words: number; unread_words: number };
};

type RefWord = { text: string; tok: string; para: number };
type HypWord = { at: number; tok: string };

/** Alignment pieces: one agreeing word, or publisher words `[r0, r1)` against spoken words `[h0, h1)` that differ. */
type Piece = { kind: "same"; ref: number; hyp: number } | { kind: "diff"; r0: number; r1: number; h0: number; h1: number };

/** What comes out, in spoken order: a publisher word over spoken words `[h0, h1)`, or spoken words kept as heard. */
type Item = { kind: "publisher"; ref: number; h0: number; h1: number; share: [number, number] } | { kind: "speech"; h0: number; h1: number };

export function weave(paragraphs: readonly WeaveParagraph[], speech: readonly WordTuple[], options: Partial<WeaveOptions> = {}): Woven {
  const opts = { ...DEFAULT_WEAVE_OPTIONS, ...options };

  // Publisher words that carry a letter or digit, each with its paragraph; bare punctuation has nothing to line up with.
  const ref: RefWord[] = [];
  paragraphs.forEach((p, para) => {
    for (const text of p.text.split(/\s+/)) {
      const tok = normalizeToken(text);
      if (tok) ref.push({ text, tok, para });
    }
  });
  // The same for the spoken words, remembering where each sits among all of them.
  const hyp: HypWord[] = [];
  speech.forEach((w, at) => {
    const tok = normalizeToken(w[2]);
    if (tok) hyp.push({ at, tok });
  });

  let items = weaveRange(ref, hyp, 0, ref.length, 0, hyp.length, opts);
  // Each round can free a passage for the next: two neighbours that swapped places are found one after the other.
  for (let round = 0; round < 4; round++) {
    const placed = placeMoved(ref, hyp, items, opts);
    if (!placed) break;
    items = placed;
  }

  const out: Woven = { words: [], paragraph: [], stats: { publisher_words: 0, speech_words: 0, unread_words: ref.length } };
  // `next` is the first spoken word, among all of them, not yet written: a dash or tag between two runs stays with the speech.
  let next = 0;
  const speechUpTo = (to: number) => {
    for (; next < to; next++) {
      if (currencyAloud(speech[next]![2], out)) continue;
      out.words.push({ text: speech[next]![2], start_ms: speech[next]![0], end_ms: speech[next]![1] });
      out.paragraph.push(-1);
      out.stats.speech_words++;
    }
  };
  for (const item of items) {
    const from = hyp[item.h0]!.at;
    const to = hyp[item.h1 - 1]!.at + 1;
    if (item.kind === "speech") { speechUpTo(to); continue; }
    const start = speech[from]![0];
    const span = speech[to - 1]![1] - start;
    const word: RawWord = { text: ref[item.ref]!.text, start_ms: start + Math.round(span * item.share[0]), end_ms: start + Math.round(span * item.share[1]) };
    const speaker = paragraphs[ref[item.ref]!.para]!.speaker;
    if (speaker) word.speaker = speaker;
    out.words.push(word);
    out.paragraph.push(ref[item.ref]!.para);
    out.stats.publisher_words++;
    out.stats.unread_words--;
    if (item.share[1] === 1) next = Math.max(next, to);
  }
  speechUpTo(speech.length);
  return out;
}

/** "$5 million" is read "five million dollars": the spoken unit is already in the publisher's figure just before it. */
function currencyAloud(spoken: string, out: Woven): boolean {
  if (!/^dollars?$/.test(normalizeToken(spoken))) return false;
  for (let k = out.words.length - 1; k >= Math.max(0, out.words.length - 3); k--) {
    if (out.paragraph[k]! < 0) return false;
    if (out.words[k]!.text.includes("$")) return true;
  }
  return false;
}

/** Weave publisher words `[r0, r1)` with spoken words `[h0, h1)`, both in their own order. Every spoken word is in exactly one item. */
function weaveRange(ref: RefWord[], hyp: HypWord[], r0: number, r1: number, h0: number, h1: number, opts: WeaveOptions): Item[] {
  if (h1 <= h0) return [];
  if (r1 <= r0) return [{ kind: "speech", h0, h1 }];
  // The band has to reach the furthest the two drift apart: all the speech the text lacks, or all the text unread.
  const band = Math.max(600, Math.min(4000, Math.abs(h1 - h0 - (r1 - r0)) + 300));
  // Pairing two different words costs as much as skipping both: a passage is matched to itself further on (the text
  // has a blurb where the recording has an ad) sooner than paired word for word with what stands in its place.
  const { pairs } = alignTokens(ref.slice(r0, r1).map((w) => w.tok), hyp.slice(h0, h1).map((w) => w.tok), band, 2);
  const pieces = dropChance(piecesOf(pairs.map(([i, j]) => [i + r0, j + h0]), r0, r1, h0, h1), opts);

  const items: Item[] = [];
  const speechItem = (a: number, b: number) => {
    const last = items[items.length - 1];
    if (last?.kind === "speech" && last.h1 === a) last.h1 = b;
    else items.push({ kind: "speech", h0: a, h1: b });
  };
  for (const piece of pieces) {
    if (piece.kind === "same") { items.push({ kind: "publisher", ref: piece.ref, h0: piece.hyp, h1: piece.hyp + 1, share: [0, 1] }); continue; }
    const k = piece.r1 - piece.r0;
    const l = piece.h1 - piece.h0;
    if (l === 0) continue; // text that was not spoken
    if (k === 0 || !small(piece, opts)) { speechItem(piece.h0, piece.h1); continue; }
    // The same passage in other words: the publisher's, across the time the spoken ones took.
    if (k === l) for (let x = 0; x < k; x++) items.push({ kind: "publisher", ref: piece.r0 + x, h0: piece.h0 + x, h1: piece.h0 + x + 1, share: [0, 1] });
    else {
      const total = ref.slice(piece.r0, piece.r1).reduce((n, w) => n + w.text.length, 0);
      let done = 0;
      for (let r = piece.r0; r < piece.r1; r++) {
        const a = done / total;
        done += ref[r]!.text.length;
        items.push({ kind: "publisher", ref: r, h0: piece.h0, h1: piece.h1, share: [a, r === piece.r1 - 1 ? 1 : done / total] });
      }
    }
  }
  return items;
}

const small = (p: Piece, opts: WeaveOptions) => p.kind === "diff" && p.r1 - p.r0 <= opts.reword_max_words && p.h1 - p.h0 <= opts.reword_max_spoken;

/** The alignment as agreeing words with the differing stretches between them. */
function piecesOf(pairs: [number, number][], r0: number, r1: number, h0: number, h1: number): Piece[] {
  const pieces: Piece[] = [];
  let r = r0;
  let h = h0;
  for (const [i, j] of pairs) {
    if (i > r || j > h) pieces.push({ kind: "diff", r0: r, r1: i, h0: h, h1: j });
    pieces.push({ kind: "same", ref: i, hyp: j });
    r = i + 1;
    h = j + 1;
  }
  if (r1 > r || h1 > h) pieces.push({ kind: "diff", r0: r, r1, h0: h, h1 });
  return pieces;
}

/**
 * Fold a stretch with only a few agreeing words into the large differences around it: an ad and an unread passage
 * share common words by chance, and those must not pin publisher words into the middle of an ad. A stretch is a run
 * of agreeing words and small differences, so what lies either side of it is a large difference or the range's edge.
 */
function dropChance(pieces: Piece[], opts: WeaveOptions): Piece[] {
  const out: Piece[] = [];
  /** Whether the last piece written is a large difference, which the next one joins. */
  let open = false;
  const large = (r0: number, r1: number, h0: number, h1: number) => {
    const last = out[out.length - 1];
    if (open && last?.kind === "diff") out[out.length - 1] = { kind: "diff", r0: last.r0, r1, h0: last.h0, h1 };
    else out.push({ kind: "diff", r0, r1, h0, h1 });
    open = true;
  };
  for (let x = 0; x < pieces.length; ) {
    const piece = pieces[x]!;
    if (piece.kind === "diff" && !small(piece, opts)) { large(piece.r0, piece.r1, piece.h0, piece.h1); x++; continue; }
    let y = x;
    while (y < pieces.length && (pieces[y]!.kind === "same" || small(pieces[y]!, opts))) y++;
    // Beside a large difference the stretch starts and ends on two agreeing words in a row: a rewording right at
    // the edge is as likely the neighbouring passage ("In Townhall" where the text goes on "In The Guardian").
    const same = (z: number) => z >= x && z < y && pieces[z]!.kind === "same";
    let a = x;
    let b = y;
    if (x > 0) while (a < b && !(same(a) && same(a + 1))) a++;
    if (y < pieces.length) while (b > a && !(same(b - 1) && same(b - 2))) b--;
    let agreeing = 0;
    let read = 0;
    let heard = 0;
    for (let z = a; z < b; z++) {
      const p = pieces[z]!;
      if (p.kind === "same") { agreeing++; read++; heard++; }
      else { read += p.r1 - p.r0; heard += p.h1 - p.h0; }
    }
    // Chance agreement is thin: common words with a few differing ones between each. The same passage mostly agrees.
    if (agreeing < opts.min_stretch_words || agreeing < opts.min_stretch_share * Math.max(read, heard)) a = b = y;
    for (let z = x; z < y; z++) {
      const p = pieces[z]!;
      if (z >= a && z < b) { out.push(p); open = false; }
      else if (p.kind === "same") large(p.ref, p.ref + 1, p.hyp, p.hyp + 1);
      else large(p.r0, p.r1, p.h0, p.h1);
    }
    x = y;
  }
  return out;
}

/**
 * A passage read out of the text's order: the first pass leaves it unread in one place and as unexplained speech in
 * another. Each long run of such speech is matched to the unread passage that shares the most three-word sequences
 * with it, and the two are woven on their own. Null when nothing was placed.
 */
function placeMoved(ref: RefWord[], hyp: HypWord[], items: Item[], opts: WeaveOptions): Item[] | null {
  const used = new Uint8Array(ref.length);
  for (const item of items) if (item.kind === "publisher") used[item.ref] = 1;
  const unread: [number, number][] = [];
  for (let r = 0; r < ref.length; r++) {
    if (used[r]) continue;
    let end = r;
    while (end + 1 < ref.length && !used[end + 1]) end++;
    if (end + 1 - r >= opts.min_moved_words) unread.push([r, end + 1]);
    r = end;
  }
  if (unread.length === 0) return null;
  const grams = (toks: string[]) => {
    const set = new Set<string>();
    for (let x = 0; x + 2 < toks.length; x++) set.add(`${toks[x]} ${toks[x + 1]} ${toks[x + 2]}`);
    return set;
  };
  const unreadGrams = unread.map(([a, b]) => grams(ref.slice(a, b).map((w) => w.tok)));
  const taken = new Uint8Array(unread.length);

  const out: Item[] = [];
  let placed = false;
  for (const item of items) {
    if (item.kind !== "speech" || item.h1 - item.h0 < opts.min_moved_words) { out.push(item); continue; }
    const spoken = grams(hyp.slice(item.h0, item.h1).map((w) => w.tok));
    let best = -1;
    let bestShare = 0;
    unreadGrams.forEach((g, u) => {
      if (taken[u] || g.size === 0) return;
      let shared = 0;
      for (const x of g) if (spoken.has(x)) shared++;
      const share = shared / g.size;
      if (share > bestShare) { bestShare = share; best = u; }
    });
    if (best < 0 || bestShare < opts.min_moved_share) { out.push(item); continue; }
    taken[best] = 1;
    const woven = weaveRange(ref, hyp, unread[best]![0], unread[best]![1], item.h0, item.h1, opts);
    if (woven.some((w) => w.kind === "publisher")) placed = true;
    out.push(...woven);
  }
  return placed ? out : null;
}
