'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');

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

// ---------------------------------------------------------------------------
// Storage: a single JSON file, written atomically (tmp file + rename).
// Plain JS on purpose — no native modules, so it runs on any host.
// ---------------------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'nominations.json');

let store = { nextId: 1, open: true, submissions: [] };
if (fs.existsSync(DB_FILE)) {
  store = { ...store, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
}
function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, DB_FILE);
}
console.log(`Data file: ${DB_FILE} (${store.submissions.length} submissions)`);

const isOpen = () => store.open !== false;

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

  const picks = {};
  for (const cat of config.categories) {
    const raw = Array.isArray(body.picks?.[cat.id]) ? body.picks[cat.id] : [];
    const names = raw.map((n) => cleanText(n, 80)).filter(Boolean);
    if (names.length !== cat.picks) {
      return res.status(400).json({ error: `Please fill in both nominees for "${cat.title}".` });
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
    picks[cat.id] = names;
  }

  if (store.submissions.some((x) => x.voterKey === key)) {
    return res.status(409).json({ error: 'It looks like you have already submitted your nominations. Thank you!' });
  }
  store.submissions.push({
    id: store.nextId++,
    createdAt: new Date().toISOString(),
    voterName: voterName || null,
    voterKey: key,
    contact,
    ip: req.ip,
    userAgent: cleanText(req.get('user-agent'), 200),
    picks,
  });
  try {
    save();
  } catch (err) {
    console.error(err);
    store.submissions.pop();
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
  const result = {};
  for (const cat of config.categories) result[cat.id] = new Map();
  for (const sub of store.submissions) {
    for (const [catId, names] of Object.entries(sub.picks)) {
      const map = result[catId];
      if (!map) continue;
      for (const name of names) {
        const k = nameKey(name);
        const entry = map.get(k) || { votes: 0, counts: new Map() };
        entry.votes += 1;
        entry.counts.set(name, (entry.counts.get(name) || 0) + 1);
        map.set(k, entry);
      }
    }
  }
  for (const map of Object.values(result)) {
    for (const e of map.values()) e.spellings = [...e.counts].map(([name, n]) => ({ name, n }));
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
  const subs = store.submissions;
  const todayStr = new Date().toISOString().slice(0, 10);
  res.json({
    open: isOpen(),
    totalSubmissions: subs.length,
    submissionsToday: subs.filter((x) => x.createdAt.slice(0, 10) === todayStr).length,
    lastSubmissionAt: subs.length ? subs[subs.length - 1].createdAt : null,
    categories: config.categories.map(({ id, title, picks }) => ({ id, title, picks })),
    tallies: buildTallies(),
  });
});

function loadSubmissions() {
  return [...store.submissions].reverse().map((s) => ({
    id: s.id,
    createdAt: s.createdAt,
    voterName: s.voterName,
    contact: s.contact,
    picks: s.picks,
  }));
}

app.get('/api/admin/submissions', requireAdmin, (req, res) => {
  res.json({ submissions: loadSubmissions() });
});

app.delete('/api/admin/submissions/:id', requireAdmin, (req, res) => {
  const before = store.submissions.length;
  store.submissions = store.submissions.filter((x) => x.id !== Number(req.params.id));
  if (store.submissions.length !== before) save();
  res.json({ ok: store.submissions.length !== before });
});

app.post('/api/admin/status', requireAdmin, (req, res) => {
  store.open = !!req.body?.open;
  save();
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
