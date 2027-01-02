import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import * as lib from "../../platform/lib.mjs";
import { repoToDeploy, signedByGitHub } from "../../platform/hook/index.js";
import community from "../../src/data/community.json";
import { GAMES } from "../../src/data/games";

const trust = { default: "review", people: { Andre: "full", Henry: "full", Evz: "review" } };
let ids = 0;
const M = "refs/heads/main";
const push = (login: string | null, after: string, ref = M) => ({ id: ++ids, actor: login && { login }, after, ref });
type Push = ReturnType<typeof push>;
/** `activity` is newest first; `at` is the push that was deployed last. */
const verdict = (activity: Push[], head: string, at?: Push, ref = M, complete = true) =>
  lib.decide(lib.pushersSince(activity, { head, ref, complete, live: at && { activityId: at.id, ref: at.ref } })?.pushers, trust);

describe("who goes live by themselves", () => {
  it("a trusted push does, a reviewed or unknown person's waits", () => {
    const old = push("Evz", "a");
    expect(verdict([push("Henry", "b"), old], "b", old).auto).toBe(true);
    expect(verdict([push("henry", "b")], "b").auto).toBe(true);
    expect(verdict([push("Evz", "b")], "b")).toEqual({ auto: false, waitingOn: ["Evz"] });
    expect(verdict([push("Tim", "b")], "b").auto).toBe(false);
    expect(verdict([push(null, "b")], "b").auto).toBe(false);
  });
  it("a trusted push on top of unapproved work waits too", () => {
    const live = push("Henry", "a");
    expect(verdict([push("Henry", "c"), push("Evz", "b"), live], "c", live)).toEqual({ auto: false, waitingOn: ["Evz"] });
  });
  it("putting the live version back doesn't hide what was pushed in between", () => {
    const live = push("Henry", "L");
    expect(verdict([push("Henry", "H"), push("Evz", "L"), push("Evz", "E1"), live], "H", live).auto).toBe(false);
    expect(verdict([push("Evz", "L"), push("Evz", "E1"), live], "L", live).auto).toBe(false);
  });
  it("switching the default branch doesn't either", () => {
    const live = push("Henry", "L");
    const feature = push("Henry", "H", "refs/heads/feature");
    expect(verdict([feature, push("Evz", "E1"), live], "H", live, "refs/heads/feature").auto).toBe(false);
    expect(verdict([feature, push("Evz", "E1")], "H", undefined, "refs/heads/feature").auto).toBe(false);
  });
  it("other branches don't hold up a trusted push", () => {
    const live = push("Henry", "L");
    expect(verdict([push("Evz", "x", "refs/heads/wip"), push("Henry", "H"), live], "H", live).auto).toBe(true);
  });
  it("deploying the same version again needs nobody", () => {
    const live = push("Evz", "a");
    expect(verdict([live], "a", live).auto).toBe(true);
  });
  it("waits when GitHub's record doesn't reach far enough", () => {
    expect(verdict([push("Henry", "a")], "z").auto).toBe(false);
    expect(verdict([], "z").auto).toBe(false);
    expect(verdict([push("Henry", "b")], "b", push("Henry", "a")).auto).toBe(false);
    expect(verdict([push("Henry", "b")], "b", undefined, M, false).auto).toBe(false);
  });
  it("treats a misspelt level as review", () => {
    expect(lib.trustOf("X", { default: "ful", people: { X: "yes" } })).toBe("review");
    expect(lib.trustOf("nobody", { hasPackageJson: false })).toBe("review");
  });
  it("the real list: Andre and Henry go live, everyone else waits", () => {
    const real = lib.loadTrust();
    expect(lib.trustOf("AndreNijman", real)).toBe("full");
    expect(real.default).toBe("review");
    for (const level of Object.values(real.people)) expect(["full", "review"]).toContain(level);
  });
});

describe("addresses", () => {
  const platform = lib.loadPlatform();
  const ask = (name: string, extra = {}) => lib.addressProblem({ name, id: 1, platform, deployed: {}, resolves: false, ...extra });
  it("gives a new game its repository's name", () => {
    expect(ask("Space-Goats")).toBeNull();
    expect(lib.slugOf("Space-Goats")).toBe("space-goats");
  });
  it("refuses names that aren't addresses", () => {
    for (const name of ["a", "-x", "x-", "a--b", "a.b", "a_b", "x".repeat(31)]) expect(ask(name), name).not.toBeNull();
  });
  it("refuses every address already in use", () => {
    for (const g of GAMES) if (!(g.host.split(".")[0] in community)) expect(ask(g.host.split(".")[0]), g.host).not.toBeNull();
    expect(ask("games")).not.toBeNull();
    expect(ask("portainer", { resolves: true })).not.toBeNull();
  });
  it("keeps an address with the repository that has it", () => {
    const deployed = { pong: { repoId: 1, repo: "o/pong" } };
    expect(ask("pong", { deployed, resolves: true })).toBeNull();
    expect(ask("pong", { deployed, resolves: true, id: 2 })).toContain("belongs to");
  });
});

const YAML = `name: Pong\ndescription: Two paddles and one ball, for one or two players on a keyboard.\nauthor: Tim\ngenre: [Arcade]\nscreenshot: shot.png\n`;
const read = (extra = "", hasPackageJson = false): { game: any; problems: string[] } => lib.readGame(YAML + extra, { hasPackageJson });

