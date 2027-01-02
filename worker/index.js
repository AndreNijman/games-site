import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { NET_GAMES, netHealth, netPlayers, netRecent, netSince, netSummary, storeNetLog } from "./netlog.js";
import { cleanBeat, liveDevices, livePeople } from "./live.js";
import { isProtectedAccount, isProtectedAccountId, isProtectedDevice, isProtectedVisit } from "./protected.js";
import { cleanDevName, signDevPass } from "../shared/net/netdev.js";

export { Live } from "./live.js";

const DEVICE_COOKIE = "games_device";
const SESSION_COOKIE = "games_session";
// Marks a browser as a dev's (shared/net/netdev.js): set when an admin opens
// the admin pages, read by /_guard/dev on every game host.
const DEV_COOKIE = "games_dev";
const COOKIE_DOMAIN = ".andrenijman.com";
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000;
const ACCEPT_CH = "Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Bitness";
const MC_HOST = "mc.andrenijman.com";
const HUB_HOST = "games.andrenijman.com";
const HUB_ORIGIN = `https://${HUB_HOST}`;
const MC_PAGES_ORIGIN = "https://andrenijman.github.io";
const MC_PAGES_BASE = "/one-world";
// Other people's live sites, mirrored here so they load on networks that block
// their own domains. Each is a plain reverse proxy of `origin`. The other hosts
// its client calls directly are mirrored under paths of the same host, and
// `text` lists the swaps that point upstream URLs in text bodies back here.
// `immutable` paths are content-hashed and keep upstream's caching.
const KRILLION_HOST = "krillion.andrenijman.com";
const FOOTBAUCTION_HOST = "footbauction.andrenijman.com";
const MINELLION_HOST = "minellion.andrenijman.com";
const MIRRORS = {
  // krillion.io's Next.js app; its party server is the second host.
  [KRILLION_HOST]: {
    origin: "https://krillion.io",
    paths: { "/_party": "https://party.krillion.io" },
    // Whole origins only: bare krillion.io is also prose and cookie domains.
    // The party lobby prints its invite as bare `krillion.io/party/CODE`.
    text: (origin, host) => [
      ["https://party.krillion.io", `${origin}/_party`],
      ["https://krillion.io", origin],
      ["krillion.io/party/", `${host}/party/`],
    ],
    immutable: /^\/_next\/static\//,
    // Since November 2026 krillion.io asks for a Cloudflare Turnstile check
    // before a Puffer Party join. Its site key works only on hostnames
    // krillion.io lists, so the widget can never pass on this host. The
    // client shows the `error` of any other refusal as the reason, so the
    // check is answered with a plain one instead of a widget that fails.
    // Remove this once krillion.io adds this host to its Turnstile widget.
    refuse: (path, status, data) => path === "/api/party/token" && status === 403 &&
      data?.code === "party-verification"
      ? {
        status: 503,
        body: {
          code: "party-unavailable",
          error: "Puffer Party is broken on this site at the moment. The daily dive, endless mode and packs still work.",
        },
      }
      : null,
  },
  // footbauction.com's static client; its lobby socket (/ws) and API (/api/)
  // are on the same host, and invites are built from location.origin.
  [FOOTBAUCTION_HOST]: {
    origin: "https://footbauction.com",
    paths: {},
    // Only the canonical link and the support share URL name the host.
    text: (origin) => [["https://footbauction.com", origin]],
    // Assets are versioned by query string, not by path, so nothing is.
    immutable: /^$/,
  },
  // minellion.io's static client; its API (/api/) and Potato Party's event
  // stream (/api/party/events) are on the same host, and share links and
  // party invites are built from location.origin and location.host.
  [MINELLION_HOST]: {
    origin: "https://minellion.io",
    paths: {},
    // Only the canonical link, the social card and structured data name the host.
    text: (origin) => [["https://minellion.io", origin]],
    // Assets are versioned by query string here too.
    immutable: /^$/,
    // minellion.io's firewall guards two parts of its API against bots: Potato
    // Party (/api/party/) and the runs behind unlimited mode and past digs
    // (/api/solo/). A browser it takes for one (a headless browser, for
    // example) gets Cloudflare's HTML block page there, while the daily dig's
    // calls answer. That is its owner's rule and is left alone. The client
    // shows the `error` of a failed call (in the party menu, or inside
    // "Something went wrong (…)" for a run) and ignores a failed room list,
    // so the block page is swapped for a plain reason instead of "Forbidden".
    // 503 without `maintenance: true` is not the client's update screen.
    refuse: (path, status, data, type) => {
      if (status !== 403 || !/text\/html/i.test(type)) return null;
      const error = path.startsWith("/api/party/")
        ? "minellion.io's firewall refused Potato Party for this browser. The daily dig still works."
        : path.startsWith("/api/solo/")
          ? "minellion.io's firewall refused this dig for this browser; the daily dig still works"
          : null;
      return error ? { status: 503, body: { code: "firewall-refused", error } } : null;
    },
  },
};
// The admin view holds every returned row in memory to group and search it, so
// the query is windowed rather than unbounded. Raise this if the device table
// ever outgrows it; the page reports honestly when the window is full.
const ADMIN_ROW_WINDOW = 25000;
// Visits before this date were reconstructed from device first/last seen times
// by worker/migrations/2026-08-24-visit-backfill.sql and undercount.
const VISITS_MEASURED_FROM = "24 August 2026";
const HOSTS = new Set([
  "games.andrenijman.com",
  "topout.andrenijman.com",
  "defenders.andrenijman.com",
  "overpop.andrenijman.com",
  "wildbound.andrenijman.com",
  "tree.andrenijman.com",
  "tung.andrenijman.com",
  "isaac.andrenijman.com",
  "bop.andrenijman.com",
  "slingwreck.andrenijman.com",
  "bladehymn.andrenijman.com",
  "celeste.andrenijman.com",
  "stink.andrenijman.com",
  "memoryburn.andrenijman.com",
  "fart.andrenijman.com",
  "scoops.andrenijman.com",
  "snackarang.andrenijman.com",
  "chess.andrenijman.com",
  "drivingblind.andrenijman.com",
  "crownfront.andrenijman.com",
  "esports.andrenijman.com",
  "round13.andrenijman.com",
  KRILLION_HOST,
  FOOTBAUCTION_HOST,
  MINELLION_HOST,
  MC_HOST,
]);
// Games that changed host. The old host stays routed so its links still land.
// Browsers keep storage per host, so its root page hands over any career saved
// there as a file to import on the new host; every other path redirects.
const MOVED_HOSTS = {
  "round13.andrenijman.com": {
    to: "esports.andrenijman.com",
    name: "Esports Manager",
    was: "Round Thirteen",
    saveKey: "round-thirteen:career",
    saveFile: "round-thirteen-career.json",
  },
};
// Single source of truth for what each game is. Descriptions and genres are
// lifted from the hub's own structured data so the two cannot drift, and the
// hub had no entry at all for Slope or Moto X3M until this table existed.
//
// `origin` drives attribution, not decoration. The hub states outright that the
// hosted games are not Andre's work, so their pages must not credit him as the
// author and must not claim authorship in structured data.
const GAMES = {
  "topout.andrenijman.com": {
    name: "TOPOUT",
    description: "A free competitive block-stacking game with modern mechanics, online versus multiplayer, CPU battles, replays and a global leaderboard.",
    genre: ["Puzzle", "Action", "Multiplayer"],
    image: "topout.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
  },
  "defenders.andrenijman.com": {
    name: "Garden Defenders 2",
    description: "A free, original fan-made lane-defense tower defense game: five worlds, 40 levels, boss fights, an endless mode and GD 2.5: Remixed, a second campaign of bosses, stars and puzzles.",
    genre: ["Tower defense", "Strategy"],
    image: "defenders.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
  },
  "overpop.andrenijman.com": {
    name: "OVERPOP",
    description: "A free, original round-based tower defense game: 31 woodland-critter towers with three-branch upgrade trees, 48 maps, 100 rounds, 20 levelling heroes, 16 paragons, boss events and a daily challenge.",
    genre: ["Tower defense", "Strategy"],
    image: "overpop.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "wildbound.andrenijman.com": {
    name: "Wildbound.io",
    description: "A free multiplayer survival game: gather, age up, build a base and tame any of 46 kinds of animal while the whole world turns through six seasons, from forest and winter to a volcano, each with its own animals and a sleeping boss. Play online or against computer rivals.",
    genre: ["Survival", "Action", "Multiplayer"],
    image: "wildbound.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "tree.andrenijman.com": {
    name: "tree",
    description: "A full-progression procedural browser sandbox with mining, crafting, building, towns, fishing, invasions, events, and bosses through the Moon Lord, on your own or online with up to eight players.",
    genre: ["Sandbox", "Adventure", "Action", "Multiplayer"],
    image: "tree.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "tung.andrenijman.com": {
    name: "Tung Tung Tung Sahorror",
    description: "A free first-person raycaster horror game in a single HTML file. Gather six offerings in the dark and carry them home before the call to Subuh, while a drumming creature hunts by sight, sound and your own panic. Play alone or online with up to ten. Originally by tim.",
    genre: ["Horror", "Survival", "Multiplayer"],
    image: "tung.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
    // The hub carries this credit visibly on the card and it is the only
    // original-section game that does, so the game's own page must carry it too.
    credit: "originally by tim",
  },
  "isaac.andrenijman.com": {
    name: "ISUCK",
    description: "A free, from-scratch browser roguelike with seeded floors, 732 collectibles, 34 playable characters, alternate paths, 128 enemies and 80 bosses.",
    genre: ["Roguelike", "Action", "Shooter"],
    image: "isuck.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
  },
  "bop.andrenijman.com": {
    name: "BOP",
    description: "A free browser physics brawler: choose up to three of 29 wild abilities, cling to every side of floating terrain and squish your friends off it. Online multiplayer for four, couch play and practice bots.",
    genre: ["Action", "Fighting", "Multiplayer"],
    image: "bop.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "slingwreck.andrenijman.com": {
    name: "SLINGWRECK",
    description: "A free browser slingshot demolition game: fling nine kinds of critter at pig fortresses across a 52-level campaign, build your own fortress in the workshop, then defend it in a 1v1 online siege. Hand-written rigid-body physics, no engine.",
    genre: ["Action", "Puzzle", "Physics", "Multiplayer"],
    image: "slingwreck.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "bladehymn.andrenijman.com": {
    name: "Blade Hymn",
    description: "Eason's sword-fighting platformer, ported to the browser: three hand-crafted stages, two bosses, dash combos and per-stage speedrun leaderboards.",
    genre: ["Platformer", "Action"],
    image: "bladehymn.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
    // The whole game is Eason's work; the hub and the game's own page both
    // carry that credit visibly. `author` overrides the default Andre
    // authorship everywhere it is generated (JSON-LD, llms.txt, FAQ,
    // cross-links).
    credit: "made by Eason, ported to the browser",
    author: { name: "Eason", url: "https://github.com/Eason-F" },
    // Eason wrote the game in Python/Pygame; Andre ported it to the browser.
    ported: true,
  },
  "celeste.andrenijman.com": {
    name: "Celeste",
    description: "A free browser platformer homage: 46 curated rooms across 14 chapters, precision physics, dashes, wall climbing, collectibles, achievements, and synthesized WebAudio.",
    genre: ["Platformer", "Precision", "Action"],
    image: "celeste.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "original",
    credit: "homage to Maddy Makes Games",
    author: { name: "Maddy Makes Games (homage)", url: "https://www.celestegame.com" },
  },
  "stink.andrenijman.com": {
    name: "Stinkwater",
    description: "A free pixel-art story roguelike in the browser: a year in a fen town as Rax Pu, seven backgrounds, 290 branching stories played out where they happen, trades and magic to learn, a real-time dungeon under the old well, and a kingdom that falls and changes around you.",
    genre: ["Roguelike", "RPG", "Life sim"],
    image: "stink.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "esports.andrenijman.com": {
    name: "Esports Manager",
    description: "A free browser Counter-Strike team management game on the real world rankings: pick any team in Valve's regional standings, run its roster, transfers, training, tactics and money through a season of events, and watch every match round by round in a 3D arena or on a radar. Rosters and ratings follow Valve's new standings.",
    genre: ["Management", "Sports", "Strategy"],
    image: "esports-manager.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "memoryburn.andrenijman.com": {
    name: "Memory Burn",
    description: "A free browser wave-survival shooter, solo or in online co-op for up to four: somebody burned out your memory and is selling it as shards, so you fight 15 contracts across seven cyberpunk districts, spend your eddies in a back-alley market between waves, and face three named bosses before an endless Afterburn mode.",
    genre: ["Action", "Shooter", "Co-op", "Multiplayer"],
    image: "memoryburn.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "fart.andrenijman.com": {
    name: "FART TOGETHER",
    description: "A free co-op pixel-art raft game for 1 to 4 players: hippos ride a round raft down procedurally generated water flumes in the sky and steer by farting, each from their own share of the rim, past spike walls, hammers and open drops.",
    genre: ["Co-op", "Party", "Multiplayer"],
    image: "fart.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "scoops.andrenijman.com": {
    name: "SCOOP TROUBLE",
    description: "A free co-op pixel-art arcade puzzle game for 1 to 4 players: ice-cream scoops build and break ice walls to trap enemies and collect every fruit across a ten-level campaign on three difficulties and an endless mode, on one keyboard or in online rooms.",
    genre: ["Co-op", "Arcade", "Multiplayer"],
    image: "scoops.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "snackarang.andrenijman.com": {
    name: "SNACKARANG",
    description: "A free 3D party brawler for 1 to 6 players, on one screen or in online rooms: snacks throw, curve, recall and slash with boomerangs, one hit and you're sliced, across 12 arenas with power-up books, bushes to hide in and edges to fall off. Keyboards, gamepads and bots.",
    genre: ["Party", "Action", "Multiplayer"],
    image: "snackarang.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "chess.andrenijman.com": {
    name: "ROOK & ROLL",
    description: "A free pixel-art chess game: play rated games online or send a friend a link, take on nine bots up to full-strength Stockfish, solve rated puzzles and Puzzle Rush, try the Spell Chess and Quantum Chess variants, and review your games move by move with accuracy scores.",
    genre: ["Board", "Strategy", "Multiplayer"],
    image: "chess.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "crownfront.andrenijman.com": {
    name: "Crownfront",
    description: "A free real-time card battler: build an eight-card deck from 48 cards, spend energy to field troops, buildings and spells across two lanes, and bring down the enemy keep in three-minute online battles. Ranked and casual 1v1, 2v2, private rooms with friends, and four bots to train against.",
    genre: ["Strategy", "Card", "Multiplayer"],
    image: "crownfront.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "drivingblind.andrenijman.com": {
    name: "Driving Blind",
    description: "A free two-player online rally: one of you drives a hatchback flat out, too short-sighted to see the road, and the other holds the map and shouts the turns. Create a room, send the code, and pick the track difficulty, the length, the speed (up to 500 km/h) and how far the driver can see.",
    genre: ["Racing", "Co-op", "Multiplayer"],
    image: "drivingblind.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
  },
  "krillion.andrenijman.com": {
    name: "Krillion",
    description: "A free daily word and trivia game: seven prompts a day, 25 seconds each, and the rarer your answer the deeper you dive. It has an endless mode, themed packs and an archive of past days.",
    genre: ["Word", "Trivia", "Daily"],
    image: "krillion.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
    // Not Andre's game at all: krillion.io's live site, mirrored. The credit
    // and author keep that visible on the card, the page and structured data.
    credit: "by krillion.io",
    author: { name: "Krillion", url: "https://krillion.io" },
  },
  "footbauction.andrenijman.com": {
    name: "Footbauction",
    description: "A free online football auction game for 2 to 10 friends: create a private lobby, bid against each other for real footballers from the same budget, pick a formation and tactics, then simulate a league and its final. No account needed.",
    genre: ["Sports", "Strategy", "Multiplayer"],
    image: "footbauction.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
    // Not Andre's game: footbauction.com's live site, mirrored, credited the
    // same way as Krillion.
    credit: "by footbauction.com",
    author: { name: "Footbauction", url: "https://footbauction.com" },
  },
  "minellion.andrenijman.com": {
    name: "Minellion",
    description: "A free daily Minecraft trivia game: seven prompts a day, and the fewer players who name the same block, mob or item, the deeper your answer digs toward bedrock. Unlimited mode and past digs too.",
    genre: ["Trivia", "Word", "Daily"],
    image: "minellion.png",
    imageWidth: 2000,
    imageHeight: 1050,
    origin: "original",
    // Not Andre's game: minellion.io's live site by Hydro, mirrored, credited
    // the same way as Krillion.
    credit: "by Hydro · minellion.io",
    author: { name: "Hydro", url: "https://minellion.io" },
  },
  [MC_HOST]: {
    name: "ONE WORLD",
    description: "A persistent shared anarchy survival world where every signed-in player joins the same map using their games.andrenijman.com username, with a private local-world option and consent-based teleport requests.",
    genre: ["Sandbox", "Survival", "Multiplayer"],
    image: "mc.png",
    imageWidth: 1000,
    imageHeight: 525,
    origin: "curated",
    // The one game that needs an account: the username is the in-world name.
    requiresAccount: true,
  },
};

const GAME_TITLES = Object.fromEntries(
  Object.entries(GAMES).map(([host, game]) => [host, game.name]));

// Game relays call this over a service binding when an online match ends:
// `env.NETLOG.record("bop", log)`. Only Workers bound to it can reach it.
export class NetLog extends WorkerEntrypoint {
  async record(game, log) {
    const stored = await storeNetLog(this.env.DB, String(game), log);
    return { ok: true, laggy: stored.lag.length > 0 };
  }
}

// One Durable Object per Cloudflare location hint. Game clients time a request
// to each (shared/net/netprobe.js) to learn their ping to every region, which
// relays use to show a room's ping in the lobby and to move a mixed group's
// room somewhere fairer (shared/net/netplace.js).
const PROBE_REGIONS = new Set(["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"]);

export class Probe extends DurableObject {
  /** The Cloudflare colo this probe runs in. */
  async where() {
    this.colo ||= await fetch("https://cloudflare.com/cdn-cgi/trace")
      .then((r) => r.text()).then((t) => /colo=([A-Z]{3})/.exec(t)?.[1] || "").catch(() => "");
    return { colo: this.colo };
  }
}

