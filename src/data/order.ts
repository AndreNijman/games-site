// The order of the cards.
//
// The cards follow the games-guard Worker's ranking (most visited over the
// last 30 days), and games it has no visits for (hosts not behind the Worker)
// keep their order in GAMES after them. The build fetches the ranking once; if
// that fails it falls back to the order in GAMES, so a build never breaks on
// it. The scheduled workflow rebuilds daily so the order follows the visits. The fetch itself is in
// hub-order.ts, so this module stays pure for the tests.
import type { Game } from "./games";

export const POPULAR_URL = "https://games.andrenijman.com/_guard/popular";

export function orderGames(games: Game[], ranked: string[]): Game[] {
  const byHost = new Map(games.map((g) => [g.host, g]));
  const out: Game[] = [];
  const seen = new Set<string>();
  const take = (host: string) => {
    const g = byHost.get(host);
    if (g && !seen.has(host)) { out.push(g); seen.add(host); }
  };
  ranked.forEach(take);
  games.forEach((g) => take(g.host));
  return out;
}

/** Hosts by visits, or null when the ranking cannot be had. */
export async function fetchRanking(url = POPULAR_URL, timeoutMs = 8000): Promise<string[] | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { hosts?: unknown };
    if (!Array.isArray(body.hosts) || !body.hosts.every((h) => typeof h === "string")) throw new Error("no hosts list");
    return body.hosts as string[];
  } catch (error) {
    console.warn(`[order] ranking unavailable (${(error as Error).message}); using the order in games.ts`);
    return null;
  }
}
