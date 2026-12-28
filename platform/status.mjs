#!/usr/bin/env node
// Shows a deploy's progress on the commit in the game's own repository.
//   node platform/status.mjs <repository name> <sha> <pending|success|failure|error> <message> [link]
import { loadPlatform } from "./lib.mjs";
import { gh } from "./github.mjs";

const [name, sha, state, message, link] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("No commit to report on");
const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: here, GITHUB_RUN_ID: run } = process.env;
await gh(`repos/${loadPlatform().org}/${name}/statuses/${sha}`, {
  method: "POST",
  allow: [],
  body: { context: "games.andrenijman.com", state, description: message.slice(0, 140), target_url: link || `${server}/${here}/actions/runs/${run}` },
});
