import { api } from "../api/client";
import type { PlaybackBody } from "../api/types";
import { readJson, writeJson } from "../lib/storage";

/**
 * Playback reports: PUT /v1/playback/{asset_id} with a per-device `seq` that only ever grows.
 * Reports that cannot be sent wait in localStorage (latest per asset) and replay in seq order,
 * so a stale report can never overwrite a newer one and an offline stretch loses nothing. Each carries
 * `observed_at`, when the position was true, so a report sent late is not taken for a newer one than another
 * device's. The count starts at the clock's milliseconds: a browser whose storage was cleared keeps its device
 * (the cookie) and must not start below where it was, or the server would ignore it.
 */
const SEQ_KEY = "pp.playback.seq";
const OUTBOX_KEY = "pp.playback.outbox";

type Entry = { asset_id: string; body: PlaybackBody; at: number };
let seq = readJson<number | null>(SEQ_KEY, null) ?? Date.now();
let outbox = readJson<Record<string, Entry>>(OUTBOX_KEY, {});
let flushing = false;
let dirty = false;

function nextSeq(): number {
  seq += 1;
  writeJson(SEQ_KEY, seq);
  return seq;
}

export function reportPlayback(assetId: string, state: Omit<PlaybackBody, "seq" | "observed_at">, opts: { keepalive?: boolean } = {}): void {
  const at = Date.now();
  outbox[assetId] = { asset_id: assetId, body: { ...state, seq: nextSeq(), observed_at: at }, at };
  writeJson(OUTBOX_KEY, outbox);
  void flushPlayback(opts);
}

export async function flushPlayback(opts: { keepalive?: boolean } = {}): Promise<void> {
  if (flushing) {
    dirty = true;
    return;
  }
  flushing = true;
  try {
    do {
      dirty = false;
      const entries = Object.values(outbox).sort((a, b) => a.body.seq - b.body.seq);
      for (const e of entries) {
        try {
          const r = await api.PUT("/v1/playback/{asset_id}", { params: { path: { asset_id: e.asset_id } }, body: e.body, keepalive: opts.keepalive ?? false, cache: "no-store" });
          if (r.response.ok || (r.response.status >= 400 && r.response.status < 500 && r.response.status !== 401)) {
            // Delivered, or rejected for good (unknown asset, bad body): either way it will not get better by retrying.
            if (outbox[e.asset_id]?.body.seq === e.body.seq) delete outbox[e.asset_id];
          } else {
            break; // 401 (logged out) or 5xx: keep and retry later
          }
        } catch {
          break; // offline
        }
      }
      writeJson(OUTBOX_KEY, outbox);
    } while (dirty);
  } finally {
    flushing = false;
  }
}

window.addEventListener("online", () => void flushPlayback());
