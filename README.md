# CROW HUNTER

**An interactive cartoon game for YouTube livestreams, built for a 1920×1080 OBS Browser Source.**

CROW HUNTER includes a React/TypeScript control room, an HTML5 Canvas game renderer, a Node.js/TypeScript event server, SQLite persistence, WebSocket delivery, OAuth 2.0, YouTube Data API polling, synthesized sound effects, and a queued animation system. No image or audio assets are downloaded at runtime.

---

## Important: what YouTube actually exposes

CROW HUNTER does **not** pretend that simulated events are real YouTube events.

| Game event | Real integration used | Limitations |
|---|---|---|
| Subscriber effect | Positive delta of the authorized channel's `channels.statistics.subscriberCount` | YouTube does not expose new-subscriber identities through the Live Chat API. The game shows **“NEW SUBSCRIBER”** without a username. Counts can be delayed, hidden, or rounded by YouTube. |
| Channel membership effect | `liveChatMessages.list` with `newSponsorEvent` | This is a **channel membership**, not a normal subscription. Real member display names are used when supplied. It has a separate toggle and label. |
| Like effect | Positive delta of `videos.statistics.likeCount` for the selected broadcast | There is no individual “new like” live-chat event or liker identity. Only cumulative count increases are processed. If YouTube omits `likeCount`, the dashboard reports it unavailable. |
| Test subscriber / test like | Local, explicitly labelled simulated events | Always prefixed/labelled `TEST`. A test subscriber causes exactly 3 eliminations; a test like causes exactly 1. |

The first time a stream is selected, the current like and subscriber counts become the **baseline**. Existing counts are never replayed. Baselines and live-chat page tokens are stored in SQLite, so reconnects do not replay processed events.

If your channel has hidden its subscriber count, real subscriber effects are unavailable; use the dashboard diagnostics rather than expecting a username event. Channel memberships remain a supported real alternative where available.

---

## Features

- 1920×1080, 16:9 cartoon cornfield with animated clouds, wind, corn, crows, feathers, and particles.
- Original black stickman hunter with white eyes, an AK-inspired cartoon prop, smooth aiming, recoil, muzzle flash, shells, breathing, and reload animation.
- Crows fly, flap, perch, change direction, and have unique runtime IDs.
- Server-side event queue: rapid subscribers/likes perform sequentially, not chaotically.
- Persistent event IDs and elimination IDs for deduplication.
- Renderer acknowledgement protocol with resume progress. A reconnect does not repeat already-recorded shots.
- Pending events remain queued while no renderer is connected.
- OAuth tokens stay on the server; optional AES-256-GCM token encryption.
- Optional dashboard admin token and request validation/rate limits.
- Channel logo upload with aspect-ratio-preserving display.
- Synthesized Web Audio rifle, reload, crow, notification, elimination, and wind sounds. No firing loop.
- `/overlay` for OBS and `/dashboard` for configuration, diagnostics, testing, and a live preview using the same renderer.
- Test mode and production mode.
- SQLite storage using Node's built-in `node:sqlite` (no native npm database module).

---

## Requirements

- **Node.js 22.5 or newer** (Node 22 LTS recommended). `node:sqlite` is used; Node may print an `ExperimentalWarning` on some 22.x releases.
- npm 10+.
- A Google Cloud project with **YouTube Data API v3** enabled if using real events.
- OBS Studio 28+ recommended (OBS 30+ preferred for current Chromium/WebAudio behavior).

---

## Quick start

```bash
# 1. Install dependencies
npm install

# 2. Create local configuration
cp .env.example .env

# 3. Start backend (:3001) and Vite dashboard (:5173)
npm run dev
```

Open:

- Dashboard: <http://localhost:5173/dashboard>
- OBS overlay: <http://localhost:5173/overlay> (development)
- Backend health: <http://localhost:3001/api/health>

For a production build on one port:

