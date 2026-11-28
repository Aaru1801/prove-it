// Browser exam engine. It connects to the ElevenLabs examiner, runs the exam and reports every
// change. It draws nothing: a UI subscribes with engine.on(...) and calls engine.start(...).
// The contract is documented in README.md.
import { Conversation, stripAudioTags, type TextConversation, type VoiceConversation } from "@elevenlabs/client";
import { Exam, MIN_WORDS, clean, locateQuote, looksLikeProse, wordCount, type Claim, type Report, type TranscriptLine } from "./exam";
import { SAMPLE_ESSAY } from "./sample";

export type Phase = "idle" | "connecting" | "reading" | "live" | "wrapping" | "done" | "error";

export interface ClaimView extends Claim {
  /** [start, end) offsets of the claim's quote inside the essay, for highlighting. null if not found. */
  range: [number, number] | null;
}

export interface Snapshot {
  phase: Phase;
  essay: string;
  studentName: string;
  claims: ClaimView[];
  currentId: string | null;
  timeLimitSec: number;
  secondsLeft: number;
  /** "speaking" while the examiner talks, "listening" while it is the student's turn. */
  mode: "speaking" | "listening";
  micMuted: boolean;
  examinerLine: string;
  studentLine: string;
  transcript: TranscriptLine[];
  report: Report | null;
  error: string | null;
}

export interface StartOptions {
  essay: string;
  studentName?: string;
  claimCount?: number;
  timeLimitSec?: number;
  /** Quotes of claims to retest. The examiner tests exactly these. */
  retest?: string[];
  /** Run over text instead of voice: no mic, no audio. For tests and typed answers. */
  textOnly?: boolean;
  /** Default "websocket". The SDK's WebRTC path (v1.38) throws when the speaker's sample rate needs resampling. */
  connectionType?: "webrtc" | "websocket";
  /** Mute the mic while the examiner talks, so room noise can't interrupt it. Default true. */
  noiseGuard?: boolean;
}

export interface Draft {
  essay: string;
  studentName: string;
  claimCount?: number;
  timeLimitSec?: number;
}

export interface RemoteCommand {
  action: "start" | "stop";
  useSample?: boolean;
  /** Text to examine (e.g. from the user's clipboard or screen, via VoiceOS). */
  essay?: string;
  /** Claim quotes to retest. */
  retest?: string[];
  studentName?: string;
  claimCount?: number;
  timeLimitSec?: number;
}

interface Config {
  agentId: string;
  claimCount: number;
  timeLimitSec: number;
}

interface EngineEvents {
  change: Snapshot;
  claims: ClaimView[];
  marked: ClaimView;
  /** The examiner found the answer shaky and is asking one sharper question on this claim. */
  probing: ClaimView;
  line: TranscriptLine;
  done: Report;
  error: string;
  remote: RemoteCommand;
}

const FALLBACK_CONFIG: Config = { agentId: "", claimCount: 4, timeLimitSec: 150 };
const START_TIMEOUT_MS = 20_000; // the examiner must put the claims up within this
const GRACE_AFTER_TIME_UP_MS = 25_000; // then the app ends the exam itself
const CLOSE_AFTER_FINISH_MS = 9_000; // longest wait for the closing line to finish

const ACTIVE: Phase[] = ["connecting", "reading", "live", "wrapping"];

const blank = (): Snapshot => ({
  phase: "idle",
  essay: "",
  studentName: "",
  claims: [],
  currentId: null,
  timeLimitSec: FALLBACK_CONFIG.timeLimitSec,
  secondsLeft: FALLBACK_CONFIG.timeLimitSec,
  mode: "listening",
  micMuted: false,
  examinerLine: "",
  studentLine: "",
  transcript: [],
  report: null,
  error: null,
});

