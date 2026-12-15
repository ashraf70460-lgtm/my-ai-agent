// Latest news from the society websites in the agent's task list, fetched by the server.
// The scheduled agent run cannot open these sites itself, so it reads this endpoint instead.
// GET /api/news?days=3 -> { at, days, sources:[{ id, name, url, status:"ok"|"unreachable", via, items:[{ title, url, date }] }] }
// Only the https websites listed in the tasks (or public/data/config.json) are fetched; no other URL is accepted.
// Order per site: its RSS/Atom feed (found on the page, or WordPress /feed/), then headlines on the page,
// then Google News results for the site. Items with a date older than `days` are left out.
import { list } from '@vercel/blob';

const UA = 'Mozilla/5.0 (compatible; PulmonologistAgent/1.0; +https://my-ai-agent-coral.vercel.app)';
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…' };
const decode = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m).replace(/\s+/g, ' ').trim();

async function get(url, ms = 9000) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml;q=0.9,*/*;q=0.8' }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
    const text = r.ok ? (await r.text()).slice(0, 2_000_000) : '';
    return { ok: r.ok, status: r.status, text, url: r.url || url };
  } catch (e) {
    return { ok: false, status: 0, text: '', url, error: String((e && e.name) || e) };
  }
}

function parseFeed(xml, base) {
  const out = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks.slice(0, 40)) {
    const tag = (n) => { const m = new RegExp(`<${n}[^>]*>([\\s\\S]*?)<\\/${n}>`, 'i').exec(b); return m ? m[1] : ''; };
    let link = decode(tag('link'));
    if (!link) { const m = /<link[^>]*href=["']([^"']+)["']/i.exec(b); link = m ? m[1] : ''; }
    const d = decode(tag('pubDate') || tag('published') || tag('updated') || tag('dc:date'));
    const t = Date.parse(d);
    const title = decode(tag('title'));
    try { link = new URL(link, base).href; } catch { link = ''; }
    if (title && /^https:/.test(link)) out.push({ title: title.slice(0, 300), url: link, date: isNaN(t) ? null : new Date(t).toISOString() });
  }
  return out;
}

function feedLinks(html, base) {
  const out = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/rel=["']?alternate/i.test(tag) || !/(rss|atom)\+xml/i.test(tag)) continue;
    const h = /href=["']([^"']+)["']/i.exec(tag);
    if (h) { try { out.push(new URL(decode(h[1]), base).href); } catch { /* skip */ } }
  }
  return out.filter((u) => !/comments/i.test(u));
}

function pageHeadlines(html, base) {
  const host = new URL(base).host, seen = new Set(), out = [];
  const body = html.replace(/<(script|style|nav|footer|header)\b[\s\S]*?<\/\1>/gi, ' ');
  for (const m of body.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    let url; try { url = new URL(decode(m[1]), base); } catch { continue; }
    if (url.protocol !== 'https:' || url.host !== host || url.pathname.split('/').filter(Boolean).length < 2) continue;
    const title = decode(m[2]);
    if (title.length < 25 || title.length > 220 || seen.has(url.href)) continue;
    seen.add(url.href);
    const after = body.slice(m.index, m.index + 600);
    const dm = /(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2})/i.exec(after);
    const t = dm ? Date.parse(dm[1]) : NaN;
    out.push({ title: title.slice(0, 300), url: url.href, date: isNaN(t) ? null : new Date(t).toISOString() });
    if (out.length >= 15) break;
  }
  return out;
}

async function googleNews(host, days) {
  const q = encodeURIComponent(`site:${host.replace(/^www\./, '')} when:${Math.max(1, Math.min(days, 30))}d`);
  const r = await get(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, 8000);
  return r.ok ? parseFeed(r.text, 'https://news.google.com/') : [];
}

async function checkSource(src, days) {
  const since = Date.now() - days * 864e5;
  const recent = (items) => items.filter((x) => !x.date || Date.parse(x.date) >= since - 864e5).slice(0, 12);
  const page = await get(src.url);
  const origin = new URL(src.url).origin;
  const feeds = page.ok ? feedLinks(page.text, page.url) : [];
  if (!feeds.length && (/wp-content|wordpress/i.test(page.text) || !page.ok)) feeds.push(origin + '/feed/');
  for (const f of [...new Set(feeds)].slice(0, 3)) {
    const r = await get(f, 8000);
    if (r.ok && /<(rss|feed|rdf)/i.test(r.text.slice(0, 2000))) {
      const items = parseFeed(r.text, r.url);
      if (items.length) return { status: 'ok', via: 'feed', feed: f, items: recent(items) };
    }
  }
  const head = page.ok ? pageHeadlines(page.text, page.url) : [];
  const dated = head.filter((x) => x.date);
  if (dated.length) return { status: 'ok', via: 'page', items: recent(head) };
  const gn = await googleNews(new URL(src.url).host, days).catch(() => []);
  if (gn.length) return { status: 'ok', via: 'google-news', items: recent(gn), pageHeadlines: head.slice(0, 8) };
  if (head.length) return { status: 'ok', via: 'page', items: head.slice(0, 10), note: 'headlines have no dates; compare with earlier reports' };
  return { status: page.ok ? 'ok' : 'unreachable', via: page.ok ? 'page' : null, httpStatus: page.status, error: page.error, items: [] };
}

async function taskSources(req) {
  let tasks = null;
  try {
    if (process.env.BLOB_READ_WRITE_TOKEN) {
      const { blobs } = await list({ prefix: 'state/state.json', limit: 1 });
      if (blobs.length) { const r = await fetch(blobs[0].url + '?t=' + Date.now(), { cache: 'no-store' }); if (r.ok) tasks = (await r.json()).tasks; }
    }
  } catch { /* fall back to config */ }
  if (!Array.isArray(tasks) || !tasks.length) {
    try { const r = await fetch(`https://${req.headers.host}/data/config.json`, { signal: AbortSignal.timeout(5000) }); if (r.ok) tasks = (await r.json()).tasks; } catch { /* none */ }
  }
  const out = new Map();
  for (const t of tasks || []) {
    if (!t || t.enabled === false) continue;
    for (const s of t.sources || []) {
      if (!s || (s.type && s.type !== 'website') || !/^https:\/\//i.test(s.url || '') || /belalfadel|t\.me\//i.test(s.url)) continue;
      if (!out.has(s.url)) out.set(s.url, { id: String(s.id || ''), name: String(s.name || s.url), url: s.url });
    }
  }
  return [...out.values()].slice(0, 15);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'method-not-allowed' }); }
  const days = Math.max(1, Math.min(parseInt((req.query && req.query.days) || '3', 10) || 3, 30));
  try {
    const sources = await taskSources(req);
    const results = await Promise.all(sources.map(async (s) => ({ ...s, ...(await checkSource(s, days).catch((e) => ({ status: 'unreachable', error: String(e && e.message || e), items: [] }))) })));
    res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=3600');
    return res.status(200).json({ at: new Date().toISOString(), days, sources: results });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(500).json({ error: 'news-failed', detail: String((e && e.message) || e) });
  }
}
export const _test = { parseFeed, feedLinks, pageHeadlines, decode };
