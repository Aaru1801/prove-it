/** Smoke test: speaks real MCP over stdio to server.ts the way VoiceOS does, and checks the manifest contract.
 *  bun verify.ts          read-only tools must succeed; start/stop are checked for well-formed cards only
 *  bun verify.ts --live   also starts an exam in the open Prove It page, checks status, then stops it */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { unlinkSync } from "node:fs";
import { z } from "zod";

const dir = import.meta.dir;
const live = process.argv.includes("--live");
const manifest = await Bun.file(`${dir}/voiceos.integration.json`).json();
const GLYPHS = new Set(
  "calendar clock timer bed car mail message music sun moon cloud rain star folder file globe pin phone person heart bolt check x mic note list battery chart dollar home wifi coffee plane sparkle".split(
    " ",
  ),
);

const failures: string[] = [];
const check = (ok: unknown, msg: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failures.push(msg);
};

check(manifest.schemaVersion === 1, "manifest schemaVersion is 1");
check(/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(manifest.id), `id ${manifest.id} is reverse-DNS`);
check(/^\d+\.\d+\.\d+$/.test(manifest.version), "version is semver");
check(manifest.summary?.length >= 1 && manifest.summary.length <= 140 && !manifest.summary.includes("\n"), `summary is 1-140 chars (${manifest.summary?.length})`);
check(manifest.publisher?.id && manifest.publisher?.name, "publisher has id and name");
check(await Bun.file(manifest.runtime?.command ?? "").exists(), `runtime command ${manifest.runtime?.command} exists`);
check(Array.isArray(manifest.tools) && manifest.tools.length > 0, "at least one tool");
for (const t of manifest.tools) {
  check(/^[a-z][a-z0-9_]*$/.test(t.name), `tool ${t.name} is snake_case`);
  check(t.description?.length > 40 && /use when/i.test(t.description), `${t.name} description says what it does and when to use it`);
  check(t.inputSchema?.type === "object", `${t.name} inputSchema is an object schema`);
  for (const [k, v] of Object.entries<any>(t.inputSchema?.properties ?? {})) check(v.description, `${t.name}.${k} has a description`);
}
check((manifest.asr?.vocabulary ?? []).every((w: string) => w.trim().length >= 1 && w.length <= 80 && !w.includes(",")), "asr vocabulary terms are valid");
const perms = new Set((manifest.permissions ?? []).map((p: any) => p.kind));
const backgroundTools = manifest.tools.filter((t: any) => t.execution?.mode === "background").map((t: any) => t.name);
check(!backgroundTools.length || perms.has("background"), `background tools (${backgroundTools.join(", ") || "none"}) have the background permission`);
for (const t of manifest.tools) {
  if (!t.confirmation) continue;
  const footer = t.confirmation.root?.footer?.flatMap((f: any) => f.items ?? []) ?? [];
  check(t.confirmation.schemaVersion === 1 && footer.filter((i: any) => i.role === "confirm").length === 1 && footer.filter((i: any) => i.role === "cancel").length === 1, `${t.name} confirmation has one confirm and one cancel`);
}
for (const t of manifest.tools) {
  if (!t.confirmation) continue;
  const binds = [...JSON.stringify(t.confirmation).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
  const props = Object.keys(t.inputSchema?.properties ?? {});
  check(binds.every((b) => props.includes(b)), `${t.name} confirmation binds only real inputs (${binds.join(", ") || "none"})`);
}
const toolNames = new Set(manifest.tools.map((t: any) => t.name));
for (const it of manifest.intents ?? []) {
  check(/^[a-z][a-z0-9_]{0,63}$/.test(it.name), `intent ${it.name} has a valid name`);
  check(toolNames.has(it.tool) && !backgroundTools.includes(it.tool), `intent ${it.name} targets a declared, non-background tool`);
  const en = it.utterances?.en ?? [];
  check(en.length >= 1 && en.length <= 20 && en.every((u: string) => u.length <= 500), `intent ${it.name} has 1-20 utterances`);
  check(it.description?.length >= 1 && it.response?.en?.length >= 1, `intent ${it.name} has a description and a response`);
  const target = manifest.tools.find((t: any) => t.name === it.tool);
  const fixed = Object.keys(it.fixedArgs ?? {});
  check(fixed.every((k) => k in (target?.inputSchema?.properties ?? {})), `intent ${it.name} fixedArgs are real inputs (${fixed.join(", ") || "none"})`);
}
if (manifest.icon) check(await Bun.file(`${dir}/${manifest.icon}`).exists(), `icon ${manifest.icon} exists`);

const remindersFile = `${process.env.TMPDIR ?? "/tmp/"}proveit-verify-reminders-${Date.now()}.json`;
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["server.ts"],
  cwd: dir,
  stderr: "inherit",
  env: { ...(process.env as Record<string, string>), PROVEIT_REMINDERS: remindersFile },
});
const client = new Client({ name: "proveit-verify", version: "1.0.0" });
// Play VoiceOS's side of the reminder protocol: accept the trigger, remember it.
const triggered: any[] = [];
client.setRequestHandler(z.object({ method: z.literal("voiceos/reminders/trigger"), params: z.any() }), async (req) => {
  triggered.push(req.params);
  return { notificationId: `n${triggered.length}` };
});
await client.connect(transport);
check(true, "MCP handshake succeeded");

