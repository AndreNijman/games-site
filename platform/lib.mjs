// The games platform's rules, with no network in them so they can be tested:
// who may go live, which address a repository gets, what a game.yaml may say,
// and the Worker each game is deployed as.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { parse } from "yaml";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readYaml = (p) => parse(readFileSync(join(ROOT, p), "utf8"));
export const loadPlatform = () => readYaml("platform/platform.yaml");
export const loadTrust = () => readYaml("platform/trust.yaml");

const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false });
const validate = ajv.compile(JSON.parse(readFileSync(join(ROOT, "platform/game.schema.json"), "utf8")));

/** Friends build with AI agents, so every game carries the rules those read. */
export const AGENTS_MISSING = "AGENTS.md is missing. Copy it, and CLAUDE.md, from github.com/andrenijman-games/template-game";

// ── trust ────────────────────────────────────────────────────────────────────
/** "full" or "review". Anything unexpected is "review". */
export function trustOf(login, trust) {
  const name = String(login ?? "").toLowerCase();
  const found = Object.entries(trust.people ?? {}).find(([k]) => k.toLowerCase() === name);
  return (found ? found[1] : trust.default) === "full" ? "full" : "review";
}

/**
 * Who pushed since the live version, from GitHub's own record of pushes
 * (newest first). Commit authors are not used: anyone can write any name in a
 * commit. `live` is what the platform recorded at the last deploy.
 *
 * Every push newer than the recorded one counts, even if the branch was later
 * put back: someone may have built on it meanwhile. For a first version, or
 * when the default branch isn't the one last deployed, pushes to every branch
 * count, so switching branches can't leave a name behind. Null when the record
 * doesn't reach far enough back, which means approval.
 */
export function pushersSince(activity, { head, ref, live, complete = true }) {
  const onRef = activity.filter((a) => a.ref === ref);
  const entry = onRef.find((a) => a.after === head);
  if (!entry) return null;
  const sameBranch = live?.activityId && live.ref === ref;
  const pool = sameBranch ? onRef : activity;
  const end = sameBranch ? pool.findIndex((a) => a.id === live.activityId) : pool.length;
  if (end < 0 || (!sameBranch && !complete)) return null;
  return { activityId: entry.id, pushers: [...new Set(pool.slice(0, end).map((a) => a.actor?.login ?? "(unknown)"))] };
}

/** Whether a version goes live by itself, and who it is waiting on if not. */
export function decide(pushers, trust) {
  if (!pushers) return { auto: false, waitingOn: ["(unknown)"] };
  const waitingOn = pushers.filter((p) => trustOf(p, trust) !== "full");
  return { auto: waitingOn.length === 0, waitingOn };
}

// ── addresses ────────────────────────────────────────────────────────────────
export function slugOf(repoName) {
  const slug = repoName.toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/.test(slug) && !slug.includes("--") ? slug : null;
}

/** Hosts of the hub's own games, read from games.ts without running it. */
export function hubHosts() {
  return [...readFileSync(join(ROOT, "src/data/games.ts"), "utf8").matchAll(/^\s+host: "([^"]+)"/gm)].map((m) => m[1]);
}

/** What is live, by slug: the platform's own record, which no game can write. */
export function loadDeployed() {
  const dir = join(ROOT, "platform/deployed");
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".json"))
    .map((f) => [f.slice(0, -5), JSON.parse(readFileSync(join(dir, f), "utf8"))]));
}

/** Why a repository can't have its address, or null. */
export function addressProblem({ name, id, platform, deployed, resolves, taken = hubHosts() }) {
  const slug = slugOf(name);
  if (!slug) return `The repository's name is the game's address, so it has to be 2 to 30 letters, numbers and single dashes. Rename the repository.`;
  const host = `${slug}.${platform.zone}`;
  if (platform.reserved.includes(slug) || taken.includes(host)) return `${host} is already used. Rename the repository.`;
  const live = deployed[slug];
  if (live && live.repoId !== id) return `${host} belongs to another repository, ${live.repo}. Rename this one, or ask Andre to release the address.`;
  if (!live && resolves) return `${host} is already used by something else. Rename the repository.`;
  return null;
}

