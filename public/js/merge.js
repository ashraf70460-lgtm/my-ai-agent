/* PULMONOLOGIST-AGENT — merges two copies of the app state item by item, so a save from one device
   never wipes items added on another. Used by the app (plain <script>) and by api/state.js (import).
   Deletions are remembered in state.gone ({ "list:id": time }) and additions in state.born, so a deleted item is
   not brought back by an older copy, while an item added again after its deletion stays. */
(function (g) {
  const KEYS = { saved: 'id', watches: 'id', tasks: 'id', guidelines: 'id', watch: 'id', events: 'id', videos: 'id', people: 'id', books: 'id', sources: 'id', topics: 'k', folders: '=', history: 't' };
  const KEEP_DAYS = 90, MAX_GONE = 3000;
  function keyOf(list, x) {
    const k = KEYS[list];
    if (x == null) return null;
    if (k === '=') return String(x);
    if (k === 't') return x.t != null ? x.t + '|' + (x.url || '') : null;
    return x[k] != null ? String(x[k]) : null;
  }
  const arr = (s, n) => (s && Array.isArray(s[n]) ? s[n] : null);
  function ids(s) {
    const o = {};
    for (const n of Object.keys(KEYS)) o[n] = new Set((arr(s, n) || []).map((x) => keyOf(n, x)).filter(Boolean));
    return o;
  }
  // Call on every local save with the ids from the previous save; records what was removed since.
  function noteGone(prev, s, now) {
    if (!s.gone || typeof s.gone !== 'object') s.gone = {};
    if (!s.born || typeof s.born !== 'object') s.born = {};
    const cur = ids(s);
    if (prev) for (const n of Object.keys(KEYS)) {
      for (const id of prev[n] || []) if (!cur[n].has(id)) s.gone[n + ':' + id] = now;
      for (const id of cur[n]) if (!prev[n] || !prev[n].has(id)) { s.born[n + ':' + id] = now; delete s.gone[n + ':' + id]; }
    }
    return cur;
  }
  const union = (a, b) => { const o = {}; for (const src of [a, b]) if (src && typeof src === 'object') for (const [k, v] of Object.entries(src)) if (!o[k] || o[k] < v) o[k] = v; return o; };
  // server and client are whole states. Settings come from whichever copy was edited last;
  // list items are combined: the newer copy's version wins, items only in the older copy are kept unless deleted.
  function merge(server, client) {
    server = server || {}; client = client || {};
    const clientNewer = (client.edited || 0) >= (server.edited || 0);
    const newer = clientNewer ? client : server, older = clientNewer ? server : client;
    const out = { ...older, ...newer };
    const gone = union(server.gone, client.gone), born = union(server.born, client.born);
    const alive = (n, k) => !k || !gone[n + ':' + k] || (born[n + ':' + k] || 0) > gone[n + ':' + k];
    let fromOlder = 0;
    for (const n of Object.keys(KEYS)) {
      const a = arr(newer, n), b = arr(older, n);
      if (!a && !b) continue;
      const base = (a || []).filter((x) => alive(n, keyOf(n, x)));
      const have = new Set(base.map((x) => keyOf(n, x)));
      const extra = (b || []).filter((x) => { const k = keyOf(n, x); return k && !have.has(k) && alive(n, k); });
      fromOlder += extra.length;
      let list = base.concat(extra);
      if (n === 'history') list = list.sort((x, y) => (y.t || 0) - (x.t || 0)).slice(0, 200);
      if (n === 'saved') list = list.slice(0, 500);
      out[n] = list;
    }
    out.seen = { ...(older.seen || {}), ...(newer.seen || {}) };
    const present = ids(out), cutoff = Date.now() - KEEP_DAYS * 864e5;
    const kept = Object.entries(gone).filter(([k, v]) => { const i = k.indexOf(':'); const n = k.slice(0, i); return v > cutoff && !(present[n] && present[n].has(k.slice(i + 1))); })
      .sort((x, y) => y[1] - x[1]).slice(0, MAX_GONE);
    out.gone = Object.fromEntries(kept);
    out.born = Object.fromEntries(Object.entries(born).filter(([, v]) => v > cutoff).sort((x, y) => y[1] - x[1]).slice(0, MAX_GONE));
    out.edited = Math.max(server.edited || 0, client.edited || 0);
    return { state: out, clientNewer, fromOlder };
  }
  g.PulmoMerge = { merge, ids, noteGone, keyOf, KEYS };
})(typeof window !== 'undefined' ? window : globalThis);