```bash
npm run build
# Set NODE_ENV=production in .env first
npm start
```

Then open <http://localhost:3001/dashboard> and <http://localhost:3001/overlay>.

The server also serves `client/dist` automatically when a production build exists.

---

## Environment variables

Copy `.env.example` to `.env`. Never commit `.env`.

| Variable | Required | Description |
|---|---:|---|
| `NODE_ENV` | No | `development` or `production`. |
| `HOST` | No | Bind address. Default `127.0.0.1`; use `0.0.0.0` only on a trusted network or behind a reverse proxy. |
| `PORT` | No | Backend/production port, default `3001`. |
| `APP_BASE_URL` | Yes for OAuth | Public backend URL without a trailing slash. |
| `FRONTEND_BASE_URL` | No | Dashboard URL. Defaults to Vite's `http://localhost:5173` in development and `APP_BASE_URL` in production. |
| `GOOGLE_CLIENT_ID` | For real events | OAuth **Web application** client ID. Never exposed through frontend state. |
| `GOOGLE_CLIENT_SECRET` | For real events | OAuth client secret. Server-only. |
| `GOOGLE_REDIRECT_URI` | For real events | Must exactly match the Google Cloud redirect URI, normally `http://localhost:3001/api/auth/callback`. |
| `TOKEN_ENCRYPTION_KEY` | Recommended | 32 random bytes in base64 or hex. Generate with `openssl rand -base64 32`. Encrypts stored OAuth tokens with AES-256-GCM. |
| `ADMIN_TOKEN` | Recommended | Protects dashboard mutations and stream/API configuration. The OBS overlay remains read-only and public for local use. |
| `APP_MODE` | No | Initial mode: `test` or `production`. |
| `ALLOW_TEST_EVENTS` | No | Set `true` to allow explicitly simulated test endpoints while the UI is in production mode. Default `false`. |
| `DATABASE_PATH` | No | SQLite path, default `./data/crow-hunter.sqlite`. |
| `UPLOAD_DIR` | No | Logo directory, default `./uploads`. |
| `CORS_ORIGINS` | No | Comma-separated development origins allowed to call the API. |
| `LOG_LEVEL` | No | Pino log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`. |

Generate an encryption key:

```bash
openssl rand -base64 32
```

If `TOKEN_ENCRYPTION_KEY` is empty, tokens are stored with a `plain:` prefix in the local database and the server logs a production warning. Set a key before connecting a real channel.

---

## YouTube OAuth setup

1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Create/select a project.
3. Enable **YouTube Data API v3** under **APIs & Services → Library**.
4. Configure the **OAuth consent screen**:
   - Choose **External** unless this is a Google Workspace-only internal deployment.
   - Add your app name and support email.
   - Add the YouTube account that owns the channel as a test user while the app is in Testing.
   - For long-running unattended streams, understand Google's Testing-token expiry and publish/verify the app as required by Google.
5. Create **OAuth client ID → Web application** credentials.
6. Add the authorized redirect URI exactly:

   ```text
   http://localhost:3001/api/auth/callback
   ```

   For a remote deployment, use the HTTPS URL of your server and set `GOOGLE_REDIRECT_URI` to the same value.

7. Put the client ID/secret in `.env`, then restart the server.
8. Open `/dashboard`, unlock it with `ADMIN_TOKEN` if configured, and click **Connect YouTube**.
9. Return to the dashboard, refresh the broadcast list, select an active/upcoming broadcast with chat, and click **Use selected livestream**.
10. Click **Verify**. The capability list shows whether chat, like counts, and subscriber counts are actually available.

Requested OAuth scope:

```text
https://www.googleapis.com/auth/youtube.readonly
```

Only read access is requested. CROW HUNTER cannot send chat messages, modify the channel, or access the stream key.

### Connection behavior

- Live chat uses the API's recommended polling interval (bounded to 3–30 seconds).
- Video statistics are polled every 30 seconds; channel statistics approximately every 60 seconds.
- Network errors use exponential backoff with jitter, capped at five minutes.
- Expired/invalid page tokens reset to a fresh baseline instead of replaying old chat history.
- Reconnect preserves the selected stream and persisted counters.
- OAuth refresh tokens are handled by `googleapis` and saved server-side.
- YouTube API quota/errors are shown in the dashboard and system log.

---

## OBS Studio setup

1. In OBS, add **Sources → Browser**.
2. Set:

   | Setting | Value |
   |---|---|
   | URL | `http://localhost:3001/overlay` |
   | Width | `1920` |
   | Height | `1080` |
   | FPS | `60` (or "Use custom frame rate" = 60) |
   | CSS | Leave the default; no extra CSS is required |

