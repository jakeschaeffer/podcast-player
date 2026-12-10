import type { AppContext } from "../app/context.js";
import { notFound } from "../app/errors.js";
import { sessionsOf, type ListeningSession } from "../core/playback/sessions.js";
import type { AudioAssetRow, PlaybackStateRow } from "../db/rows.js";
import { PRIORITY } from "../jobs/queue.js";
import { scheduleVideoPrune } from "./video.js";
import { queueEpisodeMap } from "./episodeMaps.js";

export type PlaybackReport = { position_ms: number; speed: number; playing: boolean; finished: boolean; seq: number; observed_at?: number };
export type Resume = { position_ms: number; speed: number; finished: boolean; device_name: string; updated_at: number };

/** Two recordings of an episode this close in length are taken to be the same cut, so a place in one holds in the other. */
export const SAME_CUT_TOLERANCE_MS = 1000;

/**
 * Copy the place on one recording to another of the same cut, for one device or all of them. The newest observed place
 * wins, so a replayed report cannot move a device back. The copy keeps the seq, so the device's next report is accepted.
 * Returns whether anything changed; recordings of different lengths keep their own places.
 */
export function carryPlace(ctx: AppContext, fromAssetId: string, toAssetId: string, deviceId?: string): boolean {
  const lengths = ctx.db.prepare("SELECT id, duration_ms FROM audio_asset WHERE id IN (?, ?)").all(fromAssetId, toAssetId) as { id: string; duration_ms: number }[];
  const from = lengths.find((a) => a.id === fromAssetId);
  const to = lengths.find((a) => a.id === toAssetId);
  if (!from || !to || Math.abs(from.duration_ms - to.duration_ms) > SAME_CUT_TOLERANCE_MS) return false;
  const { changes } = ctx.db
    .prepare(
      `INSERT INTO playback_state (device_id, audio_asset_id, position_ms, speed, playing, finished, seq, updated_at, observed_at)
       SELECT device_id, ?, MIN(position_ms, ?), speed, 0, finished, seq, updated_at, observed_at FROM playback_state
       WHERE audio_asset_id = ? AND (? IS NULL OR device_id = ?)
       ON CONFLICT (device_id, audio_asset_id) DO UPDATE SET position_ms = excluded.position_ms, speed = excluded.speed, playing = 0, finished = excluded.finished, seq = MAX(seq, excluded.seq), updated_at = excluded.updated_at, observed_at = excluded.observed_at
       WHERE COALESCE(excluded.observed_at, excluded.updated_at) > COALESCE(observed_at, updated_at)`,
    )
    .run(toAssetId, to.duration_ms, fromAssetId, deviceId ?? null, deviceId ?? null);
  return changes > 0;
}

/**
 * Record a device's playback state. A report is ignored when its `seq` is not greater than the stored one, unless it
 * was observed later: offline replays and reordered requests cannot move a device backwards, and a device whose
 * counter started over (a reinstall keeps its token and loses the counter) is still heard. Before that rule, such a
 * phone's reports for every episode it had played before were dropped, "finished" included, and the episode stayed
 * in Up next. Every report is also kept in `playback_event`, ignored or not, for the listening sessions
 * (`listSessions`). Starting playback on an untranscribed asset raises transcription to play priority, and on a
 * transcribed one without a summary, its summary.
 */
