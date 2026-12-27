// AI layer: commentary polish, "Ask the match", chat moderation.
// Primary path is a real LLM when a key is configured; otherwise deterministic
// rule-based answers. Every LLM answer is grounded in stored match data and
// explicitly forbidden from inventing numbers.

const LLM_TIMEOUT = 6000;

function llmConfig() {
  // Priority: OpenRouter -> Gemini -> Groq
  if (process.env.OPENROUTER_API_KEY) {
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: process.env.OPENROUTER_API_KEY,
      model: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.1-8b-instruct',
      headers: { 'HTTP-Referer': 'https://krikbuzz.live', 'X-Title': 'Krikbuzz Live' },
    };
  }
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-2.0-flash'}:generateContent?key=${process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY}`,
      key: null,
      gemini: true,
    };
  }
  if (process.env.GROQ_API_KEY) {
    return {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      key: process.env.GROQ_API_KEY,
      model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
    };
  }
  return null;
}

export function llmAvailable() { return !!llmConfig(); }

async function chatComplete(system, user, maxTokens = 120) {
  const cfg = llmConfig();
  if (!cfg) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), LLM_TIMEOUT);
  try {
    if (cfg.gemini) {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.8 },
        }),
        signal: ctrl.signal,
      });
      const j = await res.json();
      return j?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
    }
    const res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}`, ...(cfg.headers || {}) },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: maxTokens,
        temperature: 0.8,
      }),
      signal: ctrl.signal,
    });
    const j = await res.json();
    return j?.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

// ---------- commentary: async upgrade of the rule-based line ----------
export async function enhanceCommentary(ball) {
  if (!llmAvailable()) return null;
  const prompt = `You are a cricket commentator. Write ONE short, exciting commentary line (max 20 words) for this delivery. Use ONLY the facts given; do not invent stats.