const { tools } = await client.listTools();
const served = new Set(tools.map((t) => t.name));
const declared = new Set<string>(manifest.tools.map((t: any) => t.name));
for (const n of declared) check(served.has(n), `server registers declared tool ${n}`);
for (const n of served) check(declared.has(n), `manifest declares served tool ${n}`);
for (const t of tools) {
  const m = manifest.tools.find((x: any) => x.name === t.name);
  if (!m) continue;
  const servedProps = Object.keys(t.inputSchema?.properties ?? {}).sort().join(",");
  const declaredProps = Object.keys(m.inputSchema?.properties ?? {}).sort().join(",");
  check(servedProps === declaredProps, `${t.name} input properties match the manifest (${servedProps || "none"})`);
}

async function run(name: string, args: Record<string, unknown>, mustSucceed: boolean) {
  const res: any = await client.callTool({ name, arguments: args });
  const text = res.content?.find((c: any) => c.type === "text")?.text;
  let payload: any = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  check(payload, `${name} returns JSON text`);
  if (mustSucceed) check(payload?.ok === true, `${name} succeeded against the running app${payload?.ok ? "" : `: ${payload?.error}`}`);
  const blocks: any[] = payload?._voiceos_glance?.blocks ?? [];
  check(blocks.length >= 1 && blocks.length <= 3, `${name} returns 1-3 glance blocks (${blocks.length})`);
  const problems = blocks.flatMap(validateBlock);
  check(!problems.length, `${name} glance blocks are within caps${problems.length ? `: ${problems.join("; ")}` : ""}`);
  const { _voiceos_glance, ...data } = payload ?? {};
  console.log(`      ${name} -> ${JSON.stringify(data).slice(0, 260)}`);
  return payload;
}

await run("exam_status", {}, true);
await run("exam_results", {}, true);
await run("class_summary", {}, true);

const reminder = await run("remind_retest", { in_minutes: 0.1 }, true);
if (reminder?.ok) {
  const t0 = Date.now();
  while (!triggered.length && Date.now() - t0 < 12000) await Bun.sleep(250);
  const r = triggered[0];
  check(r?.message && r.actions?.some((a: any) => a.id === "retest_now"), `reminder reached VoiceOS with a Retest now button${r ? `: "${r.message}"` : ""}`);
  check(r?.actions?.every((a: any) => /^[\w-]{1,64}$/.test(a.id) && a.label.length <= 32) && (r?.message ?? "").length <= 2000, "reminder fits VoiceOS limits");
  const click: any = await client.request(
    { method: "voiceos/reminders/action", params: { notificationId: "n1", actionId: "tomorrow", data: r?.data } },
    z.object({ ok: z.boolean(), message: z.string().optional() }).passthrough(),
  );
  check(click?.ok === true, `"Tomorrow" button reschedules: ${click?.message}`);
}
try {
  unlinkSync(remindersFile);
} catch {}
if (live) {
  await run("start_exam", { use_sample: true }, true);
  await Bun.sleep(6000);
  await run("exam_status", {}, true);
  await run("stop_exam", {}, true);
} else {
  // Without --live these must not start anything; stop with no exam running returns a clean error card.
  await run("stop_exam", {}, false);
}

await client.close();
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed");
process.exit(failures.length ? 1 : 0);

