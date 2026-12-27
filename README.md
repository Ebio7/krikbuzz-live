# Krikbuzz Live 🏏

A live cricket match centre — real-time ball-by-ball feed, predictions, fan chat and an AI match assistant. Built for the "millions open the same screen at the same second" moment.

## Quick start

```bash
npm install
npm run build      # builds the React client into client/dist
npm start          # serves API + WebSocket + static client on :3000
```

Dev mode (client hot-reload proxying to the API):

```bash
npm run dev        # terminal 1 — API on :3000
npm run dev:client # terminal 2 — Vite on :5173
```

Tests (spawns its own server instance on :3456):

```bash
npm test
```

## Environment variables

| Var | Purpose |
|---|---|
| `PORT` | HTTP/WS port (default 3000) |
| `JWT_SECRET` | Auth signing secret (auto-generated & persisted to `data/.jwt-secret` if unset) |
| `ADMIN_EMAILS` | Comma-separated emails that get the `admin` role on signup |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | LLM for commentary, Q&A, moderation (OpenAI-compatible) |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Alternative LLM (Google AI Studio) |
| `GROQ_API_KEY` / `GROQ_MODEL` | Alternative LLM (Groq) |

Without an LLM key everything still works: commentary is generated deterministically from ball data, "Ask the match" answers from stored stats, and moderation uses a blocklist. **The AI never invents numbers** — answers are computed from the database first; the LLM only rewrites grounded facts or refuses.

## Architecture

```
client/            React 18 + Vite, mobile-first, dark "night match" theme
server/
  index.js         Express REST + ws WebSocket hub + static hosting
  engine.js        Ball simulator — 20-over T20, two innings, loops forever
  db.js            node:sqlite (WAL) — users, balls, predictions, chat, state
  auth.js          bcrypt + JWT, fan/admin roles enforced server-side
  ai.js            LLM client + grounded Q&A + moderation guardrails
test/              node:test contract suite (8 tests)
data/              SQLite DB + JWT secret (gitignored)
```

### The live loop

`Engine.step()` runs every ~0.75–1.65 s (well under the 3 s SLA), generates a delivery (dot / 1–6 / wide / no-ball / wicket), persists it with a monotonic `seq`, broadcasts `{type:"ball"}` to every socket on the match, and scores completed-over predictions.

### Realtime & reconnect

- `ws://host/ws?matchId=demo&since=<seq>` — on connect the hub replays every missed ball in `seq` order, then sends `{type:"state"}`, then live balls. Verified by test.
- REST fallback: `GET /api/matches/demo/balls?since=<seq>` for polling clients.
- 25 s heartbeat pings; dead sockets are terminated.

### Predictions

Fans predict the runs bucket (`0-5`, `6-10`, `11+`) for the next over. The window is open between overs and locks the moment the over starts (server-enforced). One prediction per fan per over (DB unique constraint). Scoring: **+10 exact bucket, +3 adjacent bucket**, applied when the over completes. Live leaderboard endpoint.

### Chat

Per-match realtime chat broadcast over WS. Rate limit: 5 messages / 10 s per user (429). AI moderation: blocklist + optional LLM verdict → HTTP 422.

### Ask the match

Intent-matched deterministic answers (score, top scorer, best bowler, target, last over, partnership, wickets) computed purely from stored balls. Anything else goes to the LLM with a strict "answer only from these facts, else say you don't have the data" system prompt — guardrailed against hallucination.

## API contract

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{status:"ok"}` |
| `POST /api/auth/signup` `/login` | `{token, user}`; Bearer auth |
| `GET /api/matches` | match list + live state |
| `GET /api/matches/:id/state` | scoreboard (runs, wickets, overs, RR, target, pair) |
| `GET /api/matches/:id/balls?since=` | replay feed |
| `GET /api/matches/:id/scorecard` | full batting card |
| `POST /api/matches/:id/predictions` | `{innings, over, bucket}` — 409 when locked |
| `GET /api/matches/:id/leaderboard` | points, ranked |
| `GET /api/matches/:id/my-predictions` | personal history |
| `POST/GET /api/matches/:id/chat` | realtime fan chat |
| `POST /api/matches/:id/ask` | `{answer}` grounded Q&A |
| `POST /api/matches/:id/simulate` | admin only — fast-forward balls |
| `GET /api/admin/status` | admin — engine + LLM status |
| `WS /ws?matchId=&since=` | ball/state/chat/match events |

## Scaling notes (what breaks first at 100k fans)

1. **Single Node process** — the WS hub is in-memory per instance. First bottleneck: one event loop + one SQLite writer. Fix path: Redis pub/sub fan-out (the `broadcast()` seam is already isolated), Postgres, and multiple stateless API replicas.
2. **SQLite writes** — every ball is a write; fine at demo scale, would need batching/queueing at volume.
3. **Per-ball `api.state` refetch in the client** — at 100k clients that's 100k req/s; the ball payload already embeds `score`, so the client should trust it and only poll state on reconnect.
4. **LLM commentary** — already async and non-blocking; at scale make it a queue worker.

## Walkthrough answers

- **Reconnect:** client sends `since=<last seq>`; hub replays `balls WHERE seq > since ORDER BY seq` then attaches to live broadcast — no missed ball, ordering guaranteed by monotonic seq.
- **No invented stats:** deterministic intent layer answers from SQL aggregates only; LLM receives a JSON facts blob and a system prompt forbidding invention, with a fixed refusal string as fallback.
- **100k fans:** see scaling notes above — Redis pub/sub + horizontal replicas is the designed next step.
