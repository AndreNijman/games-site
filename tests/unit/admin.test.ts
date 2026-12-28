import { describe, expect, it } from "vitest";
import guard from "../../worker/index.js";

const row = { id: "x", first: async () => ({}), all: async () => ({ results: [] }), run: async () => ({}) };
const DB = { prepare: () => ({ ...row, bind: () => row }), batch: async () => [] };
const env = { DB, COOKIE_SECRET: "s", ADMIN_EMAILS: "boss@example.com", TRUSTED_ADMIN_EMAILS: "friend@example.com" };
const ask = (host: string, email: string, init: RequestInit = {}, path = "/_guard/admin/dev") =>
  (guard as any).fetch(new Request(`https://${host}${path}`, {
    ...init, headers: { "CF-Access-Authenticated-User-Email": email, ...(init.headers as object) },
  }), env, { waitUntil() {} }).then((r: Response) => r.status);
const post = (origin?: string): RequestInit => ({ method: "POST", redirect: "manual" as const, body: new URLSearchParams({ dev_name: "A" }), headers: (origin ? { Origin: origin } : {}) as Record<string, string> });

describe("the admin pages", () => {
  const hub = "games.andrenijman.com";
  it("take a form from the hub's own pages, from either list of admins", async () => {
    expect(await ask(hub, "boss@example.com", post(`https://${hub}`))).toBe(303);
    expect(await ask(hub, "friend@example.com", post(`https://${hub}`))).toBe(303);
    expect(await ask(hub, "someone@example.com", post(`https://${hub}`))).toBe(403);
  });
  it("refuse a form sent by a game's page", async () => {
    expect(await ask(hub, "boss@example.com", post("https://topout.andrenijman.com"))).toBe(403);
    expect(await ask(hub, "boss@example.com", post())).toBe(403);
  });
  it("let the browser say where their forms come from", async () => {
    const page = await (guard as any).fetch(new Request(`https://${hub}/_guard/login`), env, { waitUntil() {} });
    expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
  });
  it("don't exist on a game's address, where Access isn't in front", async () => {
    expect(await ask("topout.andrenijman.com", "boss@example.com")).toBe(404);
  });
});
