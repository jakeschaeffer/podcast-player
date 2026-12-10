import { beforeAll, describe, expect, it } from "vitest";
import { scoreAds, tidySpans } from "../src/core/ads/score.js";
import { normalize } from "../src/core/transcript/normalize.js";
import type { RawWord } from "../src/core/transcript/types.js";
import { newId } from "../src/lib/ids.js";
import { deleteAdLabel, getAdLabelEpisode, listAdLabelEpisodes, listAdLabelShows, saveAdLabel } from "../src/services/adLabels.js";
import { getEpisode } from "../src/services/episodes.js";
import { storeTranscript } from "../src/services/transcripts.js";
import { DURATION_MS, makeTone, recordingFixture } from "./helpers/fixture.js";

const span = (start_ms: number, end_ms: number) => ({ start_ms, end_ms });

describe("scoring detected ad breaks against labels", () => {
  it("counts found, exact, missed and extra", () => {
    const labels = [span(0, 60_000), span(300_000, 400_000), span(900_000, 960_000)];
    const detected = [span(1_000, 58_500), span(320_000, 400_000), span(600_000, 650_000)];
    // First: both edges within 3 s. Second: found, but opens 20 s late. Third label has nothing; the 600 s one is extra.
    expect(scoreAds(labels, detected)).toEqual({ labeled: 3, found: 2, exact: 1, missed: 1, extra: 1 });
  });
  it("does not pair a sliver of overlap, and pairs each break once", () => {
    expect(scoreAds([span(0, 60_000)], [span(55_000, 200_000)])).toEqual({ labeled: 1, found: 0, exact: 0, missed: 1, extra: 1 });
    // One detection across two labelled breaks goes to the one it covers most.
    expect(scoreAds([span(0, 30_000), span(40_000, 100_000)], [span(0, 100_000)])).toEqual({ labeled: 2, found: 1, exact: 0, missed: 1, extra: 0 });
    expect(scoreAds([], [])).toEqual({ labeled: 0, found: 0, exact: 0, missed: 0, extra: 0 });
  });
  it("tidies spans: in order, joined where they overlap, inside the recording", () => {
    expect(tidySpans([span(50_000, 70_000), span(-5, 10_000.4), span(60_000, 999_000), span(20_000, 20_000)], 100_000)).toEqual([span(0, 10_000), span(50_000, 100_000)]);
  });
});

