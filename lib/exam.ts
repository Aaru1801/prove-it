// The exam's state machine. The page and the headless simulator both drive it, so the agent
// gets the same instructions in both. The app, not the LLM, owns the exam state: every tool
// result tells the examiner exactly what to do next.

export type Verdict = "pass" | "shaky" | "fail";
export type ClaimStatus = Verdict | "pending" | "untested";

export interface Claim {
  id: string;
  title: string;
  quote: string;
  status: ClaimStatus;
  /** True once the examiner has asked its one sharper follow-up on this claim. */
  probed?: boolean;
  heard?: string;
  note?: string;
}

export interface TranscriptLine {
  role: "examiner" | "student";
  text: string;
  at: number;
}

export interface Score {
  pass: number;
  shaky: number;
  fail: number;
  untested: number;
  total: number;
}

export interface Report {
  id: string;
  createdAt: string;
  studentName: string;
  durationSec: number;
  overall: string;
  claims: Claim[];
  score: Score;
  transcript: TranscriptLine[];
}

export interface ExamOptions {
  studentName: string;
  claimCount: number;
  timeLimitSec: number;
  now?: () => number;
}

const VERDICTS = new Set<string>(["pass", "shaky", "fail"]);

/** The examiner's one follow-up on a vague answer, in rotation. */
const PROBES = ["Give me one specific example.", "But why would that matter?", "Explain how that actually works, in your own words."];

/** Shortest work worth examining. */
export const MIN_WORDS = 40;

export const wordCount = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

// The most common English words. Real prose is roughly a third of these; random typing has almost none.
const COMMON = new Set(
  "the of and a to in is was it for that on as with by be at this are from or but not have had his her they he she we you i an which their there were been has its one all would when who will more no if so can out up about what into than them then these some could other our also only after first how most over such because between through during before should those both each just like many may me my new now off own same very well while where why your".split(
    " ",
  ),
);

