// Contract tests — spawn the server on a test port and verify the API.
// Run: npm test   (requires devDeps only; server uses node:sqlite)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = 3456;
const BASE = `http://localhost:${PORT}`;
let server, token, user;

const j = (r) => r.json();
const post = (p, body, auth = true) =>
  fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(auth && token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

before(async () => {
  server = spawn('node', [path.join(__dirname, '..', 'server', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_EMAILS: 'contract-admin@test.dev' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
});

after(() => server?.kill());

test('health', async () => {
  const r = await fetch(BASE + '/api/health');
  assert.deepEqual(await r.json(), { status: 'ok' });
});

test('auth signup/login/roles', async () => {
  const email = `t${Date.now()}@test.dev`;
  let r = await post('/api/auth/signup', { email, password: 'password1', name: 'Contract Fan' }, false);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.ok(d.token); assert.equal(d.user.role, 'fan');
  token = d.token; user = d.user;

  r = await post('/api/auth/login', { email, password: 'password1' }, false);
  assert.equal(r.status, 200);
  assert.ok((await r.json()).token);

  r = await post('/api/auth/login', { email, password: 'wrong' }, false);
  assert.equal(r.status, 401);

  // admin role via env (signup or login — email may already exist)
  r = await post('/api/auth/signup', { email: 'contract-admin@test.dev', password: 'password1', name: 'Boss' }, false);
  if (r.status === 409) r = await post('/api/auth/login', { email: 'contract-admin@test.dev', password: 'password1' }, false);
  assert.equal((await r.json()).user.role, 'admin');
});

test('matches + sequenced balls', async () => {
  const r = await fetch(BASE + '/api/matches');
  const { matches } = await r.json();
  assert.ok(matches.some((m) => m.id === 'demo'));

  const b = await j(await fetch(BASE + '/api/matches/demo/balls?since=0'));
  assert.ok(b.balls.length > 0);
  const seqs = b.balls.map((x) => x.seq);
  assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), 'seqs increasing');
});

test('websocket replay + live ordering', async () => {
  const all = await j(await fetch(BASE + '/api/matches/demo/balls?since=0&limit=500'));
  const since = all.balls.length ? all.balls[all.balls.length - 1].seq - 2 : 0;
  const msgs = [];
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?matchId=demo&since=${since}`);
    const timer = setTimeout(() => reject(new Error('ws timeout')), 20000);
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'ball') {
        msgs.push(m);
        if (msgs.length >= 5) { clearTimeout(timer); ws.close(); resolve(); }
      }
    });
    ws.on('error', reject);
  });
  const seqs = msgs.map((m) => m.seq);
  assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), 'ws seqs ordered');
  assert.ok(msgs[0].seq > since, 'replay starts after since');
  assert.ok(seqs[0] <= since + 3, 'missed balls replayed first');
});

test('predictions lock + leaderboard', async () => {
  const st = (await j(await fetch(BASE + '/api/matches/demo/state'))).state;
  const open = st.predictionsOpenForOver;
  assert.ok(open, 'prediction window open');

  let r = await post('/api/matches/demo/predictions', { innings: open.innings, over: open.over, bucket: '6-10' });
  assert.equal(r.status, 200);
  r = await post('/api/matches/demo/predictions', { innings: open.innings, over: open.over, bucket: '11+' });
  assert.equal(r.status, 409, 'one prediction per over');
  r = await post('/api/matches/demo/predictions', { innings: open.innings, over: open.over + 3, bucket: '0-5' });
  assert.equal(r.status, 409, 'only next over accepted');
  r = await post('/api/matches/demo/predictions', { innings: open.innings, over: open.over, bucket: 'bogus' });
  assert.equal(r.status, 400, 'invalid bucket rejected');

  const lb = await j(await fetch(BASE + '/api/matches/demo/leaderboard'));
  assert.ok(lb.leaderboard.length >= 1);
  assert.ok(lb.leaderboard[0].points >= 0);
});

test('chat rate limit + moderation', async () => {
  // fresh user to avoid earlier messages
  const email = `chat${Date.now()}@test.dev`;
  const d = await j(await post('/api/auth/signup', { email, password: 'password1', name: 'Chatter' }, false));
  const tok = d.token;
  const send = (text) =>
    fetch(BASE + '/api/matches/demo/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify({ text }),
    });
  for (let i = 0; i < 5; i++) assert.equal((await send(`cheer ${i}`)).status, 200);
  assert.equal((await send('one too many')).status, 429, 'rate limited at 6th');

  const email2 = `mod${Date.now()}@test.dev`;
  const d2 = await j(await post('/api/auth/signup', { email: email2, password: 'password1', name: 'Mod' }, false));
  const r = await fetch(BASE + '/api/matches/demo/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${d2.token}` },
    body: JSON.stringify({ text: 'you are a complete fuckwit' }),
  });
  assert.equal(r.status, 422, 'abuse blocked');
});

test('ask the match is grounded', async () => {
  let r = await post('/api/matches/demo/ask', { question: 'what is the current score?' }, false);
  assert.equal(r.status, 200);
  const { answer } = await r.json();
  assert.ok(/\d+\/\d+/.test(answer), 'score answer contains runs/wickets');

  r = await post('/api/matches/demo/ask', { question: 'who is the top scorer?' }, false);
  const a2 = (await r.json()).answer;
  assert.ok(a2.length > 10);
});

test('simulate is admin only', async () => {
  let r = await post('/api/matches/demo/simulate', { balls: 1 });
  assert.equal(r.status, 403);
  const admin = await j(await post('/api/auth/login', { email: 'contract-admin@test.dev', password: 'password1' }, false));
  r = await fetch(BASE + '/api/matches/demo/simulate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin.token}` },
    body: JSON.stringify({ balls: 2 }),
  });
  assert.equal(r.status, 200);
  assert.ok((await r.json()).produced >= 1);
});
