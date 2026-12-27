# Krikbuzz Live — Architecture

A real-time cricket match centre: live scoreboard, ball-by-ball feed, over predictions, fan chat and a grounded "Ask the match" AI. Any fan would keep it open through a match — every ball reaches every connected client in well under a second, and a fan who loses network catches up without missing a ball.

## High-level

```
┌──────────────────────────────┐         ┌──────────────────────────────────┐
│  React client (mobile-first) │  HTTPS  │  Node server (single process)    │
│  Vite build → client/dist    │◄───────►│  Express REST + ws WebSocket hub │
│  - Live feed / scoreboard    │  WS     │  Engine (ball simulator)         │
│  - Predictions / chat / ask  │ /ws     │  node:sqlite persistence         │
└──────────────────────────────┘         │  AI layer (LLM optional)         │
                                         └──────────────────────────────────┘
```

One deployable unit: `npm run build && npm start` serves the API, the WebSocket endpoint and the static client on one port.

## Components

### `server/engine.js` — the match simulator

The heart of the demo. A deterministic-state machine that produces a plausible T20 between India and Australia:

- **State**: `matchNumber`, `phase` (`innings1 → break → innings2 → completed → next match`), per-innings batting cards (11 players/team), bowler rotation (least-overs first, never twice in an over), strike rotation on odd runs and wickets.
- **Deliveries**: weighted outcome table — dot 30%, 1 run 26%, 2 runs 9%, 3 runs 1.5%, 4 20%, 6 7%, plus ~10% extras (wides/no-balls, which don't consume a legal ball). Wicket probability rises in the chase.
- **Timing**: a self-scheduling `setTimeout` loop at ~0.75–1.65 s per ball — comfortably inside the "one ball every 3 s" contract while feeling alive.
- **Every ball** is inserted into SQLite with a monotonic `seq` (AUTOINCREMENT), broadcast to all sockets, and persisted engine state is checkpointed to `match_state` so a restart resumes mid-match.

### `server/index.js` — REST + WebSocket hub

**REST contract** (all under `/api`):

| Route | Purpose |
|---|---|
| `GET /health` | liveness |
| `POST /auth/signup`, `/auth/login` | bcrypt + JWT (HS256, 7d), `fan`/`admin` roles; admins come from `ADMIN_EMAILS` |
| `GET /matches`, `/matches/:id/state` | match list + scoreboard (runs, wickets, legal-ball overs, RR, target, required RR, partnership, strikers) |
| `GET /matches/:id/balls?since=` | replay feed, `seq > since`, ordered, capped at 500 |
| `GET /matches/:id/scorecard` | per-innings batting card aggregated from balls |
| `POST /matches/:id/predictions` | `{innings, over, bucket}` — validated against the open window, one per fan per over (UNIQUE constraint) |
| `GET /matches/:id/leaderboard`, `/my-predictions` | points + personal history |
| `POST/GET /matches/:id/chat` | realtime chat; 5 msgs / 10 s sliding-window rate limit (429); moderation → 422 |
| `POST /matches/:id/ask` | grounded Q&A |
| `POST /matches/:id/simulate` | admin-only fast-forward (used by tests/demo) |

**WebSocket hub** (`ws://…/ws?matchId=demo&since=<seq>`):

1. On connect: replay `SELECT … WHERE seq > since ORDER BY seq` — every missed ball, in order.
2. Send `{type:"state"}` snapshot so the client renders instantly.
3. Attach to the match's client set; every engine ball is `JSON.stringify` + `send` to all sockets (fan-out is O(clients) in-memory — sub-millisecond for hundreds of clients).
4. 25 s ping/pong heartbeat; dead sockets terminated. Non-ball events (`state`, `chat`, `innings_break`, `match_end`, `match_reset`, `commentary_update`) share the same channel.

### `server/db.js` — persistence

`node:sqlite` (WAL mode) — no native build step, single file in `data/krikbuzz.db`. Tables: `users`, `matches`, `balls` (indexed on `(match_id, seq)`), `predictions` (UNIQUE on user+match+innings+over), `chat`, `match_state` (engine checkpoint + last event). Every ball, prediction, chat message and engine tick is durable.

### `server/ai.js` — grounded AI

Three jobs, one guardrail philosophy — **never invent a number**:

- **Commentary**: instant rule-based line generated from ball fields only (boundary/wicket/dot templates). If an LLM key is configured (OpenRouter → Gemini → Groq), a 4 s poll upgrades the latest ball's commentary asynchronously and pushes `commentary_update` — the live feed is never blocked.
- **Ask the match**: a deterministic intent layer answers score, top scorer, best bowler, target, partnership, last over, wickets — all computed from SQL aggregates over `balls`. Unmatched questions go to the LLM with a JSON facts blob and a system prompt that forbids invention and mandates a fixed refusal. No key → honest refusal message.
- **Moderation**: regex blocklist (profanity variants, URLs) first; optional LLM verdict second. Blocks return HTTP 422.

### `client/` — mobile-first UI

React 18 + Vite. Dark "night match" theme, sticky scoreboard, tabbed views (Live feed / Scorecard / Predict+Leaderboard / Fans chat / Ask), animated ball cards colour-coded by outcome, skeleton loaders, toasts, auth modal, bottom safe-area padding. Realtime via `WebSocket` with exponential-backoff reconnect that sends `since=<lastSeq>`; polling fallback at 3 s when the socket is down. PWA manifest + service worker (app-shell caching; API/WS always network).

## Key flows

**A ball travels:** `engine.step()` → weighted outcome → batter/bowler stats updated → INSERT ball (seq assigned) → `broadcast({type:"ball", …score snapshot})` → every connected fan renders it. Score correctness is guaranteed because the scoreboard is derived from the same `legalBalls`/`score` counters that produced the ball.

**A fan reconnects:** client stores `lastSeq`; on `ws.onclose` it retries with `since=lastSeq`; server replays missed balls then resumes live. REST `/balls?since=` covers non-WS clients.

**A prediction scores:** fans may only predict the single open over (`predictionsOpenFor()` = next over to be bowled). When the engine completes an over it sums `runs` for that `(innings, over)` and awards +10 exact / +3 adjacent bucket, flipping `scored=1`.

## Scaling path (what breaks first at 100k fans)

1. **WS fan-out** — in-memory `Map<matchId, Set<ws>>` on one process. Fix: Redis pub/sub — each instance subscribes to `match:demo` and forwards; the `broadcast()` seam is already a single function.
2. **SQLite single-writer** — one ball write per ~1 s is trivial, but chat + predictions add writes; move to Postgres with a queue.
3. **Client state refetch** — ball payloads already embed the score snapshot; drop the per-ball `/state` poll.
4. **LLM commentary** — already async; becomes a queue worker with caching per ball-type.

## Testing

`npm test` spawns the server on :3456 and runs 8 `node:test` contract tests: health, auth/roles, sequenced balls, WS replay ordering, prediction lock/dedupe, chat rate-limit + 422 moderation, grounded ask, admin-only simulate.

## Deploy

`render.yaml` blueprint included (Render free web service). Any Node host works: `npm install && npm run build && npm start`, `PORT` env respected.