export class ProveItEngine {
  private s: Snapshot = blank();
  private exam: Exam | null = null;
  private conv: VoiceConversation | TextConversation | null = null;
  private run = 0;
  private textOnly = false;
  private noiseGuard = true;
  private userMuted = false;
  private closingHeard = false;
  private closingSpoken = false;
  private endsAt: number | null = null;
  private ranges = new Map<string, [number, number] | null>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private tick: ReturnType<typeof setInterval> | undefined;
  private listeners = new Map<keyof EngineEvents, Set<(payload: never) => void>>();
  private cfg: Promise<Config> | null = null;
  private last: StartOptions | null = null;
  private draft: Draft = { essay: "", studentName: "" };
  private stateTimer: ReturnType<typeof setTimeout> | undefined;

  // ---- subscribing -------------------------------------------------------------------

  on<K extends keyof EngineEvents>(event: K, fn: (payload: EngineEvents[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as (payload: never) => void);
    return () => set.delete(fn as (payload: never) => void);
  }

  snapshot(): Snapshot {
    return this.s;
  }

  get active(): boolean {
    return ACTIVE.includes(this.s.phase);
  }

  /** Microphone level, 0 to 1. Poll it each animation frame for a live meter. */
  inputLevel(): number {
    return this.conv && !this.textOnly ? this.conv.getInputVolume() : 0;
  }

  /** Examiner voice level, 0 to 1. */
  outputLevel(): number {
    return this.conv && !this.textOnly ? this.conv.getOutputVolume() : 0;
  }

  // ---- controlling -------------------------------------------------------------------

  async start(opts: StartOptions): Promise<void> {
    if (this.active) return;
    const essay = (opts.essay ?? "").trim();
    if (wordCount(essay) < MIN_WORDS) {
      this.fail(`Paste at least a paragraph (${MIN_WORDS} words or more) so there is something to defend.`);
      return;
    }
    if (!looksLikeProse(essay)) {
      this.fail("This doesn't read like an essay yet. Paste real sentences in English so the examiner has claims to ask about.");
      return;
    }
    const run = ++this.run;
    const cfg = await this.config();
    if (run !== this.run) return;
    if (!cfg.agentId) {
      this.fail("No examiner is set up here. Add ELEVENLABS_AGENT_ID to .env and restart the server.");
      return;
    }
    const claimCount = clampInt(opts.claimCount ?? cfg.claimCount, 1, 8);
    const timeLimitSec = clampInt(opts.timeLimitSec ?? cfg.timeLimitSec, 30, 900);
    const studentName = clean(opts.studentName, 40);
    const retest = (opts.retest ?? []).map((q) => clean(q, 600)).filter(Boolean);

    this.last = { ...opts, essay, studentName, claimCount, timeLimitSec };
    this.exam = new Exam({ studentName, claimCount: retest.length || claimCount, timeLimitSec });
    this.textOnly = !!opts.textOnly;
    this.noiseGuard = opts.noiseGuard ?? true;
    this.userMuted = false;
    this.closingHeard = this.closingSpoken = false;
    this.endsAt = null;
    this.ranges.clear();
    this.clearTimers();
    this.s = { ...blank(), phase: "connecting", essay, studentName, timeLimitSec, secondsLeft: timeLimitSec };
    this.changed();

    if (!this.textOnly) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((t) => t.stop());
      } catch {
        if (run === this.run) this.fail("The microphone is blocked. Allow it in the browser, then try again.");
        return;
      }
      if (run !== this.run) return;
    }

