import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const secretPath = path.join(__dirname, '..', 'data', '.jwt-secret');

function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  fs.mkdirSync(path.dirname(secretPath), { recursive: true });
  if (fs.existsSync(secretPath)) return fs.readFileSync(secretPath, 'utf8').trim();
  const s = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretPath, s, { mode: 0o600 });
  return s;
}
const SECRET = loadSecret();

const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

export function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, role: u.role };
}

export function signup({ email, password, name }) {
  email = String(email || '').trim().toLowerCase();
  name = String(name || '').trim();
  password = String(password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpError(400, 'Valid email required');
  if (password.length < 6) throw httpError(400, 'Password must be at least 6 characters');
  if (!name) throw httpError(400, 'Name required');
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    throw httpError(409, 'Email already registered');
  }
  const role = adminEmails.has(email) ? 'admin' : 'fan';
  const hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare('INSERT INTO users (email, password_hash, name, role) VALUES (?, ?, ?, ?)')
    .run(email, hash, name, role);
  return issueToken({ id: Number(info.lastInsertRowid), email, name, role });
}

export function login({ email, password }) {
  email = String(email || '').trim().toLowerCase();
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) {
    throw httpError(401, 'Invalid email or password');
  }
  return issueToken(publicUser(u));
}

function issueToken(user) {
  const token = jwt.sign({ uid: user.id, role: user.role }, SECRET, { expiresIn: '7d' });
  return { token, user: publicUser(user) };
}

export function authMiddleware(req, res, next) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return res.status(401).json({ error: 'Missing bearer token' });
  try {
    const payload = jwt.verify(m[1], SECRET);
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
    if (!u) return res.status(401).json({ error: 'Unknown user' });
    req.user = publicUser(u);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function optionalAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) {
    try {
      const payload = jwt.verify(m[1], SECRET);
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.uid);
      if (u) req.user = publicUser(u);
    } catch { /* ignore */ }
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  next();
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
