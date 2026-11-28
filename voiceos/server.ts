/** Prove It: a VoiceOS integration server (standard MCP over stdio) that drives the Prove It page.
 *  - start_exam / retest_weak run in the background: VoiceOS tracks them in the side notch and presents the
 *    report card when the exam ends.
 *  - remind_retest schedules a VoiceOS reminder ("voiceos/reminders/trigger") with a Retest now button. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const APP = process.env.PROVEIT_URL || "http://127.0.0.1:4747";
const REMINDERS = process.env.PROVEIT_REMINDERS || join(import.meta.dir, ".reminders.json");
const DEFAULT_CLAIMS = Number(process.env.DEFAULT_CLAIMS || 4);
const DEFAULT_MINUTES = Number(process.env.DEFAULT_MINUTES || 2.5);
const WAIT_LIMIT_MS = 15 * 60 * 1000;
const DAY_MIN = 24 * 60;
const ACTIVE = new Set(["connecting", "reading", "live", "wrapping"]);
// Connected by URL (no manifest, so no background mode): return as soon as the exam starts.
const SYNC = process.env.PROVEIT_SYNC === "1";

function startedCard(r: { body: any }, what: string) {
  const s = r.body?.state ?? {};
  return jsonResult({
    ok: true,
    started: true,
    tellTheUser: `${what} is starting in the Prove It window. Answer out loud. Ask "how am I doing?" any time, and "how did I do?" at the end.`,
    ...glanceResult([
      { type: "header", title: `${what} starting`, icon: "mic", trailing: "Answer out loud" },
      { type: "keyValue", pairs: [["Next", 'Say "how am I doing?" or "how did I do?"']] },
    ]),
    _state: { phase: s.phase },
  });
}

type Block = Record<string, unknown> & { type: string };
type Status = "pass" | "shaky" | "fail" | "untested" | "pending";
interface ClaimSummary {
  id: string;
  title: string;
  status: Status;
  probed?: boolean;
  note?: string;
  quote?: string;
}
interface Report {
  id: string;
  createdAt?: string;
  studentName?: string;
  durationSec?: number;
  overall?: string;
  score: { pass: number; shaky: number; fail: number; untested: number; total: number };
  claims: ClaimSummary[];
}

// VoiceOS glance helper, inlined as the docs recommend.
function glanceResult(blocks: Block[]) {
  if (blocks.length === 0 || blocks.length > 3) throw new Error(`glanceResult: pass 1-3 blocks, got ${blocks.length}`);
  return { _voiceos_glance: { blocks } };
}

const jsonResult = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] });

// Glance caps are hard limits; an over-long string invalidates the whole block.
const cap = (s: unknown, n: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim() || "-";
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.max(0, Math.round(sec)) % 60).padStart(2, "0")}`;
const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);

const LABEL: Record<Status, string> = { pass: "Defended", shaky: "Shaky", fail: "Couldn't explain", untested: "Not reached", pending: "Waiting" };
const TONE: Record<Status, "good" | "bad" | "neutral"> = { pass: "good", shaky: "neutral", fail: "bad", untested: "neutral", pending: "neutral" };
const label = (c: ClaimSummary) => (c.status === "pending" && c.probed ? "Pushing back" : (LABEL[c.status] ?? c.status));
const isWeak = (c: ClaimSummary) => c.status === "fail" || c.status === "shaky";

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  try {
    const res = await fetch(`${APP}${path}`, { ...init, signal: AbortSignal.timeout(8000) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } catch (err) {
    return {
      status: 0,
      body: { ok: false, code: "offline", error: `Prove It isn't running at ${APP} (${(err as Error).message}). Start it with "bun run start" in the proveit folder.` },
    };
  }
}

const command = (action: "start" | "stop" | "retest", extra: Record<string, unknown> = {}) =>
  call("/api/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...extra }) });

function problem(title: string, message: string, extra: Record<string, unknown> = {}) {
  return jsonResult({
    ok: false,
    error: message,
    ...extra,
    ...glanceResult([
      { type: "header", title: cap(title, 60), icon: "x" },
      { type: "keyValue", pairs: [["Problem", cap(message, 64)]] },
    ]),
  });
}

function claimList(claims: ClaimSummary[]): Block {
  return {
    type: "list",
    rows: claims.slice(0, 6).map((c) => ({
      title: cap(c.title, 60),
      ...(c.note ? { subtitle: cap(c.note, 72) } : {}),
      badge: { text: cap(label(c), 24), tone: TONE[c.status] ?? "neutral" },
    })),
  };
}

/** The report as a small marked exam paper, drawn in the notch. Self-contained: no network, system fonts. */
function paperWidget(r: Report): Block {
  const rows = r.claims.slice(0, 6).length;
  return {
    type: "widget",
    label: cap(`${r.score.pass} of ${r.score.total} claims defended`, 60),
    height: Math.min(420, 92 + rows * 46),
    data: {
      headline: `${r.score.pass} of ${r.score.total} defended`,
      name: r.studentName ?? "",
      claims: r.claims.slice(0, 6).map((c) => ({ title: c.title, status: c.status, label: LABEL[c.status] ?? c.status })),
    },
    html: PAPER_HTML,
  };
}