export function reportPlayback(ctx: AppContext, deviceId: string, assetId: string, report: PlaybackReport): { accepted: boolean; state: PlaybackStateRow } {
  const asset = ctx.db.prepare("SELECT * FROM audio_asset WHERE id = ?").get(assetId) as AudioAssetRow | undefined;
  if (!asset) throw notFound("audio asset");
  const position = Math.max(0, Math.min(asset.duration_ms, Math.round(report.position_ms)));
  const existing = ctx.db.prepare("SELECT * FROM playback_state WHERE device_id = ? AND audio_asset_id = ?").get(deviceId, assetId) as PlaybackStateRow | undefined;
  const now = ctx.now();
  // A device clock running fast must not make its reports win every cross-device comparison.
  const observedAt = report.observed_at !== undefined ? Math.min(Math.round(report.observed_at), now) : null;
  const observedLater = existing !== undefined && observedAt !== null && observedAt > (existing.observed_at ?? existing.updated_at);
  const accepted = !existing || report.seq > existing.seq || observedLater;
  ctx.db
    .prepare("INSERT OR IGNORE INTO playback_event (device_id, audio_asset_id, seq, position_ms, speed, playing, finished, observed_at, received_at, accepted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(deviceId, assetId, report.seq, position, report.speed, report.playing ? 1 : 0, report.finished ? 1 : 0, observedAt, now, accepted ? 1 : 0);
  if (!accepted) {
    // Worth a line only when it would have changed something: a replay of the report that stands is routine.
    if (report.seq < existing!.seq) ctx.log("playback report ignored", { device_id: deviceId, asset_id: assetId, seq: report.seq, stored_seq: existing!.seq, position_ms: position, finished: report.finished });
    return { accepted: false, state: existing! };
  }
  if (existing && report.seq <= existing.seq) ctx.log("playback seq went back; taken by its time", { device_id: deviceId, asset_id: assetId, seq: report.seq, stored_seq: existing.seq });
  if (report.finished !== (existing?.finished === 1) && (existing || report.finished)) {
    ctx.log(report.finished ? "playback finished" : "playback unfinished", { device_id: deviceId, asset_id: assetId, position_ms: position, duration_ms: asset.duration_ms, seq: report.seq });
  }
  ctx.db
    .prepare(
      `INSERT INTO playback_state (device_id, audio_asset_id, position_ms, speed, playing, finished, seq, updated_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id, audio_asset_id) DO UPDATE SET position_ms = excluded.position_ms, speed = excluded.speed, playing = excluded.playing, finished = excluded.finished, seq = excluded.seq, updated_at = excluded.updated_at, observed_at = excluded.observed_at`,
    )
    .run(deviceId, assetId, position, report.speed, report.playing ? 1 : 0, report.finished ? 1 : 0, report.seq, now, observedAt);
  if (report.finished) scheduleVideoPrune(ctx, asset.id);
  // A device can still be playing the recording the episode has moved on from; its place follows to the current one.
  const current = ctx.db.prepare("SELECT current_asset_id FROM episode WHERE id = ?").pluck().get(asset.episode_id) as string | null | undefined;
  if (current && current !== assetId && carryPlace(ctx, assetId, current, deviceId) && report.finished) scheduleVideoPrune(ctx, current);
  if (report.playing && asset.transcript_id === null) {
    // Shows in manual mode (auto_process off) are only transcribed on request or when a snip needs it.
    // Captions due another try will be the transcript for free, so playing does not bill for one meanwhile.
    const feed = ctx.db.prepare("SELECT f.auto_process, e.captions_retry_at FROM episode e JOIN feed f ON f.id = e.feed_id WHERE e.id = ?").get(asset.episode_id) as { auto_process: number; captions_retry_at: number | null } | undefined;
    if (feed?.auto_process === 1 && feed.captions_retry_at === null) ctx.queue.enqueue("transcribe", `transcribe:${assetId}`, { asset_id: assetId }, { priority: PRIORITY.play });
  }
  const speechComing = report.playing && asset.transcript_id !== null && requestSpeechForText(ctx, assetId, asset.transcript_id);
  if (report.playing && asset.transcript_id !== null && asset.summary_id === null) requestSummaryForPlay(ctx, assetId);
  // Made while the episode plays, so a snip later in it starts where a passage does (services/episodeMaps.ts).
  // Not while a speech transcript is on its way: the woven transcript replaces this one in a minute, and gets the map.
  if (report.playing && asset.transcript_id !== null && !speechComing) queueEpisodeMap(ctx, asset.transcript_id);
  const state = ctx.db.prepare("SELECT * FROM playback_state WHERE device_id = ? AND audio_asset_id = ?").get(deviceId, assetId) as PlaybackStateRow;
  return { accepted: true, state };
}

/**
 * Playing a transcribed recording that has no summary queues one at play priority, in the background: the report
 * only writes a job row. A summary job never queued, or one parked while no text model was configured, runs now. A
 * failed one is left alone (a rejected summary would cost a Codex call on every report); the owner's Process retries it.
 */
function requestSummaryForPlay(ctx: AppContext, assetId: string): void {
  if (!ctx.textModel) return; // the job would only park itself again
  const key = `summarize_episode:${assetId}`;
  const status = ctx.queue.byKey(key)?.status;
  if (status === "failed" || status === "done") return;
  ctx.queue.enqueue("summarize_episode", key, { asset_id: assetId }, { priority: PRIORITY.play });
}

/**
 * Playing a recording that shows its publisher text and has no speech transcript queues one at play priority (a
 * billed transcription): the text has no words where an ad plays, and woven with the speech it does
 * (services/wovenTranscript.ts). New recordings get theirs when the text is aligned; this reaches the older ones.
 * A failed job is left for the owner's Process to retry. True while that transcription is queued or running.
 */
function requestSpeechForText(ctx: AppContext, assetId: string, transcriptId: string): boolean {
  if (!ctx.transcriber) return false; // the job would only park itself
  const current = ctx.db
    .prepare("SELECT t.source, t.speech_id, x.kind FROM transcript t LEFT JOIN episode_text x ON x.id = t.text_id WHERE t.id = ?")
    .get(transcriptId) as { source: string; speech_id: string | null; kind: string | null } | undefined;
  if (!current || current.source === "asr" || current.source === "captions" || current.speech_id !== null) return false;
  if (!ctx.config.textPreferredKinds.has(current.kind ?? "other")) return false;
  if (ctx.db.prepare("SELECT 1 FROM transcript WHERE audio_asset_id = ? AND source IN ('asr', 'captions') LIMIT 1").get(assetId)) return false;
  const key = `transcribe:${assetId}`;
  const before = ctx.queue.byKey(key)?.status;
  if (before === "failed" || before === "done") return false;
  ctx.queue.enqueue("transcribe", key, { asset_id: assetId }, { priority: PRIORITY.play });
  const status = ctx.queue.byKey(key)?.status;
  return status === "queued" || status === "running";
}

/**
 * Most recent state across devices, by when each position was observed: a report replayed after a flight is
 * placed at the time it happened, not when it arrived. A deliberate rewind wins over an older further position.
 */
export function resumeFor(ctx: AppContext, assetId: string): Resume | null {
  const row = ctx.db
    .prepare(
      `SELECT p.*, d.name AS device_name, COALESCE(p.observed_at, p.updated_at) AS at FROM playback_state p JOIN device d ON d.id = p.device_id
       WHERE p.audio_asset_id = ? ORDER BY at DESC LIMIT 1`,
    )
    .get(assetId) as (PlaybackStateRow & { device_name: string; at: number }) | undefined;
  if (!row) return null;
  return { position_ms: row.position_ms, speed: row.speed, finished: row.finished === 1, device_name: row.device_name, updated_at: row.at };
}

export type SessionRow = ListeningSession & {
  episode_id: string; episode_title: string; show_title: string | null; duration_ms: number;
  device_id: string; device_name: string; platform: string;
  /** The episode had already been finished (on any device) before this session started: a repeat. */
  after_finished: boolean;
};

/**
 * Listening sessions since `sinceMs`, newest first, read from every report the devices sent (`playback_event`):
 * which episode, on which device, from when to when and from where to where. Reports the seq guard ignored count
 * too; they still say where the device was.
 */
export function listSessions(ctx: AppContext, sinceMs: number): SessionRow[] {
  type Row = { device_id: string; audio_asset_id: string; at: number; position_ms: number; speed: number; playing: number; finished: number };
  const rows = ctx.db
    .prepare(
      `SELECT device_id, audio_asset_id, COALESCE(observed_at, received_at) AS at, position_ms, speed, playing, finished
       FROM playback_event WHERE COALESCE(observed_at, received_at) >= ? ORDER BY device_id, audio_asset_id, at, seq`,
    )
    .all(sinceMs) as Row[];
  const about = ctx.db.prepare(
    `SELECT e.id AS episode_id, e.title AS episode_title, f.title AS show_title, a.duration_ms,
            (SELECT MIN(COALESCE(p.observed_at, p.received_at)) FROM playback_event p JOIN audio_asset b ON b.id = p.audio_asset_id WHERE b.episode_id = e.id AND p.finished = 1) AS first_finished
     FROM audio_asset a JOIN episode e ON e.id = a.episode_id JOIN feed f ON f.id = e.feed_id WHERE a.id = ?`,
  );
  const device = ctx.db.prepare("SELECT name AS device_name, platform FROM device WHERE id = ?");
  const out: SessionRow[] = [];
  for (let i = 0; i < rows.length; ) {
    let j = i;
    while (j < rows.length && rows[j]!.device_id === rows[i]!.device_id && rows[j]!.audio_asset_id === rows[i]!.audio_asset_id) j++;
    const first = rows[i]!;
    const sessions = sessionsOf(rows.slice(i, j).map((r) => ({ at: r.at, position_ms: r.position_ms, speed: r.speed, playing: r.playing === 1, finished: r.finished === 1 })));
    i = j;
    if (sessions.length === 0) continue;
    const ep = about.get(first.audio_asset_id) as { episode_id: string; episode_title: string; show_title: string | null; duration_ms: number; first_finished: number | null };
    const dev = device.get(first.device_id) as { device_name: string; platform: string };
    for (const s of sessions) {
      out.push({ ...s, episode_id: ep.episode_id, episode_title: ep.episode_title, show_title: ep.show_title, duration_ms: ep.duration_ms, device_id: first.device_id, ...dev, after_finished: ep.first_finished !== null && ep.first_finished < s.started_at });
    }
  }
  return out.sort((a, b) => b.started_at - a.started_at);
}
