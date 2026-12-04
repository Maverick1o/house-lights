# House Lights

iPhone web app for controlling the family's LIFX lights across several houses. Passkey (Face ID) sign-in; each person only reaches the houses they were invited to. Houses share a library of patterns, colors and schedules, and the app supports motions (Wave, Comet, Shimmer and others) across light strips.

- Repo: `Maverick1o/house-lights` (GitHub), branch `main`. On Kevin's Mac it's at `~/house-lights/lifx-family-lights`.

- Live: https://house-lights-sigma.vercel.app (Vercel Hobby)
- Storage: Upstash Redis (passkeys, sessions, invites, synced settings)
- Schedules: an Upstash QStash schedule calls `/api/cron/tick` every 5 minutes
- See `README.md` for environment variables

## Layout

- `public/`: the static app. `app.js` is a small loader, `main.js` is the app, and `public/shared/` (`patterns.js`, `schedule-core.js`) is shared with the server.
- `api/handler.js`: the one Vercel Function; `vercel.json` sends `/api/*` to it.
- `lib/server.js`: routes, auth, houses and schedules. `lib/store.js` wraps Redis.
- `index.html` at the repo root only forwards the old GitHub Pages address.

## Commands (Node 22)

- `npm test`: backend tests, including a simulated Face ID authenticator.
- `node test/dev-server.js`: full app on http://localhost:8787 with fake LIFX accounts.
- `./bump-version.sh <version>` (e.g. `2026.12.04-1`): run after changing app files so phones load fresh copies. It updates every `?v=` and version string in step.

## Things to keep

- One LIFX token per house in env vars named `LIFX_TOKEN_<HOUSE>`; tokens never reach the browser.
- The Content-Security-Policy in `vercel.json` allows only same-origin scripts and connections. Keep it that way.
- Redeploy after changing environment variables.
