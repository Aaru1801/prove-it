import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { ProveItEngine, type ClaimView, type Snapshot } from "../lib/engine";
import { MIN_WORDS, locateQuote, looksLikeProse, wordCount, type Claim } from "../lib/exam";
import { SAMPLE_ESSAY } from "../lib/sample";
import { PenMark, STATUS_LABEL } from "./marks";
import { Orb } from "./orb";
import { MarkedPaper, PaperEditor, kindOf } from "./paper";

export const engine = new ProveItEngine();

// ?text=1 runs exams over typed answers (no mic): a fallback for loud rooms and for testing.
// ?conn=webrtc opts back into the SDK's WebRTC voice path.
const params = new URLSearchParams(location.search);
const TEXT_ONLY = params.get("text") === "1";
const CONNECTION = params.get("conn") === "webrtc" ? "webrtc" : "websocket";
// ?demo=handin|exam|report[&id=r...] shows a screen from a saved report, for screenshots and the demo video.
const DEMO = params.get("demo");

const subscribe = (cb: () => void) => engine.on("change", cb);
const read = () => engine.snapshot();
const useExam = () => useSyncExternalStore(subscribe, read);

const CLAIM_OPTIONS = [3, 4, 5];
const TIME_OPTIONS = [
  { sec: 90, label: "1:30" },
  { sec: 150, label: "2:30" },
  { sec: 240, label: "4:00" },
];

