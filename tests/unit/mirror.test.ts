import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../worker/index.js";

// The Krillion mirror proxies krillion.io, whose Puffer Party join now needs a
// Turnstile check that can only pass on krillion.io itself.
const upstreamJson = (status: number, data: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  }));

const tokenRequest = (method = "GET") => worker.fetch(
  new Request("https://krillion.andrenijman.com/api/party/token", { method, headers: { Accept: "*/*" } }),
  {},
  { waitUntil() {} },
);

afterEach(() => vi.unstubAllGlobals());

describe("Krillion mirror", () => {
  it("answers Puffer Party's Turnstile check with a plain refusal", async () => {
    vi.stubGlobal("fetch", upstreamJson(403, {
      code: "party-verification",
      siteKey: "0x4AAAAAAF2eix0RNjibbMu0",
      guestId: "abc",
      error: "Complete the verification to join Puffer Party.",
    }));
    const response = await tokenRequest();
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.code).toBe("party-unavailable");
    expect(body.error).toMatch(/Puffer Party is broken/);
    expect(body).not.toHaveProperty("siteKey");
  });

  it("passes a granted party token through untouched", async () => {
    vi.stubGlobal("fetch", upstreamJson(200, { token: "t", exp: 123 }));
    const response = await tokenRequest();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ token: "t", exp: 123 });
  });

  it("leaves other 403s from the token endpoint alone", async () => {
    vi.stubGlobal("fetch", upstreamJson(403, { code: "banned", error: "No." }));
    const response = await tokenRequest();
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("banned");
  });
});

// The Minellion mirror proxies minellion.io, whose firewall answers Potato
// Party (/api/party/) and the runs behind unlimited mode and past digs
// (/api/solo/) with Cloudflare's block page for a browser it takes for a bot.
const upstreamBody = (status: number, body: string, type: string) =>
  vi.fn(async (_target: URL | string) => new Response(body, { status, headers: { "Content-Type": type } }));

const minellion = (path: string, method = "GET") => worker.fetch(
  new Request(`https://minellion.andrenijman.com${path}`, { method, headers: { Accept: "*/*" } }),
  {},
  { waitUntil() {} },
);

const BLOCK_PAGE = "<!DOCTYPE html><title>Attention Required! | Cloudflare</title><h1>Sorry, you have been blocked</h1>";

describe("Minellion mirror", () => {
  it("answers the firewall's block of Potato Party and of a run with a plain reason", async () => {
    vi.stubGlobal("fetch", upstreamBody(403, BLOCK_PAGE, "text/html; charset=UTF-8"));
    const blocked: [string, string, RegExp][] = [
      ["/api/party/rooms", "GET", /^minellion\.io's firewall refused Potato Party for this browser/],
      ["/api/party/quick", "POST", /firewall refused Potato Party/],
      ["/api/party/join", "POST", /firewall refused Potato Party/],
      ["/api/solo/start", "POST", /^minellion\.io's firewall refused this dig for this browser/],
    ];
    for (const [path, method, reason] of blocked) {
      const response = await minellion(path, method);
      expect(response.status, path).toBe(503);
      expect(response.headers.get("Content-Type"), path).toMatch(/application\/json/);
      const body = await response.json();
      expect(body.code, path).toBe("firewall-refused");
      expect(body.error, path).toMatch(reason);
      expect(body.error, path).toMatch(/daily dig still works/);
      // 503 with `maintenance: true` is the client's "being updated" screen.
      expect(body, path).not.toHaveProperty("maintenance");
    }
  });

  it("passes a party answer through untouched when the firewall lets it by", async () => {
    vi.stubGlobal("fetch", upstreamBody(200, JSON.stringify({ rooms: [], playing: 3 }), "application/json"));
    const response = await minellion("/api/party/rooms");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ rooms: [], playing: 3 });
  });

  it("leaves the party API's own refusals alone", async () => {
    vi.stubGlobal("fetch", upstreamBody(403, JSON.stringify({ error: "That room is full." }), "application/json"));
    const response = await minellion("/api/party/join", "POST");
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("That room is full.");
  });

  it("leaves a block page anywhere else as it is", async () => {
    vi.stubGlobal("fetch", upstreamBody(403, BLOCK_PAGE, "text/html; charset=UTF-8"));
    for (const path of ["/api/today", "/api/start", "/party"]) {
      const response = await minellion(path);
      expect(response.status, path).toBe(403);
      expect(await response.text(), path).toContain("you have been blocked");
    }
  });

  it("asks minellion.io for the same path and points its own links back here", async () => {
    const upstream = upstreamBody(200, 'export const share = "https://minellion.io/d/abc";', "text/javascript");
    vi.stubGlobal("fetch", upstream);
    const response = await minellion("/app.js?v=1");
    expect(String(upstream.mock.calls[0][0])).toBe("https://minellion.io/app.js?v=1");
    expect(await response.text()).toBe('export const share = "https://minellion.andrenijman.com/d/abc";');
  });
});