describe("ad labels", () => {
  let mp3: string;
  beforeAll(async () => {
    mp3 = await makeTone();
  });
  const speak = (n: number): RawWord[] => Array.from({ length: n }, (_, i) => ({ text: `w${i}`, start_ms: i * 400, end_ms: i * 400 + 300 }));

  it("replace the detector's breaks for the player, and score it once reviewed", () => {
    const { ctx, assetId, episodeId } = recordingFixture(mp3);
    const device = ctx.db.prepare("INSERT INTO device (id, name, platform, token_hash, created_at) VALUES (?, 'test', 'web', ?, 0) RETURNING id").pluck().get(newId(), newId()) as string;
    // No transcript, nothing to read: not listed, and opening it is refused.
    expect(listAdLabelShows(ctx).shows).toEqual([]);
    expect(() => getAdLabelEpisode(ctx, episodeId, device)).toThrow(/no transcript/);

    const t = storeTranscript(ctx, assetId, normalize({ provider: "test", model: "test", language: "en", words: speak(250), events: [] }), {});
    const feedId = ctx.db.prepare("SELECT feed_id FROM episode WHERE id = ?").pluck().get(episodeId) as string;
    expect(listAdLabelShows(ctx).shows).toMatchObject([{ feed_id: feedId, title: "Fixture Show", episodes: 1, reviewed: 0, drafts: 0, score: null }]);

    const open = getAdLabelEpisode(ctx, episodeId, device);
    expect(open).toMatchObject({ transcript_id: t.id, transcript_source: "asr", detected: [], label: null, previous_id: null, next_id: null });
    expect(open.asset.audio_url).toContain(assetId);

    // A draft: out of order, overlapping and past the end; stored tidy, and served to the player at once.
    const draft = saveAdLabel(ctx, episodeId, { asset_id: assetId, breaks: [span(60_000, 90_000), span(0, 20_000), span(80_000, DURATION_MS + 5_000)], reviewed: false }, device);
    expect(draft.label).toMatchObject({ breaks: [span(0, 20_000), span(60_000, DURATION_MS)], reviewed: false });
    expect(getEpisode(ctx, episodeId, device).ad_breaks).toEqual([
      { start_ms: 0, end_ms: 20_000, confidence: "high", sources: ["owner_label"], cue: null },
      { start_ms: 60_000, end_ms: DURATION_MS, confidence: "high", sources: ["owner_label"], cue: null },
    ]);
    expect(listAdLabelShows(ctx).shows).toMatchObject([{ reviewed: 0, drafts: 1, score: null }]);
    expect(listAdLabelEpisodes(ctx, feedId).items).toMatchObject([{ episode_id: episodeId, state: "draft", breaks: 2, score: null }]);

    // Reviewed: the detector found neither break here, so both count as missed.
    saveAdLabel(ctx, episodeId, { asset_id: assetId, breaks: draft.label!.breaks, reviewed: true }, device);
    const missedBoth = { labeled: 2, found: 0, exact: 0, missed: 2, extra: 0 };
    expect(listAdLabelShows(ctx).shows).toMatchObject([{ reviewed: 1, drafts: 0, score: missedBoth }]);
    expect(listAdLabelEpisodes(ctx, feedId).items).toMatchObject([{ state: "reviewed", breaks: 2, score: missedBoth }]);

    // "No ads" is a label too: the player is given none.
    saveAdLabel(ctx, episodeId, { asset_id: assetId, breaks: [], reviewed: true }, device);
    expect(getEpisode(ctx, episodeId, device).ad_breaks).toEqual([]);
    expect(listAdLabelEpisodes(ctx, feedId).items).toMatchObject([{ state: "reviewed", breaks: 0 }]);

    // Times belong to one recording: a save for another is refused.
    expect(() => saveAdLabel(ctx, episodeId, { asset_id: newId(), breaks: [], reviewed: true }, device)).toThrow(/newer recording/);

    // A show the owner has started comes before one with more to review.
    const other = newId();
    ctx.db.prepare("INSERT INTO feed (id, url_enc, url_hash, title, created_at) VALUES (?, ?, ?, 'A Bigger Show', 0)").run(other, Buffer.from("y"), other);
    for (const guid of ["a", "b"]) {
      const [e, a] = [newId(), newId()];
      ctx.db.prepare("INSERT INTO episode (id, feed_id, guid, title, first_seen_at, enclosure_url_enc) VALUES (?, ?, ?, 'Other', 0, ?)").run(e, other, guid, Buffer.from("x"));
      ctx.db.prepare("INSERT INTO audio_asset (id, episode_id, sha256, bytes, duration_ms, mime, path, transcript_id, created_at) VALUES (?, ?, ?, 1, 1000, 'audio/mpeg', 'x', ?, 0)").run(a, e, a, t.id);
      ctx.db.prepare("UPDATE episode SET current_asset_id = ? WHERE id = ?").run(a, e);
    }
    expect(listAdLabelShows(ctx).shows.map((s) => [s.title, s.episodes, s.reviewed])).toEqual([["Fixture Show", 1, 1], ["A Bigger Show", 2, 0]]);

    expect(deleteAdLabel(ctx, episodeId, device).label).toBeNull();
    expect(deleteAdLabel(ctx, episodeId, device).label).toBeNull();
    expect(listAdLabelEpisodes(ctx, feedId).items).toMatchObject([{ state: "none" }]);
  });
});
