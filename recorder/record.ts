// Records the real Prove It app (localhost:4747) running a real exam, frame by frame, for the demo video.
//   bun record.ts   ->  out/frames/*.jpg, out/events.json, out/app.mp4
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import puppeteer from "puppeteer-core";

const OUT = `${import.meta.dir}/out`;
rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/frames`, { recursive: true });

// Remotion's headless Chrome: the system Chrome on this Mac never receives responses from localhost when headless.
const CHROME =
  process.env.CHROME ??
  `${process.env.HOME}/Documents/donna/team/video/node_modules/.remotion/chrome-headless-shell/mac-arm64/chrome-headless-shell-mac-arm64/chrome-headless-shell`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--hide-scrollbars", "--window-size=1920,1080", "--force-device-scale-factor=1"],
  defaultViewport: { width: 1920, height: 1080, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
const cdp = await page.createCDPSession();

const frames: { file: string; t: number }[] = [];
cdp.on("Page.screencastFrame", async ({ data, metadata, sessionId }: any) => {
  const file = `f${String(frames.length).padStart(5, "0")}.jpg`;
  writeFileSync(`${OUT}/frames/${file}`, Buffer.from(data, "base64"));
  frames.push({ file, t: metadata.timestamp });
  await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
});

const events: Record<string, number> = {};
const mark = (name: string) => {
  events[name] = Date.now() / 1000;
  console.log(`${name} at ${(events[name] - events.start0).toFixed(1)}s`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const snap = () => page.evaluate(() => (window as any).proveit.snapshot());
async function waitFor(pred: (s: any) => boolean, ms: number) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (pred(await snap())) return true;
    await sleep(200);
  }
  return false;
}
async function clickText(text: string) {
  const handle = await page.evaluateHandle((t) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(t)), text);
  await (handle as any).click();
}

events.start0 = Date.now() / 1000;
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
// shot=1: no command stream, so this page doesn't take VoiceOS commands away from the user's own tab.
await page.goto("http://localhost:4747/?text=1&shot=1", { waitUntil: "domcontentloaded" });
await page.waitForSelector("h1");
await page.evaluate(async () => {
  await document.fonts.ready;
  const pending = [...document.images].filter((img) => !img.complete);
  await Promise.race([
    Promise.all(pending.map((img) => new Promise((r) => { img.addEventListener("load", r); img.addEventListener("error", r); }))),
    new Promise((r) => setTimeout(r, 8000)),
  ]);
});
mark("landing");
await sleep(4200);

// The scroll dive into the valley.
mark("dive");
const target = await page.evaluate(() => document.getElementById("hand-in")!.offsetTop);
for (let i = 1; i <= 60; i++) {
  const k = i / 60;
  const eased = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
  await page.evaluate((y) => window.scrollTo(0, y), Math.round(target * eased));
  await sleep(40);
}
await sleep(900);

// Hand in: name, then the sample essay.
mark("handin");
await page.click(".field input");
await page.keyboard.type("Ana", { delay: 110 });
await sleep(400);
await clickText("Use a sample essay");
await sleep(1600);

// A real exam, typed answers (text mode), against the real ElevenLabs examiner.
mark("start");
await clickText("Start the exam");
if (!(await waitFor((s) => s.phase === "live" && s.claims.length > 0, 30000))) {
  const s = await snap();
  console.log(`exam did not start: phase=${s.phase} error=${s.error}`);
}
mark("claims");
console.log("claims:", (await snap()).claims.map((c: any) => c.title).join(" | "));
await waitFor((s) => !!s.examinerLine, 15000);
await sleep(1500);

// Scripted student answers, keyed by the claim the examiner is asking about. A follow-up probe
// ("Give me one specific example.") names no topic, so it gets the second answer for the last topic.
// The story: alliances defended, blank cheque "I don't know", militarism vague then defended after the probe.
const ANSWERS: Record<string, [string, string]> = {
  cheque: ["I don't know.", "I'm not sure."],
  militarism: [
    "Because they had a lot of weapons.",
    "Once everyone had huge armies ready to mobilise, whoever moved first had the advantage, so leaders felt they had to strike before the other side did.",
  ],
  belgium: [
    "Germany wanted to beat France fast before Russia was ready, so it went through Belgium, and Britain had promised to protect Belgian neutrality.",
    "Britain had signed the 1839 Treaty of London guaranteeing Belgium's neutrality, and it didn't want Germany controlling the coast right across the Channel.",
  ],
  nationalism: [
    "Serbian nationalists wanted all the South Slavs in one country, and many lived inside Austria-Hungary, so Austria saw Serbia as a threat to its empire.",
    "Gavrilo Princip was a Bosnian Serb nationalist who wanted Bosnia out of Austria-Hungary, and that's why he shot Franz Ferdinand.",
  ],
  alliances: [
    "The countries had promised to defend each other, so when Austria-Hungary attacked Serbia, Russia backed Serbia, Germany backed Austria, and France and Britain got pulled in.",
    "When Russia mobilised to protect Serbia, Germany declared war on Russia and then on France, Russia's ally, so one local fight became a war between all the great powers.",
  ],
};
const topicOf = (q: string) =>
  /blank cheque|vienna|ultimatum/i.test(q) ? "cheque"
  : /militar|naval|arms race|conscript|strike first|weapon/i.test(q) ? "militarism"
  : /belgi|schlieffen/i.test(q) ? "belgium"
  : /nationalis|south slav/i.test(q) ? "nationalism"
  : /alliance/i.test(q) ? "alliances"
  : "";
const asked: Record<string, number> = {};
let lastTopic = "alliances";
function answerFor(q: string): string {
  const topic = topicOf(q) || lastTopic;
  lastTopic = topic;
  const n = (asked[topic] = (asked[topic] ?? 0) + 1);
  return ANSWERS[topic][Math.min(n, 2) - 1];
}

let opened = false;
for (let turn = 0; turn < 8; turn++) {
  const s = await snap();
  if (s.phase !== "live") break;
  if (!opened) {
    await clickText("Type instead");
    opened = true;
    await sleep(300);
  }
  const before = s.transcript.length;
  mark(`answer${turn}`);
  const answer = answerFor(s.examinerLine);
  console.log(`  examiner: ${s.examinerLine}\n  student:  ${answer}`);
  await page.click(".type-input");
  await page.keyboard.type(answer, { delay: 18 });
  await sleep(250);
  await clickText("Send");
  await waitFor((x) => x.phase !== "live" || x.transcript.slice(before + 1).some((l: any) => l.role === "examiner"), 20000);
  await sleep(1300);
}

await waitFor((s) => s.phase === "done", 25000);
mark("report");
await sleep(2500);
// Read down the findings.
for (let i = 0; i < 40; i++) {
  await page.evaluate(() => document.querySelector(".findings")?.scrollBy(0, 9));
  await sleep(50);
}
await sleep(1500);
mark("end");

await cdp.send("Page.stopScreencast");
await browser.close();

// Constant 30 fps video from the variable-rate frames.
const lines: string[] = [];
for (let i = 0; i < frames.length; i++) {
  const next = frames[i + 1]?.t ?? frames[i].t + 1 / 30;
  lines.push(`file 'frames/${frames[i].file}'`, `duration ${Math.max(0.001, next - frames[i].t).toFixed(4)}`);
}
lines.push(`file 'frames/${frames[frames.length - 1].file}'`);
writeFileSync(`${OUT}/frames.txt`, lines.join("\n"));
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", `${OUT}/frames.txt`, "-r", "30", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "18", `${OUT}/app.mp4`]);
const first = frames[0].t;
writeFileSync(`${OUT}/events.json`, JSON.stringify(Object.fromEntries(Object.entries(events).map(([k, v]) => [k, +(v - first).toFixed(2)])), null, 2));
console.log(`frames: ${frames.length}, video: ${OUT}/app.mp4`);
