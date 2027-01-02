import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import guard from "../../worker/index.js";

// D1, as far as these routes use it, on the real schema.
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../../worker/schema.sql", import.meta.url), "utf8"));
const statement = (sql: string, args: any[] = []): any => ({
  bind: (...a: any[]) => statement(sql, a),
  first: async () => db.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  run: async () => db.prepare(sql).run(...args),
});
const DB = { prepare: (sql: string) => statement(sql), batch: async (list: any[]) => Promise.all(list.map((x) => x.run())) };
const TOKEN = "x".repeat(40);
const ask = (init: RequestInit = {}, token: string | null = TOKEN, host = "games.andrenijman.com", secret: string | undefined = TOKEN) =>
  (guard as any).fetch(new Request(`https://${host}/_guard/feedback/sync`, { ...init, headers: token === null ? {} : { Authorization: `Bearer ${token}` } }),
    { DB, COOKIE_SECRET: "s", FEEDBACK_SYNC_TOKEN: secret }, { waitUntil() {} }) as Promise<Response>;
const done = (ids: unknown) => ask({ method: "POST", body: JSON.stringify({ done: ids }) });
const add = (message: string) => Number(db.prepare("INSERT INTO feedback (kind, game, message, contact, device_id) VALUES ('idea', 'BOP', ?, 'me@example.com', 'dev-1')").run(message).lastInsertRowid);
const open = async () => (await (await ask()).json()) as { open: any[]; more: boolean };

describe("the feedback sync", () => {
  beforeEach(() => db.exec("DELETE FROM feedback"));

  it("gives the open messages, without who sent them", async () => {
    const id = add("more maps"), list = await open();
    expect(list).toEqual({ open: [{ id, kind: "idea", game: "BOP", message: "more maps", created_at: expect.any(String) }], more: false });
  });
  it("marks messages as done, and keeps when that was", async () => {
    const a = add("one"), b = add("two");
    db.prepare("UPDATE feedback SET done_at = '2020-01-01 00:00:00' WHERE id = ?").run(a);
    expect((await done([a, b, 9999])).status).toBe(200);
    expect((await open()).open).toEqual([]);
    expect(db.prepare("SELECT done_at FROM feedback WHERE id = ?").get(a)!.done_at).toBe("2020-01-01 00:00:00");
  });
  it("says when there are more than it gives", async () => {
    for (let i = 0; i < 201; i++) add(`m${i}`);
    const list = await open();
    expect([list.open.length, list.more, list.open[0].message]).toEqual([200, true, "m0"]);
  });
  it("is closed to everybody else", async () => {
    add("secret");
    for (const token of [null, "", "y".repeat(40), TOKEN + "x"]) expect((await ask({}, token)).status).toBe(401);
    expect((await ask({}, TOKEN, "topout.andrenijman.com")).status).toBe(404);
    for (const secret of ["", "short"]) expect((await ask({}, secret, "games.andrenijman.com", secret)).status).toBe(404);
    expect((await ask({ method: "DELETE" })).status).toBe(405);
    expect(db.prepare("SELECT COUNT(*) AS n FROM devices").get()!.n).toBe(0);
  });
  it("refuses a list that isn't one", async () => {
    for (const ids of [undefined, "1", ["1"], [0], [1.5], Array(101).fill(1)]) expect((await done(ids)).status).toBe(400);
    expect((await ask({ method: "POST", body: "{" })).status).toBe(400);
  });
});
