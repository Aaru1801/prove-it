// Prove It server: serves the page, keeps exam reports, and relays VoiceOS commands to the open
// page over a live event stream. The examiner itself runs in the browser (ElevenLabs agent).
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import index from "./public/index.html";
import { MIN_WORDS, clean, looksLikeProse, wordCount } from "./lib/exam";
import { SAMPLE_ESSAY, SAMPLE_TITLE } from "./lib/sample";

const ROOT = import.meta.dir;
const REPORTS = join(ROOT, "data", "reports");
const LATEST = join(ROOT, "data", "latest.json");
const PORT = Number(process.env.PORT ?? 4747);
const CONFIG = {
  agentId: process.env.ELEVENLABS_AGENT_ID ?? "", // from .env (see .env.example)
  claimCount: Number(process.env.PROVEIT_CLAIMS ?? 4),
  timeLimitSec: Number(process.env.PROVEIT_SECONDS ?? 150),
};
const ACTIVE = new Set(["connecting", "reading", "live", "wrapping"]);
if (!CONFIG.agentId) console.warn("ELEVENLABS_AGENT_ID is not set: add it to .env (see .env.example), or exams can't start.");

await mkdir(REPORTS, { recursive: true });

// What the open page last said it was doing, so VoiceOS can answer "how am I doing?".
type PageState = Record<string, unknown> & { phase?: string; endsAt?: number | null; draftWords?: number };
let state: PageState = { phase: "idle" };
let stateAt = 0;

function publicState() {
  const endsAt = typeof state.endsAt === "number" ? state.endsAt : null;
  return {
    ...state,
    pageOpen: clients.size > 0,
    secondsLeft: endsAt ? Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)) : null,
    updatedAt: stateAt ? new Date(stateAt).toISOString() : null,
  };
}

// ---- live event stream to the page ---------------------------------------------------------

const encoder = new TextEncoder();
const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();

function send(chunk: Uint8Array) {
  for (const c of clients) {
    try {
      c.enqueue(chunk);
    } catch {
      clients.delete(c);
    }
  }
}
// Commands go to the most recently opened Prove It tab only, so two open tabs never both start an exam.
const broadcast = (event: unknown) => {
  const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  const latest = [...clients].pop();
  if (!latest) return;
  try {
    latest.enqueue(chunk);
  } catch {
    clients.delete(latest);
  }
};
setInterval(() => send(encoder.encode(": ping\n\n")), 8000);

function events(req: Request): Response {
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      clients.add(c);
      c.enqueue(encoder.encode("retry: 1000\n\n"));
    },
    cancel() {
      clients.delete(controller);
    },
  });
  req.signal.addEventListener("abort", () => clients.delete(controller));
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
  });
}

// ---- helpers -----------------------------------------------------------------------------------

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function saveReport(req: Request): Promise<Response> {
  const r = await body(req);
  if (!r || typeof r.id !== "string" || !/^r[a-z0-9]{4,20}$/.test(r.id) || !Array.isArray(r.claims)) {
    return json({ ok: false, error: "Send a report object with an id and claims." }, 400);
  }
  const text = JSON.stringify(r, null, 2);
  await Bun.write(join(REPORTS, `${r.id}.json`), text);
  await Bun.write(LATEST, text);
  return json({ ok: true, id: r.id });
}

async function latestReport(): Promise<Response> {
  const file = Bun.file(LATEST);
  if (!(await file.exists())) return json({ ok: false, error: "No exam has finished yet." }, 404);
  return new Response(file, { headers: { "content-type": "application/json" } });
}

async function listReports(): Promise<Response> {
  const names = (await readdir(REPORTS)).filter((n) => n.endsWith(".json"));
  const reports = await Promise.all(
    names.map(async (n) => {
      const r = await Bun.file(join(REPORTS, n))
        .json()
        .catch(() => null);
      return r && { id: r.id, createdAt: r.createdAt, studentName: r.studentName, score: r.score, durationSec: r.durationSec };
    }),
  );
  return json(
    reports
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 50),
  );
}

