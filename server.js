'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const Database = require('better-sqlite3');

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me';
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('campout:' + ADMIN_PASSWORD).digest('hex');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSION_HOURS = 12;

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[warn] ADMIN_PASSWORD is not set — using the default "change-me". Set it before going live!');
}

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const categoriesById = Object.fromEntries(config.categories.map((c) => [c.id, c]));

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'nominations.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS submissions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    voter_name    TEXT,
    voter_key     TEXT NOT NULL UNIQUE,
    voter_contact TEXT NOT NULL,
    ip            TEXT,
    user_agent    TEXT
  );
  CREATE TABLE IF NOT EXISTS picks (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    category      TEXT NOT NULL,
    position      INTEGER NOT NULL,
    name          TEXT NOT NULL,
    name_key      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS picks_category ON picks(category, name_key);
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const getSetting = (key, fallback) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
};
const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
const isOpen = () => getSetting('open', '1') === '1';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const cleanText = (s, max = 80) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
// "  mr. JOHN  doe " -> "john doe" so spelling/case variations are counted together
const nameKey = (s) => cleanText(s).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').replace(/\s+/g, ' ').trim();
const contactKey = (s) => {
  const v = cleanText(s, 120).toLowerCase();
  if (v.includes('@')) return v.replace(/\s/g, '');
  const digits = v.replace(/\D/g, '');
  // treat 0803..., +234803..., 234803... as the same Nigerian number
  return digits.replace(/^234/, '0');
};
const titleCase = (s) => s.replace(/\b\p{L}/gu, (c) => c.toUpperCase());

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}
function makeToken() {
  const exp = Date.now() + SESSION_HOURS * 3600 * 1000;
  const payload = `admin.${exp}`;
  return `${payload}.${sign(payload)}`;
}
function verifyToken(token) {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const payload = `${parts[0]}.${parts[1]}`;
  const expected = sign(payload);
  if (expected.length !== parts[2].length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[2]))) return false;
  return Number(parts[1]) > Date.now();
}
function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Very small in-memory rate limiter
const hits = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const entry = hits.get(key) || { count: 0, reset: now + windowMs };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + windowMs; }
  entry.count += 1;
  hits.set(key, entry);
  return entry.count <= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (now > v.reset) hits.delete(k);
}, 60_000).unref();

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '20kb' }));
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

const requireAdmin = (req, res, next) => {
  if (verifyToken(readCookie(req, 'admin_session'))) return next();
  res.status(401).json({ error: 'Not logged in' });
};

// ---- Public ----
app.get('/api/config', (req, res) => {
  res.json({ ...config, open: isOpen() });
});

app.post('/api/nominate', (req, res) => {
  if (!rateLimit('nominate:' + req.ip, 20, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
  }
  if (!isOpen()) return res.status(403).json({ error: 'Nominations are closed.' });

  const body = req.body || {};
  const voterName = cleanText(body.voterName, 80);
  const contact = cleanText(body.contact, 120);
  const key = contactKey(contact);

  if (config.voterFields?.askName && voterName.length < 2) {
    return res.status(400).json({ error: 'Please enter your name.' });
  }
  if (key.length < 5) {
    return res.status(400).json({ error: `Please enter a valid ${config.voterFields?.identifierLabel?.toLowerCase() || 'contact'}.` });
  }

  const picks = [];
  for (const cat of config.categories) {
    const raw = Array.isArray(body.picks?.[cat.id]) ? body.picks[cat.id] : [];
    const names = raw.map((n) => cleanText(n, 80)).filter(Boolean);
    if (names.length !== cat.picks) {
      return res.status(400).json({ error: `Please enter ${cat.picks} names for "${cat.title}".` });
    }
    const keys = names.map(nameKey);
    if (keys.some((k) => k.length < 2)) {
      return res.status(400).json({ error: `One of the names in "${cat.title}" is too short.` });
    }
    if (new Set(keys).size !== keys.length) {
      return res.status(400).json({ error: `You picked the same person twice in "${cat.title}". Choose different people.` });
    }
    if (cat.candidates?.length) {
      const allowed = new Set(cat.candidates.map(nameKey));
      if (keys.some((k) => !allowed.has(k))) {
        return res.status(400).json({ error: `Please choose from the list for "${cat.title}".` });
      }
    }
    names.forEach((name, i) => picks.push({ category: cat.id, position: i + 1, name, name_key: keys[i] }));
  }

  const insert = db.transaction(() => {
    const info = db.prepare(
      'INSERT INTO submissions (voter_name, voter_key, voter_contact, ip, user_agent) VALUES (?, ?, ?, ?, ?)'
    ).run(voterName || null, key, contact, req.ip, cleanText(req.get('user-agent'), 200));
    const stmt = db.prepare('INSERT INTO picks (submission_id, category, position, name, name_key) VALUES (?, ?, ?, ?, ?)');
    for (const p of picks) stmt.run(info.lastInsertRowid, p.category, p.position, p.name, p.name_key);
  });

  try {
    insert();
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'It looks like you have already submitted your nominations. Thank you!' });
    }
    console.error(err);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
  res.json({ ok: true });
});

