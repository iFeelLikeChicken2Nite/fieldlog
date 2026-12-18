// Fieldlog community backend: listener-submitted stories (held for the owner's approval), votes and reports.
// Cloudflare Worker + D1. The owner signs in with the same GitHub token the app's editor uses.
const KINDS = ['landmark', 'history', 'haunted', 'other'];
const LIMITS = {submit:[5, 3600], vote:[300, 3600], report:[20, 3600]};
const now = () => Date.now();
const json = (data, status = 200, h = {}) => new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json', ...h}});

async function sha(s){ const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join(''); }
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+\n/g, '\n').trim().slice(0, max);
const noLinks = s => s.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '').replace(/[ \t]{2,}/g, ' ').trim();
const goodDevice = d => typeof d === 'string' && /^[a-z0-9-]{16,64}$/i.test(d);
function goodUrl(u){ u = clean(u, 400); if (!u) return ''; try { const x = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch (e) { return ''; } }

async function limited(env, kind, who){
  const [max, win] = LIMITS[kind], b = kind + ':' + who, t = now();
  const row = await env.DB.prepare('SELECT n, until FROM rate WHERE bucket = ?').bind(b).first();
  if (!row || row.until < t) { await env.DB.prepare('INSERT OR REPLACE INTO rate (bucket, n, until) VALUES (?, 1, ?)').bind(b, t + win * 1000).run(); return false; }
  if (row.n >= max) return true;
  await env.DB.prepare('UPDATE rate SET n = n + 1 WHERE bucket = ?').bind(b).run();
  return false;
}
// owner check: the bearer token must belong to the OWNER GitHub account (remembered for 10 minutes per token)
const ownerCache = new Map();
async function isOwner(req, env){
  const tok = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok) return false;
  const k = await sha(tok), hit = ownerCache.get(k);
  if (hit && hit.until > now()) return hit.ok;
  const r = await fetch('https://api.github.com/user', {headers:{authorization:'Bearer ' + tok, 'user-agent':'fieldlog-community', accept:'application/vnd.github+json'}});
  const ok = r.ok && ((await r.json()).login || '').toLowerCase() === env.OWNER.toLowerCase();
  ownerCache.set(k, {ok, until:now() + 600000});
  return ok;
}
async function tallyAdd(env, key, up, down, reports){
  await env.DB.prepare('INSERT INTO tallies (key, up, down, reports) VALUES (?1, MAX(?2,0), MAX(?3,0), MAX(?4,0)) ON CONFLICT(key) DO UPDATE SET up = MAX(0, up + ?2), down = MAX(0, down + ?3), reports = MAX(0, reports + ?4)').bind(key, up, down, reports).run();
}
const pub = s => ({id:s.id, kind:s.kind, title:s.title, text:s.text, url:s.url || '', year:s.year || null, lat:s.lat, lon:s.lon});