async function command(req: Request): Promise<Response> {
  const b = await body(req);
  const action = b?.action;
  if (action !== "start" && action !== "stop" && action !== "retest") return json({ ok: false, error: 'action must be "start", "stop" or "retest"' }, 400);
  if (!clients.size) {
    return json({ ok: false, code: "page_closed", error: `Prove It isn't open. Open http://localhost:${PORT} in a browser and click the page once.` }, 409);
  }
  const running = ACTIVE.has(String(state.phase));
  if (action === "stop") {
    if (!running) return json({ ok: false, code: "idle", error: "No exam is running.", state: publicState() }, 409);
    broadcast({ action: "stop" });
    return json({ ok: true, action, state: publicState() });
  }
  if (running) return json({ ok: false, code: "busy", error: "An exam is already running.", state: publicState() }, 409);

  if (action === "retest") {
    // From the saved report, so it works even after the page reloads.
    const latest = await Bun.file(LATEST)
      .json()
      .catch(() => null);
    const weak = (latest?.claims ?? []).filter((c: { status: string }) => c.status === "fail" || c.status === "shaky");
    if (!latest?.essay || !weak.length) {
      return json({ ok: false, code: "nothing", error: "There's nothing to retest: the last exam had no shaky or failed claims." }, 409);
    }
    broadcast({ action: "start", essay: latest.essay, retest: weak.map((c: { quote: string }) => c.quote), studentName: latest.studentName || undefined });
    return json({ ok: true, action, retesting: weak.map((c: { title: string }) => c.title), state: publicState() });
  }

  const essay = typeof b?.essay === "string" ? b.essay.trim().slice(0, 20000) : "";
  if (essay && wordCount(essay) < MIN_WORDS) {
    return json({ ok: false, code: "too_short", error: `That text is too short to examine: it needs at least ${MIN_WORDS} words.` }, 400);
  }
  if (essay && !looksLikeProse(essay)) {
    return json({ ok: false, code: "not_prose", error: "That text doesn't read like an essay, so there are no claims to examine." }, 400);
  }
  const num = (v: unknown, min: number, max: number) => {
    const n = Number(v);
    return v === undefined || v === null || v === "" || !Number.isFinite(n) ? undefined : Math.min(max, Math.max(min, Math.round(n)));
  };
  const useSample = b?.useSample === true;
  broadcast({
    action: "start",
    useSample,
    essay: essay || undefined,
    studentName: clean(b?.studentName, 40) || undefined,
    claimCount: num(b?.claimCount, 1, 8),
    timeLimitSec: num(b?.timeLimitSec, 30, 900),
  });
  return json({
    ok: true,
    action,
    usingText: !!essay,
    usingSample: !essay && (useSample || Number(state.draftWords ?? 0) < MIN_WORDS),
    words: essay ? wordCount(essay) : Number(state.draftWords ?? 0),
    state: publicState(),
  });
}

// ---- routes --------------------------------------------------------------------------------------

const server = Bun.serve({
  port: PORT,
  // Production unless asked: the dev overlay must never pop up during a demo. `bun run dev` sets PROVEIT_DEV=1.
  development: process.env.PROVEIT_DEV === "1",
  routes: {
    "/": index,
    "/api/config": () => json({ ...CONFIG, sample: { title: SAMPLE_TITLE, essay: SAMPLE_ESSAY } }),
    "/api/state": {
      GET: () => json(publicState()),
      POST: async (req) => {
        const b = await body(req);
        if (!b) return json({ ok: false, error: "Send a JSON object." }, 400);
        state = b as PageState;
        stateAt = Date.now();
        return json({ ok: true });
      },
    },
    "/api/report": { POST: saveReport },
    "/api/report/latest": latestReport,
    "/api/report/:id": async (req) => {
      const id = req.params.id;
      if (!/^r[a-z0-9]{4,20}$/.test(id)) return json({ ok: false, error: "Not found" }, 404);
      const file = Bun.file(join(REPORTS, `${id}.json`));
      return (await file.exists()) ? new Response(file, { headers: { "content-type": "application/json" } }) : json({ ok: false, error: "Not found" }, 404);
    },
    "/api/reports": listReports,
    "/api/events": events,
    "/art/:file": (req) => {
      const file = req.params.file;
      if (!/^[\w.-]+\.(jpg|png|webp|svg)$/.test(file)) return json({ ok: false, error: "Not found" }, 404);
      return new Response(Bun.file(join(ROOT, "public", "art", file)), { headers: { "cache-control": "public, max-age=3600" } });
    },
    "/api/command": { POST: command },
  },
  fetch: () => json({ ok: false, error: "Not found" }, 404),
});

console.log(`Prove It is running at http://localhost:${server.port}`);
