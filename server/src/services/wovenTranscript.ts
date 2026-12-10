/**
 * The transcript an Update or Article is read from once both of its sources exist: the publisher's text woven into
 * the speech recognition (core/transcript/weave.ts). The aligned text alone has no words where an ad plays and puts
 * passages nobody read aloud on top of other audio; the speech alone misspells names. Weaving calls no provider.
 */
import type { AppContext } from "../app/context.js";
import { normalize } from "../core/transcript/normalize.js";
import { normalizeToken, tokenize } from "../core/transcript/tokens.js";
import { weave, type Woven } from "../core/transcript/weave.js";
import { QUOTE_LABEL } from "../core/speakers/identify.js";
import type { AudioAssetRow, TranscriptRow } from "../db/rows.js";
import { PRIORITY, type Job } from "../jobs/queue.js";
import { getAssetRow } from "./episodes.js";
import { applyTextPolicyForAsset } from "./textPolicy.js";
import { loadTranscript, queueWeave, storeTranscript } from "./transcripts.js";

/** Text of which less than this share was heard is the wrong text for the recording, or a summary of it: not woven. */
const MIN_HEARD_SHARE = 0.4;

type TextRow = { id: string; source: "rss" | "email"; kind: string | null; paragraphs: string; sections: string };
export type WovenSection = { title: string; first_paragraph: number; start_word: number | null; start_ms: number | null };

/** What weaving would read for an asset: its newest speech transcript and the text shown in its place, if it has both. */
function sourcesFor(ctx: AppContext, asset: Pick<AudioAssetRow, "id" | "episode_id">): { speech: TranscriptRow; text: TextRow } | null {
  const speech = ctx.db.prepare("SELECT * FROM transcript WHERE audio_asset_id = ? AND source = 'asr' ORDER BY created_at DESC LIMIT 1").get(asset.id) as TranscriptRow | undefined;
  if (!speech) return null;
  // The text that was aligned to this recording; before any alignment, the episode's newest.
  const text = (ctx.db
    .prepare(
      `SELECT x.id, x.source, x.kind, x.paragraphs, x.sections FROM transcript t JOIN episode_text x ON x.id = t.text_id
       WHERE t.audio_asset_id = ? AND t.source != 'asr' AND t.speech_id IS NULL ORDER BY t.created_at DESC LIMIT 1`,
    )
    .get(asset.id) ??
    ctx.db.prepare("SELECT id, source, kind, paragraphs, sections FROM episode_text WHERE episode_id = ? ORDER BY created_at DESC LIMIT 1").get(asset.episode_id)) as TextRow | undefined;
  if (!text || !ctx.config.textPreferredKinds.has(text.kind ?? "other")) return null;
  return { speech, text };
}

const wovenRow = (ctx: AppContext, assetId: string, speechId: string, textId: string) =>
  ctx.db.prepare("SELECT id FROM transcript WHERE audio_asset_id = ? AND speech_id = ? AND text_id = ?").pluck().get(assetId, speechId, textId) as string | undefined;

/**
 * Queue weaving for a recording that has both sources and no woven transcript yet: one made before weaving existed,
 * met when its episode is opened. Recordings made since are woven as their transcripts land.
 */
export function queueWeaveIfDue(ctx: AppContext, asset: AudioAssetRow): void {
  const sources = sourcesFor(ctx, asset);
  if (!sources || wovenRow(ctx, asset.id, sources.speech.id, sources.text.id)) return;
  // A text that was tried and did not fit the recording stays unwoven; the job's key says it was tried.
  if (ctx.db.prepare("SELECT 1 FROM job WHERE key = ?").get(`weave_transcript:${asset.id}`)) return;
  queueWeave(ctx, asset.id, PRIORITY.play);
}