async function handle(req, env){
  const u = new URL(req.url), path = u.pathname.replace(/\/+$/, '') || '/';
  const ip = await sha((req.headers.get('cf-connecting-ip') || '') + 'fieldlog');
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  const dev = body.device || u.searchParams.get('device');

  if (path === '/near' && req.method === 'GET') {
    const lat = +u.searchParams.get('lat'), lon = +u.searchParams.get('lon'), r = Math.min(50000, +u.searchParams.get('r') || 5000);
    if (!isFinite(lat) || !isFinite(lon)) return json({error:'lat/lon'}, 400);
    const dLat = r / 111000, dLon = r / (111000 * Math.max(.2, Math.cos(lat * Math.PI / 180)));
    const {results} = await env.DB.prepare("SELECT s.*, t.up, t.down FROM subs s LEFT JOIN tallies t ON t.key = 'sub:' || s.id WHERE s.status = 'approved' AND s.lat BETWEEN ? AND ? AND s.lon BETWEEN ? AND ? LIMIT 200")
      .bind(lat - dLat, lat + dLat, lon - dLon, lon + dLon).all();
    return json({stories:results.map(s => ({...pub(s), up:s.up || 0, down:s.down || 0}))}, 200, {'cache-control':'public, max-age=120'});
  }
  if (path === '/tallies' && req.method === 'POST') {
    const keys = (Array.isArray(body.keys) ? body.keys : []).filter(k => typeof k === 'string' && k.length < 200).slice(0, 100);
    if (!keys.length) return json({tallies:{}, mine:{}});
    const q = keys.map(() => '?').join(',');
    const {results} = await env.DB.prepare(`SELECT key, up, down FROM tallies WHERE key IN (${q})`).bind(...keys).all();
    const mine = {};
    if (goodDevice(dev)) { const m = await env.DB.prepare(`SELECT key, v FROM votes WHERE device = ? AND key IN (${q})`).bind(dev, ...keys).all(); for (const x of m.results) mine[x.key] = x.v; }
    return json({tallies:Object.fromEntries(results.map(x => [x.key, {up:x.up, down:x.down}])), mine});
  }
  if (!['/queue', '/moderate', '/ban'].includes(path) && req.method === 'POST' && !goodDevice(dev)) return json({error:'device'}, 400);
  if (goodDevice(dev) && await env.DB.prepare('SELECT 1 FROM banned WHERE device = ?').bind(dev).first()) return json({ok:true}); // silently ignored

  if (path === '/submit' && req.method === 'POST') {
    if (await limited(env, 'submit', dev) || await limited(env, 'submit', ip)) return json({error:'Too many submissions for now. Try again in an hour.'}, 429);
    const kind = KINDS.includes(body.kind) ? body.kind : 'other';
    const title = noLinks(clean(body.title, 120)), text = noLinks(clean(body.text, 4000)), url = goodUrl(body.url);
    const lat = +body.lat, lon = +body.lon, year = parseInt(body.year, 10);
    if (title.length < 3 || text.length < 40) return json({error:'Give it a title and at least a couple of sentences.'}, 400);
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({error:'Bad location.'}, 400);
    if (kind === 'haunted' && body.publicPlace !== true) return json({error:'Hauntings must be at a public place.'}, 400);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await env.DB.prepare('INSERT INTO subs (id, kind, title, text, url, year, lat, lon, status, device, ip, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, kind, title, text, url || null, kind === 'history' && year > -5000 && year < 2100 ? year : null, lat, lon, 'pending', dev, ip, now()).run();
    return json({ok:true, id});
  }
  if (path === '/mine' && req.method === 'GET') {
    if (!goodDevice(dev)) return json({error:'device'}, 400);
    const {results} = await env.DB.prepare('SELECT * FROM subs WHERE device = ? ORDER BY created DESC LIMIT 100').bind(dev).all();
    return json({stories:results.map(s => ({...pub(s), status:s.status === 'rejected' ? 'not approved' : s.status}))});
  }
  if (path === '/vote' && req.method === 'POST') {
    const key = clean(body.key, 200), v = [1, -1, 0].includes(body.v) ? body.v : null;
    if (!key || v == null) return json({error:'vote'}, 400);
    if (await limited(env, 'vote', dev) || await limited(env, 'vote', ip)) return json({error:'Slow down a little.'}, 429);
    const old = await env.DB.prepare('SELECT v FROM votes WHERE key = ? AND device = ?').bind(key, dev).first();
    const was = old ? old.v : 0;
    if (was === v) return json({ok:true});
    if (v) await env.DB.prepare('INSERT OR REPLACE INTO votes (key, device, v) VALUES (?, ?, ?)').bind(key, dev, v).run();
    else await env.DB.prepare('DELETE FROM votes WHERE key = ? AND device = ?').bind(key, dev).run();
    await tallyAdd(env, key, (v === 1) - (was === 1), (v === -1) - (was === -1), 0);
    return json({ok:true});
  }
  if (path === '/report' && req.method === 'POST') {
    const key = clean(body.key, 200), why = clean(body.why, 300);
    if (!key) return json({error:'key'}, 400);
    if (await limited(env, 'report', dev)) return json({error:'Too many reports for now.'}, 429);
    const r = await env.DB.prepare('INSERT OR IGNORE INTO reports (key, device, why, created) VALUES (?, ?, ?, ?)').bind(key, dev, why, now()).run();
    if (r.meta.changes) {
      await tallyAdd(env, key, 0, 0, 1);
      // three reports send a listener's story back to the owner's queue
      if (key.startsWith('sub:')) {
        const t = await env.DB.prepare('SELECT reports FROM tallies WHERE key = ?').bind(key).first();
        if (t && t.reports >= 3) await env.DB.prepare("UPDATE subs SET status = 'pending', flagged = 1 WHERE id = ? AND status = 'approved'").bind(key.slice(4)).run();
      }
    }
    return json({ok:true});
  }
  // ---- owner only ----
  if (['/queue', '/moderate', '/ban'].includes(path)) {
    if (!await isOwner(req, env)) return json({error:'Only the owner can do that.'}, 403);
    if (path === '/queue') {
      const {results} = await env.DB.prepare("SELECT s.*, t.up, t.down, t.reports FROM subs s LEFT JOIN tallies t ON t.key = 'sub:' || s.id WHERE s.status = 'pending' ORDER BY s.flagged DESC, s.created LIMIT 100").all();
      const rep = await env.DB.prepare("SELECT t.key, t.reports, t.up, t.down, (SELECT group_concat(why, ' | ') FROM reports r WHERE r.key = t.key) AS why FROM tallies t WHERE t.reports > 0 AND t.key NOT LIKE 'sub:%' ORDER BY t.reports DESC LIMIT 50").all();
      return json({pending:results.map(s => ({...pub(s), created:s.created, flagged:!!s.flagged, up:s.up || 0, down:s.down || 0, reports:s.reports || 0, device:s.device})), reported:rep.results});
    }
    if (path === '/moderate') {
      const id = clean(body.id, 40), act = body.action;
      const s = await env.DB.prepare('SELECT * FROM subs WHERE id = ?').bind(id).first();
      if (!s) return json({error:'not found'}, 404);
      if (act === 'approve') {
        const kind = KINDS.includes(body.kind) ? body.kind : s.kind;
        await env.DB.prepare("UPDATE subs SET status = 'approved', flagged = 0, reviewed = ?, kind = ?, title = ?, text = ?, url = ?, year = ? WHERE id = ?")
          .bind(now(), kind, clean(body.title ?? s.title, 120) || s.title, clean(body.text ?? s.text, 6000) || s.text, body.url !== undefined ? goodUrl(body.url) || null : s.url, body.year !== undefined ? parseInt(body.year, 10) || null : s.year, id).run();
        await env.DB.prepare("UPDATE tallies SET reports = 0 WHERE key = ?").bind('sub:' + id).run();
      } else if (act === 'reject') await env.DB.prepare("UPDATE subs SET status = 'rejected', reviewed = ? WHERE id = ?").bind(now(), id).run();
      else if (act === 'delete') await env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(id).run();
      else return json({error:'action'}, 400);
      return json({ok:true});
    }
    if (path === '/ban') {
      if (!goodDevice(body.target)) return json({error:'device'}, 400);
      await env.DB.prepare('INSERT OR IGNORE INTO banned (device, created) VALUES (?, ?)').bind(body.target, now()).run();
      await env.DB.prepare("UPDATE subs SET status = 'rejected' WHERE device = ? AND status = 'pending'").bind(body.target).run();
      return json({ok:true});
    }
  }
  if (path === '/' ) return json({ok:true, app:'fieldlog-community'});
  return json({error:'not found'}, 404);
}

export default {
  async fetch(req, env){
    const origin = req.headers.get('origin') || '';
    const allowed = (env.ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = {'access-control-allow-origin':allowed.includes(origin) ? origin : allowed[0] || '*', 'access-control-allow-methods':'GET, POST, OPTIONS', 'access-control-allow-headers':'content-type, authorization', 'access-control-max-age':'86400', vary:'origin'};
    if (req.method === 'OPTIONS') return new Response(null, {status:204, headers:cors});
    let res;
    try { res = await handle(req, env); } catch (e) { res = json({error:'server error'}, 500); }
    const h = new Headers(res.headers); for (const [k, v] of Object.entries(cors)) h.set(k, v);
    return new Response(res.body, {status:res.status, headers:h});
  }
};
