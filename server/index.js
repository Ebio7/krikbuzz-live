import express from 'express';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { db } from './db.js';
import { signup, login, authMiddleware, optionalAuth, requireAdmin, httpError } from './auth.js';
import { Engine, getEngine } from './engine.js';
import { moderateChat, askMatch, buildMatchContext, enhanceCommentary, llmAvailable } from './ai.js';

const PORT = process.env.PORT || 3000;
const MATCH_ID = 'demo';
const app = express();
app.use(express.json({ limit: '100kb' }));

// ---------------- REST ----------------
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

app.post('/api/auth/signup', (req, res) => {
  try { res.json(signup(req.body || {})); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.post('/api/auth/login', (req, res) => {
  try { res.json(login(req.body || {})); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/me', authMiddleware, (req, res) => res.json({ user: req.user }));

function getMatchOr404(req, res) {
  const row = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
  if (!row) { res.status(404).json({ error: 'Match not found' }); return null; }
  return row;
}

app.get('/api/matches', (_req, res) => {
  const engine = getEngine();
  const rows = db.prepare('SELECT id, match_number, team1, team2, overs_per_innings, status FROM matches ORDER BY created_at DESC LIMIT 10').all();
  const out = rows.map((m) => ({
    id: m.id,
    matchNumber: m.match_number,
    team1: m.team1,
    team2: m.team2,
    oversPerInnings: m.overs_per_innings,
    status: m.status,
    live: engine ? engine.state() : null,
  }));
  res.json({ matches: out });
});

app.get('/api/matches/:id/state', (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  res.json({ state: engine ? engine.state() : null });
});

app.get('/api/matches/:id/balls', (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  const limit = Math.min(500, parseInt(req.query.limit, 10) || 200);
  const balls = db.prepare(
    `SELECT seq, match_id, match_number, innings, over_num AS over, ball_in_over AS ball,
            batter, bowler, runs, legal, is_wicket, extra, commentary, created_at
     FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
  ).all(req.params.id, since, limit);
  res.json({ balls });
});

// full scorecard for a match number
app.get('/api/matches/:id/scorecard', (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const mn = parseInt(req.query.matchNumber, 10) || getEngine()?.s.matchNumber;
  const innings = [1, 2].map((inn) => {
    const batters = db.prepare(
      `SELECT batter AS name,
              SUM(runs) AS runs,
              SUM(CASE WHEN legal=1 THEN 1 ELSE 0 END) AS balls,
              SUM(CASE WHEN runs=4 THEN 1 ELSE 0 END) AS fours,
              SUM(CASE WHEN runs=6 THEN 1 ELSE 0 END) AS sixes,
              MAX(is_wicket) AS out
       FROM balls WHERE match_id=? AND match_number=? AND innings=?
       GROUP BY batter ORDER BY runs DESC`
    ).all(req.params.id, mn, inn);
    const tot = db.prepare(
      `SELECT COALESCE(SUM(runs),0) AS runs, SUM(legal) AS legalBalls, SUM(is_wicket) AS wickets
       FROM balls WHERE match_id=? AND match_number=? AND innings=?`
    ).get(req.params.id, mn, inn);
    const overs = Math.floor((tot.legalBalls || 0) / 6);
    const b = (tot.legalBalls || 0) % 6;
    return { innings: inn, runs: tot.runs, wickets: tot.wickets, overs: `${overs}.${b}`, batters };
  });
  res.json({ matchNumber: mn, innings });
});

// ---------------- predictions ----------------
const BUCKETS = new Set(['0-5', '6-10', '11+']);

app.post('/api/matches/:id/predictions', authMiddleware, (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  const { innings, over, bucket } = req.body || {};
  const i = parseInt(innings, 10), o = parseInt(over, 10);
  if (!BUCKETS.has(bucket)) return res.status(400).json({ error: 'bucket must be 0-5, 6-10 or 11+' });
  const open = engine.predictionsOpenFor();
  if (!open) return res.status(409).json({ error: 'Predictions are closed — no upcoming over' });
  if (i !== open.innings || o !== open.over) {
    return res.status(409).json({ error: `Predictions are open for over ${open.over} of innings ${open.innings} only (over locked once it starts)` });
  }
  try {
    const info = db.prepare(
      `INSERT INTO predictions (user_id, match_id, match_number, innings, over_num, bucket)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(req.user.id, req.params.id, open.matchNumber, i, o, bucket);
    res.json({ ok: true, id: Number(info.lastInsertRowid), prediction: { innings: i, over: o, bucket } });
  } catch {
    res.status(409).json({ error: 'You already predicted for this over' });
  }
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  const mn = engine ? engine.s.matchNumber : 1;
  const rows = db.prepare(
    `SELECT u.id, u.name, u.email,
            COALESCE(SUM(p.points),0) AS points,
            COUNT(p.id) AS predictions
     FROM users u
     LEFT JOIN predictions p ON p.user_id = u.id AND p.match_id = ? AND p.match_number = ?
     WHERE EXISTS (SELECT 1 FROM predictions px WHERE px.user_id = u.id AND px.match_id = ? AND px.match_number = ?)
     GROUP BY u.id ORDER BY points DESC, u.name ASC LIMIT 100`
  ).all(req.params.id, mn, req.params.id, mn);
  res.json({
    matchNumber: mn,
    leaderboard: rows.map((r, idx) => ({ rank: idx + 1, id: r.id, name: r.name, points: r.points, predictions: r.predictions })),
  });
});

app.get('/api/matches/:id/my-predictions', authMiddleware, (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  const mn = engine ? engine.s.matchNumber : 1;
  const rows = db.prepare(
    'SELECT innings, over_num AS over, bucket, points, scored FROM predictions WHERE user_id=? AND match_id=? AND match_number=? ORDER BY innings, over_num'
  ).all(req.user.id, req.params.id, mn);
  res.json({ predictions: rows });
});

// ---------------- chat ----------------
const chatWindows = new Map(); // userId -> timestamps
const CHAT_LIMIT = 5, CHAT_WINDOW_MS = 10000;

app.post('/api/matches/:id/chat', authMiddleware, async (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const text = String(req.body?.text || '').trim();
  // rate limit
  const now = Date.now();
  const arr = (chatWindows.get(req.user.id) || []).filter((t) => now - t < CHAT_WINDOW_MS);
  if (arr.length >= CHAT_LIMIT) {
    chatWindows.set(req.user.id, arr);
    return res.status(429).json({ error: 'Slow down — max 5 messages per 10 seconds' });
  }
  arr.push(now);
  chatWindows.set(req.user.id, arr);

  const verdict = await moderateChat(text, req.user.name);
  if (!verdict.ok) {
    const msg = verdict.reason === 'too_long' ? 'Message too long (max 280 chars)' : 'Message blocked by moderation';
    return res.status(422).json({ error: msg, reason: verdict.reason });
  }

  const info = db.prepare(
    'INSERT INTO chat (user_id, match_id, name, text) VALUES (?, ?, ?, ?)'
  ).run(req.user.id, req.params.id, req.user.name, text);
  const msg = { type: 'chat', id: Number(info.lastInsertRowid), name: req.user.name, text, ts: Date.now() };
  broadcast(req.params.id, msg);
  res.json({ ok: true, message: msg });
});

app.get('/api/matches/:id/chat', (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const rows = db.prepare(
    'SELECT id, name, text, created_at FROM chat WHERE match_id = ? ORDER BY id DESC LIMIT 50'
  ).all(req.params.id).reverse();
  res.json({ messages: rows });
});

// ---------------- ask ----------------
app.post('/api/matches/:id/ask', optionalAuth, async (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  const ctx = buildMatchContext(db, engine);
  const { answer } = await askMatch(req.body?.question || '', ctx);
  res.json({ answer });
});

// ---------------- simulate (admin) ----------------
app.post('/api/matches/:id/simulate', authMiddleware, requireAdmin, (req, res) => {
  if (!getMatchOr404(req, res)) return;
  const engine = getEngine();
  const n = Math.min(10, Math.max(1, parseInt(req.body?.balls, 10) || 1));
  const produced = [];
  for (let i = 0; i < n; i++) {
    const b = engine.step();
    if (b) produced.push(b);
    else break;
  }
  res.json({ ok: true, produced: produced.length, state: engine.state() });
});

app.get('/api/admin/status', authMiddleware, requireAdmin, (_req, res) => {
  res.json({ llm: llmAvailable(), engine: getEngine()?.state() || null });
});

// ---------------- error handler ----------------
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json({ error: err.message || 'Server error' });
});

// ---------------- WebSocket hub ----------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const matchClients = new Map(); // matchId -> Set<ws>

function broadcast(matchId, msg) {
  const set = matchClients.get(matchId);
  if (!set) return;
  const data = JSON.stringify(msg);
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) ws.send(data);
  }
}

function getBallsAfter(matchId, since, limit = 500) {
  return db.prepare(
    `SELECT seq, match_id, match_number, innings, over_num AS over, ball_in_over AS ball,
            batter, bowler, runs, legal, is_wicket, extra, commentary, created_at
     FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
  ).all(matchId, since, limit);
}

function shapeBall(b) {
  return {
    type: 'ball',
    seq: b.seq,
    matchId: b.match_id,
    matchNumber: b.match_number,
    innings: b.innings,
    over: b.over,
    ball: b.ball,
    batter: b.batter,
    bowler: b.bowler,
    runs: b.runs,
    legal: b.legal,
    isWicket: b.is_wicket,
    extra: b.extra,
    commentary: b.commentary,
    createdAt: b.created_at,
  };
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const matchId = url.searchParams.get('matchId') || MATCH_ID;
  const since = Math.max(0, parseInt(url.searchParams.get('since'), 10) || 0);

  if (!matchClients.has(matchId)) matchClients.set(matchId, new Set());
  matchClients.get(matchId).add(ws);

  // 1) replay missed balls in order
  const missed = getBallsAfter(matchId, since);
  for (const b of missed) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(shapeBall(b)));
  }
  // 2) send current state so the client can render instantly
  const engine = getEngine();
  if (engine && ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ type: 'state', state: engine.state() }));
  }

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => matchClients.get(matchId)?.delete(ws));
  ws.on('error', () => matchClients.get(matchId)?.delete(ws));
});

// heartbeat
setInterval(() => {
  for (const set of matchClients.values()) {
    for (const ws of set) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 25000);

// ---------------- boot ----------------
const engine = new Engine((msg) => broadcast(MATCH_ID, msg));
engine.start();

// async LLM commentary upgrade — never blocks the feed
enhanceCommentary.lastSeq = 0;
const commentaryPoll = setInterval(async () => {
  const row = db.prepare('SELECT seq, commentary FROM balls ORDER BY seq DESC LIMIT 1').get();
  if (!row || row.seq === enhanceCommentary.lastSeq) return;
  enhanceCommentary.lastSeq = row.seq;
  if (!llmAvailable()) return;
  const ball = db.prepare('SELECT * FROM balls WHERE seq = ?').get(row.seq);
  if (!ball || ball.commentary.startsWith('AI:')) return;
  const fake = {
    over: ball.over_num, ball: ball.ball_in_over, batter: ball.batter, bowler: ball.bowler,
    runs: ball.runs, extra: ball.extra, isWicket: ball.is_wicket,
    score: { runs: 0, wickets: 0 },
  };
  // fetch real score at that seq for context
  const sc = db.prepare(
    `SELECT COALESCE(SUM(runs),0) r, COALESCE(SUM(is_wicket),0) w FROM balls WHERE match_id='demo' AND seq <= ?`
  ).get(ball.seq);
  fake.score = { runs: sc.r, wickets: sc.w };
  const line = await enhanceCommentary(fake);
  if (line) {
    db.prepare("UPDATE balls SET commentary = ? WHERE seq = ?").run(`AI: ${line}`, ball.seq);
    broadcast(MATCH_ID, { type: 'commentary_update', seq: ball.seq, commentary: `AI: ${line}` });
  }
}, 4000);

server.listen(PORT, () => {
  console.log(`Krikbuzz Live running on http://localhost:${PORT}`);
  console.log(`WebSocket: ws://localhost:${PORT}/ws?matchId=${MATCH_ID}`);
  console.log(`LLM commentary/Q&A: ${llmAvailable() ? 'enabled' : 'rule-based fallback (set OPENROUTER_API_KEY / GEMINI_API_KEY / GROQ_API_KEY)'}`);
});

// serve built client
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
}
