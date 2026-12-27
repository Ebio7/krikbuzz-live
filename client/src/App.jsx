import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, getToken, setToken } from './api.js';

const MATCH_ID = 'demo';
const BUCKETS = ['0-5', '6-10', '11+'];

export default function App() {
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [tab, setTab] = useState('live');
  const [state, setState] = useState(null);
  const [balls, setBalls] = useState([]);
  const [lastSeq, setLastSeq] = useState(0);
  const [wsStatus, setWsStatus] = useState('connecting');
  const [toasts, setToasts] = useState([]);

  const toast = useCallback((msg, kind = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3500);
  }, []);

  // auth bootstrap
  useEffect(() => {
    if (!getToken()) { setAuthReady(true); return; }
    api.me().then((d) => setUser(d.user)).catch(() => setToken(null)).finally(() => setAuthReady(true));
  }, []);

  const onLogin = useCallback((d) => { setToken(d.token); setUser(d.user); setShowAuth(false); toast(`Welcome, ${d.user.name}!`); }, [toast]);
  const logout = useCallback(() => { setToken(null); setUser(null); }, []);

  // initial state + history
  useEffect(() => {
    api.state(MATCH_ID).then((d) => d.state && setState(d.state)).catch(() => {});
    api.balls(MATCH_ID, 0).then((d) => {
      const recent = d.balls.slice(-80);
      setBalls(recent);
      if (recent.length) setLastSeq(recent[recent.length - 1].seq);
    }).catch(() => {});
  }, []);

  // websocket with reconnect + replay
  useEffect(() => {
    let ws, closed = false, retry = 0;
    const connect = () => {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${proto}://${location.host}/ws?matchId=${MATCH_ID}&since=${lastSeqRef.current}`;
      ws = new WebSocket(url);
      ws.onopen = () => { setWsStatus('live'); retry = 0; };
      ws.onmessage = (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        handleMsg(msg);
      };
      ws.onclose = () => {
        if (closed) return;
        setWsStatus('reconnecting');
        retry++;
        setTimeout(connect, Math.min(5000, 500 * retry));
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => { closed = true; ws?.close(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lastSeqRef = useRef(0);
  useEffect(() => { lastSeqRef.current = lastSeq; }, [lastSeq]);

  const handleMsg = useCallback((msg) => {
    if (msg.type === 'ball') {
      setLastSeq((s) => Math.max(s, msg.seq));
      setBalls((b) => [...b.slice(-199), msg]);
      setState((st) => st ? { ...st, ...msg.score, lastEvent: { type: msg.isWicket ? 'wicket' : msg.runs === 6 ? 'six' : msg.runs === 4 ? 'four' : 'ball', text: msg.commentary, at: msg.ts } } : st);
      // refresh state fields not in score
      api.state(MATCH_ID).then((d) => d.state && setState(d.state)).catch(() => {});
    } else if (msg.type === 'state') {
      setState(msg.state);
    } else if (msg.type === 'chat') {
      window.dispatchEvent(new CustomEvent('kb-chat', { detail: msg }));
    } else if (msg.type === 'match_end') {
      toast(`Match ended: ${msg.summary}`, 'success');
      api.state(MATCH_ID).then((d) => d.state && setState(d.state)).catch(() => {});
    } else if (msg.type === 'innings_break') {
      toast('Innings break — target set for the chase', 'info');
      api.state(MATCH_ID).then((d) => d.state && setState(d.state)).catch(() => {});
    } else if (msg.type === 'match_reset') {
      setBalls([]); setLastSeq(0); setState(msg.state);
      toast('A new match is about to begin!', 'success');
    } else if (msg.type === 'commentary_update') {
      setBalls((b) => b.map((x) => x.seq === msg.seq ? { ...x, commentary: msg.commentary } : x));
    }
  }, [toast]);

  // polling fallback if WS down
  useEffect(() => {
    if (wsStatus === 'live') return;
    const iv = setInterval(() => {
      api.state(MATCH_ID).then((d) => d.state && setState(d.state)).catch(() => {});
      api.balls(MATCH_ID, lastSeqRef.current).then((d) => {
        if (d.balls.length) {
          setBalls((b) => [...b.slice(-199), ...d.balls]);
          setLastSeq(d.balls[d.balls.length - 1].seq);
        }
      }).catch(() => {});
    }, 3000);
    return () => clearInterval(iv);
  }, [wsStatus]);

  if (!authReady) return <Splash />;

  return (
    <div className="app">
      <Header user={user} onAuth={() => setShowAuth(true)} onLogout={logout} wsStatus={wsStatus} />
      <Scoreboard state={state} />
      <nav className="tabs" role="tablist">
        {[['live', 'Live'], ['score', 'Scorecard'], ['predict', 'Predict'], ['fans', 'Fans'], ['ask', 'Ask']].map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'tab active' : 'tab'} onClick={() => setTab(k)}>
            {label}
            {k === 'fans' && <span className="dot" />}
          </button>
        ))}
      </nav>
      <main className="content">
        {tab === 'live' && <LiveFeed balls={balls} loading={!state && balls.length === 0} />}
        {tab === 'score' && <ScorecardView />}
        {tab === 'predict' && <PredictPanel user={user} onAuth={() => setShowAuth(true)} toast={toast} />}
        {tab === 'fans' && <ChatPanel user={user} onAuth={() => setShowAuth(true)} toast={toast} />}
        {tab === 'ask' && <AskPanel />}
      </main>
      {showAuth && <AuthModal onLogin={onLogin} onClose={() => setShowAuth(false)} toast={toast} />}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.msg}</div>)}
      </div>
    </div>
  );
}