3. Enable **Control audio via OBS** if you want to mix game audio in OBS.
4. If Chromium blocks autoplay in your OBS build, add this OBS launch flag:

   ```text
   --autoplay-policy=no-user-gesture-required
   ```

   Alternatively, click the dashboard preview once to unlock browser audio. The overlay also unlocks audio on its first pointer/keyboard interaction.

5. Keep the Node server running for the entire stream.
6. Use **Refresh cache of current page** after changing logo/settings if an old OBS page was cached.

### Transparent background

Enable **Transparent sky (OBS)** in the dashboard. The sky, sun, and clouds are omitted and the page background becomes transparent; the cornfield, hunter, crows, and HUD remain visible. For a game-only overlay without counters, disable **Show HUD** as well.

### Remote OBS

If OBS runs on another machine, bind the server to a trusted LAN address (`HOST=0.0.0.0`), restrict it with a firewall/reverse proxy, and use the server's LAN URL in OBS. Do not expose an unprotected dashboard directly to the internet.

---

## Dashboard guide

### Live preview

The preview is the actual Canvas renderer, not a screenshot. It receives the same queued WebSocket events as OBS.

### Test the hunt

- **Test subscriber**: queues exactly three eliminations and displays a `[TEST]` name.
- **Test like**: queues exactly one elimination.
- Test events are disabled in production mode unless `ALLOW_TEST_EVENTS=true` or you switch the dashboard back to Test mode.
- Resetting stats resets crows/events, not the current YouTube baseline counters.

### Settings

- Master, rifle, elimination, notification, and ambience volumes.
- Animation speed (0.5×–2×).
- Maximum active crows (1–20).
- Subscriber, membership, and like effect toggles.
- HUD and transparent-sky toggles.
- Test/production mode.

Settings are saved in SQLite and pushed to connected overlays in real time.

### Event activity

The **Events** tab shows normalized event IDs, source, count, and status (`pending`, `active`, `done`, `failed`). The **System log** shows OAuth, polling, retry, settings, and queue diagnostics.

---

## Event reliability design

1. **Normalization** — every real/test event receives a stable unique ID.
2. **Deduplication** — `events.id` is a SQLite primary key. Chat message IDs, like-count generations, subscriber-count generations, and idempotency keys prevent duplicate insertion.
3. **Persistent baselines** — like/subscriber counters and chat page tokens are saved per broadcast.
4. **Backend queue** — only one performance is dispatched at a time. Additional events wait in SQLite.
5. **Renderer acknowledgement** — the overlay sends `event:complete` after the last elimination. The server then advances after a short pacing delay.
6. **Durable eliminations** — each shot has a deterministic ID (`eventId:shot:index`). Replayed shots cannot increment the crow counter twice.
7. **Resume progress** — if OBS disconnects mid-performance, the next dispatch includes the number of durably recorded eliminations and resumes from there.
8. **Retry/backoff** — renderer timeouts and YouTube polling failures retry with bounded exponential backoff. Repeatedly unacknowledged events are marked failed rather than blocking the queue forever.
9. **No renderer** — events stay pending instead of being discarded.

