/**
 * The owner's own ad breaks, made on the web app's Ads screen: open an episode's transcript, see where the detector
 * puts each break, move the edges, add the ones it missed, and mark the episode reviewed. Two uses:
 *
 * - The player is given the owner's breaks for that recording in place of the detector's (services/adBreaks.ts),
 *   from the first save on, reviewed or not.
 * - The reviewed recordings are the ground truth the detector is scored against, per show (core/ads/score.ts). A draft
 *   is left out: breaks not yet looked at would count as missed.
 *
 * Labels live in the database only; they name the owner's listening, so nothing here is committed. No provider is
 * called and nothing is billed.
 */
import type { AppContext } from "../app/context.js";
import { conflict, notFound } from "../app/errors.js";
import { AD_DETECTOR_VERSION, type AdBreak } from "../core/ads/detect.js";
import { addScores, EMPTY_SCORE, scoreAds, tidySpans, type AdScore, type Span } from "../core/ads/score.js";
import type { AudioAssetRow, EpisodeRow } from "../db/rows.js";
import { detectedAdBreaks } from "./adBreaks.js";
import { getAssetRow, getEpisodeRow } from "./episodes.js";
import { signMediaUrl } from "./media.js";

type LabelRow = { audio_asset_id: string; breaks: string; reviewed: number; detector: string | null; suggested: string; created_at: number; updated_at: number };
export type AdLabelState = "none" | "draft" | "reviewed";

export type AdLabelShow = { feed_id: string; title: string; image_url: string | null; episodes: number; reviewed: number; drafts: number; score: AdScore | null };
export type AdLabelListItem = { episode_id: string; title: string; published_at: number | null; duration_ms: number; state: AdLabelState; breaks: number | null; score: AdScore | null };
export type AdLabelEpisode = {
  episode_id: string; feed_id: string; show_title: string | null; title: string; published_at: number | null;
  asset: { id: string; duration_ms: number; audio_url: string };
  transcript_id: string; transcript_source: string;
  detector: string;
  detected: AdBreak[];
  label: { breaks: Span[]; reviewed: boolean; updated_at: number } | null;
  previous_id: string | null; next_id: string | null;
};

const labelRow = (ctx: AppContext, assetId: string) => ctx.db.prepare("SELECT * FROM ad_label WHERE audio_asset_id = ?").get(assetId) as LabelRow | undefined;

/** Reviewed recordings of a feed's current episodes, each scored against what the detector finds now. */
function reviewedScores(ctx: AppContext, feedId: string): Map<string, AdScore> {
  const rows = ctx.db
    .prepare("SELECT a.*, l.breaks AS label_breaks FROM episode e JOIN audio_asset a ON a.id = e.current_asset_id JOIN ad_label l ON l.audio_asset_id = a.id WHERE e.feed_id = ? AND l.reviewed = 1")
    .all(feedId) as (AudioAssetRow & { label_breaks: string })[];
  return new Map(rows.map((r) => [r.id, scoreAds(JSON.parse(r.label_breaks) as Span[], detectedAdBreaks(ctx, r))]));
}

/** Every show with an episode that can be reviewed (one with a transcript): those the owner has started first, then the ones with the most to review. */
export function listAdLabelShows(ctx: AppContext): { shows: AdLabelShow[]; detector: string } {
  const rows = ctx.db
    .prepare(
      `SELECT f.id AS feed_id, COALESCE(f.title, 'Untitled') AS title, f.image_url, COUNT(*) AS episodes,
              COALESCE(SUM(l.reviewed = 1), 0) AS n_reviewed, COALESCE(SUM(l.reviewed = 0), 0) AS n_drafts
       FROM episode e JOIN feed f ON f.id = e.feed_id JOIN audio_asset a ON a.id = e.current_asset_id
       LEFT JOIN ad_label l ON l.audio_asset_id = a.id
       WHERE a.transcript_id IS NOT NULL
       GROUP BY f.id ORDER BY n_reviewed + n_drafts DESC, episodes DESC, title COLLATE NOCASE`,
    )
    .all() as { feed_id: string; title: string; image_url: string | null; episodes: number; n_reviewed: number; n_drafts: number }[];
  const shows = rows.map(({ n_reviewed, n_drafts, ...r }): AdLabelShow => {
    const scores = n_reviewed > 0 ? [...reviewedScores(ctx, r.feed_id).values()] : [];
    return { ...r, reviewed: n_reviewed, drafts: n_drafts, score: scores.length > 0 ? scores.reduce(addScores, EMPTY_SCORE) : null };
  });
  return { shows, detector: AD_DETECTOR_VERSION };
}

