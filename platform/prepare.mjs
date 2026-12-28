#!/usr/bin/env node
// Turns a finished build into what wrangler uploads: front/ (the address, the
// files and the platform's own code) and, for online play, server/ (the game's
// code). Runs in the deploy job, from the checked plan, and runs nothing of the
// game's.
//
//   PLAN='{...}' node platform/prepare.mjs <build folder>
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { frontEntry, loadPlatform, serverEntry, workerConfigs } from "./lib.mjs";

const dir = resolve(process.argv[2]);
const plan = JSON.parse(process.env.PLAN);
const { front, server } = workerConfigs({ ...plan, platform: loadPlatform() });
const fresh = (name) => { rmSync(join(dir, name), { recursive: true, force: true }); mkdirSync(join(dir, name)); };
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

fresh("front");
writeFileSync(join(dir, "front/wrangler.json"), json(front));
if (front.main) writeFileSync(join(dir, "front/index.js"), frontEntry(plan.game));
fresh("server");
if (server) {
  cpSync(join(dir, "code"), join(dir, "server/game"), { recursive: true });
  writeFileSync(join(dir, "server/index.js"), serverEntry(plan));
  writeFileSync(join(dir, "server/wrangler.json"), json(server));
}
console.log(`${front.name}${server ? ` with ${server.name}` : ""} → ${front.routes[0].pattern}`);
