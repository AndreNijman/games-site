#!/usr/bin/env node
// Runs a deploy's checks on this computer, before pushing. Needs no account and
// works on Windows, macOS and Linux.
//   node platform/try.mjs <game folder>
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { pictureProblem } from "./picture.mjs";
import { AGENTS_MISSING, readGame } from "./lib.mjs";

const dir = resolve(process.argv[2] ?? ".");
const at = (p) => join(dir, p);
const stop = (problems) => {
  for (const p of problems) console.error(`✗ ${p}`);
  console.error("\nThis would not go live. Fix it and run this again.");
  process.exit(1);
};

if (!existsSync(at("game.yaml"))) stop([`There is no game.yaml in ${dir}`]);
const { game, problems } = readGame(readFileSync(at("game.yaml"), "utf8"), { hasPackageJson: existsSync(at("package.json")) });
if (!existsSync(at("AGENTS.md"))) problems.push(AGENTS_MISSING);
if (game) {
  const picture = existsSync(at(game.screenshot)) ? await pictureProblem(readFileSync(at(game.screenshot)), game.screenshot) : `The screenshot ${game.screenshot} isn't in the repository.`;
  if (picture) problems.push(picture);
}
if (problems.length) stop(problems);

const { install, checks, command, output } = game.build;
for (const step of [install, ...checks, command].filter(Boolean)) {
  console.log(`\n$ ${step}`);
  try { execSync(step, { cwd: dir, stdio: "inherit" }); } catch { stop([`${step} failed`]); }
}

if (!existsSync(join(at(output), "index.html"))) stop([`There is no index.html in ${output}`]);
const skip = new Set([".git", ".github", "node_modules", ".wrangler"]);
const files = (d) => readdirSync(d, { withFileTypes: true }).flatMap((f) =>
  skip.has(f.name) ? [] : f.isDirectory() ? files(join(d, f.name)) : [join(d, f.name)]);
const all = files(at(output));
if (all.length > 20000) stop([`${all.length} files is over the limit of 20000`]);
const big = all.filter((f) => statSync(f).size > 25 * 1024 * 1024);
if (big.length) stop(big.map((f) => `${f} is over the limit of 25 MB for one file`));

if (game.server) {
  if (!existsSync(at(game.server.main))) stop([`server.main is ${game.server.main}, which isn't in the repository`]);
  const out = mkdtempSync(join(tmpdir(), "game-"));
  try {
    const { metafile } = await build({
      absWorkingDir: dir, entryPoints: [`./${game.server.main}`], bundle: true, format: "esm", target: "es2024", metafile: true,
      conditions: ["workerd", "worker", "browser"], external: ["cloudflare:*", "node:*"], loader: { ".wasm": "copy" }, outfile: join(out, "index.js"),
    });
    const exported = Object.values(metafile.outputs).flatMap((o) => (o.entryPoint ? o.exports : []));
    const missing = ["default", ...Object.values(game.server.rooms ?? {})].filter((n) => !exported.includes(n));
    if (missing.length) stop(missing.map((n) => `${game.server.main} doesn't export ${n}`));
  } catch { stop([`${game.server.main} doesn't build`]); } finally { rmSync(out, { recursive: true, force: true }); }
}
console.log(`\n✓ ${game.name} is ready to push (${all.length} files${game.server ? " and a server" : ""}). Whether the address is free is checked after the push.`);
