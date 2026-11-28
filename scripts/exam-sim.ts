// Runs one full exam against the real ElevenLabs agent in text-only mode (no mic, no TTS
// credits). A scripted "student" answers from the sample essay: most answers are good, one
// is vague first (to provoke a push-back) and one is a deliberate "I don't know".
//   bun scripts/exam-sim.ts [claimCount]
import { Conversation } from "@elevenlabs/client";
import { Exam } from "../lib/exam";
import { SAMPLE_ESSAY } from "../lib/sample";

const AGENT_ID = process.env.ELEVENLABS_AGENT_ID;
if (!AGENT_ID) throw new Error("Set ELEVENLABS_AGENT_ID in .env to the examiner agent's ID.");
const CLAIMS = Number(process.argv[2] ?? 4);
const QUIET_MS = 2500;
const DEADLINE_MS = 180_000;

const ANSWERS: { keys: RegExp; good: string; vague?: string }[] = [
  {
    keys: /blank cheque|blank check|ultimatum|vienna|back austria/i,
    good: "Honestly I'm not sure. I think Germany just gave Austria money or something?",
  },
  {
    keys: /schlieffen|belgi|neutral/i,
    good: "Germany wanted to beat France fast before Russia was ready, so it went through Belgium. Britain had promised to protect Belgium's neutrality, so the invasion pulled Britain in.",
  },
  {
    keys: /militar|naval|arms race|conscript|striking first|armies|army|weapon|inevitable/i,
    vague: "Because they had a lot of weapons.",
    good: "Once everyone had huge armies ready to mobilise, whoever moved first had the advantage, so leaders felt pressure to attack before the other side did. The naval race also made Britain and Germany see each other as enemies.",
  },
  {
    keys: /alliance|entente|armed camps|partner|continental|pulled in/i,
    good: "The countries had promised to defend each other. So when Austria-Hungary attacked Serbia, Russia backed Serbia, Germany backed Austria, and France and Britain got dragged in. A local fight became a chain reaction.",
  },
  {
    keys: /spark|assassinat|franz|princip|sarajevo/i,
    good: "The assassination gave Austria-Hungary an excuse, but it only became a world war because the alliances and the arms race were already there. Without them it would have stayed a Balkan crisis.",
  },
  {
    keys: /national|serbia|slav|balkan/i,
    good: "Serbian nationalists wanted all the South Slavs in one country, but many of those Slavs lived inside Austria-Hungary, so Austria saw Serbia as a threat that could break its empire apart.",
  },
];

const t0 = Date.now();
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const log = (who: string, text: string) => console.log(`${stamp()}  ${who.padEnd(9)} ${text}`);

const exam = new Exam({ studentName: "Sam", claimCount: CLAIMS, timeLimitSec: 300 });
const usedVague = new Set<RegExp>();
let pendingAgent: string[] = [];
let quiet: ReturnType<typeof setTimeout> | undefined;
let lastStudentAt = 0;
const latencies: number[] = [];
let closing = "";

function answerFor(question: string): string {
  for (const a of ANSWERS) {
    if (!a.keys.test(question)) continue;
    if (a.vague && !usedVague.has(a.keys)) {
      usedVague.add(a.keys);
      return a.vague;
    }
    return a.good;
  }
  return "I'm not really sure. I think it just made everything worse?";
}

function onAgentActivity() {
  if (lastStudentAt) {
    latencies.push(Date.now() - lastStudentAt);
    lastStudentAt = 0;
  }
  clearTimeout(quiet);
  quiet = setTimeout(reply, QUIET_MS);
}

function reply() {
  if (exam.finished || !pendingAgent.length) return;
  const said = pendingAgent.join(" ");
  pendingAgent = [];
  const answer = answerFor(said);
  log("STUDENT", answer);
  exam.addLine("student", answer);
  lastStudentAt = Date.now();
  conversation.sendUserMessage(answer);
}

const tool = (name: string, fn: (p: unknown) => string) => (params: unknown) => {
  onAgentActivity();
  const result = fn(params);
  log("TOOL", `${name}(${JSON.stringify(params)})`);
  log("  ->", result);
  return result;
};

const done = Promise.withResolvers<void>();

const conversation = await Conversation.startSession({
  agentId: AGENT_ID,
  textOnly: true,
  dynamicVariables: { essay: SAMPLE_ESSAY, student_name: "Sam", claim_count: CLAIMS, retest: "none" },
  clientTools: {
    set_claims: tool("set_claims", (p) => exam.setClaims(p)),
    mark_claim: tool("mark_claim", (p) => exam.markClaim(p)),
    finish_exam: tool("finish_exam", (p) => {
      const r = exam.finish(p);
      setTimeout(() => done.resolve(), 6000);
      return r;
    }),
  },
  onMessage: ({ message, role }) => {
    if (role !== "agent") return;
    log("EXAMINER", message);
    exam.addLine("examiner", message);
    if (exam.finished) {
      closing = message;
      done.resolve();
      return;
    }
    pendingAgent.push(message);
    onAgentActivity();
  },
  onError: (message) => log("ERROR", message),
  onDisconnect: (d) => {
    log("DISCONNECT", JSON.stringify(d).slice(0, 200));
    done.resolve();
  },
});

log("CONNECTED", `conversation ${conversation.getId()}`);
lastStudentAt = Date.now();
conversation.sendUserMessage("I'm ready.");
log("STUDENT", "I'm ready.");

const timer = setTimeout(() => {
  log("TIMEOUT", `no finish after ${DEADLINE_MS / 1000}s`);
  done.resolve();
}, DEADLINE_MS);
await done.promise;
clearTimeout(timer);
await conversation.endSession().catch(() => {});

const report = exam.report();
console.log("\n=== REPORT ===");
for (const c of report.claims) console.log(`${c.id} ${c.status.padEnd(8)} ${c.title}\n     wrote: ${c.quote}\n     heard: ${c.heard ?? "-"}\n     note:  ${c.note ?? "-"}`);
console.log(`overall: ${report.overall}`);
console.log(`closing line: ${closing || "(none)"}`);
const avg = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
console.log(`agent latency after each student turn: avg ${avg} ms, max ${Math.max(0, ...latencies)} ms over ${latencies.length} turns`);

// Everything the examiner writes is spoken, so any rubric talk is a bug the student would hear.
const LEAK = /\b(shaky|follow-?up|push-?back|verdict|rubric|marking|mark this|first answer|the result|recorded|mark_claim|set_claims|finish_exam|c\d)\b|\b(I'll|I will|let me) (mark|push|ask (it )?again)/i;
const leaks = report.transcript.filter((l) => l.role === "examiner" && LEAK.test(l.text));

const checks: [boolean, string][] = [
  [leaks.length === 0, `examiner never narrates its rubric${leaks.length ? ` (heard: "${leaks[0].text}")` : ""}`],
  [report.claims.length === CLAIMS, `set_claims gave ${report.claims.length} claims (wanted ${CLAIMS})`],
  [report.claims.every((c) => c.quote.length > 10), "every claim has a quote"],
  [report.claims.every((c) => c.status !== "untested"), "every claim was marked"],
  [exam.finished, "finish_exam was called"],
  [report.overall.length > 0, "overall verdict is filled in"],
];
let failed = 0;
for (const [ok, msg] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);