describe("game.yaml", () => {
  it("needs only five lines", () => {
    expect(read().problems).toEqual([]);
    expect(read().game.build).toEqual({ install: null, checks: [], command: null, output: "." });
    expect(read("", true).game.build).toEqual({ install: "npm ci", checks: [], command: "npm run build", output: "dist" });
    expect(read().game.publish).toBe(true);
    expect(read().game.alt.length).toBeGreaterThan(20);
    expect(read().game.meta).toBe("An arcade game.");
  });
  it("lists every problem", () => {
    const { problems } = lib.readGame("name: Pong\ncolour: red\n", { hasPackageJson: false });
    expect(problems.join()).toContain('"author" is missing');
    expect(problems.join()).toContain('unknown setting "colour"');
  });
  it("refuses markup, paths outside the repository and reserved settings", () => {
    expect(lib.readGame(YAML.replace("Pong", "</script>"), { hasPackageJson: false }).game).toBeNull();
    for (const p of ["../x.png", "/etc/x.png", "a/../../x.png"]) expect(lib.readGame(YAML.replace("shot.png", p), { hasPackageJson: false }).game, p).toBeNull();
    expect(read("build: { output: .. }\n").game).toBeNull();
    expect(read("server: { main: s.js, vars: { ALLOWED_ORIGINS: '*' } }\n").game).toBeNull();
    expect(read("server: { main: s.js, rooms: { ASSETS: Room } }\n").game).toBeNull();
    expect(lib.readGame("a: [", { hasPackageJson: false }).problems.length).toBe(1);
    expect(lib.readGame("", { hasPackageJson: false }).problems.length).toBe(1);
  });
});

describe("the Worker a game becomes", () => {
  const platform = lib.loadPlatform();
  const configs = (game: unknown, migrations: unknown[] = []): { front: any; server: any } => lib.workerConfigs({ slug: "pong", game, platform, migrations });
  const ONLINE = "server: { main: s.js, rooms: { ROOMS: Room } }\n";
  it("is only files when there is no server", () => {
    const { front, server } = configs(read().game);
    expect(front.main).toBeUndefined();
    expect(server).toBeNull();
    expect(front.routes).toEqual([{ pattern: "pong.andrenijman.com", custom_domain: true }]);
  });
  it("keeps the game's server in a Worker of its own, with no address", () => {
    const game = read(ONLINE).game;
    const { front, server } = configs(game, lib.migrationsFor(game));
    expect(front.services).toEqual([{ binding: "SERVER", service: "game-pong-server" }]);
    expect(server.routes).toBeUndefined();
    expect(server.workers_dev).toBe(false);
    expect(lib.frontEntry(game)).not.toContain("import");
  });
  it("adds a migration per new class and never drops one", () => {
    const one = read(ONLINE).game;
    const two = read("server: { main: s.js, rooms: { ROOMS: Room, LOBBY: Lobby } }\n").game;
    const m1 = lib.migrationsFor(one);
    const m2 = lib.migrationsFor(two, m1);
    expect(m2).toEqual([{ tag: "v1", new_sqlite_classes: ["Room"] }, { tag: "v2", new_sqlite_classes: ["Lobby"] }]);
    expect(lib.migrationsFor(two, m2)).toBe(m2);
    const entry = lib.serverEntry({ game: one, migrations: m2 });
    expect(entry).toContain('export { default, Room } from "./game/index.js"');
    expect(entry).toContain("export class Lobby extends DurableObject {}");
  });
  it("answers for itself when it is offline", () => {
    const { game } = read(`publish: false\n${ONLINE}`);
    const { front, server } = configs(game);
    expect(front.assets.run_worker_first).toBe(true);
    expect(server).toBeNull();
    expect(lib.frontEntry(game)).toContain("const OFFLINE = true");
  });
});

describe("the webhook", () => {
  const payload = (over = {}) => ({ ref: "refs/heads/main", repository: { name: "pong", default_branch: "main", owner: { login: "Games" } }, ...over });
  it("starts a deploy only for a push to a default branch in the organisation", () => {
    expect(repoToDeploy("push", payload(), "games")).toBe("pong");
    expect(repoToDeploy("push", payload({ ref: "refs/heads/wip" }), "games")).toBeNull();
    expect(repoToDeploy("push", payload(), "other")).toBeNull();
    expect(repoToDeploy("installation", {}, "games")).toBeNull();
  });
  it("believes only GitHub's signature", async () => {
    const body = new TextEncoder().encode("{}");
    const sig = `sha256=${createHmac("sha256", "s").update("{}").digest("hex")}`;
    expect(await signedByGitHub(body, sig, "s")).toBe(true);
    expect(await signedByGitHub(body, sig, "other")).toBe(false);
    expect(await signedByGitHub(body, null, "s")).toBe(false);
    expect(await signedByGitHub(body, sig, "")).toBe(false);
  });
});

it("the deploy workflow keeps secrets away from the build", () => {
  const wf = readFileSync(".github/workflows/game.yml", "utf8");
  const build = wf.slice(wf.indexOf("\n  build:"), wf.indexOf("\n  deploy:"));
  expect(build).not.toContain("secrets.");
  expect(build).not.toContain("environment:");
  expect(wf).toContain("'games-auto' || 'games-approval'");
});

it("every workflow is valid YAML", () => {
  for (const f of readdirSync(".github/workflows")) expect(parse(readFileSync(`.github/workflows/${f}`, "utf8")).jobs, f).toBeTruthy();
});

it("doesn't put the untouched starter on the hub", () => {
  const { game, problems } = lib.readGame("name: Dots\ndescription: A tiny game to start from, with dots that move about.\nauthor: Your Name\ngenre: [Arcade]\nscreenshot: a.png\n", { hasPackageJson: true });
  expect(game).toBeNull();
  expect(problems[0]).toContain("author and name");
});
