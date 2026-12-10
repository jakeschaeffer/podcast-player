import { beforeAll, describe, expect, it } from "vitest";
import type { ForcedAligner, ForcedAlignmentResult } from "../src/adapters/forcedAlignment.js";
import type { Transcriber } from "../src/adapters/transcriber.js";
import type { AppContext } from "../src/app/context.js";
import { normalize } from "../src/core/transcript/normalize.js";
import type { RawTranscript, RawWord } from "../src/core/transcript/types.js";
import { drain } from "../src/jobs/worker.js";
import { newId } from "../src/lib/ids.js";
import { getEpisode } from "../src/services/episodes.js";
import { reportPlayback } from "../src/services/playback.js";
import { loadTranscript, minutesTranscribedThisMonth, storeTranscript } from "../src/services/transcripts.js";
import { DURATION_MS, makeTone, recordingFixture } from "./helpers/fixture.js";

/** Words 300 ms apart from `at`. */
const speak = (text: string, at: number): RawWord[] => text.split(/\s+/).map((w, i) => ({ text: w, start_ms: at + i * 300, end_ms: at + i * 300 + 250 }));
const lower = (s: string) => s.toLowerCase().replace(/[.,“”]/g, "");

const INTRO = "Good morning. Today we look at the permitting bill and what it means for the power grid over the next decade.";
const SURVEY = "Yesterday's survey: 1,910 readers responded to our question about tariffs with 80% saying they oppose the duties entirely.";
const TOPIC = "The Senate passed a sweeping permitting bill on Tuesday after months of negotiation between the two parties in both chambers.";
const TAKE = "I think the bill is a fair trade, and that both sides gave up something they had wanted for many years.";
const AD = "This episode is brought to you by Acme. Acme makes the anvils that the best coyotes trust and you can try the new model free for thirty days at acme dot com slash anvil. That is acme dot com slash anvil for thirty days free.";

const paragraphs = [INTRO, SURVEY, TOPIC, TAKE].map((text) => ({ text, speaker: null, quote: false }));
const sections = [{ title: "Reader survey.", first_paragraph: 1 }, { title: "Today's topic.", first_paragraph: 2 }, { title: "My take.", first_paragraph: 3 }];
const ARTICLE = paragraphs.map((p) => p.text).join("\n\n");

/** The recording: the intro, the topic under its heading, an ad, then the take. The survey is never read. */
const AD_AT = 25_000;
const spoken = (): RawWord[] => [...speak(lower(INTRO), 1000), ...speak("today's topic", 9000), ...speak(lower(TOPIC), 10_000), ...speak(AD, AD_AT), ...speak("all right here is", 44_000), ...speak(lower(TAKE), 46_000)];

class FakeTranscriber implements Transcriber {
  readonly name = "fake";
  calls = 0;
  async transcribe(): Promise<RawTranscript> {
    this.calls++;
    return { provider: "fake", model: "fake-1", language: "en", words: spoken(), events: [], duration_ms: DURATION_MS, cost_cents: 1 };
  }
}
/** Spreads the text evenly over the recording, which is what puts unread passages on top of other audio. */
class FakeAligner implements ForcedAligner {
  readonly name = "fake";
  async align(input: { duration_ms: number; text: string }): Promise<ForcedAlignmentResult> {
    const tokens = input.text.split(/\s+/).filter(Boolean);
    const step = Math.floor((input.duration_ms - 2000) / tokens.length);
    return { words: tokens.map((t, i) => ({ text: t, start_ms: 1000 + i * step, end_ms: 1000 + i * step + 200, loss: 0.2 })), loss: 0.2, cost_cents: 1, elapsed_ms: 5 };
  }
}

