// Pulmonologist app state, kept in Vercel Blob so it syncs across phone and computer.
// GET without a PIN  -> { state: { tasks, topics }, auth:false, pinRequired }   (what the scheduled agent run needs)
// GET with the PIN   -> { state: <whole state>, auth:true, pinRequired }
// PUT with the PIN   -> merges the sent state with the stored one item by item (see public/js/merge.js),
//                       stores the result and returns { ok, updatedAt, edited, state? } — state is included
//                       when the stored copy added something the device did not have.
import { put, list } from '@vercel/blob';
import { requirePin, pinRequired, pinGiven } from './_auth.js';
import '../public/js/merge.js';

const PATH = 'state/state.json';
const { merge } = globalThis.PulmoMerge;

function configured() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

async function readState() {
  const { blobs } = await list({ prefix: PATH, limit: 1 });
  if (!blobs.length) return null;
  const r = await fetch(`${blobs[0].url}?t=${Date.now()}`, { cache: 'no-store' });
  if (!r.ok) return null;
  return r.json();
}

const publicPart = (s) => (s ? { tasks: Array.isArray(s.tasks) ? s.tasks : [], topics: Array.isArray(s.topics) ? s.topics : [] } : null);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!configured()) {
    return res.status(501).json({ error: 'storage-not-configured' });
  }
  try {
    if (req.method === 'GET') {
      // No PIN sent: only the agent's tasks and topics, never saved items, history or watches.
      if (pinRequired() && !pinGiven(req)) {
        return res.status(200).json({ state: publicPart(await readState()), auth: false, pinRequired: true });
      }
      if (!(await requirePin(req, res))) return;
      return res.status(200).json({ state: await readState(), auth: true, pinRequired: pinRequired() });
    }
    if (req.method === 'PUT' || req.method === 'POST') {
      if (!(await requirePin(req, res))) return;
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!body || typeof body !== 'object' || !Array.isArray(body.tasks)) {
        return res.status(400).json({ error: 'invalid-state' });
      }
      const current = await readState();
      const m = current && current.topics ? merge(current, body) : { state: body, clientNewer: true, fromOlder: 0 };
      const state = {
        ...m.state,
        version: 2,
        updatedAt: new Date().toISOString(),
        tasks: Array.isArray(m.state.tasks) ? m.state.tasks : body.tasks,
        saved: Array.isArray(m.state.saved) ? m.state.saved.slice(0, 500) : []
      };
      if (JSON.stringify(state).length > 900000) return res.status(413).json({ error: 'too-large' });
      await put(PATH, JSON.stringify(state, null, 2), {
        access: 'public',
        allowOverwrite: true,
        addRandomSuffix: false,
        contentType: 'application/json',
        cacheControlMaxAge: 60
      });
      const changed = !m.clientNewer || m.fromOlder > 0;
      return res.status(200).json({ ok: true, updatedAt: state.updatedAt, edited: state.edited || 0, ...(changed ? { state } : {}) });
    }
    res.setHeader('Allow', 'GET, PUT');
    return res.status(405).json({ error: 'method-not-allowed' });
  } catch (e) {
    return res.status(500).json({ error: 'server-error', detail: String(e && e.message || e) });
  }
}