Delivery: over ${ball.over}.${ball.ball}, ${ball.batter} vs ${ball.bowler}, ${ball.runs} run(s)${ball.extra ? ` (${ball.extra})` : ''}${ball.isWicket ? ', WICKET' : ''}. Score ${ball.score.runs}/${ball.score.wickets}.`;
  return chatComplete('You are a terse cricket commentator.', prompt, 60);
}

// ---------- chat moderation ----------
const BLOCKLIST = /(\b(fuck\w*|shit\w*|bitch\w*|bastard\w*|asshole\w*|dick\w*|cunt\w*|whore\w*|slut\w*|nigger\w*|faggot\w*|retard\w*|rape\w*|nude\w*|porn\w*)\b|https?:\/\/|www\.)/i;

export async function moderateChat(text, userName) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'empty' };
  if (t.length > 280) return { ok: false, reason: 'too_long' };
  if (BLOCKLIST.test(t)) return { ok: false, reason: 'blocked_term' };
  if (llmAvailable()) {
    const verdict = await chatComplete(
      'You are a strict chat moderator for a cricket app. Reply with exactly one word: OK or BLOCK. Block only abuse, hate speech, spam, scams, or sexual content. Allow cricket passion and slang like "goat", "chokers", "xyz tyag".',
      `Fan "${userName}" wrote: """${t}""". Verdict?`,
      5
    );
    if (verdict && /block/i.test(verdict)) return { ok: false, reason: 'llm_blocked' };
  }
  return { ok: true };
}

// ---------- "Ask the match": grounded answers ----------
// Build a compact stats context from the DB, then either answer
// deterministically for common intents or ask the LLM with strict grounding.
export function buildMatchContext(db, engine) {
  const st = engine.state();
  const balls = db.prepare(
    `SELECT batter, bowler, runs, is_wicket, legal, innings, over_num FROM balls
     WHERE match_id='demo' AND match_number=? ORDER BY seq DESC LIMIT 400`
  ).all(st.matchNumber);
  const batterStats = {};
  const bowlerStats = {};
  for (const b of balls) {
    if (!batterStats[b.batter]) batterStats[b.batter] = { runs: 0, balls: 0, fours: 0, sixes: 0, out: false };
    if (!bowlerStats[b.bowler]) bowlerStats[b.bowler] = { balls: 0, runs: 0, wickets: 0 };
    const bs = batterStats[b.batter];
    bs.runs += b.runs; if (b.legal) bs.balls++;
    if (b.runs === 4) bs.fours++; if (b.runs === 6) bs.sixes++;
    if (b.is_wicket) bs.out = true;
    const ws = bowlerStats[b.bowler];
    ws.balls++; ws.runs += b.runs; if (b.is_wicket) ws.wickets++;
  }
  const topScorer = Object.entries(batterStats).sort((a, b) => b[1].runs - a[1].runs)[0];
  const bestBowler = Object.entries(bowlerStats).filter(([, v]) => v.wickets > 0).sort((a, b) => b[1].wickets - a[1].wickets || a[1].runs - b[1].runs)[0];
  return {
    state: st,
    topScorer: topScorer ? { name: topScorer[0], ...topScorer[1] } : null,
    bestBowler: bestBowler ? { name: bestBowler[0], ...bestBowler[1] } : null,
    recentBalls: balls.slice(0, 12).reverse(),
    totalBalls: balls.length,
  };
}

export function deterministicAnswer(question, ctx) {
  const q = question.toLowerCase();
  const st = ctx.state;
  const inn = st.innings === 2 ? 'chase' : 'first innings';

  if (/top scorer|highest run|most run|leading run/.test(q)) {
    if (!ctx.topScorer) return null;
    const t = ctx.topScorer;
    return `Right now ${t.name} is the top scorer with ${t.runs} runs off ${t.balls} balls (${t.fours} fours, ${t.sixes} sixes)${t.out ? ', already dismissed' : ' and still in'}.`;
  }
  if (/best bowl|top bowl|most wicket|leading bowl/.test(q)) {
    if (!ctx.bestBowler) return "No bowler has taken a wicket yet in this match — it's still early.";
    const b = ctx.bestBowler;
    return `${b.name} is the best bowler so far with ${b.wickets} wicket(s) and ${b.runs} runs conceded off ${b.balls} balls.`;
  }
  if (/score|how.*(going|many run)|current.*run|what.*score/.test(q)) {
    let ans = `India ${st.runs}/${st.wickets} after ${st.overs} overs (run rate ${st.runRate}). `;
    if (st.target) ans += `Australia need ${st.need} runs off ${st.ballsRemaining} balls (required RR ${st.requiredRunRate}).`;
    if (st.striker) ans += ` Striker: ${st.striker.name} on ${st.striker.runs}.`;
    return ans;
  }
  if (/over|last over|recent/.test(q)) {
    const last = ctx.recentBalls.slice(-6);
    if (!last.length) return "No deliveries recorded yet.";
    const runs = last.reduce((s, b) => s + b.runs, 0);
    const wkts = last.filter((b) => b.is_wicket).length;
    return `Recent deliveries: ${runs} run(s) and ${wkts} wicket(s) across the last ${last.length} ball(s). Latest: over ${last[last.length - 1].over_num}, ${last[last.length - 1].batter} faced ${last[last.length - 1].runs} run(s).`;
  }
  if (/partnership|pair/.test(q)) {
    const p = st.partnership;
    return `The current partnership is ${p.runs} run(s) off ${p.balls} ball(s) between ${st.striker?.name} and ${st.nonStriker?.name}.`;
  }
  if (/target|chase|need/.test(q)) {
    if (!st.target) return "This is the first innings — no target yet. The side batting second will chase " + (st.runs + 1) + ".";
    return `The target is ${st.target}. ${st.battingTeam} need ${st.need} runs from ${st.ballsRemaining} balls.`;
  }
  if (/who.*win|prediction|predict/.test(q)) {
    if (st.requiredRunRate == null) return "Too early to call — the match just started.";
    return `Based on the required run rate of ${st.requiredRunRate}, it's anyone's game. ${st.battingTeam} need ${st.need} off ${st.ballsRemaining} balls.`;
  }
  if (/wicket|fall of/.test(q)) {
    const wkts = ctx.recentBalls.filter((b) => b.is_wicket);
    if (!wkts.length) return "No wickets in the recent balls I have.";
    return `Recent wicket(s): ${wkts.map((b) => `${b.batter} off ${b.bowler}`).join('; ')}.`;
  }
  return null; // fall through to LLM or refusal
}

export async function askMatch(question, ctx) {
  const q = String(question || '').trim();
  if (!q) return { answer: 'Ask me something about the live match — score, top scorer, bowler, target…' };
  if (q.length > 300) return { answer: 'Please keep the question under 300 characters.' };

  const direct = deterministicAnswer(q, ctx);
  if (direct) return { answer: direct, grounded: true };

  if (llmAvailable()) {
    const facts = JSON.stringify({
      match: `${ctx.state.battingTeam} batting, ${ctx.state.battingTeam === 'India' ? 'Australia' : 'India'} bowling`,
      score: `${ctx.state.runs}/${ctx.state.wickets}`,
      overs: ctx.state.overs,
      runRate: ctx.state.runRate,
      target: ctx.state.target,
      need: ctx.state.need,
      ballsRemaining: ctx.state.ballsRemaining,
      requiredRunRate: ctx.state.requiredRunRate,
      striker: ctx.state.striker,
      nonStriker: ctx.state.nonStriker,
      partnership: ctx.state.partnership,
      topScorer: ctx.topScorer,
      bestBowler: ctx.bestBowler,
      recentBalls: ctx.recentBalls,
    });
    const ans = await chatComplete(
      `You are "Krikbuzz", a cricket expert assistant embedded in a live match app.
RULES:
- Answer ONLY using the JSON facts provided. NEVER invent scores, names, or stats.
- If the facts cannot answer the question, reply exactly: "I don't have that data."
- Be concise (2-3 sentences max), fan-friendly tone.`,
      `FACTS: ${facts}\n\nQUESTION: ${q}`,
      160
    );
    if (ans && !/don't have that data/i.test(ans)) return { answer: ans, grounded: true };
  }
  return {
    answer: "I can answer questions about this live match — try \"current score\", \"top scorer\", \"best bowler\", \"target\", or \"last over\". I won't guess stats I don't have.",
    grounded: false,
  };
}
