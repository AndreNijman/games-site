#!/usr/bin/env node
// First job of a deploy. Reads one repository at the head of its default
// branch, checks its game.yaml and address, and decides from trust.yaml whether
// it goes live by itself. Reads only; nothing from the repository runs here.
//
//   node platform/check.mjs <repository name>
//
// Outputs: state (skip | invalid | ready), message, sha, auto, plan. The plan
// travels as a job output rather than a file, so the build can't change it.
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
if (!(await fileAt(full, game.screenshot, sha))) invalid(`The screenshot ${game.screenshot} isn't in the repository.`);

// GitHub can take a moment to record a push it has just announced.
const live = deployed[slug];
let pushers = null;
for (let i = 0; i < 6 && !pushers; i++) {
  if (i) await new Promise((r) => setTimeout(r, 5000));
  pushers = pushersSince(await gh(`repos/${full}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`) ?? [], sha, live?.sha);
}
const { auto, waitingOn } = decide(pushers, loadTrust());

summary([
  `| | |`, `|---|---|`,
  `| Address | https://${slug}.${platform.zone}/ |`,
  `| Pushed by | ${(pushers ?? ["unknown"]).join(", ") || "no new pushes"} |`,
  `| Changes | ${live ? `https://github.com/${full}/compare/${live.sha}...${sha}` : `first version: https://github.com/${full}/tree/${sha}`} |`,
  `| Runs a server | ${game.server ? `yes: \`${game.server.main}\`` : "no"} |`,
  `| Goes live | ${auto ? "by itself" : `when Andre approves (${waitingOn.join(", ")})`} |`,
].join("\n"));

finish("ready", auto ? "Building" : `Waiting for Andre's approval (pushed by ${waitingOn.join(", ")})`, {
  sha,
  auto: String(auto),
  plan: JSON.stringify({
    slug, repo: full, repoId: repo.id, sha, game, by: pushers ?? [],
    migrations: migrationsFor(game, live?.migrations),
  }),
});