// The event's sponsors, as white logos made from events.cantutor.ai's files (public/art/sponsor-*.png).
// h is each logo's height in px, chosen so every logo carries about the same visual weight.
const SPONSORS: { name: string; file: string; h: number }[] = [
  { name: "Units", file: "units", h: 22 },
  { name: "Plyxl", file: "plyxl", h: 22.8 },
  { name: "PostHog", file: "posthog", h: 17.3 },
  { name: "VoiceOS", file: "voiceos", h: 19.2 },
  { name: "CANtutor AI", file: "cantutor", h: 26 },
  { name: "Advance Labs", file: "advancelabs", h: 26 },
  { name: "Front Row Ventures", file: "frontrow", h: 24.4 },
  { name: "Nimble", file: "nimbleway", h: 15.3 },
  { name: "Sip & Scale", file: "sipnscale", h: 26 },
  { name: "LightWork Energy", file: "lightwork", h: 20 },
  { name: "ChipFoundry", file: "chipfoundry", h: 18.3 },
  { name: "Fly.io", file: "flyio", h: 22.4 },
  { name: "Whimsical", file: "whimsical", h: 17.9 },
  { name: "PCBWay", file: "pcbway", h: 20.4 },
  { name: "Hetzner", file: "hetzner", h: 13.7 },
  { name: "BuildBane", file: "buildbane", h: 26 },
  { name: "Novu Systems", file: "novu", h: 20.6 },
  { name: "Unbound", file: "unbound", h: 12.6 },
];

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.max(0, sec) % 60).padStart(2, "0")}`;

export function App() {
  if (DEMO === "exam" || DEMO === "report") return <Demo kind={DEMO} />;
  return <Live />;
}

function Demo({ kind }: { kind: "exam" | "report" }) {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  useEffect(() => {
    document.documentElement.style.setProperty("--p", "1");
    const id = params.get("id");
    fetch(id ? `/api/report/${id}` : "/api/report/latest")
      .then((r) => r.json())
      .then((r) => {
        const essay: string = r.essay ?? SAMPLE_ESSAY;
        const claims: ClaimView[] = (r.claims ?? []).map((c: Claim, i: number) => ({
          ...c,
          // Mid-exam: the first two claims are marked, the third is being asked, the rest wait.
          status: kind === "exam" ? (i < 2 ? c.status : "pending") : c.status,
          probed: kind === "exam" ? false : c.probed,
          range: locateQuote(essay, c.quote),
        }));
        const transcript = kind === "exam" ? (r.transcript ?? []).slice(0, 5) : (r.transcript ?? []);
        const lastExaminer = [...transcript].reverse().find((l: { role: string }) => l.role === "examiner");
        setSnap({
          phase: kind === "exam" ? "live" : "done",
          essay,
          studentName: r.studentName ?? "",
          claims,
          currentId: kind === "exam" ? (claims[2]?.id ?? null) : null,
          timeLimitSec: 150,
          secondsLeft: kind === "exam" ? 94 : 0,
          mode: "listening",
          micMuted: false,
          examinerLine: lastExaminer?.text ?? "",
          studentLine: "",
          transcript,
          report: kind === "report" ? r : null,
          error: null,
        });
      });
  }, [kind]);
  if (!snap) return null;
  return kind === "exam" ? <Exam s={snap} /> : <Report s={snap} onNew={() => {}} />;
}

function Live() {
  const s = useExam();
  const [essay, setEssay] = useState(DEMO === "handin" ? SAMPLE_ESSAY : "");
  const [name, setName] = useState(DEMO === "handin" ? "Ana" : "");
  const [claimCount, setClaimCount] = useState(4);
  const [timeLimitSec, setTimeLimitSec] = useState(150);
  const essayNow = useRef(essay);
  essayNow.current = essay;

  useEffect(() => {
    engine.setDraft({ essay, studentName: name, claimCount, timeLimitSec });
  }, [essay, name, claimCount, timeLimitSec]);

  // VoiceOS can start an exam, on given text or the sample: show that text on the sheet.
  useEffect(() => {
    if (params.has("shot")) return; // screenshots: no live connection, so headless browsers can finish loading
    if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) return; // the command stream lives on the local server (bun server.ts), not on static hosting
    const stop = engine.connectRemote("/api/events", { textOnly: TEXT_ONLY, connectionType: CONNECTION });
    const off = engine.on("remote", (cmd) => {
      if (cmd.action !== "start") return;
      if (cmd.essay) setEssay(cmd.essay);
      else if (cmd.useSample || wordCount(essayNow.current) < MIN_WORDS) setEssay(SAMPLE_ESSAY);
      if (cmd.studentName) setName(cmd.studentName);
    });
    return () => {
      stop();
      off();
    };
  }, []);

  // If a start fails, the message lives in the hand-in panel below the fold: bring it into view.
  useEffect(() => {
    if (s.phase === "error") document.getElementById("hand-in")?.scrollIntoView({ block: "start" });
  }, [s.phase]);

  // The page is one dive into the fractal. On the landing, scrolling moves --p from 0 (zoomed out,
  // cream) to 1 (deep, veiled); the exam and report sit at full depth.
  const screen = s.phase === "done" && s.report ? "report" : s.phase !== "idle" && s.phase !== "error" ? "exam" : "setup";
  useEffect(() => {
    const root = document.documentElement;
    if (screen !== "setup") {
      root.style.setProperty("--p", "1");
      return;
    }
    // Browsers already deliver scroll events at most once per frame, so update straight away.
    const update = () => {
      const hero = document.querySelector<HTMLElement>(".landing");
      const span = (hero?.offsetHeight ?? window.innerHeight) * 0.85;
      root.style.setProperty("--p", Math.min(1, Math.max(0, window.scrollY / span)).toFixed(4));
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [screen]);

  if (s.phase === "done" && s.report) {
    return (
      <Report
        s={s}
        onNew={() => {
          engine.reset();
          setEssay("");
        }}
      />
    );
  }
  if (s.phase !== "idle" && s.phase !== "error") return <Exam s={s} />;

  const words = wordCount(essay);
  const prose = looksLikeProse(essay);
  const enough = words >= MIN_WORDS && prose;
  const start = () =>
    void engine.start({ essay: essay.trim(), studentName: name.trim(), claimCount, timeLimitSec, textOnly: TEXT_ONLY, connectionType: CONNECTION });
  const hint = !words || enough
    ? "Uses your microphone. Headphones help in a loud room."
    : words < MIN_WORDS
      ? `Add a little more: the examiner needs at least ${MIN_WORDS} words.`
      : "This doesn't read like an essay yet. Paste real sentences so there's something to defend.";

  const goToPaper = (focus: boolean) => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("hand-in")?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    if (focus) setTimeout(() => document.getElementById("essay")?.focus({ preventScroll: true }), reduce ? 0 : 450);
  };

  return (
    <div className="app is-setup">
      <Scene />
      <section className="landing" aria-labelledby="landing-title">
        <TopBar />
        <div className="landing-copy">
          <div className="event">
            <p className="event-name">Terminal X26 Hackathon – Prove It</p>
            <ul className="sponsors" aria-label="Terminal X26 sponsors">
              {SPONSORS.map((sp) => (
                <li key={sp.name}>
                  <img src={`art/sponsor-${sp.file}.png`} alt={sp.name} style={{ "--h": sp.h } as CSSProperties} />
                </li>
              ))}
            </ul>
          </div>
          <h1 id="landing-title">
            Hand in your essay.
            <br />
            Then defend it out loud.
          </h1>
          <p className="landing-lede">
            Every claim goes deeper than it looks. An examiner reads your work, picks the claims that matter and keeps asking why, so you find out what
            you actually understand.
          </p>
          <div className="landing-actions">
            <button className="btn btn-primary btn-lg" onClick={() => goToPaper(true)}>
              Hand in your essay
              <span className="btn-ico" aria-hidden="true">
                <ArrowDownIcon />
              </span>
            </button>
            <button
              className="btn btn-cloud btn-lg"
              onClick={() => {
                setEssay(SAMPLE_ESSAY);
                goToPaper(false);
              }}
            >
              Try the sample essay
            </button>
          </div>
          <p className="landing-hint">Hands-free with VoiceOS: hold Option + Control and say “prove it”.</p>
        </div>
      </section>

      <main className="page hand-in" id="hand-in">
        <header className="hand-in-head">
          <h2>Hand it in.</h2>
          <ol className="steps" aria-label="Steps">
            <Step n={1} done={enough} now={!enough} label="Paste your work" />
            <Step n={2} done={enough && !!name.trim()} now={enough && !name.trim()} label="Add your name" />
            <Step n={3} done={false} now={enough && !!name.trim()} label="Defend it out loud" />
          </ol>
        </header>
        <div className="stage">
          <PaperEditor value={essay} onChange={setEssay} name={name} words={words} enough={enough} />
          <aside className="panel setup">
            <div className="examiner-id">
              <Orb size={96} />
              <p>
                <strong>Your examiner</strong>
                One question per claim. If you're vague it follows up once, and it never gives hints.
              </p>
            </div>

            <label className="field">
              <span>Your name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="First name is fine" autoComplete="given-name" maxLength={40} />
            </label>

            <Choice label="Claims to defend" options={CLAIM_OPTIONS.map((n) => ({ value: n, label: String(n) }))} value={claimCount} onChange={setClaimCount} />
            <Choice label="Time" options={TIME_OPTIONS.map((t) => ({ value: t.sec, label: t.label }))} value={timeLimitSec} onChange={setTimeLimitSec} />

            <figure className="sample-q">
              <blockquote>“You wrote that the alliances turned a local quarrel into a world war. How?”</blockquote>
              <figcaption>The kind of question you'll get, about your own sentences.</figcaption>
            </figure>

            {s.phase === "error" && s.error && (
              <p className="alert" role="alert">
                {s.error}
              </p>
            )}

            <div className="actions">
              <button className="btn btn-primary btn-lg" onClick={start} disabled={!enough}>
                Start the exam
                <span className="btn-ico" aria-hidden="true">
                  <MicIcon off={false} />
                </span>
              </button>
              <button className="btn btn-quiet" onClick={() => setEssay(SAMPLE_ESSAY)}>
                Use a sample essay
              </button>
            </div>
            <p className={`fine${words && !enough ? " is-warn" : ""}`}>{hint}</p>
          </aside>
        </div>
      </main>
    </div>
  );
}

function Exam({ s }: { s: Snapshot }) {
  const low = s.phase === "live" && s.secondsLeft <= 20;
  return (
    <div className="app is-exam">
      <Scene />
      <TopBar
        center={s.studentName ? <span className="who">{s.studentName}'s oral exam</span> : <span className="who">Oral exam</span>}
        right={
          <>
            <span className={`timer${low ? " is-low" : ""}`} role="timer" aria-label={`${s.secondsLeft} seconds left`}>
              {clock(s.secondsLeft)}
            </span>
            <button className="btn btn-quiet" onClick={() => void engine.stop()}>
              End exam
            </button>
          </>
        }
      />
      <div className="timebar" aria-hidden="true">
        <i style={{ width: `${s.timeLimitSec ? (s.secondsLeft / s.timeLimitSec) * 100 : 100}%` }} />
      </div>
      <main className="stage stage-fill">
        <div className={`paper-wrap${s.phase === "reading" || s.phase === "connecting" ? " is-reading" : ""}`}>
          <MarkedPaper essay={s.essay} claims={s.claims} currentId={s.currentId} name={s.studentName} />
        </div>
        <Examiner s={s} />
      </main>
    </div>
  );
}

function Examiner({ s }: { s: Snapshot }) {
  const speaking = s.mode === "speaking";
  const yours = s.phase === "live" && !speaking;
  const current = s.claims.find((c) => c.id === s.currentId);
  const n = current ? s.claims.indexOf(current) + 1 : 0;
  const turn =
    s.phase === "connecting"
      ? "Connecting to your examiner"
      : s.phase === "reading"
        ? "Reading your essay"
        : s.phase === "wrapping"
          ? "That's the exam"
          : speaking
            ? "The examiner is asking"
            : current?.probed
              ? "Your turn. Go deeper this time."
              : "Your turn. Answer out loud.";

  return (
    <aside className="panel examiner">
      <div className="ex-head">
        <Orb size={120} active={speaking || s.phase === "reading"} getLevel={() => (speaking ? engine.outputLevel() : engine.inputLevel() * 0.7)} />
        <div className="ex-status" aria-live="polite">
          <p className={`turn${yours ? " is-yours" : ""}`}>{turn}</p>
          {current && (
            <p className="ex-claim">
              Claim {n} of {s.claims.length}: {current.title}
            </p>
          )}
          {yours && <MicMeter />}
        </div>
      </div>
      <Thread lines={s.transcript} />
      <AnswerBar live={s.phase === "live"} />
      <Tracker claims={s.claims} currentId={s.currentId} />
    </aside>
  );
}

function Thread({ lines }: { lines: Snapshot["transcript"] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  const lastExaminer = lines.map((l) => l.role).lastIndexOf("examiner");
  return (
    <div className="thread" ref={ref} aria-live="polite">
      {lines.length === 0 && <p className="thread-empty">The examiner's questions and your answers appear here.</p>}
      {lines.map((l, i) => (
        <p key={`${l.at}-${i}`} className={`msg is-${l.role}${i === lastExaminer ? " is-latest" : ""}`}>
          {l.text}
        </p>
      ))}
    </div>
  );
}

function AnswerBar({ live }: { live: boolean }) {
  const [muted, setMuted] = useState(false);
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState("");

  if (typing) {
    return (
      <form
        className="answer-bar"
        onSubmit={(e) => {
          e.preventDefault();
          engine.sendText(text);
          setText("");
        }}
      >
        <input className="type-input" autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Type your answer" aria-label="Type your answer" />
        <button className="btn btn-primary btn-sm" disabled={!text.trim() || !live}>
          Send
        </button>
        <button type="button" className="btn btn-quiet btn-sm" onClick={() => setTyping(false)}>
          Speak instead
        </button>
      </form>
    );
  }
  return (
    <div className="answer-bar">
      <button
        className={`icon-btn${muted ? " is-on" : ""}`}
        aria-pressed={muted}
        aria-label={muted ? "Unmute microphone" : "Mute microphone"}
        onClick={() => {
          engine.setMicMuted(!muted);
          setMuted(!muted);
        }}
      >
        <MicIcon off={muted} />
      </button>
      <span className="answer-hint">{muted ? "Microphone muted" : "Just talk. The examiner waits until you finish."}</span>
      <button className="btn btn-quiet btn-sm" onClick={() => setTyping(true)} disabled={!live}>
        Type instead
      </button>
    </div>
  );
}

function Tracker({ claims, currentId }: { claims: ClaimView[]; currentId: string | null }) {
  if (!claims.length) {
    return (
      <ol className="tracker is-empty" aria-label="Claims">
        {[0, 1, 2].map((i) => (
          <li key={i} className="tr tr-skeleton" />
        ))}
      </ol>
    );
  }
  return (
    <ol className="tracker" aria-label="Claims">
      {claims.map((c, i) => {
        const kind = kindOf(c, currentId);
        return (
          <li key={c.id} className={`tr is-${kind}`}>
            <span className="tr-mark">
              <PenMark key={kind} kind={kind} n={i + 1} />
            </span>
            <span className="tr-title">{c.title}</span>
            <span className="tr-state">{STATUS_LABEL[kind]}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Report({ s, onNew }: { s: Snapshot; onNew: () => void }) {
  const r = s.report!;
  const weak = r.claims.filter((c) => c.status === "fail" || c.status === "shaky");
  const groups: { key: string; title: string; items: Claim[] }[] = [
    { key: "fail", title: "You wrote these but couldn't explain them", items: r.claims.filter((c) => c.status === "fail") },
    { key: "shaky", title: "Shaky: you got part of the way", items: r.claims.filter((c) => c.status === "shaky") },
    { key: "pass", title: "Defended", items: r.claims.filter((c) => c.status === "pass") },
    { key: "untested", title: "Not reached before time ran out", items: r.claims.filter((c) => c.status === "untested") },
  ].filter((g) => g.items.length);
  const headline = r.score.total ? `You defended ${r.score.pass} of ${r.score.total} claims.` : "The exam ended before any claims were tested.";

  return (
    <div className="app is-report">
      <Scene />
      <TopBar
        right={
          <>
            <button className="btn btn-quiet" onClick={onNew}>
              Start a new essay
            </button>
            {weak.length > 0 && (
              <button className="btn btn-primary" onClick={() => void engine.retest()}>
                Retest the weak claims
                <span className="btn-ico" aria-hidden="true">
                  <RedoIcon />
                </span>
              </button>
            )}
          </>
        }
      />
      <main className="page">
        <header className="hero report-hero">
          <h1>{headline}</h1>
          {r.overall && <p className="lede">{r.overall}</p>}
          <p className="facts">
            <span>Took {clock(r.durationSec)}</span>
            <span>{weak.length ? `${weak.length} to work on` : "Nothing to work on"}</span>
          </p>
        </header>
        <div className="stage">
          <MarkedPaper essay={s.essay} claims={s.claims} currentId={null} name={s.studentName} />
          <aside className="panel findings">
            {groups.map((g) => (
              <section key={g.key} className={`group is-${g.key}`}>
                <h2>{g.title}</h2>
                {g.items.map((c) => (
                  <article key={c.id} className={`finding is-${c.status}`}>
                    <h3>
                      <span className="finding-mark">
                        <PenMark kind={c.status} />
                      </span>
                      {c.title}
                    </h3>
                    <blockquote>{c.quote}</blockquote>
                    {c.heard && (
                      <p className="said">
                        <span>You said</span>
                        {c.heard}
                      </p>
                    )}
                    {c.note && (
                      <p className="note">
                        <span>Examiner</span>
                        {c.note}
                      </p>
                    )}
                  </article>
                ))}
              </section>
            ))}
            <details className="transcript">
              <summary>Full transcript</summary>
              {r.transcript.map((l, i) => (
                <p key={i} className={`msg is-${l.role}`}>
                  {l.text}
                </p>
              ))}
            </details>
          </aside>
        </div>
      </main>
    </div>
  );
}

function TopBar({ center, right }: { center?: ReactNode; right?: ReactNode }) {
  return (
    <header className="topbar">
      <span className="brand">
        <BrandMark />
        Prove it
      </span>
      <div className="topbar-center">{center}</div>
      <div className="topbar-right">{right}</div>
    </header>
  );
}

function Choice<T extends number>({ label, options, value, onChange }: { label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <fieldset className="choice">
      <legend>{label}</legend>
      <div className="seg">
        {options.map((o) => (
          <label key={o.value} className={o.value === value ? "is-on" : ""}>
            <input type="radio" name={label} checked={o.value === value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function MicMeter() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      ref.current?.style.setProperty("--lvl", String(Math.min(1, engine.inputLevel() * 1.8)));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span ref={ref} className="meter" aria-hidden="true">
      {[0.45, 0.8, 1, 0.75, 0.5].map((k, i) => (
        <i key={i} style={{ ["--k" as string]: k }} />
      ))}
    </span>
  );
}

function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="3.5" y="2.5" width="17" height="19" rx="2.5" fill="var(--paper)" />
      <path d="M7 12.6c1.3 1 2.4 2.4 3.3 4.1 1.9-4.2 4.6-7.5 7.7-9.8" fill="none" stroke="var(--red)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function MicIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}

function ArrowDownIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M6 13l6 6 6-6" />
    </svg>
  );
}

function RedoIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 7v5h-5" />
      <path d="M19.4 12A7.5 7.5 0 1 1 17 6.6L20 9.5" />
    </svg>
  );
}

/** The valley behind every screen. CSS reads --p (0 to 1) to push in and veil it. */
function Scene() {
  return (
    <div className="scene" aria-hidden="true">
      <div className="scene-zoom">
        <img className="scene-art" src="art/valley.webp?v=1" alt="" />
      </div>
      <div className="scene-shade" />
      <div className="scene-veil" />
    </div>
  );
}

function Step({ n, done, now, label }: { n: number; done: boolean; now: boolean; label: string }) {
  return (
    <li className={done ? "is-done" : now ? "is-now" : ""} aria-current={now ? "step" : undefined}>
      <span className="step-n">
        {done ? (
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        ) : (
          n
        )}
      </span>
      {label}
    </li>
  );
}