/** Job body: weave an asset's publisher text into its speech transcript, store the result, and make it current. */
export async function weaveTranscriptJob(ctx: AppContext, job: Job<{ asset_id: string }>): Promise<void> {
  const asset = getAssetRow(ctx, job.payload.asset_id);
  const sources = sourcesFor(ctx, asset);
  if (!sources || wovenRow(ctx, asset.id, sources.speech.id, sources.text.id)) return;
  const { speech, text } = sources;
  const started = ctx.now();
  const paragraphs = (JSON.parse(text.paragraphs) as { text: string; speaker?: string | null; quote?: boolean }[]).map((p) => ({ text: p.text, speaker: p.speaker ?? (p.quote ? QUOTE_LABEL : null) }));
  const spoken = loadTranscript(ctx, speech.id);
  const woven = weave(paragraphs, spoken.segments.flatMap((s) => s.words));
  const { publisher_words, speech_words, unread_words } = woven.stats;
  const heard = publisher_words / Math.max(1, publisher_words + unread_words);
  if (heard < MIN_HEARD_SHARE) {
    ctx.log("transcript not woven", { asset_id: asset.id, text_id: text.id, reason: "the text is not what the recording says", heard: Number(heard.toFixed(2)) });
    return;
  }
  const normalized = normalize(
    { provider: speech.provider, model: `woven+${speech.model}`, language: speech.language, words: woven.words, events: spoken.events.map(([start_ms, end_ms, label]) => ({ start_ms, end_ms, label })) },
    { duration_ms: asset.duration_ms, relabel_speakers: false },
  );
  // Sections point at words by index, which holds only if normalizing kept every word in its place.
  const sections = normalized.word_count === woven.words.length ? sectionsIn(woven, JSON.parse(text.sections) as { title: string; first_paragraph: number }[]) : [];
  const row = storeTranscript(ctx, asset.id, normalized, { cost_cents: 0, source: text.source, text_id: text.id, speech_id: speech.id, sections, make_current: false, priority: job.priority });
  const current = applyTextPolicyForAsset(ctx, asset.id);
  if (current) {
    // What a new current transcript gets, short of a second summary: the first one's chapters are times, and still hold.
    const waiting = ctx.db.prepare("SELECT r.id FROM snip_revision r JOIN snip s ON s.id = r.snip_id WHERE s.audio_asset_id = ? AND s.current_revision_id = r.id AND r.status = 'waiting'").pluck().all(asset.id) as string[];
    for (const revisionId of waiting) if (!ctx.queue.wake(`select_snip:${revisionId}`)) ctx.queue.enqueue("select_snip", `select_snip:${revisionId}`, { revision_id: revisionId }, { priority: PRIORITY.snip });
    if (!asset.summary_id) ctx.queue.enqueue("summarize_episode", `summarize_episode:${asset.id}`, { asset_id: asset.id }, { priority: job.priority });
  }
  ctx.log("transcript woven", { asset_id: asset.id, transcript_id: row.id, text_id: text.id, speech_id: speech.id, publisher_words, speech_words, unread_words, current, elapsed_ms: ctx.now() - started });
}

/**
 * Where each of the text's sections starts in the woven words: the first word of the section that was heard. A
 * section nobody read has no start. When the heading itself was read out just before, the section starts on it.
 */
export function sectionsIn(woven: Woven, sections: readonly { title: string; first_paragraph: number }[]): WovenSection[] {
  return sections.map((s, i) => {
    const until = sections[i + 1]?.first_paragraph ?? Infinity;
    let at = woven.paragraph.findIndex((p) => p >= s.first_paragraph && p < until);
    if (at < 0) return { title: s.title, first_paragraph: s.first_paragraph, start_word: null, start_ms: null };
    const title = tokenize(s.title);
    const before: number[] = [];
    for (let k = at - 1; k >= 0 && before.length < title.length && woven.paragraph[k] === -1; k--) if (normalizeToken(woven.words[k]!.text)) before.unshift(k);
    if (title.length > 0 && before.length === title.length && before.every((k, x) => normalizeToken(woven.words[k]!.text) === title[x])) at = before[0]!;
    return { title: s.title, first_paragraph: s.first_paragraph, start_word: at, start_ms: woven.words[at]!.start_ms };
  });
}