/** True if the text reads like sentences someone could be examined on, not keyboard mashing. */
export function looksLikeProse(text: string): boolean {
  const words = text.toLowerCase().match(/[a-z']+/g) ?? [];
  if (words.length < MIN_WORDS) return false;
  const common = words.filter((w) => COMMON.has(w)).length;
  return common / words.length >= 0.15;
}

export class Exam {
  claims: Claim[] = [];
  transcript: TranscriptLine[] = [];
  overall = "";
  startedAt: number | null = null;
  finishedAt: number | null = null;
  timeUp = false;
  finished = false;
  private probes = 0;
  private probedAt = new Map<string, number>();
  private probeLine = new Map<string, string>();
  private readonly now: () => number;

  constructor(readonly opts: ExamOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** The claim being examined: the first one without a verdict. */
  get current(): Claim | undefined {
    return this.claims.find((c) => c.status === "pending");
  }

  /** The clock starts when the claims arrive, not when the call connects. */
  secondsLeft(): number {
    if (this.startedAt === null) return this.opts.timeLimitSec;
    const used = ((this.finishedAt ?? this.now()) - this.startedAt) / 1000;
    return Math.max(0, Math.ceil(this.opts.timeLimitSec - used));
  }

  setClaims(params: unknown): string {
    if (this.claims.length) return `The claims are already on screen. Do not call set_claims again. ${this.nextInstruction()}`;
    const raw: unknown[] = Array.isArray((params as { claims?: unknown })?.claims) ? (params as { claims: unknown[] }).claims : [];
    const claims = raw
      .map((c) => ({ title: clean((c as Claim)?.title, 80), quote: clean((c as Claim)?.quote, 600) }))
      .filter((c) => c.title || c.quote)
      .slice(0, 8)
      .map((c, i): Claim => ({ id: `c${i + 1}`, title: c.title || `Claim ${i + 1}`, quote: c.quote, status: "pending" }));
    if (!claims.length) {
      return `No claims arrived. Call set_claims again with ${this.opts.claimCount} claims, each with an id, a title and a quote.`;
    }
    this.claims = claims;
    this.startedAt = this.now();
    const first = claims[0];
    const greet = this.opts.studentName ? `Greet ${this.opts.studentName} in one short sentence` : "Say hello in one short sentence";
    return `The ${claims.length} claims are on screen and the clock is running. Their ids are c1 to c${claims.length}, in the order you gave. ${greet}, then ask your first question, about c1 (${first.title}). They wrote: "${first.quote}"`;
  }

  markClaim(params: unknown): string {
    if (this.finished) return "The exam is over. Say nothing more.";
    const p = (params ?? {}) as Record<string, unknown>;
    const claim = this.find(p.claim_id);
    if (!claim) {
      return `There is no claim "${clean(p.claim_id, 20)}". The claims are ${this.claims.map((c) => c.id).join(", ")}. ${this.nextInstruction()}`;
    }
    const verdict = clean(p.verdict, 10).toLowerCase();
    if (!VERDICTS.has(verdict)) return `The verdict must be pass, shaky or fail. Call mark_claim again for ${claim.id}.`;
    const heard = clean(p.heard, 300);
    const answers = this.studentAnswers();
    // A follow-up was asked but not answered yet: never finalise early, ask it (again).
    if (claim.probed && claim.status === "pending" && !this.timeUp && this.probedAt.get(claim.id) === answers) {
      return `The student has not answered your follow-up on ${claim.id} yet, so there is nothing to mark. Say exactly this and nothing else: "${this.probeLine.get(claim.id)}"`;
    }
    // A shaky first answer earns exactly one sharper question. The app decides this, and hands
    // over the exact words, so the examiner never talks about its rubric or hints at the answer.
    if (verdict === "shaky" && !claim.probed && !this.timeUp && claim.status === "pending") {
      const line = PROBES[this.probes++ % PROBES.length];
      claim.probed = true;
      claim.heard = heard;
      this.probedAt.set(claim.id, answers);
      this.probeLine.set(claim.id, line);
      return `Saved as a first try on ${claim.id}. One follow-up is allowed: once the student has answered it, call mark_claim for ${claim.id} with your final verdict. Say exactly this and nothing else: "${line}"`;
    }
    claim.status = verdict as Verdict;
    claim.heard = heard || claim.heard;
    claim.note = clean(p.note, 400);
    return `Recorded ${claim.id}. ${this.nextInstruction()}`;
  }

  nextInstruction(): string {
    if (this.finished) return "The exam is over. Say nothing more.";
    if (this.timeUp) return "Time is up. Call finish_exam now.";
    const next = this.current;
    if (!next) return "That was the last claim. Call finish_exam now.";
    return `Next is ${next.id} (${next.title}). They wrote: "${next.quote}". Ask about it now.`;
  }

  /** Marks the clock as run out and returns the contextual update to send the agent. */
  expire(): string {
    this.timeUp = true;
    return "The exam clock has run out. When the student finishes their current answer, call mark_claim for the claim you are on, then call finish_exam.";
  }

  finish(params: unknown): string {
    if (!this.finished) {
      this.finished = true;
      this.finishedAt = this.now();
      this.overall = clean((params as { verdict?: unknown })?.verdict, 400);
      for (const c of this.claims) if (c.status === "pending") c.status = "untested";
    }
    const name = this.opts.studentName ? `, ${this.opts.studentName}` : "";
    return `Say exactly this and nothing else: "That's the exam${name}. Your report is on the screen."`;
  }

  /** Ends the exam without the agent, e.g. when the call drops or the student stops it. */
  abandon(): void {
    this.finish({ verdict: this.overall });
  }

  addLine(role: TranscriptLine["role"], text: string): void {
    const t = clean(text, 2000);
    if (t) this.transcript.push({ role, text: t, at: this.now() });
  }

  private studentAnswers(): number {
    return this.transcript.filter((l) => l.role === "student").length;
  }

  score(): Score {
    const s: Score = { pass: 0, shaky: 0, fail: 0, untested: 0, total: this.claims.length };
    for (const c of this.claims) {
      if (c.status === "pending") s.untested++;
      else s[c.status]++;
    }
    return s;
  }

  report(): Report {
    const end = this.finishedAt ?? this.now();
    return {
      id: `r${end.toString(36)}`,
      createdAt: new Date(end).toISOString(),
      studentName: this.opts.studentName,
      durationSec: this.startedAt === null ? 0 : Math.round((end - this.startedAt) / 1000),
      overall: this.overall,
      claims: this.claims.map((c) => ({ ...c, status: c.status === "pending" ? "untested" : c.status })),
      score: this.score(),
      transcript: [...this.transcript],
    };
  }

  private find(id: unknown): Claim | undefined {
    const s = clean(id, 20).toLowerCase();
    const exact = this.claims.find((c) => c.id === s);
    if (exact) return exact;
    const n = s.match(/\d+/)?.[0];
    return n ? this.claims.find((c) => c.id === `c${Number(n)}`) : undefined;
  }
}

export function clean(v: unknown, max = 400): string {
  if (v === undefined || v === null) return "";
  return String(v).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Where a claim's quote sits in the essay, as [start, end) character offsets.
 * Matches on letters and digits only, so curly quotes, dashes and spacing don't matter.
 * If the examiner paraphrased, falls back to the sentence that shares the most words.
 */
export function locateQuote(essay: string, quote: string): [number, number] | null {
  const q = significant(quote);
  if (q.text.length < 8) return null;
  const e = significant(essay);
  const at = e.text.indexOf(q.text);
  if (at >= 0) return [e.index[at], e.index[at + q.text.length - 1] + 1];

  const want = words(quote);
  if (!want.size) return null;
  let best: [number, number] | null = null;
  let bestScore = 0;
  for (const m of essay.matchAll(/[^.!?\n]+[.!?]*["')\]]*/g)) {
    const have = words(m[0]);
    let shared = 0;
    for (const w of want) if (have.has(w)) shared++;
    const score = shared / Math.max(want.size, 1);
    if (score > bestScore) {
      bestScore = score;
      const lead = m[0].length - m[0].trimStart().length;
      best = [m.index! + lead, m.index! + m[0].trimEnd().length];
    }
  }
  return bestScore >= 0.5 ? best : null;
}

function significant(s: string): { text: string; index: number[] } {
  let text = "";
  const index: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i].toLowerCase();
    if (/[a-z0-9]/.test(ch)) {
      text += ch;
      index.push(i);
    }
  }
  return { text, index };
}

function words(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[a-z0-9']{4,}/g) ?? []);
}