function Splash() {
  return <div className="splash"><div className="ball-spin" /><p>Krikbuzz Live</p></div>;
}

function Header({ user, onAuth, onLogout, wsStatus }) {
  return (
    <header className="header">
      <div className="brand">
        <span className="brand-mark">🏏</span>
        <div>
          <h1>Krikbuzz <span className="live-tag">LIVE</span></h1>
          <p className="sub">India vs Australia · T20</p>
        </div>
      </div>
      <div className="header-right">
        <span className={`conn ${wsStatus}`} title={wsStatus === 'live' ? 'Realtime connected' : 'Reconnecting…'}>
          <i />{wsStatus === 'live' ? 'LIVE' : '…'}
        </span>
        {user ? (
          <div className="user-chip">
            <span className="avatar">{user.name[0]?.toUpperCase()}</span>
            <span className="uname">{user.name}</span>
            <button className="link-btn" onClick={onLogout}>Exit</button>
          </div>
        ) : (
          <button className="btn primary sm" onClick={onAuth}>Sign in</button>
        )}
      </div>
    </header>
  );
}

function Scoreboard({ state }) {
  if (!state) return <div className="scoreboard skeleton"><div className="sk-line w60" /><div className="sk-line w40" /></div>;
  const chase = state.target != null;
  return (
    <section className="scoreboard" aria-label="Scoreboard">
      <div className="score-main">
        <div className="team">
          <span className="team-name">{state.battingTeam}</span>
          <span className="team-role">batting</span>
        </div>
        <div className="score-big">
          <span className="runs">{state.runs}</span>
          <span className="wkts">/{state.wickets}</span>
        </div>
        <div className="overs">{state.overs} ov</div>
      </div>
      <div className="score-meta">
        <div className="meta-item"><label>RR</label><b>{state.runRate}</b></div>
        {chase && <div className="meta-item need"><label>Need</label><b>{state.need} off {state.ballsRemaining}</b></div>}
        {chase && state.requiredRunRate != null && <div className="meta-item"><label>Req RR</label><b>{state.requiredRunRate}</b></div>}
        <div className="meta-item"><label>Pair</label><b>{state.partnership?.runs ?? 0} ({state.partnership?.balls ?? 0})</b></div>
      </div>
      <div className="strikers">
        <div className="striker"><span className="s-name">{state.striker?.name}</span><span className="s-score">{state.striker?.runs} ({state.striker?.balls})</span></div>
        <div className="striker"><span className="s-name">{state.nonStriker?.name}</span><span className="s-score">{state.nonStriker?.runs} ({state.nonStriker?.balls})</span></div>
      </div>
      {state.status === 'completed' && <div className="match-done">Match completed — new match starting soon</div>}
    </section>
  );
}