// ---- Admin ----
app.post('/api/admin/login', (req, res) => {
  if (!rateLimit('login:' + req.ip, 10, 15 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many login attempts. Try again in 15 minutes.' });
  }
  if (!safeEqual(req.body?.password ?? '', ADMIN_PASSWORD)) {
    return res.status(401).json({ error: 'Wrong password.' });
  }
  res.cookie('admin_session', makeToken(), {
    httpOnly: true,
    sameSite: 'strict',
    secure: req.secure,
    maxAge: SESSION_HOURS * 3600 * 1000,
    path: '/',
  });
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie('admin_session', { path: '/' });
  res.json({ ok: true });
});

app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ ok: true }));

function buildTallies() {
  const rows = db.prepare(`
    SELECT category, name_key, name, COUNT(*) AS n
    FROM picks GROUP BY category, name_key, name
  `).all();
  const result = {};
  for (const cat of config.categories) result[cat.id] = new Map();
  for (const r of rows) {
    const map = result[r.category];
    if (!map) continue;
    const entry = map.get(r.name_key) || { key: r.name_key, votes: 0, spellings: [] };
    entry.votes += r.n;
    entry.spellings.push({ name: r.name, n: r.n });
    map.set(r.name_key, entry);
  }
  const out = {};
  for (const [catId, map] of Object.entries(result)) {
    out[catId] = [...map.values()]
      .map((e) => {
        e.spellings.sort((a, b) => b.n - a.n);
        return {
          name: titleCase(e.spellings[0].name),
          votes: e.votes,
          spellings: e.spellings.map((s) => s.name),
        };
      })
      .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name));
  }
  return out;
}

app.get('/api/admin/summary', requireAdmin, (req, res) => {
  const total = db.prepare('SELECT COUNT(*) AS n FROM submissions').get().n;
  const today = db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE date(created_at) = date('now')").get().n;
  const last = db.prepare('SELECT created_at FROM submissions ORDER BY id DESC LIMIT 1').get();
  res.json({
    open: isOpen(),
    totalSubmissions: total,
    submissionsToday: today,
    lastSubmissionAt: last ? last.created_at.replace(' ', 'T') + 'Z' : null,
    categories: config.categories.map(({ id, title, picks }) => ({ id, title, picks })),
    tallies: buildTallies(),
  });
});

function loadSubmissions() {
  const subs = db.prepare('SELECT * FROM submissions ORDER BY id DESC').all();
  const picks = db.prepare('SELECT * FROM picks ORDER BY submission_id, category, position').all();
  const bySub = new Map();
  for (const p of picks) {
    if (!bySub.has(p.submission_id)) bySub.set(p.submission_id, {});
    const cats = bySub.get(p.submission_id);
    (cats[p.category] ||= []).push(p.name);
  }
  return subs.map((s) => ({
    id: s.id,
    createdAt: s.created_at.replace(' ', 'T') + 'Z',
    voterName: s.voter_name,
    contact: s.voter_contact,
    picks: bySub.get(s.id) || {},
  }));
}

app.get('/api/admin/submissions', requireAdmin, (req, res) => {
  res.json({ submissions: loadSubmissions() });
});

app.delete('/api/admin/submissions/:id', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM submissions WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: info.changes > 0 });
});

app.post('/api/admin/status', requireAdmin, (req, res) => {
  setSetting('open', req.body?.open ? '1' : '0');
  res.json({ open: isOpen() });
});

const csvCell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

app.get('/api/admin/export.csv', requireAdmin, (req, res) => {
  const header = ['ID', 'Submitted at (UTC)', 'Name', 'Contact'];
  for (const c of config.categories) for (let i = 1; i <= c.picks; i++) header.push(`${c.title} #${i}`);
  const lines = [header.map(csvCell).join(',')];
  for (const s of loadSubmissions().reverse()) {
    const row = [s.id, s.createdAt, s.voterName, s.contact];
    for (const c of config.categories) for (let i = 0; i < c.picks; i++) row.push(s.picks[c.id]?.[i] || '');
    lines.push(row.map(csvCell).join(','));
  }
  lines.push('');
  lines.push('RESULTS');
  const tallies = buildTallies();
  for (const c of config.categories) {
    lines.push(csvCell(c.title));
    lines.push('Nominee,Nominations');
    for (const t of tallies[c.id]) lines.push(`${csvCell(t.name)},${t.votes}`);
    lines.push('');
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="region63-campout-nominations.csv"');
  res.send('\uFEFF' + lines.join('\n'));
});

// ---- Pages ----
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

app.listen(PORT, () => {
  console.log(`Region 63 Campout nominations running on http://localhost:${PORT}`);
  console.log(`Admin dashboard: http://localhost:${PORT}/admin`);
});
