// games-hook: GitHub tells this Worker about every push in the organisation,
// and it starts the deploy workflow (.github/workflows/game.yml). The GitHub
// App's webhook secret proves a call is GitHub's. The Worker makes no decision
// about trust: the workflow does, from GitHub's own record.
//
// Secrets: WEBHOOK_SECRET, APP_ID, APP_KEY (the App's key, PKCS#8 PEM).
// Vars: ORG, PLATFORM_REPO.

const encoder = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function signedByGitHub(body, header, secret) {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(header ?? "")?.[1];
  if (!hex || !secret) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), body);
}

/** The repository to deploy for this event, or null. */
export function repoToDeploy(event, payload, org) {
  const repo = payload?.repository;
  if (event !== "push" || !repo || payload.deleted) return null;
  if (repo.owner?.login?.toLowerCase() !== org.toLowerCase()) return null;
  return payload.ref === `refs/heads/${repo.default_branch}` ? repo.name : null;
}

async function github(path, token, init = {}) {
  const res = await fetch(`https://api.github.com/${path}`, {
    ...init,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "User-Agent": "games-hook", "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

async function appToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const part = (o) => b64url(encoder.encode(JSON.stringify(o)));
  const unsigned = `${part({ alg: "RS256", typ: "JWT" })}.${part({ iat: now - 60, exp: now + 300, iss: env.APP_ID })}`;
  const der = Uint8Array.from(atob(env.APP_KEY.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const jwt = `${unsigned}.${b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(unsigned)))}`;
  const { id } = await github(`repos/${env.PLATFORM_REPO}/installation`, jwt);
  // Only what starting a workflow needs, in that one repository.
  const { token } = await github(`app/installations/${id}/access_tokens`, jwt, {
    method: "POST", body: JSON.stringify({ repositories: [env.PLATFORM_REPO.split("/")[1]], permissions: { actions: "write" } }),
  });
  return token;
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") return new Response("games-hook", { status: request.method === "GET" ? 200 : 405 });
    const body = await request.arrayBuffer();
    if (!(await signedByGitHub(body, request.headers.get("X-Hub-Signature-256"), env.WEBHOOK_SECRET))) return new Response("Bad signature", { status: 401 });
    const repo = repoToDeploy(request.headers.get("X-GitHub-Event"), JSON.parse(new TextDecoder().decode(body)), env.ORG);
    if (!repo) return new Response("Nothing to do", { status: 202 });
    try {
      await github(`repos/${env.PLATFORM_REPO}/actions/workflows/game.yml/dispatches`, await appToken(env), {
        method: "POST", body: JSON.stringify({ ref: "main", inputs: { repo } }),
      });
    } catch (error) {
      console.error(error);
      return new Response("Could not start the deploy; the next scan will", { status: 502 });
    }
    return new Response(`Deploying ${repo}`, { status: 202 });
  },
};