const PAPER_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;background:transparent;font:15px/1.35 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif}
.sheet{position:relative;margin:0;padding:14px 16px 12px 58px;border-radius:var(--k-radius,26px);background:#fdfdfb;color:#1d2230;min-height:100vh;
background-image:linear-gradient(transparent 45px,#d6dfee 45px);background-size:100% 46px;background-position:0 30px}
.sheet:before{content:"";position:absolute;top:0;bottom:0;left:44px;width:1.5px;background:#efa3a3}
h1{margin:0 0 6px;font:700 19px/1.3 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:-.01em}
h1 small{font:italic 400 15px "Bradley Hand","Segoe Print",cursive;color:#24429a;margin-left:8px}
ul{list-style:none;margin:0;padding:0}li{position:relative;display:flex;align-items:center;justify-content:space-between;gap:10px;height:46px}
li span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:16px Georgia,"Times New Roman",serif}
li em{font-style:normal;font-size:12.5px;font-weight:600;color:#6b7280;white-space:nowrap}
li svg{position:absolute;left:-46px;width:28px;height:26px;fill:none;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
.pass svg{stroke:#1e8b4f}.pass em{color:#1e8b4f}.fail svg{stroke:#d42a3c}.fail em{color:#d42a3c}.shaky svg{stroke:#c47f00}.shaky em{color:#c47f00}.untested svg{stroke:#a3abbd}
.pass span{text-decoration:underline 2px #1e8b4f;text-underline-offset:5px}.fail span{text-decoration:underline wavy 1.5px #d42a3c;text-underline-offset:5px}.shaky span{text-decoration:underline wavy 1.5px #c47f00;text-underline-offset:5px}
</style></head><body><div class="sheet"><h1 id="h"></h1><ul id="l"></ul></div><script>
var MARK={pass:'<path d="M4 17.5c3 2.2 5.4 5.4 7.6 9.3C15.7 17.6 22 9.6 32 4"/>',fail:'<path d="M7 5.5c6 6.4 14 14.6 22.5 21.5"/><path d="M29 5c-7.6 6.2-14.6 13.6-21.5 22"/>',shaky:'<path d="M3 17c3.5-7 6.5 6.5 10.2-.4s6.6 6.6 10.2-.2 6.3 6.2 9.6-1.4"/>',untested:'<path d="M9 16.5h18"/>',pending:'<path d="M9 16.5h18"/>'};
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
window.addEventListener("message",function(e){var m=e.data||{};if(m.type!=="voiceos:init")return;var d=m.data||{};
document.getElementById("h").innerHTML=esc(d.headline||"")+(d.name?"<small>"+esc(d.name)+"</small>":"");
document.getElementById("l").innerHTML=(d.claims||[]).map(function(c){return '<li class="'+esc(c.status)+'"><svg viewBox="0 0 36 32">'+(MARK[c.status]||"")+'</svg><span>'+esc(c.title)+'</span><em>'+esc(c.label)+'</em></li>'}).join("");});
</script></body></html>`;

function reportPayload(r: Report) {
  const weak = r.claims.filter(isWeak);
  return {
    ok: true,
    defended: r.score.pass,
    total: r.score.total,
    overall: r.overall,
    couldNotExplain: r.claims.filter((c) => c.status === "fail").map((c) => ({ claim: c.title, examinerNote: c.note })),
    shaky: r.claims.filter((c) => c.status === "shaky").map((c) => ({ claim: c.title, examinerNote: c.note })),
    notReached: r.claims.filter((c) => c.status === "untested").map((c) => c.title),
    ...(weak.length ? { nextSteps: 'Offer to retest the weak claims now ("retest me") or later ("remind me to retest tomorrow").' } : {}),
  };
}

function reportCard(r: Report): Block[] {
  const weak = r.score.fail + r.score.shaky;
  return [
    {
      type: "header",
      title: cap(`${r.score.pass} of ${r.score.total} claims defended`, 60),
      icon: weak ? "note" : "star",
      trailing: cap(r.durationSec ? `took ${clock(r.durationSec)}` : "Prove It", 40),
    },
    {
      type: "row",
      children: [
        { type: "progress", style: "ring", value: r.score.pass, max: Math.max(1, r.score.total), icon: "check", tone: weak ? "neutral" : "good" },
        {
          type: "stats",
          items: [
            { label: "Defended", value: String(r.score.pass), tone: "good" },
            { label: "Shaky", value: String(r.score.shaky) },
            { label: "Couldn't explain", value: String(r.score.fail), tone: r.score.fail ? "bad" : "neutral" },
          ],
        },
      ],
    },
    paperWidget(r),
  ];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Background tools: wait for the exam the page is running to end, then return its report card. */
async function waitForReport(previousId: string | null) {
  const started = Date.now();
  let sawActive = false;
  while (Date.now() - started < WAIT_LIMIT_MS) {
    await sleep(1500);
    const s = await call("/api/state");
    const phase = String(s.body?.phase ?? "");
    if (ACTIVE.has(phase)) sawActive = true;
    if (phase === "error") return problem("The exam didn't start", s.body?.error ?? "Prove It reported an error.");
    if (phase === "done" || (sawActive && phase === "idle")) {
      const latest = await call("/api/report/latest");
      if (latest.status === 200 && latest.body?.id && latest.body.id !== previousId) {
        const rep = latest.body as Report;
        return jsonResult({ ...reportPayload(rep), ...glanceResult(reportCard(rep)) });
      }
      if (phase === "idle") return problem("Exam cancelled", "The exam was stopped before any claims were tested.");
    }
  }
  return problem("Still examining", "The exam is still running in the Prove It window. Ask how it's going.");
}

async function latestReportId(): Promise<string | null> {
  const r = await call("/api/report/latest");
  return r.status === 200 ? (r.body?.id ?? null) : null;
}

function startProblem(r: { status: number; body: any }) {
  const code = r.body?.code;
  const title =
    code === "busy" ? "An exam is already running" : code === "page_closed" ? "Open Prove It first" : code === "nothing" ? "Nothing to retest" : code === "too_short" || code === "not_prose" ? "That text won't work" : "Prove It can't start";
  return problem(title, r.body?.error ?? `Prove It answered ${r.status}`);
}

function readClipboard(): string {
  try {
    const out = Bun.spawnSync(["pbpaste"], { stdout: "pipe", stderr: "ignore" });
    return out.stdout.toString().trim();
  } catch {
    return "";
  }
}

// ---- reminders ---------------------------------------------------------------------------------

interface Pending {
  at: number;
  reportId: string;
  message: string;
}

function loadPending(): Pending[] {
  try {
    return existsSync(REMINDERS) ? (JSON.parse(readFileSync(REMINDERS, "utf8")) as Pending[]) : [];
  } catch {
    return [];
  }
}
let pending: Pending[] = loadPending();
const savePending = () => {
  try {
    writeFileSync(REMINDERS, JSON.stringify(pending));
  } catch (err) {
    console.error("[proveit] couldn't save reminders:", (err as Error).message);
  }
};

const TriggerResult = z.object({ notificationId: z.string().optional() }).passthrough();

function arm(p: Pending) {
  const wait = Math.max(0, Math.min(p.at - Date.now(), 2 ** 31 - 1));
  setTimeout(() => void fire(p), wait);
}

async function fire(p: Pending) {
  if (!pending.includes(p)) return;
  pending = pending.filter((x) => x !== p);
  savePending();
  try {
    await server.server.request(
      {
        method: "voiceos/reminders/trigger",
        params: {
          message: p.message,
          speak: true,
          actions: [
            { id: "retest_now", label: "Retest now" },
            { id: "tomorrow", label: "Tomorrow" },
          ],
          data: { reportId: p.reportId },
        },
      },
      TriggerResult,
    );
  } catch (err) {
    console.error("[proveit] VoiceOS didn't take the reminder:", (err as Error).message);
  }
}

function schedule(minutes: number, reportId: string, message: string): Pending {
  const p: Pending = { at: Date.now() + minutes * 60_000, reportId, message };
  pending.push(p);
  savePending();
  arm(p);
  return p;
}

function when(at: number): string {
  const mins = Math.round((at - Date.now()) / 60_000);
  if (mins < 1) return "in under a minute";
  if (mins < 60) return `in ${mins} min`;
  const t = new Date(at).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" });
  return mins < DAY_MIN - 60 ? `today at ${t}` : `tomorrow at ${t}`;
}

// ---- tools -------------------------------------------------------------------------------------

const server = new McpServer({ name: "proveit", version: "1.2.0" });

server.registerTool(
  "start_exam",
  {
    title: "Start an oral exam",
    description:
      "Start a Prove It oral exam: an examiner voice questions the student out loud about their essay or notes, to check they understand their own work. Use when the user says prove it, quiz me on my essay, test me on this, examine me, or start my oral exam. If they point at text on screen or read it out, pass it as text; if they say to use what they copied, set from_clipboard. Otherwise it uses the essay loaded in Prove It, or the sample. Runs until the exam ends, then returns the report.",
    inputSchema: {
      text: z.string().optional().describe("The essay or notes to be examined on, if the user points at text on their screen or dictates it. Leave empty to use what is loaded in Prove It."),
      from_clipboard: z.boolean().optional().describe("True when the user says to use the text they copied (their clipboard)"),
      use_sample: z.boolean().optional().describe("True to use the built-in sample essay (causes of the First World War)"),
      claims: z.union([z.number(), z.string()]).optional().describe("How many claims to test, 3 to 5"),
      minutes: z.union([z.number(), z.string()]).optional().describe("Time limit in minutes, for example 1.5, 2.5 or 4"),
      name: z.string().optional().describe("The student's first name, if they said it"),
    },
  },
  async ({ text, from_clipboard, use_sample, claims, minutes, name }) => {
    let essay = (text ?? "").trim();
    if (from_clipboard) {
      essay = readClipboard();
      if (!essay) return problem("Your clipboard is empty", "Copy your essay first, then say “prove it on my clipboard”.");
    }
    const previousId = await latestReportId();
    const r = await command("start", {
      essay: essay || undefined,
      useSample: use_sample === true,
      claimCount: num(claims) ?? DEFAULT_CLAIMS,
      timeLimitSec: Math.round((num(minutes) ?? DEFAULT_MINUTES) * 60),
      studentName: name || undefined,
    });
    if (!r.body?.ok) return startProblem(r);
    return SYNC ? startedCard(r, "Your oral exam") : waitForReport(previousId);
  },
);

server.registerTool(
  "retest_weak",
  {
    title: "Retest what I got wrong",
    description:
      "Start a new Prove It exam on only the claims the student couldn't explain or was shaky on in their last exam. Use when the user says retest me, quiz me again on what I got wrong, try the weak ones again, or go over my mistakes. Runs until the exam ends, then returns the report.",
    inputSchema: {},
  },
  async () => {
    const previousId = await latestReportId();
    const r = await command("retest");
    if (!r.body?.ok) return startProblem(r);
    return SYNC ? startedCard(r, "Your retest") : waitForReport(previousId);
  },
);

server.registerTool(
  "exam_status",
  {
    title: "How the exam is going",
    description:
      "Check on the Prove It exam that is running now: which claim the student is on, which claims they have defended or failed so far, and the time left. Use when the user asks how they are doing, how the exam is going, how much time is left, or what is left.",
    inputSchema: {},
  },
  async () => {
    const r = await call("/api/state");
    if (r.status === 0) return problem("Prove It isn't running", r.body.error);
    const s = r.body as { phase: string; claims?: ClaimSummary[]; currentId?: string | null; secondsLeft?: number | null; endsAt?: number | null; pageOpen?: boolean };
    const claims = s.claims ?? [];
    if (ACTIVE.has(s.phase)) {
      const marked = claims.filter((c) => c.status !== "pending").length;
      const n = claims.findIndex((c) => c.id === s.currentId) + 1;
      const title = s.phase === "live" && n > 0 ? `Claim ${n} of ${claims.length}` : s.phase === "wrapping" ? "Wrapping up" : "Examiner is reading";
      const left = typeof s.endsAt === "number" && s.endsAt > Date.now() ? { type: "countdown", until: new Date(s.endsAt).toISOString(), label: "Time left" } : null;
      const ring = { type: "progress", style: "ring", value: marked, max: Math.max(1, claims.length), icon: "check" };
      return jsonResult({
        ok: true,
        running: true,
        phase: s.phase,
        marked,
        total: claims.length,
        secondsLeft: s.secondsLeft,
        claims: claims.map((c) => ({ title: c.title, status: label(c) })),
        ...glanceResult([
          { type: "header", title: cap(title, 60), icon: "timer", trailing: cap(s.secondsLeft != null ? `${clock(s.secondsLeft)} left` : "starting", 40) },
          ...(claims.length ? [left ? { type: "row", children: [ring, left] } : ring, claimList(claims)] : [{ type: "keyValue", pairs: [["Status", "Picking the claims to test"]] }]),
        ]),
      });
    }
    return jsonResult({
      ok: true,
      running: false,
      phase: s.phase,
      pageOpen: !!s.pageOpen,
      ...glanceResult([
        { type: "header", title: "No exam running", icon: "note", trailing: s.phase === "done" ? "Last one finished" : "Ready" },
        { type: "keyValue", pairs: [["Start one", 'Say "prove it, quiz me on my essay"']] },
      ]),
    });
  },
);

server.registerTool(
  "exam_results",
  {
    title: "Exam results",
    description:
      "Show the report from the last Prove It exam: how many claims the student defended, which ones they wrote but could not explain, and the examiner's note on each. Use when the user asks how they did, for their results, score or report, or what they got wrong.",
    inputSchema: {},
  },
  async () => {
    const r = await call("/api/report/latest");
    if (r.status === 0) return problem("Prove It isn't running", r.body.error);
    if (r.status === 404 || !Array.isArray(r.body?.claims)) return problem("No results yet", 'No exam has finished yet. Say "prove it" to start one.');
    const rep = r.body as Report;
    return jsonResult({ ...reportPayload(rep), ...glanceResult(reportCard(rep)) });
  },
);

server.registerTool(
  "class_summary",
  {
    title: "How the class did",
    description:
      "Summarise every Prove It exam taken on this Mac: how many students took one, the share of claims each defended, and how many claims were couldn't-explain. Use when a teacher asks how the class did, how everyone did, or for class results.",
    inputSchema: {},
  },
  async () => {
    const r = await call("/api/reports");
    if (r.status === 0) return problem("Prove It isn't running", r.body.error);
    const reports = (Array.isArray(r.body) ? r.body : []) as Report[];
    if (!reports.length) return problem("No exams yet", 'Nobody has taken an exam yet. Say "prove it" to start one.');
    const pct = (x: Report) => (x.score?.total ? Math.round((x.score.pass / x.score.total) * 100) : 0);
    const avg = Math.round(reports.reduce((a, x) => a + pct(x), 0) / reports.length);
    const fails = reports.reduce((a, x) => a + (x.score?.fail ?? 0), 0);
    const recent = reports.slice(0, 7).reverse();
    return jsonResult({
      ok: true,
      exams: reports.length,
      averageDefendedPercent: avg,
      couldNotExplainTotal: fails,
      recent: recent.map((x) => ({ student: x.studentName || "Student", defendedPercent: pct(x), when: x.createdAt })),
      ...glanceResult([
        { type: "header", title: cap(`${reports.length} exam${reports.length === 1 ? "" : "s"} on this Mac`, 60), icon: "chart", trailing: cap(`avg ${avg}% defended`, 40) },
        ...(recent.length >= 2
          ? [{ type: "bars", title: "Claims defended (%)", labels: recent.map((x) => cap(x.studentName || "Student", 12)), values: recent.map(pct) }]
          : []),
        {
          type: "stats",
          items: [
            { label: "Exams", value: String(reports.length) },
            { label: "Avg defended", value: `${avg}%`, tone: avg >= 70 ? "good" : "neutral" },
            { label: "Couldn't explain", value: String(fails), tone: fails ? "bad" : "neutral" },
          ],
        },
      ]),
    });
  },
);

server.registerTool(
  "remind_retest",
  {
    title: "Remind me to retest",
    description:
      "Schedule a VoiceOS reminder to retest the claims the student couldn't explain in their last Prove It exam, with a Retest now button. Use when the user says remind me to retest, remind me tomorrow, or practise this later. Spacing practice out helps it stick.",
    inputSchema: {
      in_minutes: z.union([z.number(), z.string()]).optional().describe("How many minutes from now: 1440 for tomorrow (the default), 1 for a quick check"),
    },
  },
  async ({ in_minutes }) => {
    const r = await call("/api/report/latest");
    if (r.status === 0) return problem("Prove It isn't running", r.body.error);
    const rep = r.body as Report;
    const weak = Array.isArray(rep?.claims) ? rep.claims.filter(isWeak) : [];
    if (!weak.length) return problem("Nothing to retest", "Your last exam had no shaky or failed claims.");
    const minutes = Math.min(7 * DAY_MIN, Math.max(0.1, num(in_minutes) ?? DAY_MIN));
    const more = weak.length > 1 ? ` and ${weak.length - 1} more` : "";
    const message = `Time to retest: you couldn't explain “${weak[0].title}”${more}. Ready to prove it?`;
    const p = schedule(minutes, rep.id, message);
    return jsonResult({
      ok: true,
      scheduled: true,
      remindAt: new Date(p.at).toISOString(),
      when: when(p.at),
      claims: weak.map((c) => c.title),
      ...glanceResult([
        { type: "header", title: "Retest reminder set", icon: "clock", trailing: cap(when(p.at), 40) },
        { type: "countdown", until: new Date(p.at).toISOString(), label: "Reminder in" },
        claimList(weak),
      ]),
    });
  },
);

server.registerTool(
  "stop_exam",
  {
    title: "Stop the exam",
    description:
      "End the Prove It exam that is running now and show the report for the claims answered so far. Use when the user says stop the exam, end the exam, I'm done, or cancel the exam.",
    inputSchema: {},
  },
  async () => {
    const r = await command("stop");
    if (!r.body?.ok) return problem(r.body?.code === "idle" ? "No exam running" : "Couldn't stop the exam", r.body?.error ?? `Prove It answered ${r.status}`);
    return jsonResult({
      ok: true,
      stopped: true,
      ...glanceResult([
        { type: "header", title: "Exam stopped", icon: "check", trailing: "Report on screen" },
        { type: "keyValue", pairs: [["Next", 'Ask "how did I do?" for the results']] },
      ]),
    });
  },
);

// A click on a reminder button arrives here (VoiceOS wire protocol). The click itself authorises it.
server.server.setRequestHandler(
  z.object({
    method: z.literal("voiceos/reminders/action"),
    params: z.object({ notificationId: z.string().optional(), actionId: z.string(), data: z.record(z.string(), z.unknown()).optional() }).passthrough(),
  }),
  async (req) => {
    const { actionId, data } = req.params;
    if (actionId === "retest_now") {
      const r = await command("retest");
      return { ok: !!r.body?.ok, message: r.body?.ok ? "Your retest is starting in Prove It." : (r.body?.error ?? "Prove It couldn't start the retest.") };
    }
    if (actionId === "tomorrow") {
      const rep = await call("/api/report/latest");
      const weak = Array.isArray(rep.body?.claims) ? (rep.body.claims as ClaimSummary[]).filter(isWeak) : [];
      const msg = weak.length ? `Time to retest: you couldn't explain “${weak[0].title}”. Ready to prove it?` : "Time to retest your weak claims in Prove It.";
      const p = schedule(DAY_MIN, String(data?.reportId ?? rep.body?.id ?? ""), msg);
      return { ok: true, message: `I'll remind you ${when(p.at)}.` };
    }
    return { ok: false, message: `Unknown action ${actionId}` };
  },
);

await server.connect(new StdioServerTransport());
for (const p of pending) arm(p);
