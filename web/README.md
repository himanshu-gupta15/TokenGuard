# TokenGuard web app

Next.js front end for TokenGuard: the public site, sign-in, the customer app and the super-admin
area. It talks only to its own origin; `/api/*` is proxied to the gateway at `GATEWAY_URL`.

See the main [README](../README.md#web-app) for the pages, how access is checked, and
screenshots, and [DECISIONS.md](../DECISIONS.md) (Phase 9) for why it is built this way.

## Develop

```bash
# from the repo root
npm run emulators          # Firebase Auth Emulator (127.0.0.1:9099)
npm run dev:memory         # gateway on :8787 with in-memory stores + mock provider

# here
cp .env.example .env.local # GATEWAY_URL=http://127.0.0.1:8787, emulator host set
npm install
npm run dev                # http://localhost:3000
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Standalone production build / run it (as the Docker image does) |
| `npm run lint` / `npm run typecheck` | ESLint / route types + `tsc --noEmit` |
| `npm test` | Unit tests (vitest) |
| `npm run e2e` | Playwright end-to-end tests. Starts the Auth Emulator, `dev:memory` and a build with the emulator settings. Reuses ones already running outside CI |
| `npm run screenshots` | Regenerates `../docs/screenshots/` |

## Configuration

| Variable | When | Purpose |
| --- | --- | --- |
| `GATEWAY_URL` | runtime | Where `/api/*` is proxied (default `http://127.0.0.1:8080`) |
| `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | build time | Firebase web config (public by design) |
| `NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST` | build time | Development and tests only: use the Auth Emulator |

Docker: `docker build -t tokenguard-web --build-arg NEXT_PUBLIC_FIREBASE_PROJECT_ID=... web`, then
run with `-e GATEWAY_URL=...` on port 3000.
