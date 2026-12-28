import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let dir: string;
const put = (name: string, text: string | Buffer) => writeFileSync(join(dir, name), text);
const run = () => { const r = spawnSync("node", ["platform/try.mjs", dir], { encoding: "utf8" }); return { ok: r.status === 0, said: r.stdout + r.stderr }; };
const YAML = "name: Pong\ndescription: Two paddles and a ball, first to eleven points wins the match.\nauthor: A\ngenre: [Arcade]\nscreenshot: shot.png\n";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "try-"));
  put("game.yaml", YAML);
  put("AGENTS.md", "rules");
  put("index.html", "<h1>Pong</h1>");
  put("shot.png", await sharp({ create: { width: 800, height: 450, channels: 3, background: "#123" } }).png().toBuffer());
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the check people run before pushing", () => {
  it("passes a plain game", () => expect(run()).toMatchObject({ ok: true }));
  it("wants the rules for agents", () => {
    rmSync(join(dir, "AGENTS.md"));
    const r = run();
    expect(r.ok).toBe(false);
    expect(r.said).toContain("AGENTS.md is missing");
  });
  it("fails when a check fails", () => {
    put("game.yaml", `${YAML}build: { checks: ["node -e process.exit(3)"] }\n`);
    expect(run().ok).toBe(false);
  });
  it("fails when the server doesn't export its rooms", () => {
    put("game.yaml", `${YAML}server: { main: s.js, rooms: { ROOMS: Room } }\n`);
    put("s.js", "export default { fetch() {} };");
    expect(run().said).toContain("doesn't export Room");
    put("s.js", "export class Room {}\nexport default { fetch() {} };");
    expect(run().ok).toBe(true);
  });
});
