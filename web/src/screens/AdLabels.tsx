import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, describeError, unwrap } from "../api/client";
import { fetchTranscript } from "../api/transcripts";
import type { AdLabelEpisode, AdLabelEpisodes, AdLabelShows, Transcript } from "../api/types";
import { Artwork } from "../components/Artwork";
import { Icon } from "../components/Icon";
import { useToast } from "../components/Toast";
import { adSkipTarget } from "../lib/adBreaks";
import { addBreak, blocksOf, breakAt, moveEdge, pointAtMs, pointAtToken, sameSpans, tokenAt, tokensOf, type Block, type Point, type Span, type Token } from "../lib/adLabels";
import { useDesktop } from "../lib/layout";
import { back, navigate, onLinkClick } from "../lib/router";
import { clock, relativeDay, spanLength } from "../lib/time";
import { invalidate, useQuery } from "../lib/useQuery";
import { useEngine } from "../player/PlayerContext";

// Ads: the owner's own ad breaks, show by show (server/src/services/adLabels.ts). Open an episode, read where the
// detector put each break, move its edges, add what it missed, and mark the episode done. The player skips by these
// from the first save; the done ones are what the detector is scored against.

type Score = NonNullable<AdLabelShows["shows"][number]["score"]>;

function Head({ title, eyebrow, backTo, children }: { title: string; eyebrow?: string | null; backTo?: string; children?: ReactNode }) {
  const desktop = useDesktop();
  return (
    <header className="page-head page-head--sub">
      {backTo && (
        <button className="icon-btn page-head__back" onClick={() => back(backTo)} aria-label="Back">
          <Icon name={desktop ? "chevronLeft" : "chevronDown"} size={27} strokeWidth={2.1} />
        </button>
      )}
      <div className="ads-head__title">
        {eyebrow && <div className="page-head__eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
      </div>
      {children && <div className="page-head__actions">{children}</div>}
    </header>
  );
}

/** "11 of 14 found": how the detector does against the reviewed episodes, with the wrong skips when there are any. */
function scoreText(s: Score): string {
  const found = `${s.found} of ${s.labeled} found`;
  return s.extra > 0 ? `${found} · ${s.extra} wrong` : found;
}

export function AdShows() {
  const shows = useQuery<AdLabelShows>("ad-labels", () => unwrap(api.GET("/v1/ad-labels", { cache: "no-store" })));
  return (
    <div className="screen screen--with-mini">
      <Head title="Ads" backTo="/" />
      {shows.error && <p className="error">{shows.error}</p>}
      {shows.data && shows.data.shows.length === 0 && <p className="empty">No transcripts yet</p>}
      <div className="list">
        {shows.data?.shows.map((s) => (
          <a key={s.feed_id} className="list-item ads-row" href={`/ads/shows/${s.feed_id}`} onClick={onLinkClick}>
            <Artwork src={s.image_url} size={64} />
            <span className="list-item__body">
              <span className="list-item__title">{s.title}</span>
              <span className="list-item__meta tnum">
                {s.reviewed} of {s.episodes} done{s.score ? ` · ${scoreText(s.score)}` : ""}
              </span>
            </span>
            <Icon name="chevronRight" size={24} />
          </a>
        ))}
      </div>
    </div>
  );
}

const STATE_LABEL = { none: null, draft: "Draft", reviewed: "Done" } as const;

export function AdEpisodes({ feedId }: { feedId: string }) {
  const list = useQuery<AdLabelEpisodes>(`ad-labels:feed:${feedId}`, () => unwrap(api.GET("/v1/ad-labels/feeds/{id}", { params: { path: { id: feedId } }, cache: "no-store" })));
  return (
    <div className="screen screen--with-mini">
      <Head title={list.data?.title ?? "Ads"} backTo="/ads" />
      {list.error && <p className="error">{list.error}</p>}
      <div className="list">
        {list.data?.items.map((e) => (
          <a key={e.episode_id} className="list-item ads-row" href={`/ads/episodes/${e.episode_id}`} onClick={onLinkClick}>
            <span className="list-item__body">
              <span className="list-item__title">{e.title}</span>
              <span className="list-item__meta tnum">
                {[relativeDay(e.published_at), e.breaks === null ? null : `${e.breaks} ${e.breaks === 1 ? "ad" : "ads"}`, e.score ? scoreText(e.score) : null].filter(Boolean).join(" · ")}
              </span>
            </span>
            {STATE_LABEL[e.state] && <span className={`ads-state ads-state--${e.state}`}>{STATE_LABEL[e.state]}</span>}
            <Icon name="chevronRight" size={24} />
          </a>
        ))}
      </div>
    </div>
  );
}

export function AdReview({ episodeId }: { episodeId: string }) {
  const q = useQuery<AdLabelEpisode>(`ad-label:${episodeId}`, () => unwrap(api.GET("/v1/ad-labels/episodes/{id}", { params: { path: { id: episodeId } }, cache: "no-store" })));
  const ep = q.data?.episode_id === episodeId ? q.data : undefined;
  const [loaded, setLoaded] = useState<{ id: string; transcript: Transcript } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const transcriptId = ep?.transcript_id;
  useEffect(() => {
    if (!transcriptId) return;
    let live = true;
    setFailed(null);
    fetchTranscript(transcriptId).then((transcript) => live && setLoaded({ id: transcriptId, transcript }), (e) => live && setFailed(describeError(e)));
    return () => {
      live = false;
    };
  }, [transcriptId]);
  const transcript = loaded && loaded.id === transcriptId ? loaded.transcript : null;
  if (!ep || !transcript) {
    return (
      <div className="screen ads-review">
        <Head title="Ads" backTo="/ads" />
        <p className={q.error || failed ? "error" : "empty"}>{q.error ?? failed ?? "Loading"}</p>
      </div>
    );
  }
  // One recording, one review: a new recording of the episode starts over, with its own times.
  return <Review key={ep.asset.id} ep={ep} transcript={transcript} />;
}

/** What the next tap is for: an edge of one break, or the two ends of a new one (`token` marks the first on the page). */
type Pick = { kind: "start" | "end"; index: number } | { kind: "new"; first: (Point & { token: number | null }) | null };
/** How long "Try skip" plays either side of the break. */
const TRIAL_LEAD_MS = 4_000;
const TRIAL_TAIL_MS = 5_000;
const SPEEDS = [1, 1.5, 2];

function Review({ ep, transcript }: { ep: AdLabelEpisode; transcript: Transcript }) {
  const duration = ep.asset.duration_ms;
  const toast = useToast();
  const engine = useEngine();
  const tokens = useMemo(() => tokensOf(transcript, duration), [transcript, duration]);
  const detected = useMemo<Span[]>(() => ep.detected.map((b) => ({ start_ms: b.start_ms, end_ms: b.end_ms })), [ep.detected]);

  const [breaks, setBreaks] = useState<Span[]>(() => ep.label?.breaks ?? detected);
  const [state, setState] = useState<"none" | "draft" | "reviewed">(ep.label ? (ep.label.reviewed ? "reviewed" : "draft") : "none");
  const [history, setHistory] = useState<Span[][]>([]);
  const [pick, setPick] = useState<Pick | null>(null);
  const [saving, setSaving] = useState<"idle" | "saving" | "failed">("idle");
  const blocks = useMemo(() => blocksOf(tokens, breaks), [tokens, breaks]);

  // Saves go out one at a time, in order, so the last tap is what the server ends with.
  const chain = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);
  const save = useCallback(
    (next: Span[], reviewed: boolean) => {
      pending.current++;
      setSaving("saving");
      chain.current = chain.current.then(async () => {
        try {
          await unwrap(api.PUT("/v1/ad-labels/episodes/{id}", { params: { path: { id: ep.episode_id } }, body: { asset_id: ep.asset.id, breaks: next, reviewed } }));
          if (--pending.current === 0) setSaving("idle");
        } catch (e) {
          pending.current--;
          setSaving("failed");
          toast(describeError(e));
        }
        invalidate("ad-label");
      });
    },
    [ep.episode_id, ep.asset.id, toast],
  );

  const commit = useCallback(
    (next: Span[]) => {
      if (sameSpans(next, breaks)) return;
      setHistory((h) => [...h, breaks]);
      setBreaks(next);
      const reviewed = state === "reviewed";
      if (state === "none") setState("draft");
      save(next, reviewed);
    },
    [breaks, state, save],
  );
  const undo = () => {
    const prev = history[history.length - 1];
    if (!prev) return;
    setHistory((h) => h.slice(0, -1));
    setBreaks(prev);
    save(prev, state === "reviewed");
  };
  const done = () => {
    setState("reviewed");
    save(breaks, true);
  };
  const reset = async () => {
    if (!window.confirm("Remove your ads for this episode?")) return;
    await chain.current;
    try {
      await unwrap(api.DELETE("/v1/ad-labels/episodes/{id}", { params: { path: { id: ep.episode_id } } }));
      invalidate("ad-label");
      setBreaks(detected);
      setHistory([]);
      setState("none");
      setPick(null);
    } catch (e) {
      toast(describeError(e));
    }
  };

  // The screen's own audio: listening here is review, so it stays out of the player's resume state and heard tracking.
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [speed, setSpeed] = useState(1);
  const trial = useRef<{ skip_at: number; to: number; stop_at: number } | null>(null);
  useEffect(() => {
    if (!playing) return;
    const t = window.setInterval(() => {
      const el = audio.current;
      if (!el) return;
      let ms = el.currentTime * 1000;
      const run = trial.current;
      if (run && ms >= run.skip_at && ms < run.to) {
        el.currentTime = run.to / 1000;
        ms = run.to;
      } else if (run && ms >= run.stop_at) {
        trial.current = null;
        el.pause();
      }
      setPositionMs(ms);
    }, 100);
    return () => window.clearInterval(t);
  }, [playing]);
  const playFrom = useCallback(
    (ms: number) => {
      const el = audio.current;
      if (!el) return;
      engine.pause();
      el.currentTime = Math.max(0, ms) / 1000;
      setPositionMs(Math.max(0, ms));
      void el.play().catch(() => undefined);
    },
    [engine],
  );
  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    trial.current = null;
    if (el.paused) {
      engine.pause();
      void el.play().catch(() => undefined);
    } else el.pause();
  };
  const trySkip = (b: Span) => {
    // Lands where the player's own skip does: a few seconds before the break's end.
    const to = adSkipTarget(b);
    trial.current = { skip_at: b.start_ms, to, stop_at: Math.min(duration, b.end_ms + TRIAL_TAIL_MS) };
    // A break that opens the recording has nothing before it: start on the landing point.
    playFrom(b.start_ms <= 0 ? to : Math.max(0, b.start_ms - TRIAL_LEAD_MS));
  };
  const cycleSpeed = () => {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]!;
    setSpeed(next);
    if (audio.current) audio.current.playbackRate = next;
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPick(null);
      if (e.key !== " " || (e.target as HTMLElement).closest("button, a, input, textarea")) return;
      e.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const scroller = useRef<HTMLDivElement>(null);
  const reveal = useCallback((token: number) => {
    scroller.current?.querySelector(`[data-i="${token}"]`)?.scrollIntoView({ block: "center" });
  }, []);
  // A place chosen while picking: a tapped word or silence, or where the audio is stopped.
  const choose = useCallback(
    (to: Point, token: number | null) => {
      if (!pick) return;
      if (pick.kind === "new") {
        if (pick.first === null) return setPick({ kind: "new", first: { ...to, token } });
        commit(addBreak(breaks, pick.first, to, duration));
        return setPick(null);
      }
      const moved = moveEdge(breaks, pick.index, pick.kind, to, duration);
      if (!moved) return toast(pick.kind === "start" ? "Past the end" : "Before the start");
      commit(moved);
      setPick(null);
    },
    [pick, breaks, duration, commit, toast],
  );
  const onToken = useCallback(
    (i: number) => {
      if (pick) return choose(pointAtToken(tokens, i, duration), i);
      trial.current = null;
      playFrom(tokens[i]!.start_ms);
    },
    [pick, tokens, duration, choose, playFrom],
  );
  const seekLine = (ms: number) => {
    trial.current = null;
    if (audio.current) audio.current.currentTime = ms / 1000;
    setPositionMs(ms);
    reveal(Math.max(0, tokenAt(tokens, ms)));
  };

  // The word being spoken is marked straight on the page: re-rendering every word ten times a second would not keep up.
  const now = tokenAt(tokens, positionMs);
  useEffect(() => {
    const el = scroller.current?.querySelector(`[data-i="${now}"]`);
    el?.classList.add("w-now");
    return () => el?.classList.remove("w-now");
  }, [now, blocks]);

  const prompt = pick === null ? null : pick.kind === "end" || (pick.kind === "new" && pick.first !== null) ? "Tap last word" : "Tap first word";
  return (
    <div className={`screen ads-review${pick ? " is-picking" : ""}`}>
      <Head title={ep.title} eyebrow={ep.show_title} backTo={`/ads/shows/${ep.feed_id}`}>
        {saving === "failed" && <span className="ads-state ads-state--failed">Not saved</span>}
        {state !== "none" && (
          <button className="btn btn--ghost" onClick={() => void reset()}>
            Reset
          </button>
        )}
      </Head>
      <audio ref={audio} src={ep.asset.audio_url} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} />
      <Timeline duration={duration} detected={detected} breaks={breaks} positionMs={positionMs} onSeek={seekLine} />
      <div className="ads-review__scroll" ref={scroller}>
        <Page tokens={tokens} blocks={blocks} detected={detected} pick={pick} first={pick?.kind === "new" ? (pick.first?.token ?? null) : null} onToken={onToken} onPick={setPick} onTry={trySkip} onRemove={(i) => commit(breaks.filter((_, k) => k !== i))} />
      </div>
      <footer className="ads-bar">
        {prompt ? (
          <>
            <button className="icon-btn ads-bar__play" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
              <Icon name={playing ? "pause" : "play"} size={30} />
            </button>
            <span className="ads-bar__prompt">{prompt}</span>
            <button className="btn btn--soft tnum" onClick={() => choose(pointAtMs(positionMs), null)} aria-label={`Use ${clock(positionMs)}, where the audio is`}>
              At {clock(positionMs)}
            </button>
            <button className="btn btn--soft" onClick={() => setPick(null)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button className="icon-btn ads-bar__play" onClick={toggle} aria-label={playing ? "Pause" : "Play"}>
              <Icon name={playing ? "pause" : "play"} size={30} />
            </button>
            <span className="ads-bar__time tnum">{clock(positionMs)}</span>
            <button className="btn btn--soft tnum" onClick={cycleSpeed} aria-label={`Speed ${speed}×`}>
              {speed}×
            </button>
            <span className="ads-bar__gap" />
            {history.length > 0 && (
              <button className="btn btn--soft" onClick={undo}>
                Undo
              </button>
            )}
            <button className="btn btn--soft" onClick={() => setPick({ kind: "new", first: null })}>
              Add ad
            </button>
            {state === "reviewed" ? (
              ep.next_id ? (
                <button className="btn btn--accent" onClick={() => navigate(`/ads/episodes/${ep.next_id}`, { replace: true })}>
                  Next
                </button>
              ) : (
                <span className="ads-state ads-state--reviewed">Done</span>
              )
            ) : (
              <button className="btn btn--accent" onClick={done}>
                Done
              </button>
            )}
          </>
        )}
      </footer>
    </div>
  );
}