async function probeRegion(env, url) {
  const region = url.pathname.slice("/_guard/probe/".length);
  const headers = { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" };
  if (!PROBE_REGIONS.has(region)) return new Response("unknown region", { status: 404, headers });
  const { colo } = await env.PROBES.get(env.PROBES.idFromName(region), { locationHint: region }).where();
  return Response.json({ region, colo }, { headers });
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env, ctx);
    } catch (error) {
      console.error(error);
      const url = new URL(request.url);
      if (url.pathname === "/_guard/health") {
        return Response.json({ ok: false, database: false }, {
          status: 503,
          headers: { "Cache-Control": "no-store", "Retry-After": "10" },
        });
      }
      if (!isNavigationRequest(request)) {
        return new Response("Service unavailable", {
          status: 503,
          headers: { "Cache-Control": "no-store", "Retry-After": "10" },
        });
      }
      return htmlPage("Service unavailable", "The access service could not complete this request.", 503);
    }
  },
};

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  if (!HOSTS.has(url.hostname)) return new Response("Unknown host", { status: 404 });
  if (MOVED_HOSTS[url.hostname]) return movedHost(request, url, MOVED_HOSTS[url.hostname]);

  if (/\/(?:sw|service-worker)\.js$/i.test(url.pathname)) {
    return new Response(RETIRED_SERVICE_WORKER, {
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "Clear-Site-Data": '"cache"',
      },
    });
  }

  if (url.pathname.startsWith("/_guard/")) return handleGuardRoute(request, env, url);

  // Ahead of the asset path: robots.txt and sitemap.xml both match the asset
  // extension test and would otherwise be proxied straight to upstream.
  const crawlerFile = crawlerFileResponse(url);
  if (crawlerFile) return crawlerFile;

  // A mirror's chunks, API calls and live traffic go straight through: the
  // page that holds them was already guarded, and they are per-player and
  // live, so none of the Pages caching below applies.
  const mirror = MIRRORS[url.hostname];
  if (mirror && !isNavigationRequest(request)) return mirrorProxy(request, url, mirror);

  if (isAssetRequest(request)) return cachedAssetResponse(request);

  const identity = await identify(request, env, url.hostname);
  if (identity.blocked) return blockedResponse(identity.reason, identity.cookies);
  if (url.hostname === MC_HOST && !identity.account) {
    return accountRequired(request, url, identity.cookies);
  }

  // Counted here so a visit means a page actually served: gate redirects above
  // never reach this line, and the inner game iframe is skipped so a single
  // game view is not counted twice.
  if (request.method === "GET" && isTopLevelNavigation(request) &&
      !url.searchParams.has("_games_frame")) {
    recordVisit(env, ctx, url.hostname, identity.deviceId, request.headers.get("User-Agent") || "");
  }

  // Only ever wrap a top-level document. The _games_frame marker alone is not
  // enough: the game navigates itself (service-worker force update, Reset App)
  // in ways that drop the query string, and wrapping the resulting iframe
  // request nests another chrome bar inside the last one, forever.
  if (GAME_TITLES[url.hostname] && request.method === "GET" &&
      isTopLevelNavigation(request) && !url.searchParams.has("_games_frame")) {
    return withCookies(gameFramePage(url, GAMES[url.hostname]), identity.cookies);
  }



  const upstream = mirror
    ? await mirrorProxy(request, url, mirror)
    : await fetchDocumentUpstream(request);
  const response = new Response(upstream.body, upstream);
  response.headers.set("Cache-Control", "private, no-store, no-cache, must-revalidate, max-age=0");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  response.headers.set("X-Games-Guard", "active");
  response.headers.set("Accept-CH", ACCEPT_CH);
  // No version for a mirror: /_guard/version asks Pages, which would never
  // match the mirrored site's ETag and reload the game every minute.
  const contentVersion = mirror
    ? ""
    : upstream.headers.get("ETag") || upstream.headers.get("Last-Modified") || "";
  const isHtml = response.headers.get("Content-Type")?.includes("text/html");
  const guardStatus = JSON.stringify({
    allowed: true,
    signedIn: Boolean(identity.account),
    username: identity.account?.username || null,
    needsProfile: needsProfile(identity.device),
  });
  // The inner document of a framed game is the same game at a query-string
  // variant of its own URL. Left alone it competes with the clean URL for the
  // same content and wins nothing, so it is pointed at the canonical page and
  // kept out of the index. `follow` so the game's own internal links still
  // carry weight.
  const framedGame = GAMES[url.hostname] && url.searchParams.has("_games_frame")
    ? `<meta name="robots" content="noindex,follow"><link rel="canonical" href="https://${escapeHtml(url.hostname)}/">`
    : "";
  const guarded = isHtml
    ? new HTMLRewriter().on("head", {
      element(element) {
        element.prepend(`${framedGame}<meta name="games-content-version" content="${escapeHtml(contentVersion)}"><meta name="games-guard-status" content="${escapeHtml(guardStatus)}"><script defer src="/_guard/client.js"></script>`, { html: true });
      },
    }).transform(response)
    : response;
  return withCookies(guarded, identity.cookies);
}