Test events use the `Idempotency-Key` header. Repeating the same key returns the existing event instead of enqueueing another one.

---

## API overview

Public read-only endpoints (needed by OBS):

```text
GET  /api/health
GET  /api/state
GET  /api/settings
GET  /api/events?limit=100
GET  /api/activity?limit=100
GET  /api/auth/status
WS   /ws
```

Protected dashboard endpoints (Bearer `ADMIN_TOKEN` when configured):

```text
GET     /api/admin/verify
GET     /api/auth/url
POST    /api/auth/disconnect
GET     /api/streams
POST    /api/streams/select
POST    /api/streams/reconnect
POST    /api/streams/verify
PUT     /api/settings
POST    /api/logo
DELETE  /api/logo
POST    /api/test/subscriber
POST    /api/test/like
POST    /api/stats/reset
```

OAuth callback (validated with one-time state):

```text
GET /api/auth/callback
```

WebSocket client messages:

```json
{ "type": "hello", "role": "overlay" }
{ "type": "event:complete", "eventId": "..." }
{ "type": "crow:eliminated", "eventId": "...", "eliminationId": "...:shot:0" }
```

---

## Development and tests

```bash
npm run typecheck   # strict TypeScript checks for server and client
npm test            # SQLite deduplication/order/statistics tests
npm run build       # production frontend + backend build
```

A small integration test can be run against a live local server with a WebSocket renderer; the test API returns `queued: true` once and `queued: false` for a repeated idempotency key.

### Project structure

```text
├── client/
│   ├── src/game/          # Canvas engine, crow/hunter animation, Web Audio
│   ├── src/components/    # Game surface and HUD
│   ├── src/routes/        # /overlay and /dashboard
│   ├── src/lib/           # API and reconnecting WebSocket hook
│   └── src/styles.css
├── server/
│   ├── src/index.ts       # HTTP/WebSocket entry point and shutdown
│   ├── src/app.ts         # Express routes, uploads, validation, security
│   ├── src/youtube.ts     # OAuth, stream selection, polling, backoff
│   ├── src/events.ts      # Durable sequential event dispatcher
│   ├── src/realtime.ts    # WebSocket protocol and deduplication
│   ├── src/db.ts          # SQLite schema and persistence
│   └── src/crypto.ts      # Optional OAuth token encryption
├── .env.example
└── README.md
```

---

## Cloudflare deployment (Pages + Worker + Durable Object)

The `/worker` build packages the same overlay/dashboard SPA for Cloudflare's edge.

**Architecture:** Cloudflare Pages serves `client/dist` as static assets with SPA fallback. A single `CrowHunterDurableObject` (`crow-hunter`) bound as `CROW_HUNTER_DO` owns all state: DO SQLite (`ctx.storage.sql`) replaces `node:sqlite`, Hibernation WebSockets (`ctx.acceptWebSocket`/`webSocketMessage`/`webSocketClose`) preserve the `hello`/`event:complete`/`crow:eliminated`/`completedKills` contract on `wss://<host>/ws` so `client/src/lib/useRealtime.ts` stays unchanged (same-origin `wss://${location.host}/ws`), and a DO alarm chain replaces `setInterval` polling. YouTube chat uses `fetch` to `liveChatMessages.list` with the API's `pollingIntervalMillis` bounded 3–30 s; video stats every ~30 s and channel stats ~60 s, with 5-minute capped exponential backoff, baseline-on-first-select, and `pageToken` persisted per-broadcast so reconnects do not replay. Logos store in R2 (`crow-hunter-logos`) with DO-storage fallback; OAuth tokens are sealed with WebCrypto AES-GCM (`TOKEN_ENCRYPTION_KEY`) staying `plain:`/`enc:v1:` compatible.