/** The whole recording as one line: the detector's breaks above, the owner's below, and where the audio is. */
function Timeline({ duration, detected, breaks, positionMs, onSeek }: { duration: number; detected: Span[]; breaks: Span[]; positionMs: number; onSeek: (ms: number) => void }) {
  const pct = (ms: number) => `${(100 * ms) / Math.max(1, duration)}%`;
  const lane = (spans: Span[], kind: string) => (
    <div className={`ads-line__lane ads-line__lane--${kind}`}>
      {spans.map((b) => (
        <i key={b.start_ms} style={{ left: pct(b.start_ms), width: pct(b.end_ms - b.start_ms) }} />
      ))}
    </div>
  );
  return (
    <div className="ads-line">
      <div className="ads-line__names" aria-hidden>
        <span>Detector</span>
        <span>Yours</span>
      </div>
      <div
        className="ads-line__track"
        role="slider"
        tabIndex={0}
        aria-label="Position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration / 1000)}
        aria-valuenow={Math.round(positionMs / 1000)}
        aria-valuetext={clock(positionMs)}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          onSeek(Math.round(duration * Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))));
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") onSeek(Math.max(0, positionMs - 10_000));
          if (e.key === "ArrowRight") onSeek(Math.min(duration, positionMs + 10_000));
        }}
      >
        {lane(detected, "detected")}
        {lane(breaks, "own")}
        <div className="ads-line__now" style={{ left: pct(positionMs) }} />
      </div>
      <span className="ads-line__end tnum">{clock(duration)}</span>
    </div>
  );
}

