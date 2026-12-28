import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as lib from "../../platform/lib.mjs";
import { repoToDeploy, signedByGitHub } from "../../platform/hook/index.js";
import community from "../../src/data/community.json";
import { GAMES } from "../../src/data/games";

const trust = { default: "review", people: { Andre: "full", Henry: "full", Evz: "review" } };
const push = (login: string | null, after: string) => ({ actor: login && { login }, after });
const verdict = (activity: unknown[], head: string, live?: string) => lib.decide(lib.pushersSince(activity, head, live), trust);

describe("who goes live by themselves", () => {
  it("a trusted push does, a reviewed or unknown person's waits", () => {
    expect(verdict([push("Henry", "b"), push("Evz", "a")], "b", "a").auto).toBe(true);
    expect(verdict([push("henry", "b")], "b").auto).toBe(true);
    expect(verdict([push("Evz", "b")], "b")).toEqual({ auto: false, waitingOn: ["Evz"] });
    expect(verdict([push("Tim", "b")], "b").auto).toBe(false);
    expect(verdict([push(null, "b")], "b").auto).toBe(false);
  });
  it("a trusted push on top of unapproved work waits too", () => {
    expect(verdict([push("Henry", "c"), push("Evz", "b"), push("Henry", "a")], "c", "a")).toEqual({ auto: false, waitingOn: ["Evz"] });
  });
  it("waits when GitHub has no record of the version", () => {
    expect(verdict([push("Henry", "a")], "z").auto).toBe(false);
    expect(verdict([], "z").auto).toBe(false);
  });
  it("ignores pushes newer than the version being deployed", () => {
    expect(verdict([push("Evz", "c"), push("Henry", "b"), push("Henry", "a")], "b", "a").auto).toBe(true);
  });
  it("counts putting an old version back as a new push", () => {
    expect(verdict([push("Evz", "a"), push("Henry", "b"), push("Henry", "a")], "a", "b").auto).toBe(false);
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
  const config = (game: unknown, migrations: unknown[] = []) => lib.workerConfig({ slug: "pong", game, platform, migrations });
  it("is only files when there is no server", () => {
    const c = config(read().game);
    expect(c.main).toBeUndefined();
    expect(c.routes).toEqual([{ pattern: "pong.andrenijman.com", custom_domain: true }]);
  });
  it("adds a migration per new class and never drops one", () => {
    const one = read("server: { main: s.js, rooms: { ROOMS: Room } }\n").game;
    const two = read("server: { main: s.js, rooms: { ROOMS: Room, LOBBY: Lobby } }\n").game;
    const m1 = lib.migrationsFor(one);
    const m2 = lib.migrationsFor(two, m1);
    expect(m2).toEqual([{ tag: "v1", new_sqlite_classes: ["Room"] }, { tag: "v2", new_sqlite_classes: ["Lobby"] }]);
    expect(lib.migrationsFor(two, m2)).toBe(m2);
    const entry = lib.workerEntry({ game: one, migrations: m2 });
    expect(entry).toContain('export { Room } from "./game/index.js"');
    expect(entry).toContain("export class Lobby extends DurableObject {}");
  });
  it("answers for itself when it is offline", () => {
    const c = config(read("publish: false\n").game);
    expect(c.assets.run_worker_first).toBe(true);
    expect(lib.workerEntry({ game: read("publish: false\n").game, migrations: [] })).toContain("const OFFLINE = true");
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
