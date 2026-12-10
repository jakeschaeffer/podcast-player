/**
 * Turn one device's playback reports for one recording into listening sessions. Pure.
 *
 * A device reports while it plays (every 15 s on the phone) and at once when it pauses, seeks, finishes or leaves
 * the episode. A session opens on a report that says it is playing and runs on through the reports that follow it
 * closely; it closes on the first report that says playback stopped (that report is its end), or at its last report
 * when the next one comes too late to be the same sitting.
 *
 * "Closely" is within `SESSION_GAP_MS`, or any time later when the position moved on by about as much as the clock
 * did: a phone that was offline keeps only its latest report, so an hour of listening on a plane arrives as two
 * reports an hour apart.
 */
export type PlaybackEvent = { at: number; position_ms: number; speed: number; playing: boolean; finished: boolean };

export type ListeningSession = {
  started_at: number;
  ended_at: number;
  /** Where in the recording the session started and where it stopped. */
  from_ms: number;
  to_ms: number;
  /** Time spent playing, by the clock. */
  listened_ms: number;
  /** The recording was played to its end, or marked played, in this session. */
  finished: boolean;
  reports: number;
};

export const SESSION_GAP_MS = 5 * 60_000;

/** Whether `next` can be the same stretch of playing as `prev`, which was playing. */
function continues(prev: PlaybackEvent, next: PlaybackEvent): boolean {
  const elapsed = next.at - prev.at;
  if (elapsed <= SESSION_GAP_MS) return true;
  const moved = next.position_ms - prev.position_ms;
  const expected = elapsed * prev.speed;
  return moved > 0 && moved >= expected * 0.8 - 5_000 && moved <= expected * 1.1 + 5_000;
}

/** `events` are one device's reports for one recording, oldest first. */
export function sessionsOf(events: readonly PlaybackEvent[]): ListeningSession[] {
  const out: ListeningSession[] = [];
  let open: ListeningSession | null = null;
  let prev: PlaybackEvent | null = null;
  for (const e of events) {
    if (open && prev && !continues(prev, e)) open = null;
    if (!open) {
      if (e.playing) {
        open = { started_at: e.at, ended_at: e.at, from_ms: e.position_ms, to_ms: e.position_ms, listened_ms: 0, finished: e.finished, reports: 1 };
        out.push(open);
      }
    } else {
      open.listened_ms += e.at - prev!.at;
      open.ended_at = e.at;
      open.to_ms = e.position_ms;
      open.finished ||= e.finished;
      open.reports++;
      if (!e.playing || e.finished) open = null;
    }
    prev = e;
  }
  return out;
}
