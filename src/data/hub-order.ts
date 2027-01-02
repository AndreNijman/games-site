// What the hub renders: the ranking is fetched once per build (see order.ts).
// HUB_ORDER=static skips the fetch and uses the order in games.ts.
import { GAMES, newestGame, type Game } from "./games";
import { fetchRanking, orderGames } from "./order";

const ranking = process.env.HUB_ORDER === "static" ? null : await fetchRanking();
export const ORDER_SOURCE: "visits" | "static" = ranking ? "visits" : "static";
export const ORDERED: Game[] = orderGames(GAMES, ranking ?? []);
console.info(`[order] ${ORDER_SOURCE}: ${ORDERED.map((g) => g.name).join(", ")}`);

/** The game that joined the hub last, named at the top of the page. */
export const NEWEST = newestGame(GAMES);
