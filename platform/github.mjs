// The few GitHub calls the platform makes.
import { appendFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

export async function gh(path, { method = "GET", body, raw = false, token = process.env.GH_TOKEN, allow = [404] } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://api.github.com/${path}`, {
      method,
      headers: {
        Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "games-platform",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (res.ok) return res.status === 204 ? true : raw ? Buffer.from(await res.arrayBuffer()) : res.json();
    if (allow.includes(res.status)) return null;
    if (attempt < 3 && (res.status >= 500 || res.status === 429)) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    throw new Error(`GitHub ${res.status} for ${method} ${path}: ${(await res.text()).slice(0, 200)}`);
  }
}

export const fileAt = (repo, path, sha) =>
  gh(`repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, { raw: true });

/** Step outputs in the heredoc form, so no value can start another output. */
export function output(values) {
  const end = `END_${randomBytes(12).toString("hex")}`;
  const text = Object.entries(values).map(([k, v]) => `${k}<<${end}\n${v}\n${end}\n`).join("");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
  else console.log(values);
}

export function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  else console.log(text);
}

/** Whether a name already resolves, asked over HTTPS. */
export async function resolves(host) {
  const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, { headers: { Accept: "application/dns-json" } });
  if (!res.ok) throw new Error(`DNS lookup of ${host} failed: ${res.status}`);
  const { Status, Answer } = await res.json();
  if (Status !== 0 && Status !== 3) throw new Error(`DNS lookup of ${host} failed: status ${Status}`);
  return Boolean(Answer?.length);
}
