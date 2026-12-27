import { db, getState, setState } from './db.js';

// ---------- squads ----------
const TEAMS = {
  INDIA: ['Virat Kohli', 'Rohit Sharma', 'Shubman Gill', 'Ishan Kishan', 'Suryakumar Yadav', 'Hardik Pandya', 'Ravindra Jadeja', 'Rishabh Pant', 'Axar Patel', 'Mohammed Shami', 'Jasprit Bumrah'],
  AUSTRALIA: ['Travis Head', 'David Warner', 'Steve Smith', 'Marnus Labuschagne', 'Glenn Maxwell', 'Marcus Stoinis', 'Alex Carey', 'Pat Cummins', 'Mitchell Starc', 'Adam Zampa', 'Josh Hazlewood'],
};

const MATCH_ID = 'demo';
const OVERS = 20;
const WICKETS_PER_INNINGS = 10;

// weighted delivery outcomes: [runs, weight, kind]
const OUTCOMES = [
  { runs: 0, w: 300, kind: 'dot' },
  { runs: 1, w: 260, kind: 'single' },
  { runs: 2, w: 90, kind: 'two' },
  { runs: 3, w: 15, kind: 'three' },
  { runs: 4, w: 200, kind: 'four' },
  { runs: 6, w: 70, kind: 'six' },
];

function pickOutcome(rng) {
  const total = OUTCOMES.reduce((s, o) => s + o.w, 0);
  let r = rng() * total;
  for (const o of OUTCOMES) { r -= o.w; if (r <= 0) return o; }
  return OUTCOMES[0];
}

const BOWLERS = {
  INDIA: ['Mohammed Shami', 'Jasprit Bumrah', 'Axar Patel', 'Hardik Pandya'],
  AUSTRALIA: ['Pat Cummins', 'Mitchell Starc', 'Adam Zampa', 'Josh Hazlewood'],
};

// ---------- state ----------
function freshInnings(team, bowlingTeam) {
  return {
    team,
    bowlingTeam,
    score: 0,
    wickets: 0,
    legalBalls: 0,          // legal deliveries this innings
    target: null,
    batters: TEAMS[team].map((n) => ({ name: n, runs: 0, balls: 0, fours: 0, sixes: 0, out: false })),
    strikerIdx: 0,
    nonStrikerIdx: 1,
    bowlerIdx: 0,
    overRuns: 0,
    pairRuns: 0,
    pairBalls: 0,
  };
}

export function getEngine() {
  return globalThis.__krikbuzzEngine || null;
}

export class Engine {
  constructor(broadcast) {
    this.broadcast = broadcast || (() => {});
    this.timer = null;
    this.stopped = false;
    this.rng = Math.random;
    globalThis.__krikbuzzEngine = this;
    this.loadOrInit();
  }

  loadOrInit() {
    const saved = getState('engine');
    if (saved) {
      this.s = saved;
    } else {
      this.s = this.newMatch(1);
      setState('engine', this.s);
    }
    this.ensureMatchRow();
  }

  newMatch(n) {
    return {
      matchNumber: n,
      phase: 'innings1',           // innings1 | break | innings2 | completed
      breakUntil: 0,
      innings1: freshInnings('INDIA', 'AUSTRALIA'),
      innings2: freshInnings('AUSTRALIA', 'INDIA'),
      completedAt: 0,
      lastBowlerOver: -1,
      lastBowlerName: null,
    };
  }

  get inn() { return this.s.phase === 'innings2' ? this.s.innings2 : this.s.innings1; }
  get inningsNum() { return this.s.phase === 'innings2' ? 2 : 1; }

  ensureMatchRow() {
    db.prepare(
      `INSERT INTO matches (id, match_number, team1, team2, overs_per_innings, status)
       VALUES (?, ?, 'India', 'Australia', ?, 'live')
       ON CONFLICT(id) DO UPDATE SET match_number = excluded.match_number, status = 'live'`
    ).run(MATCH_ID, this.s.matchNumber, OVERS);
  }

