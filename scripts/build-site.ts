// Builds the static site in dist/ for GitHub Pages. The examiner's agent ID comes from the environment
// (ELEVENLABS_AGENT_ID: .env locally, the repository secret in CI) and goes to dist/api/config, which the
// engine reads in place of the local server's /api/config. It is never committed.
import { $ } from "bun";

const agentId = process.env.ELEVENLABS_AGENT_ID;
if (!agentId) {
  console.error("Set ELEVENLABS_AGENT_ID (in .env, or as a repository secret in CI).");
  process.exit(1);
}
await $`rm -rf dist`;
await $`bun build public/index.html --outdir dist --minify`;
await $`mkdir -p dist/art dist/api`;
await $`cp public/art/valley.webp public/art/sponsor-*.png dist/art/`;
await Bun.write("dist/api/config", JSON.stringify({ agentId, claimCount: 4, timeLimitSec: 150 }));
await Bun.write("dist/.nojekyll", "");
console.log("Built dist/");
