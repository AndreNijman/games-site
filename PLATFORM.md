# The games platform

Anyone in the `andrenijman-games` organisation can make a repository, add a
`game.yaml`, and have it live at `<repository>.andrenijman.com` with a card on
the hub. The guide for them is the organisation's profile page. This file is
for whoever runs it.

## Who can put games live

[`platform/trust.yaml`](platform/trust.yaml). Edit it and push; it applies to
the next deploy.

- `full`: their pushes go live by themselves.
- `review`: their pushes build, then wait. GitHub notifies Andre; **Review
  deployments** on the run approves or rejects it. Anyone not listed is this.

A version skips approval only when everyone who pushed since the last live
version is `full`. The names come from GitHub's record of who pushed, not from
commits, where anyone can write any name. Merging a pull request counts as the
merger's push. Pushing on top of someone's unapproved work, putting an old version
back and switching the default branch don't get around it.

## What happens on a push

1. GitHub calls the **games-hook** Worker (`platform/hook/`), which starts
   `.github/workflows/game.yml`. `scan.yml` picks up missed ones every 15
   minutes.
2. **Check** reads `game.yaml`, works out the address and decides on approval.
   It runs nothing from the game.
3. **Build** runs the game's install, checks and build. It has no secrets.
4. **Go live** runs in the environment `games-auto` or `games-approval`. The
   address is reserved in `platform/deployed/`, then the game becomes a Worker,
   `game-<name>`. A game with online play gets a second one with no address,
   `game-<name>-server`, for its own code. `platform/lib.mjs` writes both
   configs; a wrangler file in the repository is ignored.
5. **Hub card** records the version in `platform/deployed/`, adds the card to
   `src/data/community.json` and rebuilds the hub.
6. The result shows on the commit in the game's repository.

## What keeps the site safe

- Game repositories hold no secrets and no workflow. Editing one can't skip a
  step, because every step runs here.
- The build can't change the approval decision or the Worker's config: both
  travel as job outputs, not files.
- Every game shares the `andrenijman.com` cookie domain. `platform/entry.js`
  removes the site's login cookies before passing a request to the game's
  server, which runs in a separate Worker so it can't tamper with that. The guard takes admin forms only from the hub's own pages.
- No job here restores an npm cache, because a game's build could have written
  to it.
- An address stays with the repository that first took it. Names on the hub,
  in `reserved`, or already in DNS can't be taken.

Someone with write access to **this** repository can change all of that, so
friends belong in the organisation, not here.

## AI agents

Friends build their games with agents, so the rules are written for those. The
full guide is `AGENTS.md` in the organisation's `.github` repository; each game
carries a short `AGENTS.md` that points to it, and doesn't go live without one.
`platform/try.mjs` runs the deploy's checks on a game before it is pushed.

## By hand

- Redeploy a game: Actions → game → Run workflow, with the repository's name.
- Take one down: `publish: false` in its `game.yaml`. Saved data is kept.
- Release an address: delete the Workers `game-<name>` and
  `game-<name>-server` in Cloudflare (this deletes its saved data) and `platform/deployed/<name>.json`.

## Settings

| Where | Name | What |
|---|---|---|
| Variable | `GAMES_APP_ID` | the GitHub App, installed on the organisation and this repository |
| Environment `games-status` | `GAMES_APP_KEY` | its private key, to report on commits |
| Environments `games-auto`, `games-approval` | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Workers Scripts: Edit on the account; Workers Routes: Edit and Zone: Read on andrenijman.com |
| Worker `games-hook` | `WEBHOOK_SECRET`, `APP_ID`, `APP_KEY` | the App's webhook secret, id and key (PKCS#8) |

All three environments accept only `main`.