function LiveFeed({ balls, loading }) {
  const ref = useRef(null);
  useEffect(() => { ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: 'smooth' }); }, [balls.length]);
  if (loading) return <div className="feed"><div className="sk-card" /><div className="sk-card" /><div className="sk-card" /></div>;
  if (!balls.length) return <Empty icon="🏏" title="Waiting for first ball" text="The match is about to begin — balls will appear here ball-by-ball." />;
  return (
    <div className="feed" ref={ref} aria-live="polite" aria-label="Ball by ball commentary">
      {balls.map((b, i) => <BallCard key={b.seq || i} b={b} fresh={i === balls.length - 1} />)}
    </div>
  );
}

function BallCard({ b, fresh }) {
  const tag = b.isWicket ? 'W' : b.runs === 6 ? '6' : b.runs === 4 ? '4' : b.extra ? b.extra === 'wide' ? 'wd' : 'nb' : null;
  const cls = b.isWicket ? 'wicket' : b.runs >= 4 ? 'boundary' : b.runs > 0 ? 'runs' : 'dot';
  return (
    <article className={`ball-card ${cls} ${fresh ? 'fresh' : ''}`}>
      <div className="ball-head">
        <span className="over-tag">{b.over}.{b.ball}{b.extra ? ` ${b.extra === 'wide' ? 'wd' : 'nb'}` : ''}</span>
        {tag && <span className={`run-tag ${cls}`}>{b.isWicket ? 'WICKET' : `${b.runs}`}</span>}
        {!tag && <span className="run-tag dot">0</span>}
        <span className="ball-meta">{b.batter} off {b.bowler}</span>
      </div>
      <p className="commentary">{b.commentary}</p>
    </article>
  );
}