  // ---------- public views ----------
  state() {
    const s = this.s;
    const live = s.phase === 'innings1' || s.phase === 'innings2';
    const inn = this.inn;
    const completedOvers = Math.floor(inn.legalBalls / 6);
    const ballsInOver = inn.legalBalls % 6;
    const isChase = s.phase === 'innings2';
    return {
      matchId: MATCH_ID,
      matchNumber: s.matchNumber,
      status: live ? 'live' : 'completed',
      phase: s.phase,
      team1: 'India',
      team2: 'Australia',
      oversPerInnings: OVERS,
      innings: this.inningsNum,
      battingTeam: inn.team === 'INDIA' ? 'India' : 'Australia',
      bowlingTeam: inn.bowlingTeam === 'INDIA' ? 'India' : 'Australia',
      runs: inn.score,
      wickets: inn.wickets,
      legalBalls: inn.legalBalls,
      overs: `${completedOvers}.${ballsInOver}`,
      overNum: Math.floor(inn.legalBalls / 6) + 1,
      ballsRemaining: Math.max(0, OVERS * 6 - inn.legalBalls),
      runRate: inn.legalBalls > 0 ? +(inn.score / (inn.legalBalls / 6)).toFixed(2) : 0,
      requiredRunRate: isChase && inn.legalBalls > 0 && inn.target
        ? +Math.max(0, inn.target - inn.score) / (inn.legalBalls / 6) > 0
          ? +((inn.target - inn.score) / Math.max(1, (OVERS * 6 - inn.legalBalls) / 6)).toFixed(2)
          : 0
        : null,
      target: isChase ? inn.target : null,
      need: isChase ? Math.max(0, inn.target - inn.score) : null,
      striker: this.batterView(inn, inn.strikerIdx),
      nonStriker: this.batterView(inn, inn.nonStrikerIdx),
      partnership: this.partnership(inn),
      predictionsOpenForOver: this.predictionsOpenFor(),
      lastEvent: getState(`lastEvent:${MATCH_ID}`) || null,
    };
  }

  batterView(inn, idx) {
    const b = inn.batters[idx];
    return { name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, out: b.out };
  }

  partnership(inn) {
    return { runs: inn.pairRuns, balls: inn.pairBalls };
  }

  // the over fans may currently predict: the next over to be bowled
  predictionsOpenFor() {
    const s = this.s;
    if (s.phase === 'completed') return null;
    if (s.phase === 'break') return { innings: 2, over: 1, matchNumber: s.matchNumber };
    const inn = this.inn;
    // next = the over fans can still predict: the one about to be bowled,
    // or the one after the over currently in progress
    const next = Math.floor(inn.legalBalls / 6) + (inn.legalBalls % 6 === 0 ? 1 : 2);
    if (next > OVERS) return null;
    return { innings: this.inningsNum, over: next, matchNumber: s.matchNumber };
  }

  overCompleted(inningsNum, overNum, runsInOver) {
    // score predictions for this over
    const rows = db.prepare(
      `SELECT p.id, p.user_id, p.bucket FROM predictions p
       WHERE p.match_id = ? AND p.match_number = ? AND p.innings = ? AND p.over_num = ? AND p.scored = 0`
    ).all(MATCH_ID, this.s.matchNumber, inningsNum, overNum);
    if (!rows.length) return;
    const actual = runsInOver <= 5 ? '0-5' : runsInOver <= 10 ? '6-10' : '11+';
    const order = ['0-5', '6-10', '11+'];
    const ai = order.indexOf(actual);
    const users = new Map();
    for (const p of rows) {
      let pts = 0;
      if (p.bucket === actual) pts = 10;
      else if (Math.abs(order.indexOf(p.bucket) - ai) === 1) pts = 3;
      if (pts > 0) {
        db.prepare('UPDATE predictions SET points = points + ?, scored = 1 WHERE id = ?').run(pts, p.id);
      } else {
        db.prepare('UPDATE predictions SET scored = 1 WHERE id = ?').run(p.id);
      }
      users.set(p.user_id, (users.get(p.user_id) || 0) + pts);
    }
  }