type PageProps = {
  tokens: Token[]; blocks: Block[]; detected: Span[]; pick: Pick | null; first: number | null;
  onToken: (i: number) => void; onPick: (p: Pick | null) => void; onTry: (b: Span) => void; onRemove: (index: number) => void;
};

/** The transcript, cut into the show and its ad breaks. Every word and silence can be tapped (one handler for all). */
const Page = memo(function Page({ tokens, blocks, detected, pick, first, onToken, onPick, onTry, onRemove }: PageProps) {
  const words = (block: Block) =>
    block.paragraphs.map((p) => (
      <p key={p.from}>
        <time>{clock(p.start_ms)}</time>
        {tokens.slice(p.from, p.to).map((t, k) => {
          const i = p.from + k;
          // Dotted under what the detector calls an ad and the owner does not.
          const cls = `${t.gap ? "ads-gap" : "w"}${block.ad < 0 && breakAt(detected, t.start_ms) >= 0 ? " ads-suspect" : ""}${i === first ? " ads-picked" : ""}`;
          return t.gap ? (
            <button key={i} data-i={i} className={cls}>
              No words · {spanLength(t.end_ms - t.start_ms)}
            </button>
          ) : (
            <span key={i} data-i={i} className={cls}>
              {t.text}{" "}
            </span>
          );
        })}
      </p>
    ));
  return (
    <div
      className="transcript ads-page"
      onClick={(e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
        if (el) onToken(Number(el.dataset.i));
      }}
    >
      {blocks.map((block) =>
        block.ad < 0 ? (
          <div key={`show-${block.start_ms}`} className="ads-show">
            {words(block)}
          </div>
        ) : (
          <section key={`ad-${block.start_ms}`} className="ads-block" aria-label={`Ad at ${clock(block.start_ms)}`}>
            <header className="ads-block__head">
              <span className="ads-block__time tnum">
                {clock(block.start_ms)} – {clock(block.end_ms)}
              </span>
              <span className="ads-block__len tnum">{spanLength(block.end_ms - block.start_ms)}</span>
              <div className="ads-block__actions">
                <button className="btn btn--soft" onClick={() => onTry(block)}>
                  Try skip
                </button>
                <button className={`btn btn--soft${pick?.kind === "start" && pick.index === block.ad ? " is-on" : ""}`} onClick={() => onPick({ kind: "start", index: block.ad })}>
                  Start
                </button>
                <button className={`btn btn--soft${pick?.kind === "end" && pick.index === block.ad ? " is-on" : ""}`} onClick={() => onPick({ kind: "end", index: block.ad })}>
                  End
                </button>
                <button className="btn btn--soft btn--danger" onClick={() => onRemove(block.ad)}>
                  Not an ad
                </button>
              </div>
            </header>
            {words(block)}
          </section>
        ),
      )}
    </div>
  );
});
