const TOKEN_KEY = 'krikbuzz_token';

export function getToken() { return localStorage.getItem(TOKEN_KEY); }
export function setToken(t) { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); }

async function req(path, { method = 'GET', body, auth = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) {
    const t = getToken();
    if (t) headers.Authorization = `Bearer ${t}`;
  }
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  health: () => req('/api/health', { auth: false }),
  signup: (b) => req('/api/auth/signup', { method: 'POST', body: b, auth: false }),
  login: (b) => req('/api/auth/login', { method: 'POST', body: b, auth: false }),
  me: () => req('/api/me'),
  matches: () => req('/api/matches', { auth: false }),
  state: (id) => req(`/api/matches/${id}/state`, { auth: false }),
  balls: (id, since) => req(`/api/matches/${id}/balls?since=${since}`, { auth: false }),
  scorecard: (id) => req(`/api/matches/${id}/scorecard`, { auth: false }),
  predict: (id, b) => req(`/api/matches/${id}/predictions`, { method: 'POST', body: b }),
  leaderboard: (id) => req(`/api/matches/${id}/leaderboard`, { auth: false }),
  myPredictions: (id) => req(`/api/matches/${id}/my-predictions`),
  chat: (id) => req(`/api/matches/${id}/chat`, { auth: false }),
  sendChat: (id, text) => req(`/api/matches/${id}/chat`, { method: 'POST', body: { text } }),
  ask: (id, question) => req(`/api/matches/${id}/ask`, { method: 'POST', body: { question } }),
};
