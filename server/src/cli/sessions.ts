/**
 * Print the listening sessions of the last days, oldest first: when each started and ended, how long was played, on
 * which device, the episode, and from where to where. "again" marks a session on an episode that had already been
 * finished. Reads the database only.
 *
 *   pnpm sessions [--days N] [--show <title substring>]
 */
import { parseArgs } from "node:util";
import { createContext } from "../app/context.js";
import { loadConfig } from "../lib/config.js";
import { listSessions } from "../services/playback.js";

const { values } = parseArgs({ options: { days: { type: "string", default: "14" }, show: { type: "string" } } });
const ctx = createContext(loadConfig());
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600) > 0 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
const time = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });

const sessions = listSessions(ctx, Date.now() - Number(values.days) * 86_400_000)
  .filter((s) => !values.show || (s.show_title ?? "").toLowerCase().includes(values.show.toLowerCase()))
  .reverse();
let lastDay = "";
for (const s of sessions) {
  if (day(s.started_at) !== lastDay) console.log(`\n${(lastDay = day(s.started_at))}`);
  const flags = [s.finished ? "finished" : null, s.after_finished ? "again" : null].filter(Boolean).join(", ");
  console.log(
    `  ${time(s.started_at)}–${time(s.ended_at)}  ${String(Math.round(s.listened_ms / 60_000)).padStart(3)} min  ${s.platform.padEnd(4)} ${clock(s.from_ms).padStart(7)} → ${clock(s.to_ms).padEnd(7)} of ${clock(s.duration_ms).padEnd(7)}  ${s.show_title ?? "?"} — ${s.episode_title}${flags ? `  [${flags}]` : ""}`,
  );
}
const perEpisode = new Map<string, number>();
for (const s of sessions) perEpisode.set(s.episode_id, (perEpisode.get(s.episode_id) ?? 0) + 1);
console.log(`\n${sessions.length} sessions, ${perEpisode.size} episodes, ${Math.round(sessions.reduce((n, s) => n + s.listened_ms, 0) / 3_600_000 * 10) / 10} h played, ${sessions.filter((s) => s.after_finished).length} on an episode already finished`);
ctx.db.close();