function validateBlock(b: any): string[] {
  const p: string[] = [];
  const len = (s: unknown, min: number, max: number, what: string) => {
    const n = String(s ?? "").trim().length;
    if (n < min || n > max) p.push(`${b.type}.${what} length ${n} not in ${min}-${max}`);
  };
  const tone = (t: unknown, what: string) => {
    if (t !== undefined && !["good", "bad", "neutral"].includes(String(t))) p.push(`${b.type}.${what} "${t}" is not a tone`);
  };
  const glyph = (g: unknown, what: string) => {
    if (g !== undefined && !GLYPHS.has(String(g))) p.push(`${b.type}.${what} "${g}" is not an allowed glyph`);
  };
  switch (b.type) {
    case "header":
      len(b.title, 1, 60, "title");
      if (b.trailing !== undefined) len(b.trailing, 1, 40, "trailing");
      glyph(b.icon, "icon");
      break;
    case "stats":
      if (!(b.items?.length >= 1 && b.items.length <= 3)) p.push(`stats has ${b.items?.length} items`);
      for (const i of b.items ?? []) {
        len(i.label, 1, 48, "label");
        len(i.value, 1, 20, "value");
        tone(i.tone, "tone");
      }
      break;
    case "list":
      if (!(b.rows?.length >= 1 && b.rows.length <= 6)) p.push(`list has ${b.rows?.length} rows`);
      for (const r of b.rows ?? []) {
        len(r.title, 1, 60, "title");
        if (r.subtitle !== undefined) len(r.subtitle, 1, 72, "subtitle");
        if (r.trailing !== undefined) len(r.trailing, 1, 24, "trailing");
        if (r.badge !== undefined) {
          len(r.badge.text, 1, 24, "badge.text");
          tone(r.badge.tone, "badge.tone");
          if (r.trailing !== undefined) p.push("list row has both badge and trailing");
        }
        glyph(r.icon, "icon");
      }
      break;
    case "progress":
      if (!(Number.isFinite(b.value) && b.value >= 0)) p.push(`progress.value ${b.value}`);
      if (b.max !== undefined && !(b.max > 0)) p.push(`progress.max ${b.max}`);
      if (b.style !== undefined && !["bar", "ring"].includes(b.style)) p.push(`progress.style ${b.style}`);
      if (b.label !== undefined) len(b.label, 1, 60, "label");
      glyph(b.icon, "icon");
      tone(b.tone, "tone");
      break;
    case "countdown":
      if ((b.until === undefined) === (b.seconds === undefined)) p.push("countdown needs exactly one of until or seconds");
      if (b.until !== undefined && Number.isNaN(Date.parse(b.until))) p.push(`countdown.until ${b.until}`);
      if (b.label !== undefined) len(b.label, 1, 60, "label");
      break;
    case "row":
      if (!(b.children?.length >= 2 && b.children.length <= 3)) p.push(`row has ${b.children?.length} children`);
      for (const c of b.children ?? []) {
        if (c.type === "row" || c.type === "widget") p.push(`row cannot hold ${c.type}`);
        else p.push(...validateBlock(c));
      }
      break;
    case "widget":
      len(b.html, 1, 300000, "html");
      if (b.height !== undefined && !(b.height >= 60 && b.height <= 420)) p.push(`widget.height ${b.height}`);
      if (b.data !== undefined && JSON.stringify(b.data).length > 16384) p.push("widget.data over 16384 chars");
      if (b.label !== undefined) len(b.label, 1, 60, "label");
      break;
    case "bars":
      if (!(b.labels?.length >= 2 && b.labels.length <= 7) || b.labels.length !== b.values?.length) p.push("bars labels/values mismatch");
      for (const l of b.labels ?? []) len(l, 1, 12, "label");
      for (const v of b.values ?? []) if (!(Number.isFinite(v) && v >= 0)) p.push(`bars value ${v}`);
      if (b.title !== undefined) len(b.title, 1, 60, "title");
      break;
    case "keyValue":
      if (!(b.pairs?.length >= 1 && b.pairs.length <= 5)) p.push(`keyValue has ${b.pairs?.length} pairs`);
      for (const [k, v] of b.pairs ?? []) {
        len(k, 1, 32, "label");
        len(v, 1, 64, "value");
      }
      break;
    default:
      p.push(`unexpected block type ${b.type}`);
  }
  return p;
}