const addText = (ctx: AppContext, episodeId: string, kind = "article"): string => {
  const id = newId();
  ctx.db
    .prepare("INSERT INTO episode_text (id, episode_id, source, source_ref, title, kind, text, paragraphs, sections, word_count, created_at) VALUES (?, ?, 'rss', ?, 'Pricing', ?, ?, ?, ?, ?, 0)")
    .run(id, episodeId, id, kind, ARTICLE, JSON.stringify(paragraphs), JSON.stringify(sections), ARTICLE.split(/\s+/).length);
  return id;
};
const current = (ctx: AppContext, assetId: string) =>
  ctx.db.prepare("SELECT t.id, t.source, t.model, t.speech_id, t.text_id FROM audio_asset a JOIN transcript t ON t.id = a.transcript_id WHERE a.id = ?").get(assetId) as { id: string; source: string; model: string; speech_id: string | null; text_id: string | null };
const textOf = (ctx: AppContext, id: string) => loadTranscript(ctx, id).segments.map((s) => s.text).join(" ");

let mp3: string;
beforeAll(async () => {
  mp3 = await makeTone();
});

describe("woven transcript", () => {
  it("is made when aligned text gets its speech, and becomes the one that is read", async () => {
    const transcriber = new FakeTranscriber();
    const { ctx, assetId, episodeId } = recordingFixture(mp3, { transcriber, aligner: new FakeAligner() });
    const textId = addText(ctx, episodeId);
    ctx.queue.enqueue("align_text", `align_text:${textId}`, { text_id: textId });
    await drain(ctx, { kinds: ["align_text"] });
    // The text alone: aligned, current, and a transcription queued that nothing else had asked for.
    expect(current(ctx, assetId)).toMatchObject({ source: "rss", speech_id: null });
    expect(ctx.queue.byKey(`transcribe:${assetId}`)?.status).toBe("queued");

    await drain(ctx, { kinds: ["transcribe", "weave_transcript", "detect_ads"] });
    expect(transcriber.calls).toBe(1);
    const woven = current(ctx, assetId);
    expect(woven).toMatchObject({ source: "rss", model: "woven+fake-1", text_id: textId });
    expect(woven.speech_id).not.toBeNull();

    // The publisher's wording where it was read, the ad as it was heard, and no survey.
    const read = textOf(ctx, woven.id);
    expect(read).toContain(TOPIC);
    expect(read).toContain(AD);
    expect(read).toContain(`all right here is ${TAKE}`);
    expect(read).not.toContain("survey");
    const words = loadTranscript(ctx, woven.id).segments.flatMap((s) => s.words);
    expect(words.find((w) => w[2] === "This")![0]).toBe(AD_AT);

    // Chapters are the text's sections where they fall in these words; the unread one has none. A heading that was
    // read out starts its section.
    const detail = getEpisode(ctx, episodeId, "none");
    expect(detail.transcript_id).toBe(woven.id);
    expect(detail.text).toMatchObject({ id: textId, aligned_transcript_id: woven.id });
    expect(detail.chapters).toMatchObject({ source: "publisher", transcript_id: woven.id });
    expect(detail.chapters!.items.map((c) => [c.title, c.start_ms])).toEqual([["Today's topic.", 0], ["My take.", 46_000]]);
    expect(detail.text!.sections).toEqual([
      { title: "Reader survey.", start_ms: null, start_word: null },
      { title: "Today's topic.", start_ms: 9000, start_word: words.findIndex((w) => w[2] === "today's" && w[0] === 9000) },
      { title: "My take.", start_ms: 46_000, start_word: words.findIndex((w) => w[0] === 46_000) },
    ]);

    // Ad detection still reads the aligned text against the speech, not the woven transcript that holds the ad.
    expect(detail.ad_breaks.map((b) => [b.start_ms, b.sources])).toEqual([[AD_AT, ["publisher_gap", "sponsor_phrase"]]]);
    // Weaving is not audio sent to a provider: the month's minutes count the alignment and the transcription only.
    expect(minutesTranscribedThisMonth(ctx)).toBeCloseTo((2 * DURATION_MS) / 60_000);

    // Nothing is made twice.
    ctx.queue.enqueue("weave_transcript", `weave_transcript:${assetId}`, { asset_id: assetId }, { rerun: true });
    await drain(ctx, { kinds: ["weave_transcript", "align_text", "transcribe"] });
    expect(ctx.db.prepare("SELECT COUNT(*) FROM transcript WHERE audio_asset_id = ?").pluck().get(assetId)).toBe(3);
  });

  it("reaches a recording that had both before weaving existed when its episode is opened", async () => {
    const { ctx, assetId, episodeId } = recordingFixture(mp3);
    const textId = addText(ctx, episodeId);
    storeTranscript(ctx, assetId, normalize({ provider: "fake", model: "fake-1", language: "en", words: spoken(), events: [] }), {});
    storeTranscript(ctx, assetId, normalize({ provider: "fake", model: "forced_alignment", language: null, words: speak(ARTICLE, 1000), events: [] }), { source: "rss", text_id: textId });
    ctx.db.prepare("DELETE FROM job").run();
    getEpisode(ctx, episodeId, "none");
    await drain(ctx, { kinds: ["weave_transcript"] });
    expect(current(ctx, assetId).model).toBe("woven+fake-1");
    expect(getEpisode(ctx, episodeId, "none").transcript_id).toBe(current(ctx, assetId).id);
  });

  it("asks for the speech when a recording that shows only its text is played, once", async () => {
    const transcriber = new FakeTranscriber();
    const { ctx, assetId, episodeId } = recordingFixture(mp3, { transcriber });
    const textId = addText(ctx, episodeId);
    storeTranscript(ctx, assetId, normalize({ provider: "fake", model: "forced_alignment", language: null, words: speak(ARTICLE, 1000), events: [] }), { source: "rss", text_id: textId });
    const device = ctx.db.prepare("INSERT INTO device (id, name, platform, token_hash, created_at) VALUES (?, 'test', 'web', ?, 0) RETURNING id").pluck().get(newId(), newId()) as string;
    reportPlayback(ctx, device, assetId, { position_ms: 1000, speed: 1, playing: false, finished: false, seq: 1 });
    expect(ctx.queue.byKey(`transcribe:${assetId}`)).toBeNull();
    reportPlayback(ctx, device, assetId, { position_ms: 2000, speed: 1, playing: true, finished: false, seq: 2 });
    expect(ctx.queue.byKey(`transcribe:${assetId}`)).toMatchObject({ status: "queued" });
    await drain(ctx, { kinds: ["transcribe", "weave_transcript"] });
    expect(current(ctx, assetId).model).toBe("woven+fake-1");
    reportPlayback(ctx, device, assetId, { position_ms: 3000, speed: 1, playing: true, finished: false, seq: 3 });
    await drain(ctx, { kinds: ["transcribe"] });
    expect(transcriber.calls).toBe(1);
  });

  it("leaves an interview on its speech, and a text that is not the recording's unwoven", async () => {
    const interview = recordingFixture(mp3);
    addText(interview.ctx, interview.episodeId, "interview");
    storeTranscript(interview.ctx, interview.assetId, normalize({ provider: "fake", model: "fake-1", language: "en", words: spoken(), events: [] }), {});
    getEpisode(interview.ctx, interview.episodeId, "none");
    await drain(interview.ctx, { kinds: ["weave_transcript"] });
    expect(current(interview.ctx, interview.assetId)).toMatchObject({ source: "asr", speech_id: null });

    const other = recordingFixture(mp3);
    addText(other.ctx, other.episodeId);
    const unrelated = "tomatoes want full sun and deep watering pinch the side shoots every week mulch keeps the roots cool in summer and water them in the morning before the heat";
    storeTranscript(other.ctx, other.assetId, normalize({ provider: "fake", model: "fake-1", language: "en", words: speak(unrelated, 1000), events: [] }), {});
    getEpisode(other.ctx, other.episodeId, "none");
    expect((await drain(other.ctx, { kinds: ["weave_transcript"] })).ran).toBe(1);
    expect(current(other.ctx, other.assetId)).toMatchObject({ source: "asr", speech_id: null });
    expect(other.ctx.db.prepare("SELECT COUNT(*) FROM transcript WHERE audio_asset_id = ?").pluck().get(other.assetId)).toBe(1);
    // Opening the episode again does not try again.
    getEpisode(other.ctx, other.episodeId, "none");
    expect(other.ctx.queue.byKey(`weave_transcript:${other.assetId}`)?.status).toBe("done");
  });
});
