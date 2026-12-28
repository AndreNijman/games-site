// In front of a game's own server. The site's login cookies are set for all of
// andrenijman.com, so browsers send them to every game; they stop here.
const OFFLINE = __OFFLINE__;
const SITE_COOKIES = /^(games_|CF_)/i;

function withoutSiteCookies(request) {
  const clean = new Request(request);
  const kept = (request.headers.get("Cookie") || "").split(";").map((c) => c.trim())
    .filter((c) => c && !SITE_COOKIES.test(c));
  if (kept.length) clean.headers.set("Cookie", kept.join("; "));
  else clean.headers.delete("Cookie");
  clean.headers.delete("Cf-Access-Jwt-Assertion");
  clean.headers.delete("Cf-Access-Authenticated-User-Email");
  return clean;
}

const OFFLINE_PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Offline</title><body style="font:18px system-ui;background:#121315;color:#eee;display:grid;place-items:center;min-height:90vh">
<p>This game is offline at the moment. <a style="color:inherit" href="https://games.andrenijman.com/">More games</a></p>`;

export default {
  async fetch(request, env) {
    if (OFFLINE) {
      return new Response(OFFLINE_PAGE, { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    }
    const response = await env.SERVER.fetch(withoutSiteCookies(request));
    if (response.status === 101 || !response.headers.has("Set-Cookie")) return response;
    // A game's cookies stay its own: never set for the other sites.
    const own = new Response(response.body, response);
    own.headers.delete("Set-Cookie");
    for (const c of response.headers.getSetCookie()) {
      if (!SITE_COOKIES.test(c)) own.headers.append("Set-Cookie", c.replace(/;\s*Domain=[^;]*/gi, ""));
    }
    return own;
  },
};