function ScorecardView() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    api.scorecard(MATCH_ID).then(setData).catch((e) => setErr(e.message));
    const iv = setInterval(() => api.scorecard(MATCH_ID).then(setData).catch(() => {}), 5000);
    return () => clearInterval(iv);
  }, []);
  if (err) return <Empty icon="⚠️" title="Scorecard unavailable" text={err} />;
  if (!data) return <div className="feed"><div className="sk-card" /><div className="sk-card" /></div>;
  return (
    <div className="scorecard">
      {data.innings.map((inn) => (
        <section key={inn.innings} className="card">
          <h3>Innings {inn.innings} — {inn.runs}/{inn.wickets} ({inn.overs} ov)</h3>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Batter</th><th>R</th><th>B</th><th>4s</th><th>6s</th></tr></thead>
              <tbody>
                {inn.batters.map((p) => (
                  <tr key={p.name} className={p.out ? 'out' : ''}>
                    <td>{p.name} {p.out ? '✕' : ''}</td><td>{p.runs}</td><td>{p.balls}</td><td>{p.fours}</td><td>{p.sixes}</td>
                  </tr>
                ))}
                {!inn.batters.length && <tr><td colSpan="5">No deliveries yet</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

function PredictPanel({ user, onAuth, toast }) {
  const [lb, setLb] = useState(null);
  const [mine, setMine] = useState([]);
  const [open, setOpen] = useState(null);
  const [sel, setSel] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const refresh = useCallback(() => {
    api.state(MATCH_ID).then((d) => {
      setOpen(d.state?.predictionsOpenForOver || null);
    }).catch(() => {});
    api.leaderboard(MATCH_ID).then(setLb).catch(() => {});
    if (user) api.myPredictions(MATCH_ID).then((d) => setMine(d.predictions)).catch(() => {});
  }, [user]);

  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, 8000);
    return () => clearInterval(iv);
  }, [refresh]);

  const submit = async () => {
    if (!user) return onAuth();
    if (!sel || !open) return;
    setBusy(true); setErr(null);
    try {
      await api.predict(MATCH_ID, { innings: open.innings, over: open.over, bucket: sel });
      toast(`Prediction locked: ${sel} runs for over ${open.over}!`);
      setSel(null);
      refresh();
    } catch (e) {
      setErr(e.message);
      if (e.status === 409) refresh();
    } finally { setBusy(false); }
  };

  const myPick = open ? mine.find((p) => p.innings === open.innings && p.over === open.over) : null;

  return (
    <div className="predict">
      <section className="card predict-card">
        <h3>Predict the next over</h3>
        {open ? (
          <>
            <p className="hint">Runs in over {open.over} (innings {open.innings})? Locks when the over starts.</p>
            <div className="bucket-row" role="radiogroup" aria-label="Runs bucket">
              {BUCKETS.map((b) => (
                <button key={b} role="radio" aria-checked={sel === b}
                  className={`bucket ${sel === b ? 'sel' : ''} ${myPick?.bucket === b ? 'mine' : ''}`}
                  onClick={() => setSel(b)} disabled={!!myPick}>
                  {b === '0-5' ? '0–5' : b === '6-10' ? '6–10' : '11+'}
                </button>
              ))}
            </div>
            {myPick ? <p className="locked">🔒 You picked <b>{myPick.bucket}</b> — scored after the over (+10 exact, +3 adjacent).</p>
              : <button className="btn primary block" onClick={submit} disabled={!sel || busy}>{busy ? 'Locking…' : 'Lock prediction'}</button>}
            {err && <p className="error-text">{err}</p>}
          </>
        ) : <p className="hint">Predictions open between overs. Check back in a moment.</p>}
      </section>
      <section className="card">
        <h3>🏆 Leaderboard</h3>
        {!lb ? <div className="sk-line w60" /> : lb.leaderboard.length === 0 ? (
          <p className="hint">No predictions yet — be the first!</p>
        ) : (
          <ol className="lb-list">
            {lb.leaderboard.map((u) => (
              <li key={u.id} className={user?.id === u.id ? 'me' : ''}>
                <span className="rank">#{u.rank}</span>
                <span className="lb-name">{u.name}</span>
                <span className="lb-pts">{u.points} pts</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

function ChatPanel({ user, onAuth, toast }) {
  const [msgs, setMsgs] = useState([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);

  const load = useCallback(() => {
    api.chat(MATCH_ID).then((d) => setMsgs(d.messages)).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const h = (e) => setMsgs((m) => [...m.slice(-99), e.detail]);
    window.addEventListener('kb-chat', h);
    return () => window.removeEventListener('kb-chat', h);
  }, []);
  useEffect(() => { ref.current?.scrollTo({ top: ref.current.scrollHeight }); }, [msgs.length]);

  const send = async (e) => {
    e.preventDefault();
    if (!user) return onAuth();
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      await api.sendChat(MATCH_ID, t);
      setText('');
    } catch (err) {
      toast(err.status === 422 ? 'Blocked by moderation' : err.status === 429 ? 'Too fast — wait a few seconds' : err.message, 'error');
      if (err.status === 401) onAuth();
    } finally { setBusy(false); }
  };

  return (
    <div className="chat">
      <div className="chat-list" ref={ref} aria-live="polite">
        {msgs.length === 0 && <Empty icon="💬" title="No messages yet" text="Be the first to cheer! Sign in to join the crowd." />}
        {msgs.map((m) => (
          <div key={m.id} className={`chat-msg ${user?.name === m.name ? 'me' : ''}`}>
            <span className="c-name">{m.name}</span>
            <span className="c-text">{m.text}</span>
          </div>
        ))}
      </div>
      <form className="chat-form" onSubmit={send}>
        <input value={text} onChange={(e) => setText(e.target.value)} maxLength={280}
          placeholder={user ? 'Cheer your team…' : 'Sign in to chat'} disabled={!user}
          aria-label="Chat message" />
        <button className="btn primary" type="submit" disabled={busy || !text.trim()}>{busy ? '…' : 'Send'}</button>
      </form>
    </div>
  );
}

function AskPanel() {
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState([]);
  const suggestions = ['What is the current score?', 'Who is the top scorer?', 'Who is the best bowler?', 'What is the target?', 'How did the last over go?'];

  const ask = async (question) => {
    const question2 = (question ?? q).trim();
    if (!question2 || busy) return;
    setBusy(true);
    setHistory((h) => [...h, { q: question2, a: null }]);
    try {
      const d = await api.ask(MATCH_ID, question2);
      setHistory((h) => h.map((x, i) => i === h.length - 1 ? { ...x, a: d.answer } : x));
    } catch {
      setHistory((h) => h.map((x, i) => i === h.length - 1 ? { ...x, a: 'Something went wrong — try again.' } : x));
    } finally { setBusy(false); setQ(''); }
  };

  return (
    <div className="ask">
      <div className="ask-list">
        {history.length === 0 && (
          <div className="ask-empty">
            <div className="ask-orb">🧠</div>
            <h3>Ask the match</h3>
            <p>I answer only from live match data — no made-up stats.</p>
            <div className="chips">
              {suggestions.map((s) => <button key={s} className="chip" onClick={() => ask(s)}>{s}</button>)}
            </div>
          </div>
        )}
        {history.map((h, i) => (
          <div key={i} className="qa">
            <div className="q"><span>You</span>{h.q}</div>
            <div className="a"><span>Krikbuzz AI</span>{h.a === null ? <i className="typing">thinking…</i> : h.a}</div>
          </div>
        ))}
      </div>
      <form className="chat-form" onSubmit={(e) => { e.preventDefault(); ask(); }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ask about the match…" aria-label="Ask a question" maxLength={300} />
        <button className="btn primary" type="submit" disabled={busy || !q.trim()}>{busy ? '…' : 'Ask'}</button>
      </form>
    </div>
  );
}

function AuthModal({ onLogin, onClose, toast }) {
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const d = mode === 'login' ? await api.login(form) : await api.signup(form);
      onLogin(d);
    } catch (ex) { setErr(ex.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="modal-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Sign in">
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <button className="modal-x" onClick={onClose} aria-label="Close">✕</button>
        <h2>{mode === 'login' ? 'Welcome back' : 'Join Krikbuzz'}</h2>
        <div className="seg">
          <button className={mode === 'login' ? 'on' : ''} onClick={() => setMode('login')}>Sign in</button>
          <button className={mode === 'signup' ? 'on' : ''} onClick={() => setMode('signup')}>Create account</button>
        </div>
        <form onSubmit={submit} className="auth-form">
          {mode === 'signup' && (
            <input placeholder="Your name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required aria-label="Name" />
          )}
          <input placeholder="Email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required aria-label="Email" />
          <input placeholder="Password (min 6 chars)" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required minLength={6} aria-label="Password" />
          {err && <p className="error-text">{err}</p>}
          <button className="btn primary block" disabled={busy}>{busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}</button>
        </form>
        <p className="fine">Predict, chat and ask — all free for fans.</p>
      </div>
    </div>
  );
}

function Empty({ icon, title, text }) {
  return <div className="empty"><span className="empty-icon">{icon}</span><h3>{title}</h3><p>{text}</p></div>;
}