```bash
# 1. Build the SPA (same output Pages will serve)
npm run build

# 2. Configure Worker (worker/wrangler.toml already points assets at ../client/dist)
cd worker
npm install

# 3. Set secrets (never commit these)
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REDIRECT_URI   # e.g. https://crow-hunter.example.workers.dev/api/auth/callback
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put TOKEN_ENCRYPTION_KEY # `openssl rand -base64 32`
# Optional: npx wrangler secret put APP_BASE_URL  # public Worker URL
# Optional: npx wrangler secret put FRONTEND_BASE_URL

# 4. Dry-run / deploy
npx wrangler deploy --dry-run
npx wrangler deploy
```

Required vars/secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `ADMIN_TOKEN`, `APP_MODE=production` (in `wrangler.toml`). Create the R2 bucket once: `npx wrangler r2 bucket create crow-hunter-logos`. Validate after deploy: `GET /api/health` → 200, `/dashboard` and `/overlay` load, `POST /api/test/subscriber` yields 3 kills then `POST /api/test/like` yields 1 with the same `Idempotency-Key` deduplicated, WebSocket reconnect resumes with correct `completedKills`, and selecting/deselecting a stream starts/stops alarms (no `googleapis`/`node:sqlite`/`multer` disk in the bundle; `wrangler deploy --dry-run` must show Durable Object + R2 + Assets).
## Production checklist

- [ ] `NODE_ENV=production`
- [ ] Strong `ADMIN_TOKEN`
- [ ] Random 32-byte `TOKEN_ENCRYPTION_KEY`
- [ ] HTTPS reverse proxy for any non-local deployment
- [ ] Exact HTTPS OAuth redirect URI in Google Cloud and `.env`
- [ ] `APP_BASE_URL` and `FRONTEND_BASE_URL` match the public URL
- [ ] Firewall restricts access to trusted OBS/admin machines
- [ ] Database and upload directories are on persistent storage and backed up
- [ ] Google OAuth consent screen is suitable for long-running use
- [ ] Real connection shows **Verify** success and capability diagnostics
- [ ] OBS source is 1920×1080 at 60 FPS and audio is monitored
- [ ] Test mode is disabled for the real broadcast unless deliberately rehearsing

---

## Troubleshooting

**“OAuth credentials required”**  
Set both Google variables in `.env` and restart. Ensure YouTube Data API v3 is enabled.

**`redirect_uri_mismatch`**  
The URI in Google Cloud must exactly match `GOOGLE_REDIRECT_URI`, including scheme, host, port, path, and trailing slash.

**No broadcasts appear**  
The authorized account must own/manage the channel and broadcasts. Create an active/upcoming YouTube Live Control Room event first, then refresh.

**“This broadcast has no accessible live chat”**  
Choose a broadcast with live chat enabled and an accessible `liveChatId`.

**Subscriber button works but real subscriber usernames do not appear**  
This is an API limitation, not a rendering fault. YouTube does not provide new-subscriber identities here. Subscriber-count increases can trigger anonymous effects when the count is visible.

**Like count does not move**  
Confirm the selected video exposes `statistics.likeCount`; some videos/regions/privacy configurations do not. Only positive changes after the baseline are processed.

**No audio in OBS**  
Enable “Control audio via OBS”, check mixer volumes, and use `--autoplay-policy=no-user-gesture-required` if necessary. Browser audio requires an initial user gesture in some environments.

**Overlay is transparent but OBS shows black**  
Ensure the OBS source itself is not sitting above an opaque color source. The game intentionally leaves only the sky transparent; disable HUD for a clean character/corn overlay.

**Node prints `ExperimentalWarning: SQLite`**  
Expected on Node versions where `node:sqlite` is experimental. It is informational.

**Events wait forever**  
Open `/overlay` or the dashboard preview. Events intentionally remain pending until a renderer connects. Check `/api/health` and the System log for renderer acknowledgement errors.

---

## License and assets

Application source is provided for this project. The hunter, crows, scenery, particles, and all sound effects are generated in code; there are no third-party art, sound, or font runtime dependencies.

