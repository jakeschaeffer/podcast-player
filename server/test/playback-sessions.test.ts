import { beforeAll, describe, expect, it } from "vitest";
import { sessionsOf, type PlaybackEvent } from "../src/core/playback/sessions.js";
import { newId } from "../src/lib/ids.js";
import { getEpisode } from "../src/services/episodes.js";
import { listSessions, reportPlayback } from "../src/services/playback.js";
import { DURATION_MS, makeTone, recordingFixture } from "./helpers/fixture.js";

const MIN = 60_000;
/** Reports every 15 s of steady playing from `at`/`pos`, `n` of them. */
const playing = (at: number, pos: number, n: number, speed = 1): PlaybackEvent[] => Array.from({ length: n }, (_, i) => ({ at: at + i * 15_000, position_ms: pos + i * 15_000 * speed, speed, playing: true, finished: false }));

describe("listening sessions from playback reports", () => {
  it("runs from the first playing report to the pause", () => {
    const events = [...playing(0, 60_000, 5), { at: 70_000, position_ms: 130_000, speed: 1, playing: false, finished: false }];
    expect(sessionsOf(events)).toEqual([{ started_at: 0, ended_at: 70_000, from_ms: 60_000, to_ms: 130_000, listened_ms: 70_000, finished: false, reports: 6 }]);
  });

  it("splits sittings: after a pause, and when reports stop and start again later", () => {
    const events = [
      ...playing(0, 0, 3), { at: 40_000, position_ms: 40_000, speed: 1, playing: false, finished: false },
      // A seek while paused is not listening.
      { at: 50_000, position_ms: 10_000, speed: 1, playing: false, finished: false },
      ...playing(2 * MIN, 10_000, 3),
      // The app was ended mid-play: no pause report, and the next report is an hour later, back where it stopped.
      ...playing(62 * MIN, 40_000, 2),
    ];
    expect(sessionsOf(events).map((s) => [s.started_at, s.ended_at, s.from_ms, s.to_ms])).toEqual([[0, 40_000, 0, 40_000], [2 * MIN, 2 * MIN + 30_000, 10_000, 40_000], [62 * MIN, 62 * MIN + 15_000, 40_000, 55_000]]);
  });

  it("keeps an offline stretch as one session when the position moved on with the clock", () => {
    // Two reports an hour apart at 1.5×: an hour of listening on a plane, of which only the last report was kept.
    const events: PlaybackEvent[] = [{ at: 0, position_ms: 0, speed: 1.5, playing: true, finished: false }, { at: 60 * MIN, position_ms: 90 * MIN, speed: 1.5, playing: true, finished: false }, { at: 61 * MIN, position_ms: 91.5 * MIN, speed: 1.5, playing: false, finished: true }];
    expect(sessionsOf(events)).toEqual([{ started_at: 0, ended_at: 61 * MIN, from_ms: 0, to_ms: 91.5 * MIN, listened_ms: 61 * MIN, finished: true, reports: 3 }]);
  });

  it("ends a session when the episode finishes, and has none for reports that never played", () => {
    expect(sessionsOf([...playing(0, 0, 2), { at: 20_000, position_ms: 20_000, speed: 1, playing: false, finished: true }, { at: 25_000, position_ms: 20_000, speed: 1, playing: false, finished: true }])).toMatchObject([{ finished: true, reports: 3 }]);
    expect(sessionsOf([{ at: 0, position_ms: 5_000, speed: 1, playing: false, finished: false }])).toEqual([]);
    expect(sessionsOf([])).toEqual([]);
  });
});

describe("playback reports", () => {
  let mp3: string;
  beforeAll(async () => {
    mp3 = await makeTone();
  });
  const device = (ctx: ReturnType<typeof recordingFixture>["ctx"], name: string) => ctx.db.prepare("INSERT INTO device (id, name, platform, token_hash, created_at) VALUES (?, ?, 'ios', ?, 0) RETURNING id").pluck().get(newId(), name, newId()) as string;

  it("hears a device whose seq started over, by when its reports were observed", () => {
    const { ctx, clock, assetId, episodeId } = recordingFixture(mp3);
    const phone = device(ctx, "phone");
    const at = (seq: number, position_ms: number, extra: { finished?: boolean; playing?: boolean; observed_at?: number } = {}) =>
      reportPlayback(ctx, phone, assetId, { position_ms, speed: 1, playing: extra.playing ?? true, finished: extra.finished ?? false, seq, observed_at: extra.observed_at ?? clock.now }).accepted;
    expect(at(5346, 60_000)).toBe(true);
    // The app is reinstalled: the same device, counting from 1 again. It plays on and finishes.
    clock.now += MIN;
    expect(at(1, 100_000)).toBe(true);
    clock.now += 20_000;
    expect(at(2, DURATION_MS, { finished: true, playing: false })).toBe(true);
    expect(getEpisode(ctx, episodeId, phone).resume).toMatchObject({ finished: true });

    // Still ignored: the same report again, and an older one arriving late.
    expect(at(2, DURATION_MS, { finished: true, playing: false })).toBe(false);
    expect(at(1, 100_000, { observed_at: clock.now - 20_000 })).toBe(false);
    // A client that sends no time is held to its seq alone.
    expect(reportPlayback(ctx, phone, assetId, { position_ms: 5_000, speed: 1, playing: false, finished: false, seq: 2 }).accepted).toBe(false);
    expect(getEpisode(ctx, episodeId, phone).resume).toMatchObject({ finished: true });
  });

  it("keeps every report, once, and reads the sessions back", () => {
    const { ctx, clock, assetId, episodeId } = recordingFixture(mp3);
    const phone = device(ctx, "phone");
    const start = clock.now;
    let seq = 0;
    const put = (position_ms: number, playing: boolean, finished = false) => reportPlayback(ctx, phone, assetId, { position_ms, speed: 1, playing, finished, seq: ++seq, observed_at: clock.now });
    put(0, true);
    clock.now += 15_000;
    put(15_000, true);
    clock.now += 15_000;
    put(30_000, false);
    // The same report replayed from an outbox is one row.
    reportPlayback(ctx, phone, assetId, { position_ms: 30_000, speed: 1, playing: false, finished: false, seq, observed_at: clock.now });
    expect(ctx.db.prepare("SELECT COUNT(*) FROM playback_event").pluck().get()).toBe(3);

    // The next day: played from there to the end, then started again.
    clock.now += 24 * 60 * MIN;
    put(30_000, true);
    clock.now += 90_000;
    put(DURATION_MS, false, true);
    clock.now += 10 * MIN;
    put(0, true);
    clock.now += 15_000;
    put(15_000, false);

    const sessions = listSessions(ctx, start - 1);
    expect(sessions.map((s) => [s.from_ms, s.to_ms, s.listened_ms, s.finished, s.after_finished])).toEqual([[0, 15_000, 15_000, false, true], [30_000, DURATION_MS, 90_000, true, false], [0, 30_000, 30_000, false, false]]);
    expect(sessions[0]).toMatchObject({ episode_id: episodeId, episode_title: "Pricing", show_title: "Fixture Show", device_name: "phone", platform: "ios", duration_ms: DURATION_MS });
    // A window that starts later leaves the first day out.
    expect(listSessions(ctx, start + 60 * MIN)).toHaveLength(2);
  });
});