async function handleGuardRoute(request, env, url) {
  if (url.pathname === "/_guard/health") {
    const database = await env.DB.prepare("SELECT 1 AS ok").first();
    return Response.json({ ok: database?.ok === 1, database: database?.ok === 1 }, {
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (url.pathname === "/_guard/privacy") return privacyPage();
  if (url.pathname === "/_guard/client.js") {
    return new Response(CLIENT_JS, {
      headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  if (url.pathname === "/_guard/version") return contentVersion(request, url);
  if (url.pathname === "/_guard/popular") return popularGames(env);
  if (url.pathname.startsWith("/_guard/probe/")) return probeRegion(env, url);
  if (url.pathname === "/_guard/live") return liveBeat(request, env, url);
  if (url.pathname === "/_guard/dev") return devPassFor(request, env, url);
  if (url.pathname === "/_guard/tung-ping") return tungPing(request, url);
  if (url.pathname === "/_guard/lag-health") {
    return Response.json({ games: await netHealth(env.DB) }, { headers: { "Cache-Control": "no-store" } });
  }

  // Before identify: the caller is a server, not a device to keep a record of.
  if (url.pathname === "/_guard/feedback/sync") return feedbackSync(request, env, url);

  const identity = await identify(request, env, url.hostname);
  if (identity.blocked) {
    if (url.pathname === "/_guard/status") {
      return withCookies(Response.json({
        allowed: false, signedIn: Boolean(identity.account), reason: identity.reason,
      }, { status: 403 }), identity.cookies);
    }
    return blockedResponse(identity.reason, identity.cookies);
  }
  if (url.pathname === "/_guard/tung-lobbies") return tungLobbies(request, env, url, identity);
  if (url.pathname === "/_guard/tung-ws") return tungSocket(request, env, url, identity);
  if (url.pathname === "/_guard/chess-ws") return chessSocket(request, env, url, identity);
  if (url.pathname === "/_guard/crownfront-ws") return crownfrontSocket(request, env, url, identity);
  if (url.pathname === "/_guard/bop-lobbies") return bopLobbies(request, url, identity);
  if (url.pathname === "/_guard/bladehymn-runs") return bladeHymnRuns(request, env, url, identity);
  if (url.pathname === "/_guard/feedback") return feedbackSubmit(request, env, url, identity);
  if (url.pathname.startsWith("/_guard/admin")) {
    return withCookies(await handleAdmin(request, env, url), identity.cookies);
  }
  if (url.pathname === "/_guard/device-profile") return deviceProfile(request, env, identity);
  if (url.pathname === "/_guard/logout") return logout(request, env);
  if (url.pathname === "/_guard/login") return login(request, env, url, identity);
  if (url.pathname === "/_guard/register") return register(request, env, url, identity);
  if (url.pathname === "/_guard/mc-ticket") return minecraftJoinTicket(request, env, url, identity);
  if (url.pathname === "/_guard/profile") return gameProfile(request, env, url, identity);
  if (url.pathname === "/_guard/saves" || url.pathname === "/_guard/save") return gameSaves(request, env, url, identity);
  if (url.pathname === "/_guard/status") {
    const response = Response.json({
      allowed: true,
      signedIn: Boolean(identity.account),
      username: identity.account?.username || null,
      needsProfile: needsProfile(identity.device),
    });
    response.headers.set("Cache-Control", "no-store");
    return withCookies(response, identity.cookies);
  }
  return new Response("Not found", { status: 404 });
}

async function minecraftJoinTicket(request, env, url, identity) {
  if (url.hostname !== MC_HOST || request.method !== "POST") {
    return new Response("Not found", { status: 404 });
  }
  if (!identity.account) {
    return withCookies(Response.json({
      error: "account required",
      loginUrl: accountLoginUrl(url).toString(),
    }, { status: 401, headers: { "Cache-Control": "no-store" } }), identity.cookies);
  }
  const username = String(identity.account.username || "");
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) {
    return withCookies(Response.json({
      error: "Minecraft usernames must be 3-16 letters, numbers, or underscores. Ask Andre to rename this games.andrenijman.com account.",
      code: "MC_USERNAME_INVALID",
    }, { status: 422, headers: { "Cache-Control": "no-store" } }), identity.cookies);
  }
  if (!env.MC_JOIN_SECRET || String(env.MC_JOIN_SECRET).length < 32) {
    console.error("MC_JOIN_SECRET is missing or too short");
    return Response.json({ error: "The shared world is not configured yet." }, {
      status: 503,
      headers: { "Cache-Control": "no-store", "Retry-After": "30" },
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const payload = {
    username,
    iat: now,
    exp: now + 60,
    nonce: randomToken(18),
    aud: "games-mc-relay",
  };
  const encodedPayload = bytesToBase64(new TextEncoder().encode(JSON.stringify(payload)));
  const signature = await hmac(encodedPayload, env.MC_JOIN_SECRET);
  return withCookies(Response.json({
    ticket: `${encodedPayload}.${signature}`,
    username,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
    server: "127.0.0.1:25565",
    proxy: "https://mc-relay.andrenijman.com",
    version: "1.20.1",
  }, { headers: { "Cache-Control": "no-store" } }), identity.cookies);
}

function documentUpstreamRequest(request, path) {
  const source = new URL(request.url);
  const target = upstreamTarget(source, path);
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  headers.delete("Cache-Control");
  return new Request(target, {
    method: path ? "HEAD" : request.method,
    headers,
    body: path || request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "follow",
  });
}

function fetchDocumentUpstream(request, path) {
  const hostname = new URL(request.url).hostname;
  return fetch(documentUpstreamRequest(request, path), pagesFetchOptions(hostname, {
    "200-299": 30, "404": 10, "500-599": 0,
  }));
}

function upstreamTarget(source, path) {
  const target = path ? new URL(path, `https://${source.hostname}`) : new URL(source);
  if (source.hostname === MC_HOST) {
    const upstream = new URL(MC_PAGES_ORIGIN);
    upstream.pathname = `${MC_PAGES_BASE}${target.pathname}`;
    upstream.search = target.search;
    return upstream;
  }
  return target;
}

function pagesFetchOptions(hostname, cacheTtlByStatus) {
  const cf = { cacheEverything: true, cacheTtlByStatus };
  if (hostname !== MC_HOST) cf.resolveOverride = "andrenijman.github.io";
  return { cf };
}

function isAssetRequest(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (isNavigationRequest(request)) return false;
  const destination = request.headers.get("Sec-Fetch-Dest") || "";
  if (destination && destination !== "empty") return true;
  return /\.(?:avif|bin|bmp|css|csv|data|gif|glb|gltf|ico|jpe?g|js|json|m4a|map|mem|mp3|mp4|mtl|obj|ogg|otf|pck|png|svg|tga|ttf|txt|unityweb|wasm|wav|webm|webmanifest|webp|woff2?|xml)$/i
    .test(new URL(request.url).pathname);
}

function isNavigationRequest(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const destination = request.headers.get("Sec-Fetch-Dest") || "";
  return destination === "document" || destination === "iframe" ||
    request.headers.get("Accept")?.includes("text/html");
}

// A navigation of the tab itself, excluding anything already inside a frame.
// Used for the chrome wrapper and visit counting so a nested frame can neither
// be wrapped again nor counted twice. Browsers always send Sec-Fetch-Dest; only
// when it is absent do we fall back to the looser Accept check.
function isTopLevelNavigation(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const destination = request.headers.get("Sec-Fetch-Dest");
  if (destination) return destination === "document";
  return Boolean(request.headers.get("Accept")?.includes("text/html"));
}

async function cachedAssetResponse(request) {
  const source = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.delete("Cookie");
  const upstreamRequest = new Request(upstreamTarget(source), {
    method: request.method,
    headers,
    redirect: "follow",
  });
  const upstream = await fetch(upstreamRequest, pagesFetchOptions(source.hostname, {
    "200-299": 3600, "404": 60, "500-599": 0,
  }));
  const response = new Response(upstream.body, upstream);
  const cacheable = upstream.ok || upstream.status === 304;
  response.headers.delete("Set-Cookie");
  response.headers.set("Cache-Control", cacheable
    ? "public, max-age=300, stale-while-revalidate=86400"
    : "no-store");
  response.headers.set("X-Games-Guard", cacheable ? "asset" : "asset-error");
  return response;
}

// A plain reverse proxy, unlike the Pages hosts: the player's own cookies and
// Authorization (Firebase ID tokens) go through, nothing is cached here, and
// redirects come back to the browser. Upstream URLs in text bodies are pointed
// at this host so the client never calls the blocked one.
async function mirrorProxy(request, url, mirror) {
  const target = mirrorUpstreamUrl(url, mirror);
  const search = new URLSearchParams(url.search);
  search.delete("_games_frame");
  // Return URLs carry this host; upstream only redirects to its own.
  target.search = mirrorUpstreamText(search.toString(), url, mirror);

  const headers = new Headers(request.headers);
  headers.delete("Host");
  // Krillion's party server answers any X-Forwarded-For with a 500, and
  // Vercel overwrites it with its own anyway.
  headers.delete("X-Forwarded-For");
  headers.delete("X-Real-IP");
  // The guard's own cookies are Domain=.andrenijman.com, so the browser sends
  // them here too; they are not the mirrored site's to see.
  const cookies = (headers.get("Cookie") || "").split(";").map((part) => part.trim())
    .filter((part) => part && ![DEVICE_COOKIE, SESSION_COOKIE].includes(part.split("=")[0]));
  if (cookies.length) headers.set("Cookie", cookies.join("; "));
  else headers.delete("Cookie");
  // Next.js rejects a server action whose Origin is not its own host, and the
  // other hosts answer the mirrored site's pages, not ours.
  if (headers.has("Origin")) headers.set("Origin", mirror.origin);
  const referer = headers.get("Referer");
  if (referer) headers.set("Referer", refererUpstream(referer, url.hostname, mirror));

  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
  });
  if (upstream.status === 101) return upstream;

  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete("X-Frame-Options");
  responseHeaders.delete("Content-Security-Policy");
  responseHeaders.delete("Strict-Transport-Security");
  const location = responseHeaders.get("Location");
  if (location) responseHeaders.set("Location", mirrorLocalText(location, url, mirror));
  responseHeaders.delete("Set-Cookie");
  for (const value of upstream.headers.getSetCookie()) {
    responseHeaders.append("Set-Cookie", value.replace(/;\s*Domain=[^;]*/i, ""));
  }
  if (!mirror.immutable.test(url.pathname)) responseHeaders.set("Cache-Control", "private, no-store");

  const type = responseHeaders.get("Content-Type") || "";
  if (!/text\/html|javascript|json|text\/x-component|text\/css/i.test(type) || !upstream.body) {
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  }
  responseHeaders.delete("Content-Length");
  responseHeaders.delete("Content-Encoding");
  responseHeaders.delete("ETag");
  const text = await upstream.text();
  if (mirror.refuse) {
    let data = null;
    if (/json/i.test(type)) try { data = JSON.parse(text); } catch {}
    const refusal = mirror.refuse(url.pathname, upstream.status, data, type);
    if (refusal) {
      // Response.json keeps a Content-Type it is given, and upstream's may be HTML.
      responseHeaders.set("Content-Type", "application/json");
      return Response.json(refusal.body, { status: refusal.status, headers: responseHeaders });
    }
  }
  return new Response(mirrorLocalText(text, url, mirror), {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

function mirrorLocalText(text, url, mirror) {
  return mirror.text(url.origin, url.host).reduce((out, [from, to]) => out.replaceAll(from, to), text);
}

// The same swaps backwards, longest first so a longer path wins over its prefix.
function mirrorUpstreamText(text, url, mirror) {
  return mirror.text(url.origin, url.host).sort((a, b) => b[1].length - a[1].length)
    .reduce((out, [from, to]) => out.replaceAll(to, from), text);
}

// Which upstream a path of the mirror's host stands for: one of its other
// hosts when the path starts with that host's prefix, otherwise `origin`.
function mirrorUpstreamUrl(url, mirror) {
  for (const [path, origin] of Object.entries(mirror.paths)) {
    if (url.pathname === path || url.pathname.startsWith(`${path}/`)) {
      const target = new URL(origin);
      target.pathname = url.pathname.slice(path.length) || "/";
      return target;
    }
  }
  const target = new URL(mirror.origin);
  target.pathname = url.pathname;
  return target;
}

function refererUpstream(value, hostname, mirror) {
  try {
    const parsed = new URL(value);
    if (parsed.hostname !== hostname) return value;
    const upstream = mirrorUpstreamUrl(parsed, mirror);
    upstream.search = parsed.search;
    return upstream.toString();
  } catch {
    return value;
  }
}

async function contentVersion(request, url) {
  let path = url.searchParams.get("path") || "/";
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/_guard/")) path = "/";
  const upstream = await fetchDocumentUpstream(request, path);
  const version = upstream.headers.get("ETag") || upstream.headers.get("Last-Modified") || "";
  return Response.json({ version }, {
    headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
  });
}

// Blade Hymn per-stage speedrun board, backed by D1. One best row per
// submitter per stage: signed-in players key on their account so multiple
// devices collapse into one entry, signed-out players on their device cookie.
// Times are client-measured, so this keeps honest-ish company rather than
// being an anti-cheat boundary: bounds exist only to reject garbage.
const BLADEHYMN_HOST = "bladehymn.andrenijman.com";
const BLADEHYMN_LEVELS = new Set(["spring", "winter", "desert"]);
const BLADEHYMN_MIN_MS = 15000;   // no stage is plausibly faster
const BLADEHYMN_MAX_MS = 7200000; // two hours

async function bladeHymnRuns(request, env, url, identity) {
  if (url.hostname !== BLADEHYMN_HOST) {
    return new Response("Not found", { status: 404 });
  }

  if (request.method === "GET") {
    const level = url.searchParams.get("level") || "";
    if (!BLADEHYMN_LEVELS.has(level)) {
      return Response.json({ error: "unknown level" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    const result = await env.DB.prepare(`
      SELECT name, ms, created_at FROM blade_hymn_runs
      WHERE level = ? ORDER BY ms ASC, created_at ASC LIMIT 20
    `).bind(level).all();
    const runs = (result.results || []).map((row) => ({
      name: row.name,
      ms: Number(row.ms),
      createdAt: row.created_at,
    }));
    return withCookies(Response.json({ runs }, { headers: { "Cache-Control": "no-store" } }), identity.cookies);
  }

  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "invalid body" }, { status: 400 }); }
  const level = String(body.level || "");
  const ms = Math.floor(Number(body.ms));
  if (!BLADEHYMN_LEVELS.has(level)) {
    return Response.json({ error: "unknown level" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  if (!Number.isFinite(ms) || ms < BLADEHYMN_MIN_MS || ms > BLADEHYMN_MAX_MS) {
    return Response.json({ error: "implausible run time" }, { status: 422, headers: { "Cache-Control": "no-store" } });
  }

  const accountId = identity.account ? identity.account.id : null;
  let name = "";
  if (identity.account) {
    name = String(identity.account.username);
  } else {
    name = cleanText(body.name, 16);
    if (!name) name = "runner";
  }

  let existing;
  if (accountId != null) {
    existing = await env.DB.prepare(`
      SELECT id, ms FROM blade_hymn_runs WHERE level = ? AND account_id = ? LIMIT 1
    `).bind(level, accountId).first();
  } else {
    existing = await env.DB.prepare(`
      SELECT id, ms FROM blade_hymn_runs WHERE level = ? AND account_id IS NULL AND device_id = ? LIMIT 1
    `).bind(level, identity.deviceId).first();
  }

  let saved = ms;
  let improved = true;
  if (existing && ms >= Number(existing.ms)) {
    improved = false;
    saved = Number(existing.ms);
  } else if (existing) {
    await env.DB.prepare(`
      UPDATE blade_hymn_runs SET ms = ?, name = ?, device_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).bind(ms, name, identity.deviceId, existing.id).run();
  } else {
    await env.DB.prepare(`
      INSERT INTO blade_hymn_runs (level, account_id, device_id, name, ms) VALUES (?, ?, ?, ?, ?)
    `).bind(level, accountId, identity.deviceId, name, ms).run();
  }

  const rankRow = await env.DB.prepare(`
    SELECT COUNT(*) AS better FROM blade_hymn_runs WHERE level = ? AND ms < ?
  `).bind(level, saved).first();
  return withCookies(Response.json({
    ok: true,
    improved,
    best: saved,
    rank: Number(rankRow?.better || 0) + 1,
  }, { headers: { "Cache-Control": "no-store" } }), identity.cookies);
}

// Same-origin proxy for the BOP lobby directory. The relay lives on a
// workers.dev hostname, so fetching it straight from the game page would be a
// cross-origin request that the guard's session cookie never reaches.
async function bopLobbies(request, url, identity) {
  if (url.hostname !== "bop.andrenijman.com" || request.method !== "GET") {
    return new Response("Not found", { status: 404 });
  }
  const upstream = await fetch("https://bop-relay.tung-tung-tung-sahur.workers.dev/lobbies", {
    headers: { Accept: "application/json", Origin: "https://bop.andrenijman.com" },
  });
  const response = new Response(upstream.body, {
    status: upstream.status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
  return withCookies(response, identity.cookies);
}

async function tungLobbies(request, env, url, identity) {
  if (url.hostname !== "tung.andrenijman.com" || request.method !== "GET") {
    return new Response("Not found", { status: 404 });
  }
  const wantsAdmin = url.searchParams.get("admin") === "1";
  // Tung's admins are the devs: browsers the admin pages marked, while their
  // email is still an admin one (the same test as /_guard/dev).
  const dev = wantsAdmin ? await readDevCookie(request, env) : null;
  const isAdmin = Boolean(dev && isAdminEmail(dev.email, env));
  if (wantsAdmin && !isAdmin) {
    return withCookies(Response.json({ error: "admin account required" }, { status: 403 }), identity.cookies);
  }
  const path = wantsAdmin ? "/admin/lobbies" : "/lobbies";
  const headers = {
    Accept: "application/json",
    Cookie: request.headers.get("Cookie") || "",
    Origin: "https://tung.andrenijman.com",
  };
  if (wantsAdmin) {
    headers["X-Tung-Proxy-Authorization"] = `Bearer ${env.TUNG_PROXY_SECRET}`;
    headers["X-Tung-Proxy-Admin-Name"] = dev.name;
  }
  const upstream = await fetch(`https://relay.tung.andrenijman.com${path}`, {
    headers,
  });
  const response = new Response(upstream.body, {
    status: upstream.status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
  return withCookies(response, identity.cookies);
}

// Where a tung room runs, for its lobby ping: the relay's /ping, which only
// says { colo, region }, so it needs no identity and runs before identify().
async function tungPing(request, url) {
  const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
  if (url.hostname !== "tung.andrenijman.com" || request.method !== "GET") return new Response(null, { status: 404, headers });
  const target = new URL("https://relay.tung.andrenijman.com/ping");
  for (const key of ["room", "shard"]) {
    const value = url.searchParams.get(key);
    if (value) target.searchParams.set(key, value.slice(0, 40));
  }
  const upstream = await fetch(target, { headers: { Accept: "application/json" } });
  return new Response(upstream.body, { status: upstream.status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });
}

async function tungSocket(request, env, url, identity) {
  if (url.hostname !== "tung.andrenijman.com" || request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", { status: 426 });
  }
  const target = new URL("https://relay.tung.andrenijman.com/ws");
  target.search = url.search;
  const upstream = new Request(target, request);
  upstream.headers.set("Origin", "https://tung.andrenijman.com");
  upstream.headers.set("X-Tung-Proxy-Authorization", `Bearer ${env.TUNG_PROXY_SECRET}`);
  // A dev proves itself to the relay with its pass, not through this proxy.
  upstream.headers.set("X-Tung-Proxy-Admin-Name", "");
  // The relay sees this proxy's hop, not the player: pass on where they are.
  upstream.headers.set("X-Games-Country", String(request.cf?.country || ""));
  upstream.headers.set("X-Games-Edge", String(request.cf?.colo || ""));
  upstream.headers.delete("Cookie");
  return fetch(upstream);
}

// ROOK & ROLL's online games: the chess-relay Worker, reached only through this
// service binding. The relay trusts X-Chess-Account and X-Chess-Name because
// nothing else can reach it, so they are always set here, never passed on.
// Guests bring their own ?guest= token, which the relay hashes.
async function chessSocket(request, env, url, identity) {
  if (url.hostname !== "chess.andrenijman.com" || request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", { status: 426 });
  }
  const target = new URL("https://chess-relay/ws");
  target.search = url.search;
  const upstream = new Request(target, request);
  upstream.headers.delete("Cookie");
  upstream.headers.set("X-Chess-Account", identity.account ? String(identity.account.id) : "");
  upstream.headers.set("X-Chess-Name", identity.account ? String(identity.account.username) : "");
  return env.CHESS_RELAY.fetch(upstream);
}

// Crownfront's lobby and match servers: the crownfront-relay Worker, reached
// only through this binding, like chess-relay. The relay believes the account
// named here because nothing else can reach it; guests carry their own secret
// in the query string and get no account header.
async function crownfrontSocket(request, env, url, identity) {
  if (url.hostname !== "crownfront.andrenijman.com" || request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", { status: 426 });
  }
  const target = new URL("https://crownfront-relay/ws");
  target.search = url.search;
  const upstream = new Request(target, request);
  upstream.headers.delete("Cookie");
  upstream.headers.set("X-Crownfront-Account", identity.account ? String(identity.account.id) : "");
  upstream.headers.set("X-Crownfront-Name", identity.account ? String(identity.account.username) : "");
  return env.CROWNFRONT_RELAY.fetch(upstream);
}

async function gameProfile(request, env, url, identity) {
  if (!identity.account) {
    return withCookies(Response.json({ error: "account required" }, { status: 401 }), identity.cookies);
  }
  const game = url.hostname.split('.')[0].slice(0, 32);
  if (request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT profile_json, updated_at FROM game_profiles WHERE account_id = ? AND game = ?"
    ).bind(identity.account.id, game).first();
    const response = Response.json({ profile: row ? JSON.parse(row.profile_json) : null, updatedAt: row?.updated_at || null });
    response.headers.set("Cache-Control", "no-store");
    return withCookies(response, identity.cookies);
  }
  if (request.method !== "PUT") return new Response("Method not allowed", { status: 405 });
  const text = await request.text();
  if (text.length > 32768) return Response.json({ error: "profile too large" }, { status: 413 });
  let profile;
  try { profile = JSON.parse(text); } catch { return Response.json({ error: "invalid profile" }, { status: 400 }); }
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    return Response.json({ error: "invalid profile" }, { status: 400 });
  }
  await env.DB.prepare(`
    INSERT INTO game_profiles (account_id, game, profile_json) VALUES (?, ?, ?)
    ON CONFLICT(account_id, game) DO UPDATE SET profile_json = excluded.profile_json, updated_at = CURRENT_TIMESTAMP
  `).bind(identity.account.id, game, JSON.stringify(profile)).run();
  return withCookies(Response.json({ saved: true }), identity.cookies);
}

async function gameSaves(request, env, url, identity) {
  if (!identity.account) {
    return withCookies(Response.json({ error: "account required" }, { status: 401 }), identity.cookies);
  }
  const game = url.hostname.split('.')[0].slice(0, 32);
  if (url.pathname === "/_guard/saves") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    const result = await env.DB.prepare(`
      SELECT save_id, name, updated_at, deleted_at, evil, hardmode, victory
      FROM game_saves WHERE account_id = ? AND game = ? ORDER BY updated_at DESC
    `).bind(identity.account.id, game).all();
    const worlds = (result.results || []).map(row => ({
      id: row.save_id,
      name: row.name,
      updatedAt: Number(row.updated_at),
      deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
      evil: row.evil,
      hardmode: Boolean(row.hardmode),
      victory: Boolean(row.victory),
      data: null,
    }));
    return withCookies(Response.json({ worlds }, { headers: { "Cache-Control": "no-store" } }), identity.cookies);
  }

  const id = url.searchParams.get("id") || "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return Response.json({ error: "invalid save id" }, { status: 400 });
  if (request.method === "GET") {
    const row = await env.DB.prepare(`
      SELECT save_id, name, save_json, updated_at, deleted_at, evil, hardmode, victory
      FROM game_saves WHERE account_id = ? AND game = ? AND save_id = ?
    `).bind(identity.account.id, game, id).first();
    if (!row || row.deleted_at != null) return Response.json({ error: "world not found" }, { status: 404 });
    const world = {
      id: row.save_id,
      name: row.name,
      createdAt: Number(row.updated_at),
      updatedAt: Number(row.updated_at),
      deletedAt: null,
      evil: row.evil,
      hardmode: Boolean(row.hardmode),
      victory: Boolean(row.victory),
      data: JSON.parse(row.save_json),
    };
    return withCookies(Response.json({ world }, { headers: { "Cache-Control": "no-store" } }), identity.cookies);
  }
  if (request.method !== "PUT" && request.method !== "DELETE") {
    return new Response("Method not allowed", { status: 405 });
  }
  const text = await request.text();
  if (text.length > 1900000) return Response.json({ error: "world save is too large" }, { status: 413 });
  let body;
  try { body = JSON.parse(text || "{}"); } catch { return Response.json({ error: "invalid save" }, { status: 400 }); }
  const name = String(body.name || "Unnamed World").replace(/\s+/g, " ").trim().slice(0, 32) || "Unnamed World";
  const updatedAt = Number.isFinite(body.updatedAt) && body.updatedAt > 0 ? Math.floor(body.updatedAt) : Date.now();

  if (request.method === "DELETE") {
    await env.DB.prepare(`
      INSERT INTO game_saves (account_id, game, save_id, name, save_json, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, '{}', ?, ?)
      ON CONFLICT(account_id, game, save_id) DO UPDATE SET
        name = excluded.name, save_json = '{}', updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      WHERE excluded.updated_at >= game_saves.updated_at
    `).bind(identity.account.id, game, id, name, updatedAt, updatedAt).run();
    return withCookies(Response.json({ deleted: true, updatedAt }), identity.cookies);
  }

  if (!body.save || typeof body.save !== "object" || Array.isArray(body.save) ||
      body.save.format !== 1 || typeof body.save.tiles !== "string") {
    return Response.json({ error: "invalid world save" }, { status: 400 });
  }
  const saveJson = JSON.stringify(body.save);
  if (saveJson.length > 1850000) return Response.json({ error: "world save is too large" }, { status: 413 });
  const evil = body.evil === "crimson" ? "crimson" : body.evil === "corrupt" ? "corrupt" : "random";
  await env.DB.prepare(`
    INSERT INTO game_saves (account_id, game, save_id, name, save_json, updated_at, deleted_at, evil, hardmode, victory)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
    ON CONFLICT(account_id, game, save_id) DO UPDATE SET
      name = excluded.name, save_json = excluded.save_json, updated_at = excluded.updated_at,
      deleted_at = NULL, evil = excluded.evil, hardmode = excluded.hardmode, victory = excluded.victory
    WHERE excluded.updated_at >= game_saves.updated_at
  `).bind(identity.account.id, game, id, name, saveJson, updatedAt, evil, body.hardmode ? 1 : 0, body.victory ? 1 : 0).run();
  return withCookies(Response.json({ saved: true, updatedAt }), identity.cookies);
}

async function identify(request, env, game) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookies = parseCookies(cookieHeader);
  const responseCookies = [];
  let deviceId = null;
  for (const value of cookieValues(cookieHeader, DEVICE_COOKIE).reverse()) {
    deviceId = await verifyDeviceCookie(value, env.COOKIE_SECRET);
    if (deviceId) break;
  }
  if (deviceId) {
    const alias = await env.DB.prepare("SELECT device_id FROM device_aliases WHERE alias_id = ?")
      .bind(deviceId).first();
    if (alias) {
      deviceId = alias.device_id;
      responseCookies.push(await deviceCookie(deviceId, env.COOKIE_SECRET));
    }
  }
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    responseCookies.push(await deviceCookie(deviceId, env.COOKIE_SECRET));
  }

  const sessionHash = cookies[SESSION_COOKIE] ? await sha256(cookies[SESSION_COOKIE]) : null;
  let account = null;
  if (sessionHash) {
    account = await env.DB.prepare(`
      SELECT accounts.id, accounts.username, accounts.banned_at, accounts.ban_reason
      FROM sessions JOIN accounts ON accounts.id = sessions.account_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > CURRENT_TIMESTAMP
    `).bind(sessionHash).first();
  }

  const metadata = deviceMetadata(request);
  // The arrival referrer is written once and then left alone; the latest
  // external one keeps moving. Both ignore empty values, so an internal
  // navigation or a sub-resource fetch never erases a real referrer.
  const device = await env.DB.prepare(`
    INSERT INTO devices (
      id, account_id, label, user_agent, browser, browser_version, os, os_version,
      model, arch, ip_prefix, country, city, region, asn_org, last_game,
      first_referrer, referrer
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      account_id = COALESCE(excluded.account_id, devices.account_id),
      label = CASE WHEN devices.label_source = 'auto' THEN excluded.label ELSE devices.label END,
      user_agent = excluded.user_agent,
      browser = excluded.browser,
      browser_version = CASE WHEN excluded.browser_version <> '' THEN excluded.browser_version ELSE devices.browser_version END,
      os = excluded.os,
      os_version = CASE WHEN excluded.os_version <> '' THEN excluded.os_version ELSE devices.os_version END,
      model = CASE WHEN excluded.model <> '' THEN excluded.model ELSE devices.model END,
      arch = CASE WHEN excluded.arch <> '' THEN excluded.arch ELSE devices.arch END,
      ip_prefix = excluded.ip_prefix,
      country = excluded.country,
      city = excluded.city,
      region = excluded.region,
      asn_org = excluded.asn_org,
      last_game = excluded.last_game,
      first_referrer = CASE WHEN devices.first_referrer <> '' THEN devices.first_referrer ELSE excluded.first_referrer END,
      referrer = CASE WHEN excluded.referrer <> '' THEN excluded.referrer ELSE devices.referrer END,
      last_seen_at = CURRENT_TIMESTAMP
    RETURNING account_id, banned_at, ban_reason, label, label_source, profile_at, model
  `).bind(deviceId, account?.id || null, defaultDeviceLabel(metadata, deviceId), metadata.userAgent,
    metadata.browser, metadata.browserVersion, metadata.os, metadata.osVersion, metadata.model,
    metadata.arch, metadata.ipPrefix, metadata.country, metadata.city, metadata.region,
    metadata.asnOrg, game, metadata.referrer, metadata.referrer).first();
  let reason = device?.banned_at
    ? device.ban_reason || "This device has been blocked."
    : account?.banned_at
      ? account.ban_reason || "This account has been blocked."
      : null;
  if (reason && await isProtectedVisit(env.DB, account, device)) reason = null;
  return {
    account,
    device,
    deviceId,
    blocked: Boolean(reason),
    reason,
    cookies: responseCookies,
  };
}

function needsProfile(device) {
  return Boolean(device) && !device.profile_at;
}

// Crawlers, previewers and monitors are not visits. This only has to be good
// enough to keep the counters honest, not to be a security control.
//
// Kept as the fallback below CRAWLERS so that widening the classifier can only
// ever exclude more traffic from the counters, never less. Its broad `monitor`
// and `preview` tokens are deliberately left alone for that reason.
const BOT_AGENT = /bot|crawl|spider|slurp|bingpreview|headless|phantom|puppeteer|playwright|curl|wget|python-requests|libwww|java\/|go-http|okhttp|axios|facebookexternalhit|embedly|quora link|whatsapp|telegram|slackbot|discordbot|twitterbot|linkedinbot|pinterest|redditbot|applebot|petalbot|ahrefs|semrush|mj12|dotbot|screaming frog|lighthouse|gtmetrix|pingdom|uptime|monitor|preview/i;

// Named agents, so a console row says "Baiduspider" instead of leaving an
// operator to read a raw string and guess. First match wins, so the generic
// tool patterns sit at the end and a named crawler is never labelled "curl".
//
// `asn` is the operator's own network, set only where that network is the sole
// legitimate source. A mismatch there means the user agent is lying. It is
// deliberately absent for Baiduspider, which reaches this site from China
// Unicom ranges rather than anything Baidu-named.
const CRAWLERS = [
  { re: /googlebot/i, name: "Googlebot", kind: "search", asn: /google/i },
  { re: /google-inspectiontool|googleother|apis-google|feedfetcher-google|google-read-aloud/i,
    name: "Google tools", kind: "search", asn: /google/i },
  { re: /bingbot|bingpreview|adidxbot/i, name: "Bingbot", kind: "search", asn: /microsoft/i },
  { re: /applebot/i, name: "Applebot", kind: "search", asn: /apple/i },
  { re: /yandex(bot|images)/i, name: "YandexBot", kind: "search", asn: /yandex/i },
  { re: /baiduspider/i, name: "Baiduspider", kind: "search" },
  { re: /duckduckbot|duckassistbot/i, name: "DuckDuckBot", kind: "search" },
  { re: /petalbot/i, name: "PetalBot", kind: "search" },
  { re: /seznambot/i, name: "SeznamBot", kind: "search" },
  { re: /sogou/i, name: "Sogou", kind: "search" },
  { re: /slurp/i, name: "Yahoo Slurp", kind: "search" },

  { re: /mediapartners-google/i, name: "AdSense", kind: "ads", asn: /google/i },
  { re: /adsbot-google/i, name: "AdsBot-Google", kind: "ads", asn: /google/i },

  { re: /claude-user|claudebot|anthropic/i, name: "Anthropic", kind: "ai" },
  { re: /gptbot|oai-searchbot|chatgpt-user/i, name: "OpenAI", kind: "ai" },
  { re: /perplexity/i, name: "Perplexity", kind: "ai" },
  { re: /bytespider/i, name: "Bytespider", kind: "ai" },
  { re: /amazonbot/i, name: "Amazonbot", kind: "ai" },
  { re: /ccbot/i, name: "CCBot", kind: "ai" },
  { re: /meta-externalagent|facebookexternalhit/i, name: "Meta", kind: "ai" },

  { re: /ahrefs/i, name: "AhrefsBot", kind: "seo" },
  { re: /semrush/i, name: "SemrushBot", kind: "seo" },
  { re: /mj12/i, name: "MJ12bot", kind: "seo" },
  { re: /dotbot/i, name: "DotBot", kind: "seo" },
  { re: /screaming frog/i, name: "Screaming Frog", kind: "seo" },
  { re: /domaincrawler|dataprovider/i, name: "Domain crawler", kind: "seo" },

  { re: /censys/i, name: "Censys", kind: "scanner" },
  { re: /paloaltonetworks|expanse/i, name: "Palo Alto scan", kind: "scanner" },
  { re: /zgrab|masscan|nuclei|sqlmap|nmap/i, name: "Scanner", kind: "scanner" },
  { re: /internet-?measurement|driftnet/i, name: "Measurement", kind: "scanner" },

  { re: /whatsapp|telegram|slackbot|discordbot|twitterbot|linkedinbot|pinterest|redditbot|embedly|quora link/i,
    name: "Link preview", kind: "social" },

  { re: /chrome privacy preserving prefetch proxy/i, name: "Prefetch proxy", kind: "monitor" },
  { re: /lighthouse|gtmetrix|pingdom|statuscake|betteruptime|uptimerobot/i, name: "Monitor", kind: "monitor" },

  { re: /headless|puppeteer|playwright|phantom/i, name: "Headless browser", kind: "tool" },
  { re: /^curl\//i, name: "curl", kind: "tool" },
  { re: /^wget/i, name: "wget", kind: "tool" },
  { re: /^node$|node-fetch|undici/i, name: "node", kind: "tool" },
  { re: /python-requests|python-httpx|httpx|aiohttp|urllib|scrapy|libwww/i, name: "Python", kind: "tool" },
  { re: /java\/|okhttp|go-http|axios|dalvik|guzzle|postman|insomnia/i, name: "HTTP client", kind: "tool" },
];

// The console classifies every loaded device several times per render — tab
// count, view filter, search and row — and ADMIN_ROW_WINDOW is 25000. Agent
// strings repeat heavily, so memoising by string turns that back into one walk
// of the table per distinct agent. Results are shared and must be treated as
// read-only. Cleared wholesale at the cap so a stream of unique agents cannot
// grow the isolate without bound.
const AGENT_CACHE = new Map();
const AGENT_CACHE_MAX = 2000;

function classifyAgent(userAgent) {
  const ua = String(userAgent || "");
  const cached = AGENT_CACHE.get(ua);
  if (cached) return cached;
  const result = classifyAgentUncached(ua);
  if (AGENT_CACHE.size >= AGENT_CACHE_MAX) AGENT_CACHE.clear();
  AGENT_CACHE.set(ua, result);
  return result;
}

function classifyAgentUncached(ua) {
  if (!ua) return { bot: true, name: "No user agent", kind: "other" };
  for (const entry of CRAWLERS) {
    if (entry.re.test(ua)) return { bot: true, name: entry.name, kind: entry.kind, asn: entry.asn };
  }
  if (BOT_AGENT.test(ua)) return { bot: true, name: "Bot", kind: "other" };
  return { bot: false, name: "", kind: "" };
}

function isBotAgent(userAgent) {
  return classifyAgent(userAgent).bot;
}

// A user agent is a claim, not evidence. Where an operator crawls only from its
// own network, arriving from anywhere else means the claim is unsupported —
// this catches a request calling itself Googlebot while coming from a rented
// VPS or a consumer ISP. Deliberately "unverified" rather than "spoofed": the
// observable fact is the network mismatch, and the commonest cause here is the
// operator testing with a changed user agent rather than anyone lying.
// An unrecorded network proves nothing, so it never counts as a mismatch.
function agentUnverified(device) {
  const { asn } = classifyAgent(device.user_agent);
  if (!asn || !device.asn_org) return false;
  return !asn.test(String(device.asn_org));
}

// Perth is UTC+8 with no daylight saving, so a fixed offset gives the operator
// their own calendar day rather than a UTC one that rolls over mid-morning.
function perthDay(now = new Date()) {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// Counters are aggregated per day per host, and unique visitors come from one
// row per device per day, so nothing grows with traffic except a fixed few
// rows a day. Writes never block the response.
function recordVisit(env, ctx, host, deviceId, userAgent) {
  if (isBotAgent(userAgent) || !deviceId) return;
  const day = perthDay();
  const work = env.DB.batch([
    env.DB.prepare(`
      INSERT INTO visit_days (day, host, views) VALUES (?, ?, 1)
      ON CONFLICT(day, host) DO UPDATE SET views = views + 1
    `).bind(day, host),
    env.DB.prepare("INSERT OR IGNORE INTO visit_device_days (day, host, device_id) VALUES (?, ?, ?)")
      .bind(day, host, deviceId),
  ]).catch((error) => console.error("visit not recorded", error));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

// Views and unique devices for today, the last 7 days and the last 30 days,
// counted in Perth days to match the dashboard's clock.
async function visitStats(env) {
  const today = perthDay();
  const dayBefore = (days) => perthDay(new Date(Date.now() - days * 86400000));
  const window7 = dayBefore(6);
  const window30 = dayBefore(29);
  const [views, uniques, hosts] = await Promise.all([
    env.DB.prepare(`
      SELECT
        SUM(CASE WHEN day = ?1 THEN views ELSE 0 END) AS today,
        SUM(CASE WHEN day >= ?2 THEN views ELSE 0 END) AS week,
        SUM(CASE WHEN day >= ?3 THEN views ELSE 0 END) AS month
      FROM visit_days WHERE day >= ?3
    `).bind(today, window7, window30).first(),
    env.DB.prepare(`
      SELECT
        COUNT(DISTINCT CASE WHEN day = ?1 THEN device_id END) AS today,
        COUNT(DISTINCT CASE WHEN day >= ?2 THEN device_id END) AS week,
        COUNT(DISTINCT CASE WHEN day >= ?3 THEN device_id END) AS month
      FROM visit_device_days WHERE day >= ?3
    `).bind(today, window7, window30).first(),
    env.DB.prepare(`
      SELECT host, SUM(views) AS views FROM visit_days
      WHERE day >= ?1 GROUP BY host ORDER BY views DESC LIMIT 12
    `).bind(window30).all(),
  ]);
  return {
    views: {
      today: Number(views?.today || 0),
      week: Number(views?.week || 0),
      month: Number(views?.month || 0),
    },
    uniques: {
      today: Number(uniques?.today || 0),
      week: Number(uniques?.week || 0),
      month: Number(uniques?.month || 0),
    },
    hosts: (hosts?.results || []).map((row) => ({ host: row.host, views: Number(row.views || 0) })),
  };
}

// The game hosts, most visited first over the last 30 Perth days (views, as
// the admin panel ranks them, then unique devices). The hub's build orders its
// cards by this. Only the order is public, never the counts. Games that are not
// behind this Worker have no visits here and are absent.
async function popularGames(env) {
  // Public and unauthenticated, so it is served from the edge cache: a Worker's
  // own Cache-Control does not cache it, and every miss reads 30 days of visits.
  const cache = caches.default;
  const key = new Request("https://games.andrenijman.com/_guard/popular");
  const hit = await cache.match(key);
  if (hit) return hit;
  const since = perthDay(new Date(Date.now() - 29 * 86400000));
  const rows = await env.DB.prepare(`
    SELECT v.host, v.views, COALESCE(d.devices, 0) AS devices
    FROM (SELECT host, SUM(views) AS views FROM visit_days WHERE day >= ?1 GROUP BY host) v
    LEFT JOIN (SELECT host, COUNT(DISTINCT device_id) AS devices FROM visit_device_days WHERE day >= ?1 GROUP BY host) d
      ON d.host = v.host
    ORDER BY v.views DESC, devices DESC
  `).bind(since).all();
  const hosts = (rows?.results || [])
    .map((row) => row.host)
    .filter((host) => HOSTS.has(host) && host !== "games.andrenijman.com");
  const response = Response.json({ window: "30 days", by: "views", hosts }, {
    headers: { "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" },
  });
  await cache.put(key, response.clone());
  return response;
}

async function deviceProfile(request, env, identity) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const text = await request.text();
  if (text.length > 2048) return Response.json({ error: "profile too large" }, { status: 413 });
  let body;
  try { body = JSON.parse(text || "{}"); } catch { return Response.json({ error: "invalid profile" }, { status: 400 }); }
  const screen = /^\d{2,5}x\d{2,5}@\d(?:\.\d{1,3})?$/.test(String(body.screen || "")) ? String(body.screen) : "";
  // NULLIF keeps a previously reported value when this report omits the field;
  // the integer columns are always sent together, and 0 is meaningful for touch.
  await env.DB.prepare(`
    UPDATE devices SET
      gpu = COALESCE(NULLIF(?, ''), gpu),
      screen = COALESCE(NULLIF(?, ''), screen),
      cpu_cores = ?, device_memory = ?, touch_points = ?,
      timezone = COALESCE(NULLIF(?, ''), timezone),
      languages = COALESCE(NULLIF(?, ''), languages),
      profile_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).bind(cleanText(body.gpu, 80), screen, boundedInt(body.cores, 0, 512),
    boundedInt(body.memory, 0, 1024), boundedInt(body.touch, 0, 32),
    cleanText(body.timezone, 48), cleanText(body.languages, 64), identity.deviceId).run();
  return withCookies(Response.json({ saved: true }), identity.cookies);
}

// The hub's feedback form (src/pages/index.astro). Anyone can send; a browser
// gets FEEDBACK_PER_HOUR a rolling hour so one visitor cannot flood the list,
// and the whole site FEEDBACK_SITE_PER_HOUR, since a client that drops the
// device cookie gets a new device on every request.
const FEEDBACK_KINDS = new Set(["idea", "feedback", "change", "bug"]);
const FEEDBACK_PER_HOUR = 5;
const FEEDBACK_SITE_PER_HOUR = 100;

async function feedbackSubmit(request, env, url, identity) {
  const headers = { "Cache-Control": "no-store" };
  if (url.hostname !== HUB_HOST) return new Response("Not found", { status: 404 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const origin = request.headers.get("Origin");
  if (origin && URL.parse(origin)?.hostname !== HUB_HOST) return Response.json({ error: "Wrong origin." }, { status: 403, headers });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "That didn't arrive in one piece. Try again." }, { status: 400, headers }); }
  // A field people never see: only bots fill it in. Pretend it worked.
  if (cleanText(body.website, 200)) return withCookies(Response.json({ ok: true }, { headers }), identity.cookies);
  const kind = FEEDBACK_KINDS.has(body.kind) ? body.kind : "feedback";
  const game = cleanText(body.game, 60);
  const message = String(body.message ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, 2000);
  const contact = cleanText(body.contact, 120);
  if (message.length < 3) return Response.json({ error: "Write a little more first." }, { status: 400, headers });
  const recent = await env.DB.prepare(`
    SELECT SUM(device_id = ?) AS mine, COUNT(*) AS everyone
    FROM feedback WHERE created_at > datetime('now', '-1 hour')
  `).bind(identity.deviceId).first();
  if (Number(recent?.mine) >= FEEDBACK_PER_HOUR || Number(recent?.everyone) >= FEEDBACK_SITE_PER_HOUR) {
    return Response.json({ error: "That's a lot of messages in one hour. Try again a bit later." }, { status: 429, headers });
  }
  await env.DB.prepare(
    "INSERT INTO feedback (kind, game, message, contact, account_id, device_id) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(kind, game, message, contact, identity.account ? identity.account.id : null, identity.deviceId).run();
  return withCookies(Response.json({ ok: true }, { headers }), identity.cookies);
}

// For the server that turns feedback into tasks: GET gives the open messages,
// oldest first, and POST { done: [ids] } marks some as done. Who sent a message
// (account, device, contact) stays here. Without the secret it doesn't exist.
const FEEDBACK_SYNC_ROWS = 200;

async function feedbackSync(request, env, url) {
  const headers = { "Cache-Control": "no-store" };
  const secret = String(env.FEEDBACK_SYNC_TOKEN || "");
  if (url.hostname !== HUB_HOST || secret.length < 32) return new Response("Not found", { status: 404, headers });
  if (!timingSafeEqual(request.headers.get("Authorization") || "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401, headers });
  if (request.method === "GET") {
    const rows = (await env.DB.prepare(`
      SELECT id, kind, game, message, created_at FROM feedback
      WHERE done_at IS NULL ORDER BY id LIMIT ${FEEDBACK_SYNC_ROWS + 1}
    `).all()).results || [];
    return Response.json({ open: rows.slice(0, FEEDBACK_SYNC_ROWS), more: rows.length > FEEDBACK_SYNC_ROWS }, { headers });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers });
  const body = await request.json().catch(() => null);
  const ids = body?.done;
  if (!Array.isArray(ids) || ids.length > 100 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return Response.json({ error: "done is a list of up to 100 ids" }, { status: 400, headers });
  }
  if (ids.length) {
    await env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE feedback SET done_at = CURRENT_TIMESTAMP WHERE id = ? AND done_at IS NULL").bind(id)));
  }
  return Response.json({ ok: true }, { headers });
}

const FEEDBACK_LABELS = { idea: "Game idea", feedback: "Feedback", change: "Change request", bug: "Bug" };

async function feedbackAdminPage(request, env, url, email) {
  if (request.method === "POST") {
    const form = await request.formData();
    const id = boundedInt(form.get("id"), 0, Number.MAX_SAFE_INTEGER);
    const action = String(form.get("action") || "");
    if (action === "done") await env.DB.prepare("UPDATE feedback SET done_at = CURRENT_TIMESTAMP WHERE id = ?").bind(id).run();
    else if (action === "undo") await env.DB.prepare("UPDATE feedback SET done_at = NULL WHERE id = ?").bind(id).run();
    else if (action === "delete") await env.DB.prepare("DELETE FROM feedback WHERE id = ?").bind(id).run();
    const back = new URL("https://games.andrenijman.com/_guard/admin/feedback");
    if (url.searchParams.get("show") === "all") back.searchParams.set("show", "all");
    return Response.redirect(back.toString(), 303);
  }
  const all = url.searchParams.get("show") === "all";
  const rows = (await env.DB.prepare(`
    SELECT f.id, f.kind, f.game, f.message, f.contact, f.device_id, f.created_at, f.done_at, a.username
    FROM feedback f LEFT JOIN accounts a ON a.id = f.account_id
    ${all ? "" : "WHERE f.done_at IS NULL"}
    ORDER BY f.created_at DESC LIMIT 300
  `).all()).results || [];
  const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback WHERE done_at IS NULL").first();
  const qs = all ? "?show=all" : "";
  const item = (r) => `<li${r.done_at ? ` class="done"` : ""}>
    <p class="said">${escapeHtml(r.message)}</p>
    <p class="aside">${escapeHtml(FEEDBACK_LABELS[r.kind] || r.kind)}${r.game ? `, ${escapeHtml(r.game)}` : ""}. From ${r.username ? escapeHtml(r.username) : "a guest"}${r.contact ? ` (${escapeHtml(r.contact)})` : ""}, ${escapeHtml(formatAdminTime(r.created_at))}. <a href="/_guard/admin?q=${encodeURIComponent(r.device_id || "")}">Their device</a></p>
    <form method="post" action="/_guard/admin/feedback${qs}" class="row"><input type="hidden" name="id" value="${Number(r.id)}">
      ${r.done_at ? `<button name="action" value="undo">Reopen</button>` : `<button name="action" value="done">Done</button>`}
      <button class="danger" name="action" value="delete">Delete</button></form></li>`;
  const count = Number(open?.n) || 0;
  return shell("Feedback", adminFrame("feedback", email, `
    <h1>${count ? `${count} ${count === 1 ? "message" : "messages"} to deal with` : "No feedback waiting"}</h1>
    <p class="lead">Sent from the form on the games page.</p>
    <nav class="tabs" aria-label="Feedback filters"><a href="/_guard/admin/feedback"${all ? "" : ` aria-current="page"`}>Open</a><a href="/_guard/admin/feedback?show=all"${all ? ` aria-current="page"` : ""}>All</a></nav>
    ${rows.length ? `<ul class="messages">${rows.map(item).join("")}</ul>` : `<p class="empty">Nothing ${all ? "here yet" : "open"}.</p>`}`));
}
function cleanText(value, max) {
  return String(value ?? "").replace(/[\s\u0000-\u001f]+/g, " ").trim().slice(0, max);
}

function boundedInt(value, min, max) {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

async function login(request, env, url, identity) {
  const returnTo = safeReturn(url.searchParams.get("return"));
  if (request.method === "GET") {
    return withCookies(authPage("Sign in", returnTo), identity.cookies);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData();
  const username = String(form.get("username") || "").trim();
  const password = String(form.get("password") || "");
  const account = await env.DB.prepare(
    "SELECT id, username, password_hash, password_salt, banned_at, ban_reason FROM accounts WHERE username = ?"
  ).bind(username).first();
  if (!account || !(await verifyPassword(password, account.password_salt, account.password_hash))) {
    return withCookies(authPage("Sign in", returnTo, "Incorrect username or password.", 401), identity.cookies);
  }
  if (account.banned_at && !isProtectedAccount(account.username)) {
    return blockedResponse(account.ban_reason || "This account has been blocked.");
  }

  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), account.id, expires).run();
  const response = Response.redirect(returnTo || "https://games.andrenijman.com/", 303);
  return withCookies(response, [...identity.cookies, sessionCookie(token, SESSION_DAYS * 86400)]);
}

async function register(request, env, url, identity) {
  const returnTo = safeReturn(url.searchParams.get("return"));
  if (request.method === "GET") {
    return withCookies(authPage("Create account", returnTo, "", 200, true), identity.cookies);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData();
  const username = String(form.get("username") || "").trim();
  const password = String(form.get("password") || "");
  if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
    return withCookies(authPage("Create account", returnTo, "Use 3-32 letters, numbers, underscores, or hyphens.", 400, true), identity.cookies);
  }
  if (password.length < 12 || password.length > 128) {
    return withCookies(authPage("Create account", returnTo, "Password must be 12-128 characters.", 400, true), identity.cookies);
  }
  const salt = randomToken(16);
  const hash = await hashPassword(password, salt);
  let result;
  try {
    result = await env.DB.prepare(
      "INSERT INTO accounts (username, password_hash, password_salt) VALUES (?, ?, ?)"
    ).bind(username, hash, salt).run();
  } catch {
    return withCookies(authPage("Create account", returnTo, "That username is already in use.", 409, true), identity.cookies);
  }

  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), result.meta.last_row_id, expires).run();
  return withCookies(Response.redirect(returnTo || "https://games.andrenijman.com/", 303), [
    ...identity.cookies, sessionCookie(token, SESSION_DAYS * 86400),
  ]);
}

async function logout(request, env) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = parseCookies(request.headers.get("Cookie") || "")[SESSION_COOKIE];
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
  let returnTo = "https://games.andrenijman.com/";
  try {
    const form = await request.formData();
    returnTo = safeReturn(form.get("return"));
  } catch {}
  return withCookies(Response.redirect(returnTo, 303), [sessionCookie("", 0)]);
}

async function handleAdmin(request, env, url) {
  // Access protects this path on the hub only. On any other host nothing has
  // checked the header below, so anyone could write an admin's email in it.
  if (url.hostname !== HUB_HOST) return new Response("Not found", { status: 404 });
  const adminEmail = request.headers.get("CF-Access-Authenticated-User-Email") || "";
  if (!isAdminEmail(adminEmail, env)) {
    return htmlPage("Forbidden", "This dashboard requires a configured Cloudflare Access administrator.", 403);
  }
  // Every game is a sibling subdomain, so SameSite cookies don't stop a game's
  // page from posting here as the admin. Only the hub's own pages may.
  if (request.method !== "GET" && request.method !== "HEAD" && request.headers.get("Origin") !== HUB_ORIGIN) {
    return new Response("Wrong origin", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  // Opening the admin pages makes this browser a dev's in every game, under
  // the name it already has or one taken from the email.
  const held = await readDevCookie(request, env);
  if (url.pathname === "/_guard/admin/dev" && request.method === "POST") {
    const form = await request.formData();
    const name = cleanDevName(form.get("dev_name")) || defaultDevName(adminEmail);
    return withCookies(Response.redirect(new URL(safeAdminReturn(form.get("return")), HUB_ORIGIN), 303),
      [await devCookie(adminEmail, name, env.COOKIE_SECRET)]);
  }
  const dev = held && held.email === adminEmail.trim().toLowerCase() ? held : { email: adminEmail, name: defaultDevName(adminEmail) };
  const response = await adminRoutes(request, env, url, adminEmail, dev);
  return held === dev ? response : withCookies(response, [await devCookie(adminEmail, dev.name, env.COOKIE_SECRET)]);
}

async function adminRoutes(request, env, url, adminEmail, dev) {
  if (url.pathname === "/_guard/admin/lag") return lagAdminPage(env, url, adminEmail);
  if (url.pathname === "/_guard/admin/live") return liveAdminPage(env, adminEmail, dev);
  if (url.pathname === "/_guard/admin/feedback") return feedbackAdminPage(request, env, url, adminEmail);

  if (request.method === "POST") {
    const form = await request.formData();
    const action = String(form.get("action") || "");
    const id = String(form.get("id") || "");
    const accountId = String(form.get("account_id") || "");
    const reason = String(form.get("reason") || "").trim().slice(0, 200);
    const protectedTarget = action === "ban-device" ? await isProtectedDevice(env.DB, id)
      : action === "ban-account" || action === "rename-account" ? await isProtectedAccountId(env.DB, accountId)
        : false;
    if (protectedTarget) return new Response("That account is protected: it can't be banned or renamed.", { status: 403 });
    if (action === "ban-device") {
      await env.DB.prepare("UPDATE devices SET banned_at = CURRENT_TIMESTAMP, ban_reason = ? WHERE id = ?")
        .bind(reason, id).run();
    } else if (action === "unban-device") {
      await env.DB.prepare("UPDATE devices SET banned_at = NULL, ban_reason = NULL WHERE id = ?").bind(id).run();
    } else if (action === "label-device") {
      const label = cleanText(form.get("device_label"), 80);
      if (label.length < 2) return new Response("Device label must be at least 2 characters", { status: 400 });
      await env.DB.prepare("UPDATE devices SET label = ?, label_source = 'admin' WHERE id = ?")
        .bind(label, id).run();
    } else if (action === "rename-account") {
      const username = String(form.get("account_name") || "").trim();
      if (!/^[A-Za-z0-9_-]{3,32}$/.test(username)) {
        return new Response("Account name must use 3-32 letters, numbers, underscores, or hyphens", { status: 400 });
      }
      try {
        await env.DB.prepare("UPDATE accounts SET username = ? WHERE id = ?").bind(username, accountId).run();
      } catch {
        return new Response("That account name is already in use", { status: 409 });
      }
    } else if (action === "reset-account-password") {
      const password = String(form.get("new_password") || "");
      const confirmation = String(form.get("confirm_password") || "");
      if (password.length < 12 || password.length > 128) {
        return new Response("Password must be 12-128 characters", { status: 400 });
      }
      if (password !== confirmation) return new Response("Passwords do not match", { status: 400 });
      const salt = randomToken(16);
      const hash = await hashPassword(password, salt);
      await env.DB.batch([
        env.DB.prepare("UPDATE accounts SET password_hash = ?, password_salt = ? WHERE id = ?")
          .bind(hash, salt, accountId),
        env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId),
      ]);
    } else if (action === "ban-account") {
      await env.DB.prepare("UPDATE accounts SET banned_at = CURRENT_TIMESTAMP, ban_reason = ? WHERE id = ?")
        .bind(reason, accountId).run();
      await env.DB.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId).run();
    } else if (action === "unban-account") {
      await env.DB.prepare("UPDATE accounts SET banned_at = NULL, ban_reason = NULL WHERE id = ?").bind(accountId).run();
    } else {
      return new Response("Unknown action", { status: 400 });
    }
    const redirect = new URL("https://games.andrenijman.com/_guard/admin");
    redirect.search = url.search;
    return Response.redirect(redirect, 303);
  }

  // Grouping, search and paging all happen in memory, so the row window is
  // bounded to protect the isolate. The headline counts come from SQL instead,
  // so they stay truthful even when the window is not big enough to hold
  // every device.
  const [devices, totals, visits, net, netLogs, live] = await Promise.all([
    env.DB.prepare(`
      SELECT devices.*, accounts.username, accounts.banned_at AS account_banned_at
      FROM devices LEFT JOIN accounts ON accounts.id = devices.account_id
      ORDER BY devices.last_seen_at DESC LIMIT ${ADMIN_ROW_WINDOW}
    `).all(),
    env.DB.prepare(`
      SELECT COUNT(*) AS devices,
             SUM(CASE WHEN label_source != 'auto' THEN 1 ELSE 0 END) AS custom_labelled
      FROM devices
    `).first(),
    visitStats(env),
    netSummary(env.DB, 7).catch(() => null),
    netSince(env.DB, 7).catch(() => null),
    liveNow(env).catch(() => null),
  ]);
  const rows = devices.results || [];
  return adminPage(groupDevices(rows), adminEmail, url, {
    dev,
    totalDevices: Number(totals?.devices || 0),
    totalLabelled: Number(totals?.custom_labelled || 0),
    loaded: rows.length,
    truncated: rows.length >= ADMIN_ROW_WINDOW,
    visits,
    net,
    netPlayers: netLogs && netPlayers(netLogs),
    live,
  });
}

// One row per browser profile is unreadable once a person owns four of them.
// Devices that have signed into the same account are the same person, so group
// on that and leave everything else in a single unclaimed bucket.
function groupDevices(devices) {
  const people = new Map();
  const unclaimed = { key: "unclaimed", accountId: null, username: null, accountBanned: null, devices: [] };
  for (const device of devices) {
    if (!device.account_id) {
      unclaimed.devices.push(device);
      continue;
    }
    const key = String(device.account_id);
    if (!people.has(key)) {
      people.set(key, {
        key,
        accountId: device.account_id,
        username: device.username,
        accountBanned: device.account_banned_at,
        devices: [],
      });
    }
    people.get(key).devices.push(device);
  }
  const groups = [...people.values()];
  for (const group of groups) {
    group.lastSeen = group.devices[0]?.last_seen_at || "";
    group.blocked = Boolean(group.accountBanned) || group.devices.some((device) => device.banned_at);
  }
  groups.sort((a, b) => (Number(b.blocked) - Number(a.blocked)) || String(b.lastSeen).localeCompare(String(a.lastSeen)));
  if (unclaimed.devices.length) {
    unclaimed.lastSeen = unclaimed.devices[0]?.last_seen_at || "";
    unclaimed.blocked = unclaimed.devices.some((device) => device.banned_at);
    groups.push(unclaimed);
  }
  return groups;
}

function isAdminEmail(email, env) {
  const candidate = String(email || "").trim().toLowerCase();
  if (!candidate) return false;
  const allowed = `${env.ADMIN_EMAILS || ""} ${env.ADMIN_EMAIL || ""} ${env.TRUSTED_ADMIN_EMAILS || ""}`
    .split(/[,\s]+/)
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(candidate);
}

function deviceMetadata(request) {
  const userAgent = (request.headers.get("User-Agent") || "").slice(0, 500);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const bitness = hintValue(request.headers.get("Sec-CH-UA-Bitness"));
  const arch = [hintValue(request.headers.get("Sec-CH-UA-Arch")), bitness ? `${bitness}-bit` : ""]
    .filter(Boolean).join(" ");
  return {
    userAgent,
    browser: detectBrowser(userAgent),
    browserVersion: (brandVersion(request.headers.get("Sec-CH-UA-Full-Version-List")) || uaVersion(userAgent)).slice(0, 40),
    // Kept UA-derived on purpose: hints are absent on the first navigation and
    // on Firefox/Safari entirely, so mixing sources makes the column flip.
    os: detectOs(userAgent),
    osVersion: hintValue(request.headers.get("Sec-CH-UA-Platform-Version")).slice(0, 20),
    model: hintValue(request.headers.get("Sec-CH-UA-Model")).slice(0, 60),
    arch: arch.slice(0, 30),
    ipPrefix: maskIp(ip),
    country: (request.cf?.country || "").slice(0, 2),
    city: String(request.cf?.city || "").slice(0, 60),
    region: String(request.cf?.region || "").slice(0, 60),
    asnOrg: String(request.cf?.asOrganization || "").slice(0, 80),
    referrer: externalReferrer(request),
  };
}

// Only a cross-site referrer answers "how did this device get here". Every game
// is a *.andrenijman.com host, so once somebody is inside the site almost every
// navigation carries an internal referrer that would bury the real one.
// Sub-resource requests are skipped for the same reason: their referrer is the
// game page itself, not the arrival. Referrer-Policy is
// strict-origin-when-cross-origin, so a cross-site value arrives as a bare
// origin with no path — search referrers land as "https://www.baidu.com/".
function externalReferrer(request) {
  if (!isTopLevelNavigation(request)) return "";
  const raw = request.headers.get("Referer") || "";
  if (!raw) return "";
  let host;
  try { host = new URL(raw).hostname; } catch { return ""; }
  if (host === "andrenijman.com" || host.endsWith(COOKIE_DOMAIN)) return "";
  return raw.slice(0, 200);
}

// Client hints arrive as RFC 8941 structured headers: quoted strings for single
// values, an empty string on platforms that have no answer (desktop Chromium
// reports no model). Firefox and Safari send nothing at all.
function hintValue(value) {
  if (!value) return "";
  return value.trim().replace(/^"(.*)"$/s, "$1").replace(/\\"/g, '"').trim();
}

function brandVersion(list) {
  if (!list) return "";
  const brands = [...list.matchAll(/"([^"]+)";\s*v="([^"]+)"/g)]
    .map(([, brand, version]) => ({ brand: brand.trim(), version }))
    .filter(({ brand }) => !/not.?a.?brand/i.test(brand));
  const preferred = brands.find(({ brand }) => !/^chromium$/i.test(brand)) || brands[0];
  return preferred ? `${preferred.brand} ${preferred.version}` : "";
}

function uaVersion(ua) {
  const firefox = ua.match(/Firefox\/([\d.]+)/);
  if (firefox) return `Firefox ${firefox[1]}`;
  const safari = ua.match(/Version\/([\d.]+)[^)]*Safari\//);
  if (safari) return `Safari ${safari[1]}`;
  const edge = ua.match(/Edg\/([\d.]+)/);
  if (edge) return `Edge ${edge[1]}`;
  const chrome = ua.match(/(?:CriOS|Chrome)\/([\d.]+)/);
  if (chrome) return `Chrome ${chrome[1]}`;
  return "";
}

function defaultDeviceLabel(metadata, deviceId) {
  const hardware = metadata.model || `${metadata.os} ${metadata.browser}`;
  const place = [metadata.city, metadata.country].filter(Boolean).join(" ") || "Unknown";
  return `${hardware} · ${place} · ${deviceId.slice(0, 4)}`;
}

function detectBrowser(ua) {
  if (/Edg\//.test(ua)) return "Edge";
  if (/Firefox\//.test(ua)) return "Firefox";
  if (/CriOS|Chrome\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "Other";
}

function detectOs(ua) {
  if (/Windows/.test(ua)) return "Windows";
  if (/Android/.test(ua)) return "Android";
  if (/iPhone|iPad/.test(ua)) return "iOS/iPadOS";
  if (/Mac OS X/.test(ua)) return "macOS";
  if (/Linux/.test(ua)) return "Linux";
  return "Other";
}

function maskIp(ip) {
  if (ip.includes(".")) return ip.split(".").slice(0, 3).join(".") + ".0/24";
  if (ip.includes(":")) return ip.split(":").slice(0, 4).join(":") + "::/64";
  return "";
}

function parseCookies(header) {
  return Object.fromEntries(header.split(";").map((part) => part.trim().split(/=(.*)/s)).filter(([key]) => key));
}

function cookieValues(header, name) {
  return header.split(";").map((part) => part.trim().split(/=(.*)/s))
    .filter(([key]) => key === name).map(([, value]) => value);
}

async function deviceCookie(id, secret) {
  if (!secret) throw new Error("COOKIE_SECRET is not configured");
  const signature = await hmac(id, secret);
  return cookie(DEVICE_COOKIE, `${id}.${signature}`, 31536000);
}

async function verifyDeviceCookie(value, secret) {
  if (!value || !secret) return null;
  const split = value.lastIndexOf(".");
  if (split < 1) return null;
  const id = value.slice(0, split);
  const signature = value.slice(split + 1);
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  return timingSafeEqual(signature, await hmac(id, secret)) ? id : null;
}

// "sam.lee@example.com" plays as "SAM" until renamed on the live page.
function defaultDevName(email) {
  return cleanDevName((/[a-z]+/i.exec(String(email).split("@")[0]) || ["DEV"])[0]);
}

async function devCookie(email, name, secret) {
  if (!secret) throw new Error("COOKIE_SECRET is not configured");
  const body = btoa(encodeURIComponent(JSON.stringify({ e: String(email).trim().toLowerCase(), n: cleanDevName(name) })))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return cookie(DEV_COOKIE, `${body}.${await hmac(`dev:${body}`, secret)}`, 31536000);
}

/** The dev this browser was marked as, { email, name }, or null. */
async function readDevCookie(request, env) {
  if (!env.COOKIE_SECRET) return null;
  for (const value of cookieValues(request.headers.get("Cookie") || "", DEV_COOKIE).reverse()) {
    const split = value.lastIndexOf(".");
    if (split < 1) continue;
    const body = value.slice(0, split);
    if (!timingSafeEqual(value.slice(split + 1), await hmac(`dev:${body}`, env.COOKIE_SECRET))) continue;
    try {
      const claims = JSON.parse(decodeURIComponent(atob(body.replace(/-/g, "+").replace(/_/g, "/"))));
      const name = cleanDevName(claims.n);
      if (claims.e && name) return { email: String(claims.e), name };
    } catch {}
  }
  return null;
}

function safeAdminReturn(value) {
  const path = String(value || "");
  return /^\/_guard\/admin[\w/?=&%.-]*$/.test(path) ? path : "/_guard/admin/live";
}

// A game asks whether its player is a dev before it creates or joins a room
// (shared/net/netdev.js devPass). Only a browser marked by the admin pages,
// whose email is still an admin's, gets a pass, signed for this game alone.
async function devPassFor(request, env, url) {
  const headers = { "Cache-Control": "no-store" };
  if (request.method !== "GET") return new Response(null, { status: 405, headers });
  const dev = HOSTS.has(url.hostname) && url.hostname !== HUB_HOST ? await readDevCookie(request, env) : null;
  if (!dev || !isAdminEmail(dev.email, env)) return Response.json({ dev: false }, { headers });
  if (!env.DEV_SIGNING_KEY) {
    console.error("DEV_SIGNING_KEY is not configured");
    return Response.json({ dev: false }, { headers });
  }
  const { pass, exp } = await signDevPass(env.DEV_SIGNING_KEY, { name: dev.name, host: url.hostname });
  return Response.json({ dev: true, name: dev.name, pass, exp }, { headers });
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function sessionCookie(value, maxAge) {
  return cookie(SESSION_COOKIE, value, maxAge);
}

function withCookies(response, cookies = []) {
  if (!cookies.length) return response;
  const mutable = new Response(response.body, response);
  for (const value of cookies) mutable.headers.append("Set-Cookie", value);
  return mutable;
}

function randomToken(bytes = 32) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return bytesToBase64(data);
}

async function sha256(value) {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: PBKDF2_ITERATIONS,
  }, key, 256);
  return bytesToBase64(new Uint8Array(bits));
}

async function verifyPassword(password, salt, expected) {
  return timingSafeEqual(await hashPassword(password, salt), expected);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function bytesToHex(bytes) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function safeReturn(value) {
  try {
    const url = new URL(value || "https://games.andrenijman.com/");
    return HOSTS.has(url.hostname) && url.protocol === "https:" ? url.toString() : "https://games.andrenijman.com/";
  } catch {
    return "https://games.andrenijman.com/";
  }
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  })[character]);
}

function blockedResponse(reason, cookies = []) {
  const response = htmlPage("Access blocked", `${escapeHtml(reason)} Contact the site owner if this is a mistake.`, 403);
  response.headers.set("Clear-Site-Data", '"cache"');
  return withCookies(response, cookies);
}

function accountLoginUrl(url) {
  const loginUrl = new URL("https://games.andrenijman.com/_guard/login");
  loginUrl.searchParams.set("return", `https://${url.hostname}/`);
  return loginUrl;
}

function accountRequired(request, url, cookies = []) {
  const loginUrl = accountLoginUrl(url);
  if (isNavigationRequest(request)) return withCookies(Response.redirect(loginUrl, 302), cookies);
  return withCookies(Response.json({
    error: "account required",
    accountRequired: true,
    loginUrl: loginUrl.toString(),
  }, { status: 401, headers: { "Cache-Control": "no-store" } }), cookies);
}

function authPage(title, returnTo, error = "", status = 200, registering = false) {
  const action = registering ? "register" : "login";
  const alternate = registering ? "login" : "register";
  const alternateLabel = registering ? "Sign in to an account you have" : "Make an account";
  let minecraftRequired = false;
  try {
    minecraftRequired = new URL(returnTo).hostname === MC_HOST;
  } catch {}
  return shell(title, `
    <main class="auth">
      <h1>${title}</h1>
      <p>${minecraftRequired
        ? "ONE WORLD needs an account, because your username is your name in the world. Use 3-16 letters, numbers or underscores."
        : "An account keeps your progress in step between devices, in the games that support it. You can play without one."}</p>
      ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ""}
      <form method="post" action="/_guard/${action}?return=${encodeURIComponent(returnTo)}">
        <label>Username<input name="username" autocomplete="username" required minlength="3" maxlength="32"></label>
        <label>Password<input name="password" type="password" autocomplete="${registering ? "new-password" : "current-password"}" required minlength="12" maxlength="128"></label>
        <button type="submit">${title}</button>
      </form>
      <p><a href="/_guard/${alternate}?return=${encodeURIComponent(returnTo)}">${alternateLabel}</a></p>
      <p>${minecraftRequired
        ? `<a href="${HUB_ORIGIN}/">Play something else</a>`
        : `<a href="${escapeHtml(returnTo)}">Play without an account</a>`}</p>
      <p><a href="/_guard/privacy">What this site records</a></p>
    </main>`, status);
}

function adminPage(groups, email, url, stats = {}) {
  const allowedViews = new Set(["all", "accounts", "unclaimed", "blocked", "crawlers"]);
  const requestedView = String(url.searchParams.get("view") || "all");
  const view = allowedViews.has(requestedView) ? requestedView : "all";
  const query = cleanText(url.searchParams.get("q"), 80);
  const queryLower = query.toLowerCase();
  const pageSize = 30;
  const requestedPage = boundedInt(url.searchParams.get("page"), 1, 1000);

  const accountGroups = groups.filter((group) => group.accountId);
  const unclaimed = groups.find((group) => !group.accountId);
  const loadedCount = groups.reduce((total, group) => total + group.devices.length, 0);
  const loadedLabelled = groups.reduce((total, group) =>
    total + group.devices.filter((device) => device.label_source !== "auto").length, 0);
  const deviceCount = stats.totalDevices ?? loadedCount;
  const labelledCount = stats.totalLabelled ?? loadedLabelled;
  const blockedCount = groups.filter((group) => group.blocked).length;
  // Counted over the loaded window, like the unclaimed tab, not over the whole
  // table. Automated traffic is the bulk of what fills this console, so it gets
  // a tab rather than making the operator search for it.
  const isCrawler = (device) => classifyAgent(device.user_agent).bot;
  const crawlerCount = groups.reduce((total, group) => total + group.devices.filter(isCrawler).length, 0);

  let visible = groups.filter((group) => {
    if (view === "accounts") return Boolean(group.accountId);
    if (view === "unclaimed") return !group.accountId;
    if (view === "blocked") return group.blocked;
    if (view === "crawlers") return group.devices.some(isCrawler);
    return true;
  }).map((group) => {
    if (view === "blocked" && !group.accountId) {
      const blockedDevices = group.devices.filter((device) => device.banned_at);
      return { ...group, devices: blockedDevices, matchCount: blockedDevices.length };
    }
    if (view === "crawlers") {
      const crawlers = group.devices.filter((device) =>
        isCrawler(device) && (!queryLower || deviceMatches(device, queryLower)));
      return { ...group, devices: crawlers, matchCount: crawlers.length };
    }
    if (!queryLower) return { ...group, matchCount: group.devices.length };
    const groupMatch = [group.username, group.accountId, group.key]
      .some((value) => String(value || "").toLowerCase().includes(queryLower));
    const matchingDevices = group.devices.filter((device) => deviceMatches(device, queryLower));
    return {
      ...group,
      devices: groupMatch ? group.devices : matchingDevices,
      matchCount: groupMatch ? group.devices.length : matchingDevices.length,
    };
  }).filter((group) => group.matchCount > 0);

  const onlyResult = visible.length === 1 && Boolean(queryLower || view !== "all");
  const sections = visible.map((group) => {
    const total = group.devices.length;
    const customLabels = [...new Set(group.devices
      .filter((device) => device.label_source !== "auto" && device.label)
      .map((device) => device.label))];
    const pages = group.accountId ? 1 : Math.max(1, Math.ceil(total / pageSize));
    const page = group.accountId ? 1 : Math.min(requestedPage, pages);
    const start = (page - 1) * pageSize;
    const devices = group.accountId ? group.devices : group.devices.slice(start, start + pageSize);
    return personSection({ ...group, devices }, {
      total,
      page,
      pages,
      pageSize,
      open: onlyResult || (!group.accountId && (view === "unclaimed" || view === "crawlers")),
      customLabels,
      query,
      view,
    });
  }).join("");

  const tabs = [
    ["all", "All", groups.length],
    ["accounts", "Accounts", accountGroups.length],
    ["unclaimed", "Unclaimed", unclaimed?.devices.length || 0],
    ["blocked", "Blocked", blockedCount],
    ["crawlers", "Crawlers", crawlerCount],
  ].map(([value, label, count]) => `<a href="${escapeHtml(adminHref(value, query))}"${view === value ? ` aria-current="page"` : ""}>${label}<span>${count}</span></a>`).join("");

  const people = (heading) => `${heading}
    <form class="find" method="get" action="/_guard/admin">
      <input type="hidden" name="view" value="${escapeHtml(view)}">
      <label class="sr-only" for="admin-q">Search accounts and devices</label>
      <input id="admin-q" type="search" name="q" value="${escapeHtml(query)}" maxlength="80" placeholder="Name, label, model, network or ID">
      <button type="submit">Search</button>
      ${query ? `<a href="${escapeHtml(adminHref(view))}">Clear</a>` : ""}
    </form>
    <nav class="tabs" aria-label="Device filters">${tabs}</nav>
    ${stats.truncated ? `<p class="empty">Showing the ${loadedCount} most recently seen of ${deviceCount} devices. Search to reach older records.</p>` : ""}
    <details class="help"><summary>How people are told apart</summary><p>Go by account names and the labels you've set. Hardware and network details are only hints. Visitors are never asked to name a device. A device ban covers one signed browser profile, not a household or a network.</p></details>
    ${query ? `<p class="empty">${visible.length} matching ${visible.length === 1 ? "group" : "groups"} for “${escapeHtml(query)}”</p>` : ""}
    <div class="people">${sections || `<p class="empty">No accounts or devices match this view.</p>`}</div>`;
  const totals = `${accountGroups.length} accounts and ${deviceCount} devices so far, ${labelledCount} of them labelled by hand.`;
  const panels = `${visitPanel(stats.visits)}${lagPanel(stats.net, stats.netPlayers)}`;
  // A search, a tab or a page of results is what was asked for, so it goes
  // first; otherwise the page opens on who is playing.
  const looking = Boolean(query) || view !== "all" || requestedPage > 1;
  return shell(looking ? "Accounts and devices" : "Players", adminFrame("players", email, looking
    ? `${people(`<h1 class="find-head">Accounts and devices</h1><p class="lead">${totals}</p>`)}
    ${livePanel(stats.live, stats.dev, true)}${panels}`
    : `<h1>${liveHeadline(stats.live)}</h1>
    <p class="lead">${stats.live ? `${liveRest(stats.live)} ` : ""}${totals}</p>
    ${livePanel(stats.live, stats.dev)}${panels}
    <section class="block" aria-label="Accounts and devices">${people("<h2>Accounts and devices</h2>")}</section>`));
}

// The line across the top of every admin page, and who is signed in at the end.
function adminFrame(here, email, body) {
  const links = [["players", "Players", ""], ["live", "Live", "/live"], ["lag", "Lag", "/lag"], ["feedback", "Feedback", "/feedback"]];
  return `<header class="top"><a href="${HUB_ORIGIN}/">Games</a><nav aria-label="Admin">${links.map(([id, label, path]) =>
    `<a href="/_guard/admin${path}"${id === here ? ` aria-current="page"` : ""}>${label}</a>`).join("")}</nav></header>
  <main class="admin">${body}</main>
  <footer class="foot">Signed in as ${escapeHtml(email)}</footer>`;
}

// A game page's report that its tab is open (see CLIENT_JS's startLive). It
// runs before identify(), which writes the device row on every call: the
// signed device cookie alone says who it is, and the report is kept in
// memory only, by the Live object (worker/live.js).
async function liveBeat(request, env, url) {
  const headers = { "Cache-Control": "no-store" };
  if (request.method !== "POST") return new Response(null, { status: 405, headers });
  if (!HOSTS.has(url.hostname) || url.hostname === HUB_HOST) return new Response(null, { status: 204, headers });
  let device = null;
  for (const value of cookieValues(request.headers.get("Cookie") || "", DEVICE_COOKIE).reverse()) {
    device = await verifyDeviceCookie(value, env.COOKIE_SECRET);
    if (device) break;
  }
  const beat = cleanBeat(await request.json().catch(() => null));
  if (!device || !beat) return new Response(null, { status: 204, headers });
  await env.LIVE.getByName("live").beat({
    ...beat, device, host: url.hostname,
    country: String(request.cf?.country || "").slice(0, 2),
    city: String(request.cf?.city || "").slice(0, 60),
    colo: String(request.cf?.colo || "").slice(0, 4),
  });
  return new Response(null, { status: 204, headers });
}

// The open game tabs right now, grouped by device, with each device's label
// and account from D1.
async function liveNow(env) {
  const devices = liveDevices(await env.LIVE.getByName("live").list());
  const ids = devices.map((d) => d.device).slice(0, 90);
  if (ids.length) {
    const rows = await env.DB.prepare(`
      SELECT devices.id, devices.label, devices.model, devices.os, devices.browser, accounts.username
      FROM devices LEFT JOIN accounts ON accounts.id = devices.account_id
      WHERE devices.id IN (${ids.map(() => "?").join(",")})
    `).bind(...ids).all();
    const byId = new Map((rows.results || []).map((row) => [row.id, row]));
    for (const d of devices) d.info = byId.get(d.device) || null;
  }
  return devices;
}

function liveFor(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
}

function liveHeadline(devices) {
  if (!devices) return "Players";
  const n = livePeople(devices).playing;
  return n ? `${n} ${n === 1 ? "person is" : "people are"} playing right now` : "Nobody's playing right now";
}

function liveRest(devices) {
  const { playing, idle, background: hidden } = livePeople(devices);
  const parts = [idle && `${idle}${playing ? " more" : ""} ${idle === 1 ? "has" : "have"} a game open but ${idle === 1 ? "isn't" : "aren't"} touching it`,
    hidden && `${hidden} ${hidden === 1 ? "has" : "have"} one in a background tab`].filter(Boolean);
  return parts.length ? `${parts.join(", and ")}.` : "";
}

// One row per device: who, which game(s), what they're doing and for how
// long, and where from.
function liveTable(devices) {
  const status = { playing: "Playing", idle: "Idle", background: "In the background" };
  const rows = devices.map((d) => {
    const info = d.info || {};
    // The name they play under, as the game reports it, comes first.
    const players = [...new Set(d.tabs.map((tab) => tab.player).filter(Boolean))];
    const device = info.username || info.label || "Unknown device";
    const name = players.join(", ") || device;
    const kind = [info.model, info.os, info.browser].filter(Boolean).join(", ");
    const games = d.tabs.map((tab) => {
      const note = tab.status === "playing" ? `for ${liveFor(tab.forS)}`
        : tab.status === "idle" ? `no input for ${liveFor(tab.idleS)}` : `hidden, open ${liveFor(tab.forS)}`;
      const room = tab.room
        ? `<small>Room ${escapeHtml(tab.room)}. <a href="https://${tab.host}/?join=${encodeURIComponent(tab.room)}" target="_blank" rel="noopener">Join as dev</a></small>`
        : "";
      return `<li><span class="${tab.status}">${escapeHtml(GAME_TITLES[tab.host] || tab.host.replace(/\.andrenijman\.com$/, ""))}</span>${tab.path !== "/" ? ` <span class="muted">${escapeHtml(tab.path)}</span>` : ""}${tab.player && players.length > 1 ? ` as ${escapeHtml(tab.player)}` : ""}<small>${status[tab.status]}, ${note}</small>${room}</li>`;
    }).join("");
    const t = d.tabs[0];
    const where = [t.city, t.country].filter(Boolean).join(", ");
    return `<tr>
      <td><a href="/_guard/admin?q=${encodeURIComponent(d.device)}">${escapeHtml(name)}</a>${players.length ? `<small>${escapeHtml(device)}${info.username && info.label ? `, ${escapeHtml(info.label)}` : ""}</small>` : info.username && info.label ? `<small>${escapeHtml(info.label)}</small>` : ""}<small>${escapeHtml(kind)}</small></td>
      <td><ul class="plain">${games}</ul></td>
      <td>${escapeHtml(where || "Unknown")}${t.colo ? `<small>via ${escapeHtml(t.colo)}</small>` : ""}</td>
    </tr>`;
  }).join("");
  return `<table class="wide"><thead><tr><th>Player</th><th>Game</th><th>Where</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// This browser's dev name, which every game shows when it joins a room, and
// a form to change it.
function devLine(dev, back) {
  if (!dev) return "";
  return `<form class="dev" method="post" action="/_guard/admin/dev"><input type="hidden" name="return" value="${escapeHtml(back)}">
    <p>In games you show up as <b>DEV ${escapeHtml(dev.name)}</b> in this browser, and you can join any room, even if it's locked, full or mid-match. Use the link beside a room, or open a game with <code>?join=CODE</code>.</p>
    <div><label>Dev name<input name="dev_name" value="${escapeHtml(dev.name)}" maxlength="16" pattern="[A-Za-z0-9 ]{1,16}" required></label><button type="submit">Save</button></div>
  </form>`;
}

function livePanel(devices, dev, headed = false) {
  if (!devices) return "";
  return `<section${headed ? ` class="block"` : ""} aria-label="Live now">
    ${headed ? `<h2>${liveHeadline(devices)}</h2>` : ""}
    ${devices.length ? liveTable(devices.slice(0, 12)) : ""}
    ${devices.length > 12 ? `<p class="after"><a href="/_guard/admin/live">All ${devices.length}</a></p>` : ""}
    ${devLine(dev, "/_guard/admin")}
  </section>`;
}

async function liveAdminPage(env, email, dev) {
  const devices = await liveNow(env);
  return shell("Live", adminFrame("live", email, `
    <h1>${liveHeadline(devices)}</h1>
    <p class="lead">${liveRest(devices)} Playing means the tab is in view and had a key, click, touch or gamepad input in the last minute. This page refreshes every 5 seconds.</p>
    ${devices.length ? liveTable(devices) : ""}
    ${devLine(dev, "/_guard/admin/live")}`), 200, `<meta http-equiv="refresh" content="5">`);
}

// Online matches per game over the last week and how many looked laggy, from
// the relays' own measurements (worker/netlog.js), every tracked game listed,
// and the players who lagged. Links to the full log.
function lagPanel(net, players) {
  if (!net) return "";
  const counted = new Map(net.map((row) => [row.game, row]));
  const games = [...net, ...[...NET_GAMES].filter((game) => !counted.has(game)).map((game) => ({ game, games: 0, laggy: 0 }))];
  const rows = games.map((row) => `<tr><td><a href="/_guard/admin/lag?game=${encodeURIComponent(row.game)}">${escapeHtml(row.game)}</a></td>
      <td class="num">${row.games || `<span class="muted">0</span>`}</td><td class="num">${row.laggy ? `<span class="bad">${row.laggy}</span>` : `<span class="muted">0</span>`}</td></tr>`).join("");
  const laggers = (players || []).filter((p) => p.laggy).slice(0, 8);
  const who = laggers.length
    ? `<table class="wide"><thead><tr><th>Player</th><th>Laggy matches</th><th>Ping (p95)</th><th>Frame rate</th></tr></thead><tbody>${laggers.map((p) =>
        `<tr><td><a href="${escapeHtml(lagHref(p.game, false, p.name))}">${escapeHtml(p.name)}</a><small>${escapeHtml([p.game, p.country].filter(Boolean).join(", "))}</small></td><td data-l="Laggy"><span class="bad">${p.laggy} of ${p.games}</span></td><td data-l="Ping"><span>${Math.round(p.rttP95)} ms</span></td><td data-l="Frames"><span>${p.fpsMed ? `${p.fpsMed} fps` : "Unknown"}</span></td></tr>`).join("")}</tbody></table>
      <p class="after"><a href="/_guard/admin/lag#players">Every player</a></p>`
    : `<p class="empty">Nobody lagged.</p>`;
  return `<section class="block" aria-label="Multiplayer lag">
    <h2>Lag in the last 7 days</h2>
    <div class="two">
      <div><table class="counts"><thead><tr><th>Game</th><th class="num">Matches</th><th class="num">Laggy</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="after"><a href="/_guard/admin/lag">Every match</a> or <a href="/_guard/admin/lag?laggy=1">the laggy ones</a></p></div>
      <div>${who}</div>
    </div>
  </section>`;
}

// " (BR via GRU)": the player's country and the Cloudflare colo they came in
// through, when the relay reported them.
function lagWhere(seat) {
  const where = [seat.country, seat.edge && `via ${seat.edge}`].filter(Boolean).join(" ");
  return where ? ` <span class="muted">(${escapeHtml(where)})</span>` : "";
}

function lagHref(game, laggy, player = "") {
  const q = new URLSearchParams();
  if (game) q.set("game", game);
  if (laggy) q.set("laggy", "1");
  if (player) q.set("player", player);
  const qs = q.toString();
  return `/_guard/admin/lag${qs ? `?${qs}` : ""}`;
}

// Every logged online match, newest first: who played, their ping and frame
// rate, and what looked laggy. Filter by game and to laggy matches only.
async function lagAdminPage(env, url, email) {
  const game = NET_GAMES.has(url.searchParams.get("game") || "") ? url.searchParams.get("game") : "";
  const laggy = url.searchParams.get("laggy") === "1";
  const player = (url.searchParams.get("player") || "").slice(0, 32);
  const [summary, recent, month] = await Promise.all([
    netSummary(env.DB, 30),
    netRecent(env.DB, { game, laggy, limit: player ? 500 : 200 }),
    netSince(env.DB, 30),
  ]);
  const logs = player ? recent.filter((log) => log.seats.some((seat) => seat.name === player)).slice(0, 200) : recent;
  const href = (g, l, p = player) => lagHref(g, l, p);
  const tabs = [["", "All games"], ...summary.map((row) => [row.game, row.game]), ...[...NET_GAMES].filter((g) => !summary.some((row) => row.game === g)).map((g) => [g, g])]
    .map(([value, label]) => `<a href="${escapeHtml(href(value, laggy))}"${game === value ? ` aria-current="page"` : ""}>${escapeHtml(label)}<span>${value ? summary.find((row) => row.game === value)?.games ?? 0 : summary.reduce((n, row) => n + row.games, 0)}</span></a>`).join("");
  const players = netPlayers(game ? month.filter((log) => log.game === game) : month);
  const playerRows = players.map((p) => `<tr>
      <td><a href="${escapeHtml(href(p.game, false, p.name))}">${escapeHtml(p.name)}</a><small>${escapeHtml(p.game)}${lagWhere(p)}</small></td>
      <td data-l="Matches"><span>${p.games}</span></td>
      <td data-l="Laggy"><span${p.laggy ? ` class="bad"` : ""}>${p.laggy}</span></td>
      <td data-l="Ping"><span>${Math.round(p.rttP95)} ms</span><small>worst ${Math.round(p.rttWorst)} ms</small></td>
      <td data-l="Frames"><span>${p.fpsMed ? `${p.fpsMed} fps` : "Unknown"}</span></td>
      <td data-l="Last played"><span>${escapeHtml(formatAdminTime(p.last.replace("T", " ").replace(/\.\d+Z$/, "")))}</span></td>
    </tr>`).join("");
  const ms = (v) => `${Math.round(Number(v) || 0)}`;
  const rows = logs.map((log) => {
    const seats = log.seats.map((seat) => `<li><strong>${escapeHtml(seat.name)}</strong>${lagWhere(seat)}<small>Ping ${ms(seat.rttMed)} / ${ms(seat.rttP95)} / ${ms(seat.rttMax)} ms${seat.gapP95 ? `, gaps ${ms(seat.gapP95)} ms` : ""}${seat.fpsMed ? `, ${seat.fpsMed} fps, worst frame ${ms(seat.frameMax)} ms` : ""}${seat.reconnects ? `, ${seat.reconnects} reconnect${seat.reconnects === 1 ? "" : "s"}` : ""}</small></li>`).join("");
    const moved = log.moved ? ` (moved from ${escapeHtml(log.moved.from)} to ${escapeHtml(log.moved.to)})` : "";
    const server = log.server ? `, server ${escapeHtml(log.colo || "?")}${moved} at ${Math.round(log.server.simSpeed * 100)}% speed, worst tick ${ms(log.server.tickGapMax)} ms` : (log.colo ? `, server ${escapeHtml(log.colo)}${moved}` : "");
    return `<tr>
      <td>${escapeHtml(formatAdminTime(log.at.replace("T", " ").replace(/\.\d+Z$/, "")))}<small>${escapeHtml(log.game)}${log.code ? `, ${escapeHtml(log.code)}` : ""}</small></td>
      <td>${escapeHtml([log.mode, log.outcome].filter(Boolean).join(", ")) || "Not reported"}<small>${Math.round(log.runTime)} s${server}</small></td>
      <td><ul class="plain">${seats}</ul></td>
      <td data-l="Lag">${log.lag.length ? `<span class="bad">${log.lag.map(escapeHtml).join("<br>")}</span>` : `<span class="muted">Fine</span>`}</td>
    </tr>`;
  }).join("");
  // Names are all there is to go on, so one name in two games is one player.
  const laggyPlayers = new Set(players.filter((p) => p.laggy).map((p) => p.name)).size;
  const logged = summary.reduce((n, row) => n + row.games, 0);
  const capped = month.length < logged ? ` There were ${logged.toLocaleString("en-AU")} matches in that time, and the count of players covers the newest ${month.length.toLocaleString("en-AU")}.` : "";
  return shell("Lag", adminFrame("lag", email, `
    <h1>${player ? `Matches with ${escapeHtml(player)}` : laggyPlayers ? `${laggyPlayers} ${laggyPlayers === 1 ? "player" : "players"} lagged in the last 30 days` : "Nobody lagged in the last 30 days"}</h1>
    <p class="lead">A match counts as laggy if someone's ping p95 is over 200 ms, their input gaps p95 are over 150 ms, they drop under 40 fps or reconnect, or if the server falls behind. Ping is the median, 95th percentile and worst, measured by each player's game against its relay.${capped}</p>
    <nav class="tabs" aria-label="Games">${tabs}</nav>
    ${player ? "" : `<section class="block" id="players"><h2>Players</h2>
    ${playerRows ? `<table class="wide"><thead><tr><th>Player</th><th>Matches</th><th>Laggy</th><th>Ping (p95)</th><th>Frame rate</th><th>Last played</th></tr></thead><tbody>${playerRows}</tbody></table>` : `<p class="empty">No players logged${game ? ` for ${escapeHtml(game)}` : ""}.</p>`}</section>`}
    <section class="block"><h2>${player ? "The matches" : laggy ? "Laggy matches" : "Every match"}</h2>
    <p><a href="${escapeHtml(href(game, !laggy))}">${laggy ? "Show every match" : "Show only the laggy ones"}</a>${player ? ` or <a href="${escapeHtml(href(game, laggy, ""))}">everyone's matches</a>` : ""}</p>
    ${rows ? `<table class="wide"><thead><tr><th>When</th><th>Match</th><th>Players</th><th>Lag</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="empty">No matches logged${game ? ` for ${escapeHtml(game)}` : ""}${player ? ` with ${escapeHtml(player)}` : ""}${laggy ? " that looked laggy" : ""}.</p>`}</section>`));
}

function visitPanel(visits) {
  if (!visits) return "";
  const n = (value) => value.toLocaleString("en-AU");
  const row = (label, counts) => `<tr><td>${label}</td>${["today", "week", "month"].map((key) => `<td class="num big">${n(counts[key])}</td>`).join("")}</tr>`;
  const most = Math.max(1, ...visits.hosts.map((host) => host.views));
  const bars = visits.hosts.map((host) =>
    `<li><span>${escapeHtml(host.host.replace(".andrenijman.com", ""))}</span><i style="width:${(host.views / most * 100).toFixed(1)}%"></i><span>${n(host.views)}</span></li>`).join("");
  return `<section class="block" aria-label="Site visits">
    <h2>Visits</h2>
    <div class="two">
      <div><table class="counts"><thead><tr><th></th><th class="num">Today</th><th class="num">7 days</th><th class="num">30 days</th></tr></thead><tbody>${row("Page views", visits.views)}${row("Visitors", visits.uniques)}</tbody></table>
      <details class="help"><summary>How visits are counted</summary><p>Pages served to browsers that aren't crawlers, counted in Perth days. A game and its frame count once. Live recording began ${VISITS_MEASURED_FROM}. Earlier days are worked out from each device's first and last visit, so those days are a floor, and their views and visitors match.</p></details></div>
      ${bars ? `<div><p class="muted">Page views by site, last 30 days</p><ul class="bars">${bars}</ul></div>` : ""}
    </div>
  </section>`;
}

function personSection(group, options) {
  const isAccount = Boolean(group.accountId);
  const title = isAccount ? group.username || `Account ${group.accountId}` : "Unclaimed devices";
  const labels = options.customLabels;
  const labelled = labels.length ? labels.slice(0, 2).join(", ") : "";
  const owner = isAccount && isProtectedAccount(group.username);
  const accountControl = isAccount ? `<details class="manage"><summary>Account settings</summary>
    <div class="account">
      ${owner ? `<p>This account is protected. It can't be renamed or banned, and nor can its devices.</p>` : `<form method="post"><input type="hidden" name="account_id" value="${escapeHtml(group.accountId)}"><label>Account name<input name="account_name" value="${escapeHtml(group.username || "")}" autocomplete="off" required minlength="3" maxlength="32" pattern="[A-Za-z0-9_-]{3,32}"></label><button name="action" value="rename-account">Save name</button></form>`}
      <form method="post"><input type="hidden" name="account_id" value="${escapeHtml(group.accountId)}"><label>New password<input type="password" name="new_password" autocomplete="new-password" required minlength="12" maxlength="128"></label><label>New password again<input type="password" name="confirm_password" autocomplete="new-password" required minlength="12" maxlength="128"></label><button name="action" value="reset-account-password">Reset password</button><small>This signs the account out everywhere. The old password can't be looked up.</small></form>
      ${owner && !group.accountBanned ? "" : `<form method="post"><input type="hidden" name="account_id" value="${escapeHtml(group.accountId)}"><label>Reason for the ban<input name="reason" maxlength="200" placeholder="Optional"></label><button class="danger" name="action" value="${group.accountBanned ? "unban-account" : "ban-account"}">${group.accountBanned ? "Unban account" : "Ban account"}</button></form>`}
    </div>
  </details>` : "";
  const from = options.total ? (options.page - 1) * options.pageSize + 1 : 0;
  const to = Math.min(options.page * options.pageSize, options.total);
  const pager = options.pages > 1 ? `<nav class="pager" aria-label="Unclaimed device pages">
    ${options.page > 1 ? `<a href="${escapeHtml(adminHref(options.view, options.query, options.page - 1))}">Previous</a>` : `<span>Previous</span>`}
    <span>${from}–${to} of ${options.total}</span>
    ${options.page < options.pages ? `<a href="${escapeHtml(adminHref(options.view, options.query, options.page + 1))}">Next</a>` : `<span>Next</span>`}
  </nav>` : "";
  return `<details class="person"${options.open ? " open" : ""}>
    <summary>
      <span><b>${escapeHtml(title)}</b>${group.blocked ? `<span class="bad">${group.accountBanned ? "Banned" : "Has a banned device"}</span> ` : ""}${escapeHtml(labelled)}</span>
      <span>${options.total} device${options.total === 1 ? "" : "s"}</span>
      <span>${escapeHtml(formatAdminTime(group.lastSeen))}</span>
    </summary>
    <div class="body">${accountControl}
      <table class="wide devices"><thead><tr><th>Device</th><th>Hardware and browser</th><th>Network</th><th>Last played</th><th></th></tr></thead><tbody>${group.devices.map(deviceRow).join("")}</tbody></table>
      ${pager}
    </div>
  </details>`;
}

function deviceMatches(device, query) {
  const agent = classifyAgent(device.user_agent);
  return [device.id, device.label, device.model, device.gpu, device.screen, device.os,
    device.os_version, device.browser, device.browser_version, device.arch, device.asn_org,
    device.city, device.region, device.country, device.ip_prefix, device.last_game,
    device.user_agent, device.first_referrer, device.referrer,
    // So "googlebot", "adsense" or "scanner" find rows whose raw agent string
    // spells none of those, and "unverified" finds the network mismatches.
    agent.name, agent.kind, agentUnverified(device) ? "unverified" : ""]
    .some((value) => String(value || "").toLowerCase().includes(query));
}

function adminHref(view = "all", query = "", page = 1) {
  const params = new URLSearchParams();
  if (view !== "all") params.set("view", view);
  if (query) params.set("q", query);
  if (page > 1) params.set("page", String(page));
  const suffix = params.toString();
  return `/_guard/admin${suffix ? `?${suffix}` : ""}`;
}

function formatAdminTime(value) {
  if (!value) return "Never";
  const date = new Date(`${String(value).replace(" ", "T")}Z`);
  if (!Number.isFinite(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Australia/Perth",
  }).format(date);
}

function deviceRow(device) {
  const source = device.label_source === "self" ? "Label from before" : device.label_source === "admin" ? "Your label" : "Automatic label";
  // Derived from the same classifier the visit counter uses, so the console and
  // the counters never disagree about what a crawler is. Storing it would go
  // stale the moment CRAWLERS changes.
  const agentKind = classifyAgent(device.user_agent);
  const crawler = agentKind.bot
    ? `<small title="${escapeHtml(agentKind.kind)}">Crawler: ${escapeHtml(agentKind.name)}</small>${
      agentUnverified(device) ? `<small class="bad" title="Says ${escapeHtml(agentKind.name)} but arrived from ${escapeHtml(device.asn_org)}, not that operator's network">Unverified</small>` : ""}`
    : "";
  const hardware = [
    device.model || "",
    device.gpu || "",
    device.screen || "",
    [device.cpu_cores ? `${device.cpu_cores} cores` : "", device.device_memory ? `${device.device_memory} GB` : "",
      device.touch_points ? `${device.touch_points}-touch` : ""].filter(Boolean).join(", "),
  ].filter(Boolean);
  const client = [
    [device.os, device.os_version].filter(Boolean).join(" "),
    device.browser_version || device.browser,
    device.arch || "",
  ].filter(Boolean);
  const network = [
    device.asn_org || "",
    [device.city, device.region, device.country].filter(Boolean).join(", "),
    device.ip_prefix || "",
  ].filter(Boolean);
  const identity = [...hardware, ...client];
  // The raw agent string is the one field that settles what an "Other Other"
  // row actually is, so it is shown rather than left in the database.
  const agent = device.user_agent
    ? `<small class="ua" title="${escapeHtml(device.user_agent)}">${escapeHtml(device.user_agent)}</small>`
    : "";
  return `<tr>
    <td><strong>${escapeHtml(device.label || "No label")}</strong>${device.banned_at ? `<small class="bad">Banned${device.ban_reason ? `: ${escapeHtml(device.ban_reason)}` : ""}</small>` : ""}<small title="${escapeHtml(device.id)}">${source}, #${escapeHtml(String(device.id || "").slice(0, 8))}</small>${crawler}</td>
    <td>${cell(identity, "Not reported yet")}${agent}</td>
    <td>${cell(network, "Unknown")}</td>
    <td data-l="Last played"><span>${escapeHtml(String(device.last_game || "").replace(".andrenijman.com", "")) || "Nothing yet"}</span><small>${escapeHtml(formatAdminTime(device.last_seen_at))}</small><small>First seen ${escapeHtml(formatAdminTime(device.first_seen_at))}</small>${referrerLine(device)}</td>
    <td><details class="manage"><summary>Label or ban</summary><form method="post"><input type="hidden" name="id" value="${escapeHtml(device.id)}"><label>Label<input name="device_label" value="${escapeHtml(device.label || "")}" required minlength="2" maxlength="80"></label><button name="action" value="label-device">Save label</button></form>${isProtectedAccount(device.username) && !device.banned_at ? "" : `<form method="post"><input type="hidden" name="id" value="${escapeHtml(device.id)}"><label>Reason<input name="reason" maxlength="200" placeholder="Optional"></label><button class="danger" name="action" value="${device.banned_at ? "unban-device" : "ban-device"}">${device.banned_at ? "Unban" : "Ban"}</button></form>`}</details></td>
  </tr>`;
}

function cell(parts, empty) {
  if (!parts.length) return `<span class="muted">${escapeHtml(empty)}</span>`;
  const [first, ...rest] = parts;
  return `${escapeHtml(first)}${rest.map((part) => `<small>${escapeHtml(part)}</small>`).join("")}`;
}

// Nothing is rendered when no referrer was recorded. An empty column would read
// as "arrived directly", but it also covers a device first seen before the
// referrer columns existed, and those two cannot be told apart.
function referrerLine(device) {
  if (!device.first_referrer) return "";
  const moved = device.referrer && device.referrer !== device.first_referrer;
  const title = moved
    ? `First: ${device.first_referrer} · Latest: ${device.referrer}`
    : device.first_referrer;
  return `<small title="${escapeHtml(title)}">via ${escapeHtml(referrerHost(device.first_referrer))}${moved ? ` → ${escapeHtml(referrerHost(device.referrer))}` : ""}</small>`;
}

function referrerHost(value) {
  try { return new URL(value).host; } catch { return String(value || "").slice(0, 60); }
}

function privacyPage() {
  return shell("Privacy", `<main class="auth privacy"><h1>What this site records</h1>
    <p>You can use the site without naming your device or creating an account. The site records an automatically generated internal device label, an optional account, a random signed browser identifier, and the games you visit with first and last visit times. Older records may retain a device label supplied before device naming was removed.</p>
    <p>While a game is open, its page reports every 20 seconds whether its tab is visible and how many seconds since your last key press, click, touch or gamepad input, plus the name you play under and the room you are in for online games, so the site owner can see who is playing right now. These reports are kept in memory for at most three minutes and never stored.</p>
    <p>It also records what your browser reports about itself: browser and operating-system family and version, processor architecture, device model on Android, screen size and pixel ratio, processor core count, rough memory size, touch support, time zone, and languages, plus the graphics adapter name your browser exposes to web pages.</p>
    <p>From the network connection it records a partial IP network, country, city, region, and the network operator name. If you arrived from another website it records the address that site's browser sent, for your first arrival and for the most recent one. Browsers send only the site's address and not the page within it, and moving between pages of this site is never recorded as a referral. Signed-in players may also store supported game progress and named world saves in their account.</p>
    <p>ONE WORLD uses your account username as your in-world name. When you join its shared world, the site creates a short-lived signed ticket containing that username and sends it to the private game relay. The shared world stores normal game data such as your inventory, location, builds, and chat in its persistent world files.</p>
    <p>None of this is a hardware serial number or a permanent identifier: it describes the browser and its device class so the site owner can tell one player apart from another and block abuse. It is not sold or shared. Ask the site owner to inspect or delete your record.</p>
    <h2>Advertising</h2>
    <p>The hub index page at games.andrenijman.com shows advertising supplied by Google AdSense. The games themselves carry no advertising. Google and its partners may set or read cookies on the hub page and use them, together with your IP address, to serve and measure ads. Google may use advertising cookies to serve ads based on your prior visits to this or other websites.</p>
    <p>You can opt out of personalised advertising in <a href="https://adssettings.google.com">Google Ads settings</a>, and review how Google uses data from sites that use its services at <a href="https://policies.google.com/technologies/partner-sites">policies.google.com/technologies/partner-sites</a>. Visitors in the European Economic Area, the United Kingdom and Switzerland are asked for consent before any personalised advertising cookie is set.</p>
    <p><a href="${HUB_ORIGIN}/">Back to the games</a></p></main>`);
}

function htmlPage(title, message, status = 200) {
  return shell(title, `<main class="auth"><h1>${escapeHtml(title)}</h1><p>${message}</p></main>`, status);
}

function shell(title, content, status = 200, head = "") {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}<title>${escapeHtml(title)} | Andre Nijman</title><style>${CSS}</style></head><body>${content}</body></html>`, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Accept-CH": ACCEPT_CH,
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src https://games.andrenijman.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      // Not no-referrer: that makes a browser send "Origin: null" with these
      // pages' own forms, and the admin pages check the origin.
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// These five hosts ship no robots.txt of their own, so Cloudflare answers with
// its managed default: no rules, and no sitemap pointer either. The others
// serve real files from their own repositories and are deliberately NOT handled
// here — shadowing them would silently override a file edited elsewhere, and
// topout's `Disallow: /server/` would be the first casualty.
const GENERATED_CRAWLER_FILES = new Set([
  "wildbound.andrenijman.com",
  "tung.andrenijman.com",
  "memoryburn.andrenijman.com",
  "scoops.andrenijman.com",
  "snackarang.andrenijman.com",
  "chess.andrenijman.com",
  // Mirrored: the upstream sites' own files would point crawlers at them.
  ...Object.keys(MIRRORS),
  MC_HOST,
]);

function crawlerFileResponse(url) {
  if (url.hostname === HUB_HOST && url.pathname === "/llms.txt") return llmsTxt();
  if (!GENERATED_CRAWLER_FILES.has(url.hostname)) return null;
  if (url.pathname === "/robots.txt") return robotsTxt(url.hostname);
  if (url.pathname === "/sitemap.xml") return sitemapXml(url.hostname);
  return null;
}

function crawlerText(body, type) {
  return new Response(body, {
    headers: {
      "Content-Type": `${type}; charset=utf-8`,
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

// search=yes and ai-input=yes are the two signals that matter for being found
// and being cited: ai-input is what governs retrieval and grounding for
// generative answers. ai-train is a separate rights question that affects
// neither, so it is deliberately left unspecified, which under the content
// signals spec grants and restricts nothing.
function robotsTxt(host) {
  return crawlerText(`User-agent: *
Content-Signal: search=yes, ai-input=yes
Allow: /

Sitemap: https://${host}/sitemap.xml
`, "text/plain");
}

// No lastmod: an invented date is worse than none, and the game repositories do
// not report one through this path.
function sitemapXml(host) {
  return crawlerText(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://${host}/</loc>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
</urlset>
`, "application/xml");
}

// An assistant reading this should be able to answer "what is on this site and
// who made it" without executing the games. The origin split is stated because
// it is the fact most likely to be got wrong: one of these is a curated
// open-source client, not written here, and calling it Andre's work would be
// inaccurate. Everything else on the site is his.
function llmsTxt() {
  const section = (origin, requireOwnAuthor = false) => Object.entries(GAMES)
    .filter(([host, game]) => game.origin === origin && (requireOwnAuthor ? Boolean(game.author) : !game.author))
    .map(([host, game]) => `- [${game.name}](https://${host}/): ${game.description} Genres: ${game.genre.join(", ")}.`)
    .join("\n");
  return crawlerText(`# Games at ${HUB_ORIGIN}

> Free browser games at ${HUB_ORIGIN}. Every game runs in the browser with
> nothing to download and no payment. Each game lives on its own subdomain.

## Original games made by Andre Nijman

${section("original")}

## Guest games hosted with credit

${section("original", true)}

## Curated open-source client

${section("curated")}

## Notes

- Author of the original games: Andre Nijman, ${"https://andrenijman.com/"}
- Guest games are the work of their credited authors; Blade Hymn is made by
  Eason, https://github.com/Eason-F
- All games are free and require no account, except ONE WORLD, which uses a
  site account as the in-world player name.
- Canonical hub page: ${HUB_ORIGIN}/
`, "text/plain");
}

// Embeds JSON-LD safely: the only sequence that can break out of a script
// element is "</", so escaping "<" is sufficient and keeps the JSON valid.
function jsonLd(data) {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

// Attribution follows GAMES.origin. The curated client is upstream open source,
// so its page credits curation rather than authorship and its structured data
// names the upstream projects in isBasedOn. Claiming authorship would be false.
function gameCredit(game) {
  if (game.origin === "curated") return "open-source client curated by Andre Nijman";
  if (game.author && game.ported) return `${game.author.name}'s game, ported to the browser by Andre Nijman`;
  return game.author
    ? `game made by ${game.author.name}, hosted by Andre Nijman`
    : game.credit ? `game made by Andre Nijman, ${game.credit}` : "game made by Andre Nijman";
}

function gameStructuredData(url, game) {
  const origin = `https://${url.hostname}/`;
  const entity = {
    "@type": "VideoGame",
    name: game.name,
    url: origin,
    description: game.description,
    genre: game.genre,
    gamePlatform: "Web browser",
    applicationCategory: "Game",
    operatingSystem: "Any browser",
    isAccessibleForFree: true,
    inLanguage: "en",
    image: {
      "@type": "ImageObject",
      url: `${HUB_ORIGIN}/${game.image}`,
      width: game.imageWidth,
      height: game.imageHeight,
    },
    offers: { "@type": "Offer", price: "0", priceCurrency: "USD", availability: "https://schema.org/InStock" },
  };
  if (game.origin !== "hosted") {
    if (game.author) {
      // A guest author owns this game; never resolve them onto Andre's
      // person node.
      entity.author = {
        "@type": "Person",
        name: game.author.name,
        ...(game.author.url ? { url: game.author.url } : {}),
      };
    } else {
      // Same @id as the Person node on the hub, so all eleven hostnames resolve
      // to one author entity rather than eleven unrelated ones.
      entity.author = {
        "@type": "Person",
        "@id": "https://andrenijman.com/#person",
        name: "Andre Nijman",
        url: "https://andrenijman.com/",
      };
    }
  }
  if (game.credit) entity.creditText = game.credit;
  return [entity, {
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Games", item: `${HUB_ORIGIN}/` },
      { "@type": "ListItem", position: 2, name: game.name, item: origin },
    ],
  }, {
    "@type": "FAQPage",
    mainEntity: gameFaq(game).map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: { "@type": "Answer", text: answer },
    })),
  }].map((node) => Object.assign({ "@context": "https://schema.org" }, node));
}

// Every other game, not a rotating sample of three. Ten hostnames each build
// authority from zero and every link between them is cross-domain, so a full
// mesh is the cheapest way to stop that being wasted. Guest-authored games
// (Blade Hymn by Eason) get their own honest heading rather than sitting under
// Andre's byline.
function otherGames(hostname) {
  const pick = (origin) => Object.entries(GAMES)
    .filter(([host, game]) => host !== hostname && game.origin === origin)
    .map(([host, game]) => ({ host, name: game.name }));
  const groups = [
    {
      heading: "More games made by Andre Nijman",
      games: pick("original").concat(pick("curated"))
        .filter((game) => !GAMES[game.host].author),
    },
    {
      heading: "More games hosted here",
      games: pick("original").filter((game) => GAMES[game.host].author),
    },
  ];
  return groups.filter((group) => group.games.length);
}

// Every answer restates a fact already on the hub — free to play, runs in the
// browser, who made it, whether it is multiplayer. Nothing about controls or
// gameplay is asserted, because that would mean inventing detail no source
// here confirms. Questions are the ones an assistant is actually asked, and
// authorship is the one it is most likely to get wrong.
function gameFaq(game) {
  const entries = [
    [`Is ${game.name} free to play?`,
      `Yes. ${game.name} is free to play in a web browser with nothing to pay.`],
    [`Do I need to download or install ${game.name}?`,
      `No. ${game.name} runs in the browser, so there is nothing to download.`],
  ];
  entries.push([`Do I need an account to play ${game.name}?`,
    game.requiresAccount
      ? `Yes. ${game.name} uses a games.andrenijman.com account, because the account username is your name inside the shared world.`
      : `No. ${game.name} can be played without creating an account.`]);
  if (game.genre.includes("Multiplayer")) {
    entries.push([`Does ${game.name} have multiplayer?`,
      `Yes. ${game.name} supports online multiplayer.`]);
  }
  entries.push([`Who made ${game.name}?`, gameAuthorAnswer(game)]);
  return entries.map(([question, answer]) => ({ question, answer }));
}

function gameAuthorAnswer(game) {
  if (game.author && game.ported) {
    return `${game.name} was made by ${game.author.name}${game.author.url ? ` (${game.author.url})` : ""} in Python/Pygame and ported to the browser by Andre Nijman, with credit.`;
  }
  if (game.author) {
    return game.author.url
      ? `${game.name} was made by ${game.author.name} (${game.author.url}) and is hosted here with credit.`
      : `${game.name} was made by ${game.author.name} and is hosted here with credit.`;
  }
  if (game.origin === "curated") {
    return `${game.name} is an open-source client curated and hosted by Andre Nijman.`;
  }
  return game.credit
    ? `${game.name} was made by Andre Nijman, ${game.credit}.`
    : `${game.name} was made by Andre Nijman.`;
}

function movedHost(request, url, moved) {
  const isRoot = url.pathname === "/" || url.pathname === "/index.html";
  const target = `https://${moved.to}${isRoot ? "/" : url.pathname}${url.search}`;
  if (!isRoot || !isTopLevelNavigation(request)) return Response.redirect(target, 301);
  const home = `https://${moved.to}/`;
  // Nothing from the request reaches the page, so its one inline script is safe.
  const script = `(()=>{let s=null;try{s=localStorage.getItem(${JSON.stringify(moved.saveKey)})}catch{}
if(!s){location.replace(${JSON.stringify(home)});return}
document.getElementById("carry").hidden=false;
document.getElementById("save").onclick=()=>{const a=document.createElement("a");
a.href=URL.createObjectURL(new Blob([s],{type:"application/json"}));a.download=${JSON.stringify(moved.saveFile)};a.click()}})()`;
  const response = shell(`${moved.was} is now ${moved.name}`, `<main class="auth"><h1>${escapeHtml(moved.was)} is now ${escapeHtml(moved.name)}</h1>
<p>It lives at <a href="${escapeHtml(home)}">${escapeHtml(moved.to)}</a>.</p>
<div id="carry" hidden><p>Your career is saved on this old address, and browsers keep saves per address. Download it, then choose <b>Load an exported save</b> on the new one.</p>
<p><button id="save" type="button">Download your career</button></p></div>
<p><a href="${escapeHtml(home)}">Go to ${escapeHtml(moved.name)}</a></p>
<script>${script}</script></main>`, 200,
  `<meta name="robots" content="noindex,follow"><link rel="canonical" href="${escapeHtml(home)}">`);
  response.headers.set("Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src https://games.andrenijman.com; base-uri 'none'; frame-ancestors 'none'");
  return response;
}

function gameFramePage(url, game) {
  const gameUrl = new URL(url);
  gameUrl.searchParams.set("_games_frame", "1");
  const safeTitle = escapeHtml(game.name);
  const canonical = `https://${url.hostname}/`;
  const genreLine = game.genre.map((g, i) => (i ? g.toLowerCase() : g)).join(", ");
  // Kept under ~160 characters so search results show it whole.
  const summary = game.description.length > 158
    ? `${game.description.slice(0, 155).replace(/[\s,;:]+\S*$/, "")}…`
    : game.description;
  const pageTitle = `${game.name} · free browser ${game.genre[0] ? game.genre[0].toLowerCase() : "game"} game`;
  const image = `${HUB_ORIGIN}/${game.image}`;
  // Only the root path is the game. Every other path on the host used to return
  // this same page with a 200, which is an unbounded supply of duplicate URLs
  // for a crawler and a broken game for a visitor, because the iframe then
  // points at a subpath upstream does not have. Those paths stay out of the
  // index, and carry no canonical: noindex already settles where they belong,
  // and pairing the two sends a crawler contradictory instructions.
  const isRoot = url.pathname === "/" || url.pathname === "/index.html";
  const indexing = isRoot
    ? `<link rel="canonical" href="${escapeHtml(canonical)}">`
    : `<meta name="robots" content="noindex,follow">`;
  return new Response(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#000000">
  <title>${escapeHtml(pageTitle)} | Andre Nijman</title>
  <meta name="description" content="${escapeHtml(summary)}">
  ${indexing}
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Games by Andre Nijman">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(summary)}">
  <meta property="og:url" content="${escapeHtml(canonical)}">
  <meta property="og:image" content="${escapeHtml(image)}">
  <meta property="og:image:width" content="${game.imageWidth}">
  <meta property="og:image:height" content="${game.imageHeight}">
  <meta property="og:image:alt" content="${escapeHtml(`${game.name} gameplay`)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(summary)}">
  <meta name="twitter:image" content="${escapeHtml(image)}">
  <script type="application/ld+json">${gameStructuredData(url, game).map(jsonLd).join("</script>\n  <script type=\"application/ld+json\">")}</script>
  <style>
    ${FONT_FACES}
    :root{color-scheme:dark;--ink:#fff;--text:#d2d2d2;--second:#a3a3a3;--line:#333;--peach:#ffb48f;--soft:cubic-bezier(.22,1,.36,1);font-family:"Figtree",system-ui,sans-serif}
    *{box-sizing:border-box}
    html{scroll-behavior:smooth}
    html,body{width:100%;margin:0;background:#000;color:var(--text);overscroll-behavior-y:contain;-webkit-font-smoothing:antialiased}
    a{color:var(--ink);text-decoration-color:var(--peach);text-decoration-thickness:1px;text-underline-offset:3px}
    a{--under:min(.95em + 3px,100%);background:linear-gradient(var(--peach),var(--peach)) 100% var(--under)/0 2px no-repeat content-box;transition:background-size 340ms var(--soft),color 200ms}
    @media(hover:hover){a:hover{background-size:100% 2px;background-position-x:0}}@media(hover:none){a:active{background-size:100% 2px;background-position-x:0}}a:focus-visible{background-size:100% 2px;background-position-x:0}
    a:focus-visible{outline:3px solid var(--peach);outline-offset:-3px}
    .game-shell{height:100dvh;display:grid;grid-template:40px minmax(0,1fr)/minmax(0,1fr)}
    .game-chrome{display:flex;align-items:center;gap:22px;padding:0 16px;font-size:15px;white-space:nowrap}
    .game-chrome a{flex:none;display:flex;align-items:center;height:100%;text-decoration:none;--under:calc(50% + .35em + 4px)}
    .game-title{flex:0 1 auto;min-width:0;margin:0;color:var(--ink);font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis}
    .game-chrome .game-credit{--under:calc(.5lh + .35em + 3px);flex:0 1 auto;display:block;height:auto;line-height:1.6;margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;color:var(--second)}
    .game-window{min-width:0;min-height:0;overflow:hidden}
    .game-window iframe{display:block;width:100%;height:100%;border:0;background:#000}
    .game-about{max-width:calc(42em + 40px);padding:56px clamp(20px,4vw,64px) 72px;box-sizing:content-box;font-size:17px;line-height:1.55}
    .game-about h2{margin:0 0 4px;color:var(--ink);font-size:clamp(27px,2.5vw,34px);font-weight:600;line-height:1.2;letter-spacing:-.01em}
    .game-about h3{margin:36px 0 10px;color:var(--ink);font-size:20px;font-weight:600}
    .game-about p{margin:0 0 16px}
    .game-about .genre,.game-about .credit{color:var(--second)}
    .faq{margin:0}
    .faq dt{margin:16px 0 2px;color:var(--ink);font-weight:600}
    .faq dd{margin:0}
    .game-about ul{margin:0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:4px 22px}
    .game-about li a{--under:calc(.5lh + .35em + 3px);display:inline-block;padding:6px 0}
    @media(max-width:640px){.game-chrome{gap:16px;padding:0 12px}.game-about{max-width:none;box-sizing:border-box;padding-top:40px}}
    @media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{transition:none!important}}
  </style>
</head>
<body>
  <main class="game-shell">
    <header class="game-chrome">
      <h1 class="game-title">${safeTitle}</h1>
      <a class="game-credit" href="https://andrenijman.com">${escapeHtml(gameCredit(game).replace(/^./, (c) => c.toUpperCase()))}</a>
      <a href="#about">About</a>
      <a href="${HUB_ORIGIN}">All games</a>
    </header>
    <div class="game-window">
      <iframe src="${escapeHtml(gameUrl.toString())}" title="${safeTitle}" allow="autoplay; fullscreen; gamepad; clipboard-read; clipboard-write" allowfullscreen></iframe>
    </div>
  </main>
  <section class="game-about" id="about">
    <h2>About ${safeTitle}</h2>
    <p class="genre">${escapeHtml(genreLine)}</p>
    <p>${escapeHtml(game.description)}</p>
    <p class="credit">Free to play in the browser, nothing to download. ${escapeHtml(gameCredit(game).replace(/^./, (c) => c.toUpperCase()))}.</p>
    <h3>Questions</h3>
    <dl class="faq">${gameFaq(game).map(({ question, answer }) =>
      `<dt>${escapeHtml(question)}</dt><dd>${escapeHtml(answer)}</dd>`).join("")}</dl>
    ${otherGames(url.hostname).map((group) => `<h3>${escapeHtml(group.heading)}</h3>
    <ul>${group.games.map((other) =>
      `<li><a href="https://${other.host}/">${escapeHtml(other.name)}</a></li>`).join("")}</ul>`).join("\n    ")}
  </section>
</body>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store, no-cache, must-revalidate, max-age=0",
      // script-src is stated rather than inherited from default-src to make the
      // intent unambiguous: this page carries no executable script. The JSON-LD
      // blocks are data, not script — a script element whose type is not a
      // JavaScript MIME type is never prepared for execution, so it is not
      // subject to script-src. Worth confirming once in devtools.
      "Content-Security-Policy": "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src https://games.andrenijman.com; frame-src 'self'; img-src https://games.andrenijman.com; base-uri 'none'; frame-ancestors 'self'",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-Content-Type-Options": "nosniff",
      "Accept-CH": ACCEPT_CH,
      "X-Games-Guard": "framed",
    },
  });
}

const CLIENT_JS = `(function () {
  function deny() {
    var accessUrl = 'https://games.andrenijman.com/_guard/login?return=' + encodeURIComponent(location.href);
    document.documentElement.innerHTML = '<head><title>Access required</title></head><body style="font:16px monospace;padding:2rem;background:#121315;color:#e3e2e5">Online access check failed or access is blocked. <a target="_top" style="color:#b2c8ec" href="' + accessUrl + '">Sign in</a></body>';
    window.stop();
  }

  function activate(result) {
    window.__gamesGuardStatus = result;
    if (!result || result.allowed !== true) {
      deny();
      return;
    }

    if (result.needsProfile) {
      try {
        var canvas = document.createElement('canvas');
        var gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        var renderer = '';
        if (gl) {
          var debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
          renderer = String(debugInfo ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
        }
        fetch('/_guard/device-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            gpu: renderer,
            screen: screen.width + 'x' + screen.height + '@' + (Math.round((window.devicePixelRatio || 1) * 100) / 100),
            cores: navigator.hardwareConcurrency || 0,
            memory: navigator.deviceMemory || 0,
            touch: navigator.maxTouchPoints || 0,
            timezone: (Intl.DateTimeFormat().resolvedOptions().timeZone) || '',
            languages: (navigator.languages || [navigator.language || '']).slice(0, 3).join(',')
          })
        }).catch(function () {});
      } catch (error) {}
    }

    if ('serviceWorker' in navigator) {
      var hadController = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.getRegistrations().then(function (registrations) {
        return Promise.all(registrations.map(function (registration) { return registration.unregister(); }));
      }).then(function () {
        if (hadController && !sessionStorage.getItem('games-sw-retired')) {
          sessionStorage.setItem('games-sw-retired', '1');
          location.reload();
        }
      }).catch(function () {});
    }

    var versionMeta = document.querySelector('meta[name="games-content-version"]');
    var currentVersion = versionMeta ? versionMeta.content : '';
    function checkForUpdate() {
      if (document.hidden || !currentVersion) return;
      fetch('/_guard/version?path=' + encodeURIComponent(location.pathname + location.search), { cache: 'no-store' })
        .then(function (response) { return response.ok ? response.json() : null; })
        .then(function (data) {
          if (data && data.version && data.version !== currentVersion) location.reload();
        }).catch(function () {});
    }
    setInterval(checkForUpdate, 60000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) checkForUpdate(); });

    if (location.hostname !== 'games.andrenijman.com') {
      try { startLive(); } catch (error) {}
    }
  }

  // Tells the guard this game is open: every 20 s while the tab is visible,
  // and at once when it is hidden or closed, with the seconds since the last
  // input, for the admin's live view.
  function startLive() {
    if (window.__gamesLive) return;
    window.__gamesLive = true;
    var tab = Math.random().toString(36).slice(2, 10);
    var lastInput = Date.now();
    function touched() { lastInput = Date.now(); }
    ['keydown', 'pointerdown', 'pointermove', 'touchstart', 'wheel'].forEach(function (type) {
      window.addEventListener(type, touched, { capture: true, passive: true });
    });
    var pads = false;
    window.addEventListener('gamepadconnected', function () { pads = true; });
    setInterval(function () {
      if (!pads || document.hidden || !navigator.getGamepads) return;
      var list = navigator.getGamepads();
      for (var i = 0; i < list.length; i++) {
        var pad = list[i];
        if (!pad) continue;
        for (var b = 0; b < pad.buttons.length; b++) if (pad.buttons[b].pressed) { touched(); return; }
        for (var a = 0; a < pad.axes.length; a++) if (Math.abs(pad.axes[a]) > 0.3) { touched(); return; }
      }
    }, 2000);
    function send(state) {
      // The game names its player and room through shared/net/netdev.js setPlayer.
      var player = window.__gamesPlayer || {};
      var body = JSON.stringify({ tab: tab, path: location.pathname, idle: Math.round((Date.now() - lastInput) / 1000), state: state, player: player.name || '', room: player.room || '' });
      if (state !== 'on' && navigator.sendBeacon) {
        navigator.sendBeacon('/_guard/live', new Blob([body], { type: 'application/json' }));
        return;
      }
      fetch('/_guard/live', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', keepalive: true, body: body }).catch(function () {});
    }
    send('on');
    setInterval(function () { if (!document.hidden) send('on'); }, 20000);
    document.addEventListener('visibilitychange', function () { send(document.hidden ? 'hidden' : 'on'); });
    window.addEventListener('pagehide', function () { send('gone'); });
  }

  var statusMeta = document.querySelector('meta[name="games-guard-status"]');
  if (statusMeta) {
    try {
      activate(JSON.parse(statusMeta.content));
      return;
    } catch (error) {}
  }
  fetch('/_guard/status', { cache: 'no-store', credentials: 'same-origin' })
    .then(function (response) { return response.json(); })
    .then(activate)
    .catch(function () { deny(null); });
}());`;

const RETIRED_SERVICE_WORKER = `self.addEventListener('install', function () { self.skipWaiting(); }); self.addEventListener('activate', function (event) { event.waitUntil(Promise.all([caches.keys().then(function (keys) { return Promise.all(keys.map(function (key) { return caches.delete(key); })); }), self.registration.unregister(), self.clients.claim()])); }); self.addEventListener('fetch', function (event) { event.respondWith(fetch(event.request)); });`;

// andrenijman.com's face, served by the hub from /fonts/ under names that
// never change. Game hosts load them cross-origin (GitHub Pages answers with
// Access-Control-Allow-Origin: *), which is why both CSPs name font-src.
const FONT_FACES = [
  ["Figtree", "figtree-latin.woff2"],
].map(([family, file]) => `@font-face{font-family:"${family}";font-style:normal;font-display:swap;font-weight:300 900;src:url(${HUB_ORIGIN}/fonts/${file}) format("woff2-variations");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}`).join("");

const CSS = `
${FONT_FACES}
*,*::before,*::after{box-sizing:border-box}
:root{--ink:#fff;--text:#d2d2d2;--second:#a3a3a3;--line:#333;--edge:#7a7a7a;--peach:#ffb48f;--bad:#ff6b6b;--soft:cubic-bezier(.22,1,.36,1);--gutter:clamp(20px,4vw,64px);color-scheme:dark}
body{margin:0;background:#000;color:var(--text);font:400 17px/1.5 "Figtree",system-ui,sans-serif;-webkit-font-smoothing:antialiased;overflow-x:clip}
a{color:var(--ink);text-decoration-color:var(--peach);text-decoration-thickness:1px;text-underline-offset:3px}
/* the line that draws in under a link, as on the hub (src/styles/base.css) */
a,.person>summary b,.manage>summary{--under:min(.95em + 3px,100%);background:linear-gradient(var(--peach),var(--peach)) 100% var(--under)/0 2px no-repeat content-box;transition:background-size 340ms var(--soft),color 200ms}
.top a,.tabs a,.find a,.pager a,.manage>summary{--under:calc(.5lh + .35em + 3px)}
@media(hover:hover){a:hover,.person>summary:hover b,.manage>summary:hover{background-size:100% 2px;background-position-x:0}}
@media(hover:none){a:active,.person>summary:active b,.manage>summary:active{background-size:100% 2px;background-position-x:0}}
a:focus-visible,.person>summary:focus-visible b,.person[open]>summary b,.manage>summary:focus-visible,.tabs a[aria-current]{background-size:100% 2px;background-position-x:0}
@keyframes unfold{from{opacity:0;translate:0 -8px}}
:is(.help,.manage,.person)[open]>:not(summary){animation:unfold 260ms var(--soft)}
:focus-visible{outline:3px solid var(--peach);outline-offset:3px}
h1,h2{margin:0;color:var(--ink);text-wrap:balance}
h1{font-weight:500;font-size:clamp(32px,3.6vw,50px);line-height:1.14;letter-spacing:-.02em}
h2{font-weight:600;font-size:clamp(23px,2vw,28px);line-height:1.2;letter-spacing:-.01em}
p{margin:0 0 1em}
small{display:block;font-size:15px;line-height:1.4;color:var(--second)}
label{display:grid;gap:6px;color:var(--ink);font-weight:600}
input{width:100%;min-height:44px;padding:8px 12px;border:1px solid var(--edge);border-radius:0;background:#000;color:var(--ink);font:400 17px/1.4 "Figtree",system-ui,sans-serif;appearance:none;transition:border-color 200ms}input:hover{border-color:var(--second)}
input::placeholder{color:var(--second);opacity:1}
button{min-height:44px;padding:8px 20px;border:1px solid var(--ink);border-radius:0;background:var(--ink);color:#000;font:600 16px/1.2 "Figtree",system-ui,sans-serif;cursor:pointer;white-space:nowrap;transition:background-color 200ms,border-color 200ms,color 200ms,scale 200ms}
button:hover{background:var(--text);border-color:var(--text)}button:active{scale:.96}
.danger{background:#000;color:var(--bad);border-color:currentColor}.danger:hover{background:var(--bad);border-color:var(--bad);color:#000}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.muted{color:var(--second)}.bad,.error{color:var(--bad)}
.auth{max-width:calc(30em + 2*var(--gutter));margin:0;padding:clamp(40px,9vh,110px) var(--gutter)}
.auth h1{margin-bottom:14px}.auth form{display:grid;gap:20px;margin:28px 0}.auth button{justify-self:start;min-height:46px;padding-inline:26px}.auth p{margin-bottom:10px}
.privacy{max-width:calc(42em + 2*var(--gutter))}.privacy p{margin-bottom:1em}.privacy h2{margin:36px 0 10px}

.top{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 26px;padding:20px var(--gutter) 0}
.top>a{margin-right:auto;font-weight:600;font-size:19px}.top nav{display:flex;flex-wrap:wrap;gap:0 24px}
.top a{padding:8px 0;text-decoration:none}.top [aria-current]{text-decoration:underline;text-decoration-thickness:2px;text-decoration-color:var(--peach)}
.foot{margin-top:80px;padding:22px var(--gutter) 40px;border-top:1px solid var(--line);color:var(--second);font-size:16px;overflow-wrap:anywhere}
.admin{padding:clamp(26px,3.4vw,50px) var(--gutter) 0}
.lead{margin:12px 0 0;max-width:44em;font-size:19px;line-height:1.45}
.block{margin-top:clamp(48px,5vw,76px)}.block>h2{margin-bottom:12px}
.two{display:grid;gap:40px clamp(30px,5vw,84px)}@media(min-width:980px){.two{grid-template-columns:1fr 1.5fr}}
.empty{margin:18px 0;color:var(--second)}.after{margin:14px 0 0;max-width:46em;font-size:16px;color:var(--second)}

table{width:100%;border-collapse:collapse;font-size:16px;font-variant-numeric:tabular-nums}
th{padding:6px 24px 8px 0;text-align:left;font-weight:400;color:var(--second);vertical-align:bottom}
td{padding:12px 24px 12px 0;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
th:last-child,td:last-child{padding-right:0}
td>a:first-child,td strong{font-weight:600;color:var(--ink)}
.wide{margin-top:24px}.two .wide{margin-top:0}.plain{margin:0;padding:0;list-style:none}.plain li+li{margin-top:4px}
.num{text-align:right}.counts td{padding-block:9px}.counts .big{font-size:clamp(25px,2.2vw,32px);line-height:1.2;color:var(--ink);letter-spacing:-.01em}
.playing{color:var(--ink);font-weight:600}.playing::before{content:"";display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:var(--peach)}
.bars{margin:0;padding:0;list-style:none;font-size:16px;font-variant-numeric:tabular-nums}
.bars li{display:grid;grid-template-columns:8.5em minmax(0,1fr) 4.5em;align-items:center;gap:14px;padding:4px 0}
.bars i{height:12px;background:#8c8c8c}.bars li span:last-child{text-align:right;color:var(--ink)}

.row{display:flex;flex-wrap:wrap;gap:10px}
.dev{display:flex;flex-wrap:wrap;align-items:end;gap:12px 30px;margin-top:22px}
.dev p{flex:1 1 26em;max-width:46em;margin:0;font-size:16px;color:var(--second)}.dev b{color:var(--ink)}.dev input{width:10em}.dev div{display:flex;gap:10px;align-items:end}
.dev label{font-size:16px}
.lead+.find{margin-top:24px}.find{display:flex;flex-wrap:wrap;gap:10px;align-items:center}.find input[type=search]{flex:1 1 16em;max-width:34em}.find a{padding:8px}
.tabs{display:flex;flex-wrap:wrap;gap:0 24px;margin-top:14px}
.tabs a{padding:9px 0;color:var(--second);text-decoration:none}.tabs a:hover{color:var(--ink)}
.tabs a{--under:calc(.5lh + .35em + 4px)}.tabs a[aria-current]{color:var(--ink)}.tabs span{margin-left:7px;color:var(--second)}
summary{cursor:pointer;transition:color 200ms}.help{margin:4px 0 0;font-size:16px;color:var(--second)}.help summary{width:max-content;padding:10px 0}.help summary:hover{color:var(--ink)}.help p{max-width:46em}
.people{margin-top:10px;border-bottom:1px solid var(--line)}.person{border-top:1px solid var(--line)}
.person>summary{display:grid;grid-template-columns:minmax(0,1fr) 7em 11em;gap:20px;align-items:baseline;padding:13px 0;list-style:none}
.person>summary::-webkit-details-marker{display:none}.person>summary b{font-weight:600;color:var(--ink);margin-right:10px}
.person>summary span{color:var(--second)}.person>summary span+span{text-align:right}.person .bad{color:var(--bad)}
.body{padding:0 0 26px}.manage>summary{width:max-content;padding:8px 0;color:var(--ink);text-decoration:underline;text-decoration-color:var(--peach);text-decoration-thickness:1px;text-underline-offset:3px}
td .manage>summary{padding-top:0}.manage form{display:grid;gap:10px;align-content:start;justify-items:start;margin:10px 0 18px}.manage label{width:100%;font-size:16px}
.account{display:grid;gap:10px 40px;margin-bottom:10px;max-width:74em}@media(min-width:800px){.account{grid-template-columns:repeat(3,1fr)}}
.devices td:nth-child(1){width:23%}.devices td:nth-child(2){width:27%}.devices td:nth-child(3){width:19%}.devices td:nth-child(5){width:13%}
.ua{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.pager{display:flex;gap:20px;margin-top:14px;color:var(--second)}
.messages{margin:20px 0 0;padding:0;list-style:none}.messages li{padding:22px 0;border-top:1px solid var(--line)}
.said{margin:0 0 6px;max-width:38em;font-size:20px;line-height:1.45;color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere}.done .said{color:var(--second)}
.aside{margin:0 0 14px;font-size:16px;color:var(--second)}
@media(max-width:759px){
.wide,.wide tbody,.wide tr,.wide td{display:block;width:auto!important}.wide thead{display:none}.wide tr{padding:14px 0;border-top:1px solid var(--line)}.wide td{padding:3px 0;border:0}
.wide td[data-l]{display:grid;grid-template-columns:7em minmax(0,1fr)}.wide td[data-l]::before{content:attr(data-l);color:var(--second)}.wide td[data-l]>*{grid-column:2}
.person>summary{grid-template-columns:minmax(0,1fr) auto;gap:12px}.person>summary span:last-child{display:none}
.bars li{grid-template-columns:7em minmax(0,1fr) 3.6em}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
`;