    let conv: VoiceConversation | TextConversation;
    try {
      conv = await Conversation.startSession({
        agentId: cfg.agentId,
        ...(this.textOnly ? { textOnly: true } : { connectionType: opts.connectionType ?? "websocket" }),
        dynamicVariables: {
          essay,
          student_name: studentName || "the student",
          claim_count: retest.length || claimCount,
          retest: retest.length ? retest.map((q, i) => `${i + 1}. ${q}`).join("\n") : "none",
        },
        clientTools: {
          set_claims: (p: unknown) => (run === this.run ? this.onSetClaims(run, p) : STALE),
          mark_claim: (p: unknown) => (run === this.run ? this.onMarkClaim(p) : STALE),
          finish_exam: (p: unknown) => (run === this.run ? this.onFinish(run, p) : STALE),
        },
        onMessage: ({ message, role }) => run === this.run && this.onMessage(run, message, role),
        onModeChange: ({ mode }) => run === this.run && this.onModeChange(run, mode),
        onDisconnect: (d) => run === this.run && this.onDisconnect(run, d.reason === "error" ? d.message : ""),
        onError: (message) => console.warn("[proveit] examiner error:", message),
      });
    } catch (err) {
      if (run === this.run) this.fail(`Couldn't reach the examiner: ${errorText(err)}`);
      return;
    }
    if (run !== this.run) {
      void conv.endSession().catch(() => {});
      return;
    }
    this.conv = conv;
    this.set({ phase: "reading" });
    this.applyMute();
    conv.sendUserMessage("I'm ready.");
    this.later(START_TIMEOUT_MS, () => {
      if (run === this.run && this.s.phase === "reading") this.fail("The examiner couldn't find claims to test in this text. Paste a real essay and try again.");
    });
    track("exam_started", { claimCount, timeLimitSec, words: wordCount(essay), retest: retest.length > 0, textOnly: this.textOnly });
    this.postState();
  }

  /** Ends the exam now. Claims already marked are kept in the report; the rest are "untested". */
  async stop(): Promise<void> {
    if (!this.active) return;
    if (this.exam?.claims.length) {
      this.finalize(this.run);
      return;
    }
    this.run++;
    this.clearTimers();
    await this.endConversation();
    this.s = { ...blank(), essay: this.s.essay, studentName: this.s.studentName };
    this.changed();
    this.postState();
  }

  /** Back to idle for a new exam. Keeps the draft. */
  reset(): void {
    if (this.active) return;
    this.s = blank();
    this.changed();
    this.postState();
  }

  /** Starts a new exam on the claims the last report marked shaky or failed. */
  async retest(): Promise<void> {
    const report = this.s.report;
    if (!report || !this.last) return;
    const weak = report.claims.filter((c) => c.status === "shaky" || c.status === "fail").map((c) => c.quote);
    if (!weak.length) return;
    await this.start({ ...this.last, retest: weak });
  }

  /** Sends a typed answer (works in voice mode too, e.g. if the mic fails). */
  sendText(text: string): void {
    const t = clean(text, 1000);
    if (!t || !this.conv || !this.exam || !this.active) return;
    this.conv.sendUserMessage(t);
    this.addLine("student", t);
  }

  setMicMuted(muted: boolean): void {
    this.userMuted = muted;
    this.applyMute();
  }

  /** What a voice command should start: the UI calls this whenever the essay or name changes. */
  setDraft(d: Partial<Draft>): void {
    this.draft = { ...this.draft, ...d };
    this.postStateSoon();
  }

  /** Listens for VoiceOS commands relayed by the server. Returns a function that stops listening.
   *  `defaults` apply to exams it starts, e.g. { textOnly: true } for typed answers. */
  connectRemote(url = "/api/events", defaults: Partial<StartOptions> = {}): () => void {
    const es = new EventSource(url);
    es.onmessage = (e) => {
      let cmd: RemoteCommand;
      try {
        cmd = JSON.parse(e.data);
      } catch {
        return;
      }
      this.emit("remote", cmd);
      if (cmd.action === "stop") void this.stop();
      if (cmd.action === "start" && !this.active) {
        const given = cmd.essay && wordCount(cmd.essay) >= MIN_WORDS ? cmd.essay : null;
        const useDraft = !cmd.useSample && wordCount(this.draft.essay) >= MIN_WORDS;
        void this.start({
          ...defaults,
          essay: given ?? (useDraft ? this.draft.essay : SAMPLE_ESSAY),
          studentName: cmd.studentName ?? this.draft.studentName,
          claimCount: cmd.claimCount ?? this.draft.claimCount,
          timeLimitSec: cmd.timeLimitSec ?? this.draft.timeLimitSec,
          retest: cmd.retest,
        });
      }
    };
    this.postState();
    return () => es.close();
  }

  // ---- agent tool calls --------------------------------------------------------------

  private onSetClaims(run: number, params: unknown): string {
    const exam = this.exam!;
    const result = exam.setClaims(params);
    if (exam.claims.length && this.s.phase === "reading") {
      for (const c of exam.claims) this.ranges.set(c.id, locateQuote(this.s.essay, c.quote));
      this.endsAt = Date.now() + this.s.timeLimitSec * 1000;
      this.startClock(run);
      this.set({ phase: "live", ...this.examView() });
      this.emit("claims", this.s.claims);
      this.postState();
    }
    return result;
  }

  private onMarkClaim(params: unknown): string {
    const exam = this.exam!;
    const before = new Map(exam.claims.map((c) => [c.id, `${c.status}/${!!c.probed}`]));
    const result = exam.markClaim(params);
    const touched = exam.claims.find((c) => before.get(c.id) !== `${c.status}/${!!c.probed}`);
    this.set(this.examView());
    if (touched?.status === "pending") {
      this.emit("probing", this.view(touched));
    } else if (touched) {
      this.emit("marked", this.view(touched));
      track("claim_marked", { status: touched.status, probed: !!touched.probed });
    }
    this.postState();
    return result;
  }

  private onFinish(run: number, params: unknown): string {
    const result = this.exam!.finish(params);
    this.set({ phase: "wrapping", ...this.examView() });
    this.later(CLOSE_AFTER_FINISH_MS, () => this.finalize(run));
    return result;
  }

  // ---- conversation events -----------------------------------------------------------

  private onMessage(run: number, message: string, role: "user" | "agent"): void {
    const text = stripAudioTags(message).trim();
    if (!text) return;
    this.addLine(role === "agent" ? "examiner" : "student", text);
    if (role === "agent" && this.exam?.finished) {
      this.closingHeard = true;
      if (this.textOnly) this.later(800, () => this.finalize(run));
      else if (this.s.mode === "speaking") this.closingSpoken = true;
    }
  }

  private onModeChange(run: number, mode: "speaking" | "listening"): void {
    this.set({ mode });
    this.applyMute();
    if (!this.closingHeard) return;
    if (mode === "speaking") this.closingSpoken = true;
    else if (this.closingSpoken) this.later(300, () => this.finalize(run));
  }

  private onDisconnect(run: number, reason: string): void {
    this.conv = null;
    if (!this.active) return;
    if (this.exam?.claims.length) this.finalize(run);
    else this.fail(`The examiner hung up before the exam started${reason ? `: ${reason}` : "."}`);
  }

  // ---- internals -------------------------------------------------------------------------

  private startClock(run: number): void {
    clearInterval(this.tick);
    this.tick = setInterval(() => {
      const exam = this.exam;
      if (!exam || run !== this.run) return;
      const left = exam.secondsLeft();
      if (left !== this.s.secondsLeft) this.set({ secondsLeft: left });
      if (left === 0 && !exam.timeUp && !exam.finished) {
        this.conv?.sendContextualUpdate(exam.expire());
        this.later(GRACE_AFTER_TIME_UP_MS, () => this.finalize(run));
      }
    }, 250);
  }

  private finalize(run: number): void {
    if (run !== this.run || !this.exam || this.s.phase === "done" || this.s.phase === "error" || this.s.phase === "idle") return;
    this.clearTimers();
    const exam = this.exam;
    if (!exam.finished) exam.abandon();
    const report = exam.report();
    this.set({ phase: "done", report, ...this.examView(), secondsLeft: exam.secondsLeft() });
    this.emit("done", report);
    track("exam_finished", { ...report.score, durationSec: report.durationSec });
    void this.endConversation();
    void fetch("/api/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...report, essay: this.s.essay }),
    }).catch(() => {});
    this.postState();
  }

  private fail(message: string): void {
    this.run++;
    this.clearTimers();
    void this.endConversation();
    this.set({ phase: "error", error: message });
    this.emit("error", message);
    this.postState();
  }

  private async endConversation(): Promise<void> {
    const conv = this.conv;
    this.conv = null;
    if (conv) await conv.endSession().catch(() => {});
  }

  private applyMute(): void {
    const muted = this.userMuted || (this.noiseGuard && this.s.mode === "speaking");
    if (this.conv && !this.textOnly) this.conv.setMicMuted(muted);
    if (muted !== this.s.micMuted) this.set({ micMuted: muted });
  }

  private addLine(role: TranscriptLine["role"], text: string): void {
    const exam = this.exam;
    if (!exam) return;
    exam.addLine(role, text);
    const line = exam.transcript[exam.transcript.length - 1];
    this.set({
      transcript: [...exam.transcript],
      ...(role === "examiner" ? { examinerLine: line.text } : { studentLine: line.text }),
    });
    this.emit("line", line);
  }

  private view(c: Claim): ClaimView {
    return { ...c, range: this.ranges.get(c.id) ?? null };
  }

  private examView(): Pick<Snapshot, "claims" | "currentId"> {
    const exam = this.exam!;
    return { claims: exam.claims.map((c) => this.view(c)), currentId: exam.finished ? null : (exam.current?.id ?? null) };
  }

  private set(patch: Partial<Snapshot>): void {
    this.s = { ...this.s, ...patch };
    this.changed();
  }

  private changed(): void {
    this.emit("change", this.s);
  }

  private emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]): void {
    for (const fn of this.listeners.get(event) ?? []) {
      try {
        (fn as (p: EngineEvents[K]) => void)(payload);
      } catch (err) {
        console.error(`[proveit] ${event} listener failed`, err);
      }
    }
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    clearInterval(this.tick);
    this.tick = undefined;
  }

  private config(): Promise<Config> {
    // Relative, so the static site under /prove-it/ reads its own api/config (written by scripts/build-site.ts).
    this.cfg ??= fetch("api/config")
      .then((r) => (r.ok ? r.json() : FALLBACK_CONFIG))
      .then((c: Partial<Config>) => ({ ...FALLBACK_CONFIG, ...c }))
      .catch(() => FALLBACK_CONFIG);
    return this.cfg;
  }

  private postStateSoon(): void {
    clearTimeout(this.stateTimer);
    this.stateTimer = setTimeout(() => this.postState(), 300);
  }

  /** Tells the server what is happening, so VoiceOS can answer "how am I doing?". */
  private postState(): void {
    clearTimeout(this.stateTimer);
    const s = this.s;
    void fetch("/api/state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phase: s.phase,
        studentName: s.studentName || this.draft.studentName,
        draftWords: wordCount(this.draft.essay),
        claims: s.claims.map(({ id, title, status, probed }) => ({ id, title, status, probed: !!probed })),
        currentId: s.currentId,
        endsAt: s.phase === "live" || s.phase === "wrapping" ? this.endsAt : null,
        timeLimitSec: s.timeLimitSec,
        score: s.report?.score ?? null,
        error: s.error,
      }),
    }).catch(() => {});
  }
}

const STALE = "The exam is over. Say nothing more.";

function clampInt(n: unknown, min: number, max: number): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Sends a PostHog event if the page loaded PostHog; does nothing otherwise. */
function track(event: string, props: Record<string, unknown>): void {
  (globalThis as { posthog?: { capture?: (e: string, p: Record<string, unknown>) => void } }).posthog?.capture?.(event, props);
}
