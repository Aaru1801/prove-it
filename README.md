# Prove It

Live: https://aaru1801.github.io/prove-it/ (the exam runs there in the browser; VoiceOS commands and saved reports need the local server, `bun start`). Demo video: `video/out/prove-it-demo.mp4`, built with `cd video && npx remotion render src/index.ts ProveItDemo out/prove-it-demo.mp4`.


**You can fake the essay. You can't fake the conversation.**

A student pastes an essay or notes. An ElevenLabs voice agent (the Examiner) picks the key claims and questions the student out loud about each one: why, how, give me an example. Every answer is marked defended, shaky or couldn't explain, live. The report shows what the student wrote but couldn't explain. VoiceOS starts it hands-free ("prove it, quiz me on my essay") and reads the results back.

Built at Terminal X26 (TMU, November 28, 2026).

## Run it

Needs [bun](https://bun.sh).

```bash
bun install
cd voiceos && bun install && cd ..
bun run dev          # http://localhost:4747 (hot reload; reloads the page on every code change)
bun run start        # same, without hot reload: use this for the demo
```

No API keys: the Examiner is a public ElevenLabs agent, so the browser joins it with just the agent id.

## How it fits together

| Piece | File | Job |
| - | - | - |
| Exam state machine | `lib/exam.ts` | Owns the exam: claims, verdicts, the one-follow-up rule, the clock, the report. Every tool result tells the agent exactly what to do next, so the LLM never has to track state. Also `locateQuote()` for highlighting a claim inside the essay. |
| Browser engine | `lib/engine.ts` | Connects to the agent (`@elevenlabs/client`, WebRTC), answers its tool calls with the state machine, runs the clock, mutes the mic while the Examiner talks, saves the report. **Draws nothing.** The UI subscribes to it. |
| Server | `server.ts` | Serves the page, keeps reports in `data/`, and relays VoiceOS commands to the open page over a live event stream. |
| VoiceOS | `voiceos/` | Manifest plus a local MCP server: `start_exam`, `exam_status`, `exam_results`, `stop_exam`. |
| Headless test | `scripts/exam-sim.ts` | Runs a whole exam against the real agent over text, with a scripted student. |
| UI | `public/app.tsx`, `paper.tsx`, `marks.tsx`, `orb.tsx`, `styles.css`, `art/fractal.jpg` | React screens: a landing page over a Mandelbrot render that you dive into as you scroll (one fixed scene; `--p` drives zoom, turn and veil; exam and report sit at full depth under glass panels) (`bun scripts/render-fractal.ts public/art/fractal.png`, then convert), then hand in, live exam, report. Buttons follow the Cirrus kit on uiverse.io: obsidian and white pills with round icon wells. The essay sits on ruled exam paper and the examiner marks it in pen (check, cross, squiggle, question mark). The examiner's dot orb is adapted from Donna's. Also exposes the engine as `window.proveit` for console testing. |

### The Examiner (ElevenLabs agent)

- Agent "Prove It Examiner", public (no auth). Its ID lives outside the repo: in `.env` as `ELEVENLABS_AGENT_ID` for local runs (copy `.env.example`), and in the repository secret of the same name for the live site, which GitHub Actions builds (`.github/workflows/pages.yml`).
- LLM `claude-haiku-5-5` (reasoning off, temperature 0.3). Voice "Brent - Calm & Thoughtful", TTS `eleven_v4_turbo`. Turn-taking set to patient with a 12 s turn timeout, so students can pause to think.
- Three client tools that the page answers: `set_claims`, `mark_claim`, `finish_exam`.
- Dynamic variables: `essay`, `student_name`, `claim_count`, `retest` (a numbered list of claims to retest, or `none`). The agent's prompt uses all four, so every session must send them.
- No first message: the page sends "I'm ready." as text to start, so the claims go up before the first question.
- The app, not the model, decides follow-ups: a shaky first answer gets one fixed follow-up line ("Give me one specific example." and two others in rotation) that the examiner says word for word, and the claim is only marked after the student answers it.

The agent is public, so anyone with the id can start sessions on this account's credits. Turn on auth (signed URLs from the server) before it leaves the hackathon.

## The UI and the engine

The UI in `public/` is React, and it only talks to `ProveItEngine`. Colours and type live as tokens at the top of `public/styles.css`: warm graphite with one red-pen accent, Schibsted Grotesk for the interface, Newsreader on the paper, and Caveat for the examiner's handwriting. To restyle or replace the UI, keep to the engine contract below. Bun bundles `.ts`, `.tsx`, CSS and assets referenced from `index.html`.

```ts
import { ProveItEngine } from "../lib/engine";
import { SAMPLE_ESSAY } from "../lib/sample";

const engine = new ProveItEngine();
engine.connectRemote();                        // lets VoiceOS start/stop exams
engine.on("change", (s) => render(s));         // full snapshot after every change

// Keep the draft in sync with the inputs, so "prove it" from VoiceOS uses what's on screen.
essayInput.oninput = () => engine.setDraft({ essay: essayInput.value, studentName: nameInput.value });

// Start from a click: the browser needs a user gesture for the mic and for audio playback.
startButton.onclick = () => engine.start({ essay: essayInput.value || SAMPLE_ESSAY, studentName: nameInput.value });
```

### Methods

| Method | What it does |
| - | - |
| `start({ essay, studentName?, claimCount?, timeLimitSec?, noiseGuard?, textOnly? })` | Starts an exam. Defaults come from `/api/config` (4 claims, 150 s). Needs at least 40 words. `noiseGuard` (default on) mutes the mic while the Examiner talks so room noise can't interrupt it. `textOnly` runs with no mic or audio. |
| `stop()` | Ends now. Marked claims are kept; the rest become "untested". |
| `retest()` | After a report, starts a new exam on just the shaky and failed claims. |
| `reset()` | Back to idle for a new essay. |
| `sendText(text)` | Typed answer, in voice or text mode (fallback if the mic fails). |
| `setMicMuted(bool)` | Manual mute. |
| `inputLevel()` / `outputLevel()` | Mic and Examiner voice levels, 0 to 1. Poll them in `requestAnimationFrame` for an orb or meter. |
| `snapshot()` | The current snapshot. |

### Snapshot (`engine.on("change", s => …)`)

| Field | Meaning |
| - | - |
| `phase` | `idle` → `connecting` → `reading` (Examiner is picking claims) → `live` → `wrapping` (closing line) → `done`, or `error` |
| `claims[]` | `{ id, title, quote, status, probed, heard, note, range }`. `status` is `pending`, `pass`, `shaky`, `fail` or `untested`. `probed` is true while the Examiner is pushing back with its one follow-up. `range` is `[start, end)` of the quote inside `essay`, for highlighting (null if not found). |
| `currentId` | The claim being asked about now. |
| `secondsLeft`, `timeLimitSec` | The clock starts when the claims appear, not when the call connects. |
| `mode` | `speaking` (Examiner talking) or `listening` (student's turn) |
| `examinerLine`, `studentLine` | Latest line from each side, for captions |
| `transcript[]` | `{ role: "examiner" | "student", text, at }` |
| `micMuted` | Effective mute (manual or noise guard) |
| `report` | Set when `phase` is `done` (shape below) |
| `error` | Message to show when `phase` is `error` |

### Events

`change` (snapshot), `claims` (the claims appeared), `marked` (one claim got its verdict: the moment for a stamp or colour flash), `probing` (the Examiner is pushing back on a claim), `line` (new transcript line), `done` (report), `error` (message), `remote` (a VoiceOS command arrived).

### Report

```ts
{ id, createdAt, studentName, durationSec, overall,         // overall = Examiner's one-sentence verdict
  score: { pass, shaky, fail, untested, total },
  claims: [{ id, title, quote, status, probed, heard, note }], // heard = what they said, note = Examiner's note
  transcript: [{ role, text, at }] }
```

Shaky and failed claims are the "you wrote it but couldn't explain it" list. `note` includes the correct idea.

## Server API

| Route | |
| - | - |
| `GET /api/config` | `{ agentId, claimCount, timeLimitSec, sample: { title, essay } }` |
| `POST /api/report` | Saves a report (the engine does this) to `data/reports/<id>.json` and `data/latest.json` |
| `GET /api/report/latest` | Last report, or 404 |
| `GET /api/reports` | Up to 50 report summaries, newest first (for a teacher view) |
| `GET/POST /api/state` | What the open page is doing (the engine posts it; VoiceOS reads it) |
| `GET /api/events` | Server-sent events: VoiceOS commands for the page |
| `POST /api/command` | `{ action: "start" | "stop", useSample? }`. 409 if the page isn't open or an exam is already running. |

Environment overrides: `PORT` (4747), `ELEVENLABS_AGENT_ID`, `PROVEIT_CLAIMS` (4), `PROVEIT_SECONDS` (150).

## VoiceOS

**Connected on this Mac by URL.** This VoiceOS build has no "Install from folder" screen, so the integration runs behind a small bridge and VoiceOS connects to it by URL:

1. `bun run voiceos:bridge` (keep it running; it listens on 127.0.0.1 only).
2. VoiceOS → **Apps → Custom → Create**, paste `http://localhost:4750/mcp`, press **Generate**. It shows up in My Apps as "Localhost".

By URL, VoiceOS reads only the tools, not the manifest, so the setup card, the background report pop-up, the fast intents and the preferences screen don't apply; `start_exam` returns as soon as the exam starts (ask "how did I do?" at the end). Where VoiceOS offers **Settings → Agent Mode → Integrations → Install from folder**, pick `voiceos/` instead for the full experience.

Agent Mode on this Mac is **hold Option + Control**.

| Say (hold Option + Control) | What happens | VoiceOS feature |
| - | - | - |
| "Prove it, quiz me on my essay" | A setup card appears in the notch (claims, time, name, use my copied essay). Confirm and the examiner starts in the Prove It window. The exam keeps running in the side notch; when it ends, VoiceOS chimes and shows the report card. | Confirmation card with inputs, background task, result card |
| "Prove it on my clipboard" | Examines whatever essay you copied, from any app (read with `pbpaste` by the local server). | Local MCP runtime |
| "Prove it on this" | If VoiceOS's agent passes the text you're looking at, it examines that. Not guaranteed by the docs; falls back to the essay in Prove It. | Agent screen context (best effort) |
| "Three claims, ninety seconds, I'm Sam" | Sets the exam by voice. | Tool arguments |
| "How am I doing?" | Progress ring, a live countdown and every claim with a badge. | Fast intent, `countdown`, `progress`, `row`, `badge` |
| "Retest me" | A new exam on only the shaky and failed claims, from the saved report. Background, with its own report card. | Background task |
| "How did I do?" / "What did I get wrong?" | Report: header, progress ring with stats, and a widget drawing the marked exam paper. | Fast intent, `widget` |
| "Remind me to retest tomorrow" (or "in a minute" for a demo) | Schedules a VoiceOS reminder: "You couldn't explain the blank cheque. Ready to prove it?" with Retest now and Tomorrow buttons. Retest now starts the retest; Tomorrow pushes it a day. | Reminders (`voiceos/reminders/trigger`, `voiceos/reminders/action`), `notify` |
| "How did the class do?" | Every exam on this Mac: a bar chart of claims defended per student, plus averages. | Fast intent, `bars`, `stats` |
| "Stop the exam" | Asks first, then ends it and keeps the marked claims. | Confirmation card |

Settings in VoiceOS's own preferences screen: default claims per exam, default time limit, and the app's address.

Open the page and click it once first: browsers only play audio on a page you've interacted with. Typed answers: open http://localhost:4747/?text=1 and exams (including ones VoiceOS starts) run over text instead of the mic.

`bun voiceos/try-start.ts <tool> '<json args>'` calls any tool the way VoiceOS does and prints the card it returns (background tools return when the exam ends). `bun voiceos/verify.ts` checks the manifest, every card against VoiceOS's limits, and plays VoiceOS's side of the reminder protocol.

### Demo script (about 2 minutes)

1. Copy the essay in Google Docs. Hold Option + Control: "Prove it on my clipboard, three claims." Confirm the card.
2. Answer two questions well, say "I don't know" to one. Mid-way: "How am I doing?" (countdown card).
3. When it ends, the report card pops from the notch with the marked paper.
4. "Remind me to retest in a minute." A minute later the reminder appears; click Retest now.
5. "How did the class do?" for the teacher view.

## Demo video

`video/` is a Remotion project (it reuses the packages installed in the Donna video project through a `node_modules` link). The app scenes film the real app, so start it first (`bun run start`), then:

```bash
cd video && npx remotion render src/index.ts ProveItDemo out/prove-it-demo.mp4
```

## Tests

```bash
bun run test:exam          # a full exam against the real agent over text (uses a little LLM usage, no voice)
bun run verify:voiceos     # speaks MCP to the VoiceOS server like VoiceOS does; add -- --live to start/stop a real exam
bun run typecheck
```

## Demo checklist

- `bun run start`, open http://localhost:4747 in Chrome, allow the mic.
- Use a headset: the venue is loud, and the Examiner waits for silence to know you've finished.
- The sample essay (causes of WWI) is built in. Answer the alliances question well, and say "I don't know" to the blank cheque one to show a red mark.
