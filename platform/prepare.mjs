#!/usr/bin/env node
// Turns a finished build into something wrangler can upload: writes the
// config and the Worker's entry around the game's files. Runs in the deploy
// job, from the checked plan, and runs nothing of the game's.
//
//   PLAN='{...}' node platform/prepare.mjs <build folder>
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPlatform, workerConfig, workerEntry } from "./lib.mjs";

const dir = resolve(process.argv[2]);
const plan = JSON.parse(process.env.PLAN);
const config = workerConfig({ ...plan, platform: loadPlatform() });
if (config.main) {
  rmSync(join(dir, "worker"), { recursive: true, force: true });
  mkdirSync(join(dir, "worker"));
  writeFileSync(join(dir, "worker/index.js"), workerEntry(plan));
  if (plan.game.server) cpSync(join(dir, "server"), join(dir, "worker/game"), { recursive: true });
}
writeFileSync(join(dir, "wrangler.json"), `${JSON.stringify(config, null, 2)}\n`);
console.log(`${config.name} → ${config.routes[0].pattern}`);
