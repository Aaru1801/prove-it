/** Calls a Prove It tool over MCP the way VoiceOS does and prints what comes back (background tools
 *  return when the exam ends). Answer the exam in the open Prove It page (open it with ?text=1 to type).
 *    bun try-start.ts [tool] [json-args]      e.g.  bun try-start.ts start_exam '{"claims":3}' */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [tool = "start_exam", argsJson = '{"use_sample":true}'] = process.argv.slice(2);
const client = new Client({ name: "proveit-try", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ["server.ts"], cwd: import.meta.dir, stderr: "inherit" }));
const t0 = Date.now();
const res: any = await client.callTool({ name: tool, arguments: JSON.parse(argsJson) }, undefined, { timeout: 15 * 60 * 1000 });
const payload = JSON.parse(res.content?.find((c: any) => c.type === "text")?.text ?? "{}");
const { _voiceos_glance, ...data } = payload;
console.log(`${tool} returned after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log("data:", JSON.stringify(data).slice(0, 600));
console.log("blocks:", JSON.stringify((_voiceos_glance?.blocks ?? []).map((b: any) => (b.type === "widget" ? { type: "widget", height: b.height, data: b.data } : b))).slice(0, 900));
await client.close();
