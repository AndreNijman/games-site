#!/usr/bin/env node
// Starts a deploy for every game whose newest version hasn't been picked up.
// The webhook normally gets there first; this catches whatever it missed.
import { loadDeployed, loadPlatform, slugOf } from "./lib.mjs";
import { fileAt, gh } from "./github.mjs";

const platform = loadPlatform();
const deployed = loadDeployed();
if (!(await gh(`orgs/${platform.org}`))) {
  console.log(`The organisation ${platform.org} doesn't exist yet`);
  process.exit(0);
}
const repos = [];
for (let page = 1; ; page++) {
  const batch = await gh(`orgs/${platform.org}/repos?per_page=100&page=${page}`);
  repos.push(...batch);
  if (batch.length < 100) break;
}
for (const repo of repos) {
  if (platform.ignore.includes(repo.name) || repo.archived) continue;
  const head = await gh(`repos/${repo.full_name}/commits/${encodeURIComponent(repo.default_branch)}`, { allow: [404, 409, 422] });
  if (!head || deployed[slugOf(repo.name)]?.sha === head.sha) continue;
  const { statuses } = await gh(`repos/${repo.full_name}/commits/${head.sha}/status?per_page=100`);
  if (statuses.some((s) => s.context === "games.andrenijman.com")) continue;
  if (!(await fileAt(repo.full_name, "game.yaml", head.sha))) continue;
  console.log(`${repo.name}: ${head.sha.slice(0, 7)} hasn't been picked up`);
  await gh(`repos/${platform.platformRepo}/actions/workflows/game.yml/dispatches`, {
    method: "POST", allow: [], token: process.env.DISPATCH_TOKEN, body: { ref: "main", inputs: { repo: repo.name } },
  });
}