// ── game.yaml ────────────────────────────────────────────────────────────────
/** Parses, checks and fills in a game.yaml. Every problem is listed at once. */
export function readGame(text, { hasPackageJson }) {
  let game;
  try {
    game = parse(text);
  } catch (err) {
    return { game: null, problems: [`game.yaml can't be read: ${err.message.split("\n")[0]}`] };
  }
  if (!game || typeof game !== "object" || Array.isArray(game)) return { game: null, problems: ["game.yaml is empty"] };
  if (!validate(game)) {
    const problems = validate.errors.map((e) => {
      const at = e.instancePath.slice(1).replaceAll("/", ".") || "game.yaml";
      if (e.keyword === "additionalProperties") return `${at}: unknown setting "${e.params.additionalProperty}"`;
      if (e.keyword === "required") return `${at}: "${e.params.missingProperty}" is missing`;
      return `${at}: ${e.message}`;
    });
    return { game: null, problems: [...new Set(problems)] };
  }
  // The starter's own details. Without this every new repository would put it on the hub.
  const starter = [["author", "Your Name"], ["name", "Dots"]].filter(([k, v]) => game[k] === v).map(([k]) => k);
  if (starter.length) return { game: null, problems: [`game.yaml still has the starter's ${starter.join(" and ")}. Fill it in and push.`] };
  const genres = game.genre.map((g) => g.toLowerCase());
  game.meta ??= `${/^[aeiou]/.test(genres[0]) ? "An" : "A"} ${genres.length > 1 ? `${genres.slice(0, -1).join(", ")} and ${genres.at(-1)}` : genres[0]} game.`;
  game.alt ??= `Screenshot of ${game.name} being played`;
  const given = game.build ?? {};
  const command = given.command !== undefined ? given.command : hasPackageJson ? "npm run build" : null;
  game.build = {
    install: given.install !== undefined ? given.install : hasPackageJson ? "npm ci" : null,
    checks: given.checks ?? [],
    command,
    output: given.output ?? (command ? "dist" : "."),
  };
  return { game, problems: [] };
}

// ── the Worker ───────────────────────────────────────────────────────────────
/** Durable Object migrations, worked out from the classes already deployed. */
export function migrationsFor(game, previous = []) {
  const known = new Set(previous.flatMap((m) => m.new_sqlite_classes));
  const added = [...new Set(Object.values(game.server?.rooms ?? {}))].filter((c) => !known.has(c));
  return added.length ? [...previous, { tag: `v${previous.length + 1}`, new_sqlite_classes: added }] : previous;
}

/**
 * The only wrangler configs a game is ever deployed with. The deploy job writes
 * them from checked values; a wrangler file in the repository is ignored.
 *
 * `front` has the address and the game's files. `server` is the game's own
 * code, in a Worker of its own with no address: only the front can call it, so
 * it runs apart from the code that takes the site's login cookies off.
 */
export function workerConfigs({ slug, game, platform, migrations }) {
  const host = `${slug}.${platform.zone}`;
  const offline = !game.publish;
  const common = {
    compatibility_date: platform.compatibilityDate,
    compatibility_flags: ["nodejs_compat"],
    workers_dev: false,
    preview_urls: false,
    observability: { enabled: true },
  };
  const serving = Boolean(game.server) && !offline;
  return {
    front: {
      name: `game-${slug}`,
      ...common,
      routes: [{ pattern: host, custom_domain: true }],
      ...(serving || offline ? { main: "index.js", no_bundle: true } : {}),
      ...(serving ? { services: [{ binding: "SERVER", service: `game-${slug}-server` }] } : {}),
      assets: {
        directory: "../site",
        not_found_handling: "404-page",
        ...(serving || offline ? { run_worker_first: offline ? true : game.server.paths } : {}),
      },
    },
    server: serving ? {
      name: `game-${slug}-server`,
      ...common,
      main: "index.js",
      no_bundle: true,
      find_additional_modules: true,
      rules: [
        { type: "ESModule", globs: ["**/*.js", "**/*.mjs"], fallthrough: false },
        { type: "CompiledWasm", globs: ["**/*.wasm"], fallthrough: false },
      ],
      vars: { ...(game.server.vars ?? {}), ALLOWED_ORIGINS: `https://${host}` },
      ...(migrations.length ? {
        durable_objects: { bindings: Object.entries(game.server.rooms ?? {}).map(([name, class_name]) => ({ name, class_name })) },
        migrations,
      } : {}),
    } : null,
  };
}

/** The front's code: platform/entry.js, on or offline. */
export const frontEntry = (game) =>
  readFileSync(join(ROOT, "platform/entry.js"), "utf8").replace("__OFFLINE__", String(!game.publish));

/**
 * The server's entry. A class the game no longer uses stays exported as an
 * empty one, so what players saved in it isn't deleted.
 */
export function serverEntry({ game, migrations }) {
  const current = new Set(Object.values(game.server.rooms ?? {}));
  const classes = migrations.flatMap((m) => m.new_sqlite_classes);
  const live = classes.filter((c) => current.has(c));
  const retired = classes.filter((c) => !current.has(c));
  return [
    ...(retired.length ? [`import { DurableObject } from "cloudflare:workers";`] : []),
    `export { ${["default", ...live].join(", ")} } from "./game/index.js";`,
    ...retired.map((c) => `export class ${c} extends DurableObject {}`),
    "",
  ].join("\n");
}

// ── the hub ──────────────────────────────────────────────────────────────────
/** The card, in the shape src/data/games.ts uses. */
export function hubEntry({ slug, game, repo, added, platform }) {
  return {
    host: `${slug}.${platform.zone}`,
    added,
    name: game.name,
    genre: game.genre,
    description: game.description,
    meta: game.meta,
    credit: `made by ${game.author}`,
    image: `community-${slug}.png`,
    alt: game.alt,
    label: `Play ${game.name}, a free browser game by ${game.author}`,
    author: { "@type": "Person", name: game.author, url: `https://github.com/${repo}` },
  };
}
