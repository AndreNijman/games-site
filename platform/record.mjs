#!/usr/bin/env node
// Keeps platform/deployed/, and the game's card on the hub.
//
//   PLAN='{...}' node platform/record.mjs --claim            before the first upload: the address
//                                                          and its saved-data classes are this game's
//   PLAN='{...}' node platform/record.mjs <screenshot file>  after a deploy: what is live, and the card
//
// Output: hub=true when the hub has to be rebuilt.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { hubEntry, loadPlatform, ROOT } from "./lib.mjs";
import { output } from "./github.mjs";

const { slug, repo, repoId, sha, ref, activityId, by, game, migrations } = JSON.parse(process.env.PLAN);
const platform = loadPlatform();
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Perth" }).format(new Date());

const recordFile = join(ROOT, "platform/deployed", `${slug}.json`);
const before = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null;
const added = before?.added ?? today;
if (before && before.repoId !== repoId) throw new Error(`${slug} belongs to ${before.repo}`);
const claim = process.argv[2] === "--claim";
const live = claim
  ? { sha: before?.sha ?? null, ref: before?.ref ?? null, activityId: before?.activityId ?? null, by: before?.by ?? [] }
  : { sha, ref, activityId, by };
writeFileSync(recordFile, `${JSON.stringify({ repo, repoId, added, ...live, migrations }, null, 2)}\n`);
if (claim) process.exit(0);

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