/** A show's episodes that can be reviewed, newest first. The detector is not run here: an episode nobody has opened shows no count. */
export function listAdLabelEpisodes(ctx: AppContext, feedId: string): { feed_id: string; title: string; items: AdLabelListItem[] } {
  const feed = ctx.db.prepare("SELECT title FROM feed WHERE id = ?").get(feedId) as { title: string | null } | undefined;
  if (!feed) throw notFound("feed");
  const scores = reviewedScores(ctx, feedId);
  const rows = ctx.db
    .prepare(
      `SELECT e.id AS episode_id, e.title, e.published_at, a.id AS asset_id, a.duration_ms, l.breaks AS label_breaks, l.reviewed, d.breaks AS detected, d.detector
       FROM episode e JOIN audio_asset a ON a.id = e.current_asset_id
       LEFT JOIN ad_label l ON l.audio_asset_id = a.id LEFT JOIN ad_detection d ON d.audio_asset_id = a.id
       WHERE e.feed_id = ? AND a.transcript_id IS NOT NULL
       ORDER BY e.published_at DESC, e.id DESC LIMIT 500`,
    )
    .all(feedId) as { episode_id: string; title: string; published_at: number | null; asset_id: string; duration_ms: number; label_breaks: string | null; reviewed: number | null; detected: string | null; detector: string | null }[];
  const count = (json: string) => (JSON.parse(json) as unknown[]).length;
  return {
    feed_id: feedId,
    title: feed.title ?? "Untitled",
    items: rows.map((r) => ({
      episode_id: r.episode_id, title: r.title, published_at: r.published_at, duration_ms: r.duration_ms,
      state: r.label_breaks === null ? "none" : r.reviewed ? "reviewed" : "draft",
      breaks: r.label_breaks !== null ? count(r.label_breaks) : r.detected !== null && r.detector === AD_DETECTOR_VERSION ? count(r.detected) : null,
      score: scores.get(r.asset_id) ?? null,
    })),
  };
}

function reviewable(ctx: AppContext, episodeId: string): { ep: EpisodeRow; asset: AudioAssetRow } {
  const ep = getEpisodeRow(ctx, episodeId);
  const asset = ep.current_asset_id ? getAssetRow(ctx, ep.current_asset_id) : null;
  if (!asset?.transcript_id) throw conflict("this episode has no transcript yet");
  return { ep, asset };
}

/** One episode to review: its audio, the transcript to read, the detector's breaks and the owner's so far. */
export function getAdLabelEpisode(ctx: AppContext, episodeId: string, deviceId: string): AdLabelEpisode {
  const { ep, asset } = reviewable(ctx, episodeId);
  // An ad's words are only in the speech-recognition transcript; publisher text and captions leave a silence there.
  const asr = ctx.db.prepare("SELECT id FROM transcript WHERE audio_asset_id = ? AND source = 'asr' ORDER BY created_at DESC LIMIT 1").pluck().get(asset.id) as string | undefined;
  const transcriptId = asr ?? asset.transcript_id!;
  const source = asr ? "asr" : (ctx.db.prepare("SELECT source FROM transcript WHERE id = ?").pluck().get(transcriptId) as string);
  const row = labelRow(ctx, asset.id);
  const neighbour = (newer: boolean) =>
    (ctx.db
      .prepare(
        `SELECT e.id FROM episode e JOIN audio_asset a ON a.id = e.current_asset_id
         WHERE e.feed_id = ? AND a.transcript_id IS NOT NULL AND e.id != ? AND COALESCE(e.published_at, 0) ${newer ? ">=" : "<="} ?
         ORDER BY e.published_at ${newer ? "ASC" : "DESC"}, e.id ${newer ? "ASC" : "DESC"} LIMIT 1`,
      )
      .pluck()
      .get(ep.feed_id, ep.id, ep.published_at ?? 0) as string | undefined) ?? null;
  return {
    episode_id: ep.id, feed_id: ep.feed_id, title: ep.title, published_at: ep.published_at,
    show_title: (ctx.db.prepare("SELECT title FROM feed WHERE id = ?").pluck().get(ep.feed_id) as string | null) ?? null,
    asset: { id: asset.id, duration_ms: asset.duration_ms, audio_url: signMediaUrl(ctx, "asset", asset.id, deviceId) },
    transcript_id: transcriptId, transcript_source: source,
    detector: AD_DETECTOR_VERSION,
    detected: detectedAdBreaks(ctx, asset),
    label: row ? { breaks: JSON.parse(row.breaks) as Span[], reviewed: row.reviewed === 1, updated_at: row.updated_at } : null,
    previous_id: neighbour(true), next_id: neighbour(false),
  };
}

/**
 * Save the owner's breaks for the episode's recording, replacing what was saved (so a replayed request changes
 * nothing). `asset_id` is the recording the owner was looking at: when the episode has moved to another one since,
 * its times no longer apply and the save is refused.
 */
export function saveAdLabel(ctx: AppContext, episodeId: string, body: { asset_id: string; breaks: Span[]; reviewed: boolean }, deviceId: string): AdLabelEpisode {
  const { asset } = reviewable(ctx, episodeId);
  if (asset.id !== body.asset_id) throw conflict("the episode has a newer recording; reload it");
  const breaks = tidySpans(body.breaks, asset.duration_ms);
  const now = ctx.now();
  ctx.db
    .prepare(
      `INSERT INTO ad_label (audio_asset_id, breaks, reviewed, detector, suggested, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (audio_asset_id) DO UPDATE SET breaks = excluded.breaks, reviewed = excluded.reviewed, updated_at = excluded.updated_at`,
    )
    .run(asset.id, JSON.stringify(breaks), body.reviewed ? 1 : 0, AD_DETECTOR_VERSION, JSON.stringify(detectedAdBreaks(ctx, asset)), now, now);
  return getAdLabelEpisode(ctx, episodeId, deviceId);
}

/** Forget the owner's breaks for the episode's recording: the player goes back to the detector's. */
export function deleteAdLabel(ctx: AppContext, episodeId: string, deviceId: string): AdLabelEpisode {
  const { asset } = reviewable(ctx, episodeId);
  ctx.db.prepare("DELETE FROM ad_label WHERE audio_asset_id = ?").run(asset.id);
  return getAdLabelEpisode(ctx, episodeId, deviceId);
}
