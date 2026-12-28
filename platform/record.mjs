#!/usr/bin/env node
// After a deploy: records what is live in platform/deployed/ and puts the
// game's card on the hub, or takes it off when the game is offline.
//
//   PLAN='{...}' node platform/record.mjs <screenshot file>
//
// Output: hub=true when the hub has to be rebuilt.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { hubEntry, loadPlatform, ROOT } from "./lib.mjs";
import { output } from "./github.mjs";

const { slug, repo, repoId, sha, by, game, migrations } = JSON.parse(process.env.PLAN);
const platform = loadPlatform();
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Perth" }).format(new Date());

const recordFile = join(ROOT, "platform/deployed", `${slug}.json`);
const before = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null;
const added = before?.added ?? today;
writeFileSync(recordFile, `${JSON.stringify({ repo, repoId, sha, by, added, migrations }, null, 2)}\n`);

const listFile = join(ROOT, "src/data/community.json");
const list = JSON.parse(readFileSync(listFile, "utf8"));
const oldText = JSON.stringify(list);
const picture = join(ROOT, "public", `community-${slug}.png`);
let pictureChanged = false;
if (game.publish) {
  const image = sharp(process.argv[2], { limitInputPixels: 50_000_000 });
  const { width = 0, format } = await image.metadata();
  if (!["png", "jpeg", "webp"].includes(format)) throw new Error("The screenshot isn't a PNG, JPEG or WebP picture");
  if (width < 800) throw new Error(`The screenshot is ${width} pixels wide; it needs at least 800`);
  const card = await image.resize(width >= 2000 ? { width: 2000, height: 1050 } : { width: 1000, height: 525 }).png({ compressionLevel: 9 }).toBuffer();
  pictureChanged = !existsSync(picture) || !readFileSync(picture).equals(card);
  if (pictureChanged) writeFileSync(picture, card);
  list[slug] = hubEntry({ slug, game, repo, added, platform });
} else {
  delete list[slug];
  rmSync(picture, { force: true });
  rmSync(picture.replace("/public/", "/public/art/").replace(/\.png$/, ".webp"), { force: true });
}
writeFileSync(listFile, `${JSON.stringify(list, null, 2)}\n`);
output({ hub: String(pictureChanged || JSON.stringify(list) !== oldText), image: game.publish ? `community-${slug}.png` : "none" });