  // ---------- ball generation ----------
  step() {
    if (this.stopped) return null;
    const s = this.s;
    const now = Date.now();

    // phase transitions driven by time
    if (s.phase === 'break' && now >= s.breakUntil) {
      s.phase = 'innings2';
      s.innings2.target = s.innings1.score + 1;
      persist();
    }
    if (s.phase === 'completed') {
      if (now >= s.completedAt + 20000) {
        this.s = this.newMatch(s.matchNumber + 1);
        persist();
        this.broadcast({ type: 'match_reset', state: this.state() });
        return this.step();
      }
      return null;
    }
    if (s.phase === 'break') return null;

    const inn = this.inn;
    const inningsNum = this.inningsNum;

    // innings / match end checks before delivering
    if (inn.wickets >= WICKETS_PER_INNINGS || inn.legalBalls >= OVERS * 6) {
      return this.endOverOrInnings(inningsNum, inn);
    }
    // chase completed
    if (inningsNum === 2 && inn.score >= inn.target) {
      return this.endMatch(inn);
    }

    // choose bowler: rotate, avoid same bowler twice in an over
    const bowlers = BOWLERS[inn.bowlingTeam];
    const overIdx = Math.floor(inn.legalBalls / 6);
    if (overIdx !== s.lastBowlerOver) {
      s.bowlerCounts = s.bowlerCounts || {};
      let best = bowlers[0], bestN = Infinity;
      for (const b of bowlers) {
        const n = s.bowlerCounts[`${inningsNum}:${b}`] || 0;
        if (n < bestN) { bestN = n; best = b; }
      }
      s.bowlerCounts[`${inningsNum}:${best}`] = bestN + 1;
      s.lastBowlerName = best;
      s.lastBowlerOver = overIdx;
    }
    const bowler = s.lastBowlerName;

    // choose batter (strike rotation handled on odd runs / wickets)
    const striker = inn.batters[inn.strikerIdx];
    const nonStriker = inn.batters[inn.nonStrikerIdx];
    if (striker.out || striker.balls >= 999) this.rotateStrike(inn);

    // delivery outcome
    const legal = this.rng() < 0.9; // ~10% extras
    let runs = 0, isWicket = false, extra = null, kind = 'dot';

    if (!legal) {
      const isWide = this.rng() < 0.55;
      extra = isWide ? 'wide' : 'no_ball';
      runs = isWide ? 1 : 1; // wide=1, no-ball=1 extra (bowlers' figures simplified)
      if (!isWide && this.rng() < 0.25) { // no-ball can be hit for runs
        const o = pickOutcome(this.rng);
        runs += o.runs;
        kind = o.kind;
      }
      // no-ball + wicket possible
      if (!isWide && this.rng() < 0.06) isWicket = true;
    } else {
      const o = pickOutcome(this.rng);
      runs = o.runs;
      kind = o.kind;
      // wicket chance rises late in innings or when needed
      const wkChance = 0.028 + (inningsNum === 2 ? Math.max(0, (inn.score - (inn.target || 0)) / 30) * 0.05 : 0);
      isWicket = this.rng() < wkChance;
    }

    const b = striker;
    b.balls += legal ? 1 : 0;
    b.runs += runs;
    if (kind === 'four') b.fours++;
    if (kind === 'six') b.sixes++;
    inn.score += runs;
    inn.overRuns += runs;
    inn.pairRuns += runs;
    if (legal) inn.pairBalls++;
    if (legal) {
      inn.legalBalls++;
    }
    const legalCount = inn.legalBalls;
    // extras belong to the over that follows the completed legal balls
    const refBalls = legal ? legalCount - 1 : legalCount;
    const overNum = Math.floor(refBalls / 6) + 1;
    const ballInOver = legal ? ((legalCount - 1) % 6) + 1 : (legalCount % 6 === 0 ? 6 : legalCount % 6);

    if (isWicket && inn.wickets < WICKETS_PER_INNINGS - 0) {
      b.out = true;
      inn.wickets++;
      // new batter comes in
      const nextIdx = inn.batters.findIndex((x, i) => i !== inn.strikerIdx && i !== inn.nonStrikerIdx && !x.out);
      if (nextIdx >= 0) {
        inn.strikerIdx = nextIdx;
        inn.pairRuns = 0;
        inn.pairBalls = 0;
        if (runs % 2 === 1 || !legal) this.swapStrike(inn);
      }
    } else if (legal && runs % 2 === 1) {
      this.swapStrike(inn);
    }

    // commentary (rule-based, instant, non-blocking; LLM upgrade async)
    const commentary = makeCommentary({ kind, runs, isWicket, extra, batter: striker.name, bowler, overNum, ballInOver, inningsNum, score: inn.score, wickets: inn.wickets, target: inn.target });

    const ball = {
      seq: null, // assigned on insert
      matchId: MATCH_ID,
      matchNumber: s.matchNumber,
      innings: inningsNum,
      over: overNum,
      ball: ballInOver,
      batter: striker.name,
      bowler,
      runs,
      legal: legal ? 1 : 0,
      isWicket: isWicket ? 1 : 0,
      extra,
      kind,
      commentary,
      score: this.compactScore(inn, inningsNum),
      ts: Date.now(),
    };

    // detect over completion AFTER this ball
    const overJustCompleted = legal && inn.legalBalls % 6 === 0;

    const info = db.prepare(
      `INSERT INTO balls (match_id, match_number, innings, over_num, ball_in_over, batter, bowler, runs, legal, is_wicket, extra, commentary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(MATCH_ID, s.matchNumber, inningsNum, overNum, ballInOver, striker.name, bowler, runs, legal ? 1 : 0, isWicket ? 1 : 0, extra, commentary);
    ball.seq = Number(info.lastInsertRowid);

    // score predictions if over completed
    if (overJustCompleted) {
      const overRuns = db.prepare(
        'SELECT COALESCE(SUM(runs),0) AS r FROM balls WHERE match_id=? AND match_number=? AND innings=? AND over_num=?'
      ).get(MATCH_ID, s.matchNumber, inningsNum, overNum).r;
      this.overCompleted(inningsNum, overNum, overRuns);
      setState(`lastOver:${MATCH_ID}`, { innings: inningsNum, over: overNum, runs: overRuns });
    }

    // persist state + last event
    persist();
    setState(`lastEvent:${MATCH_ID}`, {
      type: isWicket ? 'wicket' : kind === 'six' ? 'six' : kind === 'four' ? 'four' : 'ball',
      text: commentary, at: ball.ts,
    });

    ball.score = this.compactScore(inn, inningsNum);
    this.broadcast({ type: 'ball', ...ball });
    return ball;
  }

  compactScore(inn, inningsNum) {
    const overs = Math.floor(inn.legalBalls / 6);
    const balls = inn.legalBalls % 6;
    const isChase = inningsNum === 2;
    return {
      runs: inn.score,
      wickets: inn.wickets,
      overs: `${overs}.${balls}`,
      legalBalls: inn.legalBalls,
      runRate: inn.legalBalls > 0 ? +(inn.score / (inn.legalBalls / 6)).toFixed(2) : 0,
      target: isChase ? inn.target : null,
      need: isChase ? Math.max(0, inn.target - inn.score) : null,
      requiredRunRate: isChase && inn.target && (OVERS * 6 - inn.legalBalls) > 0
        ? +((inn.target - inn.score) / ((OVERS * 6 - inn.legalBalls) / 6)).toFixed(2)
        : null,
      innings: inningsNum,
      matchNumber: this.s.matchNumber,
      battingTeam: inn.team === 'INDIA' ? 'India' : 'Australia',
      status: this.s.phase === 'completed' ? 'completed' : 'live',
    };
  }

  endOverOrInnings(inningsNum, inn) {
    const s = this.s;
    if (inningsNum === 1) {
      // innings break
      s.phase = 'break';
      s.breakUntil = Date.now() + 12000;
      s.innings2.target = inn.score + 1;
      persist();
      this.broadcast({ type: 'innings_break', state: this.state(), team1Score: inn.score });
      return null;
    }
    // innings 2 over/wickets -> match end decided by target already handled; overs done
    return this.endMatch(inn);
  }

  endMatch(inn) {
    const s = this.s;
    s.phase = 'completed';
    s.completedAt = Date.now();
    const chasingTeam = s.innings2.team === 'AUSTRALIA' ? 'Australia' : 'India';
    const firstTeam = s.innings1.team === 'INDIA' ? 'India' : 'Australia';
    const winTeam = inn.score >= inn.target ? chasingTeam : firstTeam;
    const margin = inn.score >= inn.target
      ? `${OVERS * 6 - inn.legalBalls} balls remaining`
      : `${Math.max(0, inn.target - inn.score - 1)} runs`;
    db.prepare("UPDATE matches SET status = 'completed' WHERE id = ?").run(MATCH_ID);
    persist();
    const summary = `${winTeam} win by ${margin}`;
    this.broadcast({ type: 'match_end', summary, state: this.state() });
    setState(`lastEvent:${MATCH_ID}`, { type: 'match_end', text: summary, at: Date.now() });
    return null;
  }

  swapStrike(inn) {
    const t = inn.strikerIdx; inn.strikerIdx = inn.nonStrikerIdx; inn.nonStrikerIdx = t;
  }
  rotateStrike(inn) { this.swapStrike(inn); }

  start() {
    if (this.timer) return;
    this.stopped = false;
    const loop = () => {
      if (this.stopped) return;
      try { this.step(); } catch (e) { console.error('engine step error', e); }
      const delay = 750 + Math.random() * 900; // ~0.75-1.65s per delivery
      this.timer = setTimeout(loop, delay);
    };
    loop();
  }

  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

function persist() {
  const e = getEngine();
  if (e) setState('engine', e.s);
}

// ---------- rule-based commentary (always available, instant) ----------
const FIRST = ['Brilliant', 'Sensational', 'Wonderful', 'Clinical', 'Sharp', 'Elegant'];
function makeCommentary({ kind, runs, isWicket, extra, batter, bowler, overNum, ballInOver, inningsNum, score, wickets, target }) {
  const over = `${overNum}.${ballInOver}`;
  if (isWicket) {
    const lines = [
      `${batter} is dismissed! Big wicket for ${bowler} in over ${over}.`,
      `GONE! ${batter} holes out — ${bowler} strikes in the ${over} over.`,
      `That's a wicket! ${batter} departs; ${bowler} is on fire.`,
      `Breakthrough! ${batter} is out, the crowd roars for ${bowler}.`,
    ];
    return lines[Math.floor(Math.random() * lines.length)];
  }
  if (extra === 'wide') return `Wide called — ${bowler} strays down leg side. Extra run for the batting side.`;
  if (extra === 'no_ball') return `No ball! ${bowler} oversteps. Free hit coming up.`;
  switch (kind) {
    case 'six': return `${batter} sends it into the stands! Massive six over mid-wicket off ${bowler}. ${score + runs}/${wickets}.`;
    case 'four': return `FOUR! ${batter} threads it through the covers off ${bowler}. Pure timing.`;
    case 'three': return `${batter} runs three — good running between the wickets off ${bowler}.`;
    case 'two': return `${batter} scampered through for a couple off ${bowler}.`;
    case 'single': return `${batter} works it into the gap for a single off ${bowler}.`;
    default: {
      const dots = [
        `${bowler} beats the bat — dot ball. Tight line from ${bowler}.`,
        `Good ball from ${bowler}, ${batter} can only watch it go past.`,
        `Defended well by ${batter} off ${bowler}. Pressure builds.`,
        `${bowler} hits the deck hard, ${batter} digs it out.`
      ];
      return dots[Math.floor(Math.random() * dots.length)];
    }
  }
}
