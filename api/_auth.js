// PIN check with a lockout, shared by every endpoint that needs the app PIN.
// - Compares in constant time.
// - A wrong PIN costs a short delay and is counted per caller (hashed IP).
// - 8 wrong PINs within 15 minutes lock that caller out for 30 minutes.
// - An empty PIN is not counted: it is a device that has no PIN set, not a guess.
// Failure counts live in one small Vercel Blob file so every function instance sees them.
import { put, list } from '@vercel/blob';
import crypto from 'node:crypto';

const PATH = 'security/pin-guard.json';
const MAX_FAILS = 8, WINDOW_MS = 15 * 60 * 1000, LOCK_MS = 30 * 60 * 1000, CACHE_MS = 20 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let memo = { at: 0, data: { ips: {} }, url: '', listedAt: 0 };

export const pinRequired = () => Boolean(process.env.APP_PIN);
export const pinGiven = (req) => String((req.headers && req.headers['x-app-pin']) || '');

function same(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// True when the request carries the right PIN, or when no PIN is configured.
export function pinMatches(req) {
  const need = process.env.APP_PIN;
  return !need || same(pinGiven(req), need);
}

function caller(req) {
  const h = req.headers || {};
  const ip = String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || 'unknown').trim();
  return crypto.createHash('sha256').update('pulmo|' + ip).digest('hex').slice(0, 24);
}

async function load(force = false) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return memo.data;
  if (!force && Date.now() - memo.at < CACHE_MS) return memo.data;
  try {
    if (!memo.url && (force || Date.now() - memo.listedAt > 5 * 60 * 1000)) { memo.listedAt = Date.now(); const { blobs } = await list({ prefix: PATH, limit: 1 }); memo.url = blobs.length ? blobs[0].url : ''; }
    if (memo.url) {
      const r = await fetch(memo.url + '?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) memo.data = await r.json();
    }
  } catch { /* keep the last known copy */ }
  if (!memo.data || typeof memo.data.ips !== 'object') memo.data = { ips: {} };
  memo.at = Date.now();
  return memo.data;
}

async function saveData(data) {
  const now = Date.now();
  for (const [k, v] of Object.entries(data.ips)) if (!v || ((v.until || 0) < now && now - (v.first || 0) > WINDOW_MS)) delete data.ips[k];
  memo = { ...memo, at: now, data };
  if (!process.env.BLOB_READ_WRITE_TOKEN) return;
  try {
    const b = await put(PATH, JSON.stringify(data), { access: 'public', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', cacheControlMaxAge: 60 });
    memo.url = b.url;
  } catch { /* the in-memory copy still applies on this instance */ }
}

// Checks the PIN and the lockout. Sends 401/429 itself and returns false when the call must stop.
export async function requirePin(req, res) {
  if (!pinRequired()) return true;
  const id = caller(req);
  const data = await load();
  const rec = data.ips[id];
  if (rec && (rec.until || 0) > Date.now()) {
    const wait = Math.ceil((rec.until - Date.now()) / 1000);
    res.setHeader('Retry-After', String(wait));
    res.status(429).json({ error: 'locked', retryAfter: wait });
    return false;
  }
  if (pinMatches(req)) return true;
  if (pinGiven(req)) {
    const fresh = await load(true);
    const now = Date.now();
    let r = fresh.ips[id];
    if (!r || now - (r.first || 0) > WINDOW_MS) r = { n: 0, first: now };
    r.n += 1;
    if (r.n >= MAX_FAILS) r.until = now + LOCK_MS;
    fresh.ips[id] = r;
    await saveData(fresh);
    await sleep(700);
  }
  res.status(401).json({ error: 'bad-pin' });
  return false;
}
