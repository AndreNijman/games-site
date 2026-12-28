#!/usr/bin/env node
// First job of a deploy. Reads one repository at the head of its default
// branch, checks its game.yaml and address, and decides from trust.yaml whether
// it goes live by itself. Reads only; nothing from the repository runs here.
//
//   node platform/check.mjs <repository name>
//
// Outputs: state (skip | invalid | ready), message, sha, auto, plan. The plan
// travels as a job output rather than a file, so the build can't change it.
import sharp from "sharp";
import { addressProblem, decide, loadDeployed, loadPlatform, loadTrust, migrationsFor, pushersSince, readGame, slugOf } from "./lib.mjs";
import { fileAt, gh, output, resolves, summary } from "./github.mjs";

const platform = loadPlatform();
const name = process.argv[2] ?? "";
if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) throw new Error("Give a repository name");
const full = `${platform.org}/${name}`;

function finish(state, message, extra = {}) {
  console.log(`${state}: ${message}`);
  summary(`**${full}**: ${message}`);
  output({ state, message: message.replace(/\s+/g, " ").slice(0, 140), sha: "", auto: "false", plan: "{}", ...extra });
  process.exit(0);
}

const repo = await gh(`repos/${full}`);
if (!repo || platform.ignore.includes(repo.name)) finish("skip", "not a game repository");
if (repo.owner.login.toLowerCase() !== platform.org.toLowerCase()) finish("skip", "this repository has moved out of the organisation");
const branch = repo.default_branch;
const head = await gh(`repos/${full}/commits/${encodeURIComponent(branch)}`, { allow: [404, 409, 422] });
if (!head) finish("skip", "the repository is empty");
const sha = head.sha;
const invalid = (message) => finish("invalid", message, { sha });

const text = await fileAt(full, "game.yaml", sha);
if (!text) finish("skip", "there is no game.yaml yet");
if (repo.private) invalid("Games here have to be public repositories.");

const deployed = loadDeployed();
const slug = slugOf(repo.name);
const problem = addressProblem({
  name: repo.name, id: repo.id, platform, deployed,
  resolves: slug && !deployed[slug] ? await resolves(`${slug}.${platform.zone}`) : false,
});
if (problem) invalid(problem);

const { game, problems } = readGame(text.toString("utf8"), { hasPackageJson: Boolean(await fileAt(full, "package.json", sha)) });
if (problems.length) {
  summary(problems.map((p) => `- ${p}`).join("\n"));
  invalid(problems.join("; "));
}
const shot = await fileAt(full, game.screenshot, sha);
if (!shot) invalid(`The screenshot ${game.screenshot} isn't in the repository.`);
const picture = await sharp(shot, { limitInputPixels: 50_000_000 }).metadata().catch(() => null);
if (!picture || !["png", "jpeg", "webp"].includes(picture.format)) invalid(`${game.screenshot} isn't a PNG, JPEG or WebP picture.`);
if (picture.width < 800) invalid(`${game.screenshot} is ${picture.width} pixels wide; it needs at least 800.`);

// GitHub can take a moment to record a push it has just announced.
const live = deployed[slug];
const ref = `refs/heads/${branch}`;
let since = null;
for (let i = 0; i < 6 && !since; i++) {
  if (i) await new Promise((r) => setTimeout(r, 5000));
  const sameBranch = live?.activityId && live.ref === ref;
  const activity = await gh(`repos/${full}/activity?per_page=100${sameBranch ? `&ref=${encodeURIComponent(ref)}` : ""}`) ?? [];
  since = pushersSince(activity, { head: sha, ref, live, complete: activity.length < 100 });
  if (!since && activity.some((a) => a.ref === ref && a.after === sha)) break; // recorded, but too long ago to follow
}
const { auto, waitingOn } = decide(since?.pushers, loadTrust());

summary([
  `| | |`, `|---|---|`,
  `| Address | https://${slug}.${platform.zone}/ |`,
  `| Pushed by | ${(since?.pushers ?? ["unknown"]).join(", ") || "no new pushes"} |`,
  `| Changes | ${live?.sha ? `https://github.com/${full}/compare/${live.sha}...${sha}` : `first version: https://github.com/${full}/tree/${sha}`} |`,
  `| Runs a server | ${game.server ? `yes: \`${game.server.main}\`` : "no"} |`,
  `| Goes live | ${auto ? "by itself" : `when Andre approves (${waitingOn.join(", ")})`} |`,
].join("\n"));

finish("ready", auto ? "Building" : `Waiting for Andre's approval (pushed by ${waitingOn.join(", ")})`, {
  sha,
  auto: String(auto),
  plan: JSON.stringify({
    slug, repo: full, repoId: repo.id, sha, ref, activityId: since?.activityId ?? null, game, by: since?.pushers ?? [],
    migrations: migrationsFor(game, live?.migrations),
  }),
});
