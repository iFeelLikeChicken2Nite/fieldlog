// Fieldlog community backend: listener-submitted stories and photos (held for the owner's approval), votes and reports.
// Cloudflare Worker + D1, with the photo files in R2. The owner signs in with the same GitHub token the app's editor uses.
const KINDS = ['landmark', 'history', 'haunted', 'other'];
const LIMITS = {submit:[5, 3600], vote:[300, 3600], report:[20, 3600], photo:[10, 3600], removal:[20, 3600]};
// photo limits; the total stays well inside R2's free 10 GB
const PHOTO_MAX = 2500000, PHOTO_TOTAL = 6e9, PHOTO_WAITING = 500;
const OWNER_ONLY = ['/queue', '/moderate', '/ban', '/photo-file', '/photo-moderate', '/removal-decide'];
const now = () => Date.now();
const json = (data, status = 200, h = {}) => new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json', ...h}});

async function sha(s){ const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join(''); }
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+\n/g, '\n').trim().slice(0, max);
const noLinks = s => s.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '').replace(/[ \t]{2,}/g, ' ').trim();
const goodDevice = d => typeof d === 'string' && /^[a-z0-9-]{16,64}$/i.test(d);
function goodUrl(u){ u = clean(u, 400); if (!u) return ''; try { const x = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch (e) { return ''; } }

// Checks that the bytes are a JPEG and returns a copy without its metadata (EXIF, which can hold the GPS spot
// where it was taken, XMP, comments), plus its size in pixels. Null if it isn't a JPEG we can read.
function cleanJpeg(b){
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const parts = [b.subarray(0, 2)]; let i = 2, w = 0, h = 0;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; } // padding
    const len = b[i + 2] << 8 | b[i + 3], end = i + 2 + len;
    if (len < 2 || end > b.length) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { h = b[i + 5] << 8 | b[i + 6]; w = b[i + 7] << 8 | b[i + 8]; }
    // keep everything but APPn and comments; of the APPn, colour profiles (2) and Adobe's colour flag (14) matter
    if (!(m >= 0xe0 && m <= 0xef || m === 0xfe) || m === 0xe0 || m === 0xee || m === 0xe2 && String.fromCharCode(...b.subarray(i + 4, i + 15)) === 'ICC_PROFILE') parts.push(b.subarray(i, end));
    i = end;
    if (m === 0xda) { // picture data, up to the end marker
      let e = b.length - 2; while (e >= i && !(b[e] === 0xff && b[e + 1] === 0xd9)) e--;
      if (e < i || !w || !h) return null;
      parts.push(b.subarray(i, e + 2));
      const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let at = 0;
      for (const x of parts) { out.set(x, at); at += x.length; }
      return {bytes:out, w, h};
    }
  }
  return null;
}
// Names a photo by where it comes from, so a request and a removal always mean the same picture whatever size was
// loaded: fl:<id> for listeners' own, wm:<file> for Wikimedia, url:<address> for the rest. The app has the same function.
function photoPid(src){
  let u; try { u = new URL(src); } catch (e) { return ''; }
  if (u.protocol !== 'https:' && u.hostname !== 'localhost') return '';
  const own = u.pathname.match(/^\/photo\/([a-f0-9]{16})\.jpg$/); if (own) return 'fl:' + own[1];
  if (u.hostname !== 'upload.wikimedia.org') return 'url:' + u.origin + u.pathname;
  let f = u.pathname.split('/').pop().replace(/^\d+px-/, ''); try { f = decodeURIComponent(f); } catch (e) {}
  return 'wm:' + f.toLowerCase();
}
const photoFile = id => `photos/${id}.jpg`;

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
  const upload = path === '/photo' && req.method === 'POST';
  if (upload && !(+req.headers.get('content-length') <= PHOTO_MAX + 20000)) return json({error:'That photo is too big.'}, 413);
  const form = upload ? await req.formData().catch(() => null) : null;
  const body = form ? Object.fromEntries(form) : req.method === 'POST' && !upload ? await req.json().catch(() => ({})) : {};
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
    const keys = (Array.isArray(body.keys) ? body.keys : []).filter(k => typeof k === 'string' && k.length < 200).slice(0, 99); // D1 takes 100 values per query, and one is the device
    if (!keys.length) return json({tallies:{}, mine:{}, photos:{}});
    const q = keys.map(() => '?').join(',');
    const {results} = await env.DB.prepare(`SELECT key, up, down FROM tallies WHERE key IN (${q})`).bind(...keys).all();
    const mine = {};
    if (goodDevice(dev)) { const m = await env.DB.prepare(`SELECT key, v FROM votes WHERE device = ? AND key IN (${q})`).bind(dev, ...keys).all(); for (const x of m.results) mine[x.key] = x.v; }
    const photos = {}, ph = await env.DB.prepare(`SELECT id, key, credit FROM photos WHERE status = 'approved' AND key IN (${q}) ORDER BY created DESC LIMIT 400`).bind(...keys).all();
    for (const x of ph.results) (photos[x.key] ||= []).push({id:x.id, credit:x.credit || ''});
    return json({tallies:Object.fromEntries(results.map(x => [x.key, {up:x.up, down:x.down}])), mine, photos});
  }
  // photos the owner removed: pid -> the place it's removed from, or * for everywhere
  if (path === '/removed' && req.method === 'GET') {
    const {results} = await env.DB.prepare('SELECT pid, key FROM photo_blocks ORDER BY created DESC LIMIT 5000').all();
    return json({removed:results.map(x => [x.pid, x.key])}, 200, {'cache-control':'public, max-age=120'});
  }
  const shot = path.match(/^\/photo\/([a-f0-9]{16})\.jpg$/);
  if (shot && req.method === 'GET') {
    const ok = await env.DB.prepare("SELECT 1 FROM photos WHERE id = ? AND status = 'approved'").bind(shot[1]).first();
    const f = ok && await env.PHOTOS.get(photoFile(shot[1]));
    if (!f) return json({error:'not found'}, 404);
    return new Response(f.body, {headers:{'content-type':'image/jpeg', 'cache-control':'public, max-age=86400', 'x-content-type-options':'nosniff'}});
  }
  if (!OWNER_ONLY.includes(path) && req.method === 'POST' && !goodDevice(dev)) return json({error:'device'}, 400);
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
  if (upload) {
    if (await limited(env, 'photo', dev) || await limited(env, 'photo', ip)) return json({error:'Too many photos for now. Try again in an hour.'}, 429);
    const key = clean(body.key, 200), title = clean(body.title, 200), credit = noLinks(clean(body.credit, 40)), lat = parseFloat(body.lat), lon = parseFloat(body.lon);
    if (!key || !title) return json({error:'Which place is this?'}, 400);
    if (body.agree !== '1') return json({error:'Please confirm that you took the photo.'}, 400);
    const raw = body.photo && body.photo.arrayBuffer ? new Uint8Array(await body.photo.arrayBuffer()) : null;
    if (raw && raw.length > PHOTO_MAX) return json({error:'That photo is too big.'}, 413);
    const pic = raw && cleanJpeg(raw);
    if (!pic) return json({error:'That photo couldn\'t be read.'}, 400);
    if (Math.max(pic.w, pic.h) < 500 || Math.min(pic.w, pic.h) < 300) return json({error:'That photo is too small to fill the screen.'}, 400);
    const t = await env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS total, COALESCE(SUM(status = 'pending'), 0) AS waiting FROM photos WHERE status != 'rejected'").first();
    if (t.waiting >= PHOTO_WAITING || t.total + pic.bytes.length > PHOTO_TOTAL) return json({error:'No room for more photos right now. Try again another day.'}, 503);
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    await env.PHOTOS.put(photoFile(id), pic.bytes, {httpMetadata:{contentType:'image/jpeg'}});
    try {
      await env.DB.prepare("INSERT INTO photos (id, key, title, credit, lat, lon, w, h, bytes, status, device, ip, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)")
        .bind(id, key, title, credit || null, isFinite(lat) ? lat : null, isFinite(lon) ? lon : null, pic.w, pic.h, pic.bytes.length, dev, ip, now()).run();
    } catch (e) { await env.PHOTOS.delete(photoFile(id)); throw e; }
    return json({ok:true, id});
  }
  if (path === '/mine' && req.method === 'GET') {
    if (!goodDevice(dev)) return json({error:'device'}, 400);
    const {results} = await env.DB.prepare('SELECT * FROM subs WHERE device = ? ORDER BY created DESC LIMIT 100').bind(dev).all();
    const ph = await env.DB.prepare('SELECT id, title, status FROM photos WHERE device = ? ORDER BY created DESC LIMIT 100').bind(dev).all();
    const said = s => s.status === 'rejected' ? 'not approved' : s.status;
    return json({stories:results.map(s => ({...pub(s), status:said(s)})), photos:ph.results.map(s => ({id:s.id, title:s.title, status:said(s)}))});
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
  if (path === '/removal' && req.method === 'POST') { // someone asks for a photo to be taken out
    if (await limited(env, 'removal', dev) || await limited(env, 'removal', ip)) return json({error:'Too many requests for now. Try again in an hour.'}, 429);
    const src = clean(body.src, 800), pid = photoPid(src), key = clean(body.key, 200), title = clean(body.title, 200);
    if (!pid || pid.length > 800 || !key || !title) return json({error:'Which photo is this?'}, 400);
    if (pid.startsWith('fl:') && !await env.DB.prepare("SELECT 1 FROM photos WHERE id = ? AND status = 'approved'").bind(pid.slice(3)).first()) return json({ok:true}); // already gone
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM photo_reqs WHERE status = 'open'").first();
    if (n.n >= 1000) return json({error:'The owner has too many requests waiting. Try again another day.'}, 503);
    await env.DB.prepare("INSERT OR REPLACE INTO photo_reqs (pid, key, device, title, src, cap, why, note, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)")
      .bind(pid, key, dev, title, src, clean(body.cap, 200), ['wrong', 'mine', 'bad'].includes(body.why) ? body.why : 'other', clean(body.note, 300) || null, now()).run();
    return json({ok:true});
  }
  // ---- owner only ----
  if (OWNER_ONLY.includes(path)) {
    if (!await isOwner(req, env)) return json({error:'Only the owner can do that.'}, 403);
    if (path === '/queue') {
      const {results} = await env.DB.prepare("SELECT s.*, t.up, t.down, t.reports FROM subs s LEFT JOIN tallies t ON t.key = 'sub:' || s.id WHERE s.status = 'pending' ORDER BY s.flagged DESC, s.created LIMIT 100").all();
      const rep = await env.DB.prepare("SELECT t.key, t.reports, t.up, t.down, (SELECT group_concat(why, ' | ') FROM reports r WHERE r.key = t.key) AS why FROM tallies t WHERE t.reports > 0 AND t.key NOT LIKE 'sub:%' ORDER BY t.reports DESC LIMIT 50").all();
      const cols = 'id, key, title, credit, lat, lon, w, h, status, device, created';
      const ph = await env.DB.prepare(`SELECT * FROM (SELECT ${cols} FROM photos WHERE status = 'pending' ORDER BY created LIMIT 60) UNION ALL SELECT * FROM (SELECT ${cols} FROM photos WHERE status = 'approved' ORDER BY reviewed DESC LIMIT 60)`).all();
      const rq = await env.DB.prepare("SELECT pid, key, MAX(title) AS title, MAX(src) AS src, MAX(cap) AS cap, COUNT(*) AS n, group_concat(DISTINCT why) AS whys, group_concat(note, ' | ') AS notes FROM photo_reqs WHERE status = 'open' GROUP BY pid, key ORDER BY MIN(created) LIMIT 60").all();
      const gone = await env.DB.prepare('SELECT pid, key, title, src, cap FROM photo_blocks ORDER BY created DESC LIMIT 60').all();
      return json({removals:rq.results, removed:gone.results, pending:results.map(s => ({...pub(s), created:s.created, flagged:!!s.flagged, up:s.up || 0, down:s.down || 0, reports:s.reports || 0, device:s.device})), reported:rep.results,
        photos:ph.results.filter(x => x.status === 'pending'), shown:ph.results.filter(x => x.status === 'approved')});
    }
    if (path === '/photo-file') { // the owner looks at a photo before it's approved
      const f = await env.PHOTOS.get(photoFile(clean(u.searchParams.get('id'), 40)));
      if (!f) return json({error:'not found'}, 404);
      return new Response(f.body, {headers:{'content-type':'image/jpeg', 'cache-control':'no-store', 'x-content-type-options':'nosniff'}});
    }
    if (path === '/photo-moderate') {
      const id = clean(body.id, 40), act = body.action;
      if (!await env.DB.prepare('SELECT 1 FROM photos WHERE id = ?').bind(id).first()) return json({error:'not found'}, 404);
      if (act === 'approve') await env.DB.prepare("UPDATE photos SET status = 'approved', reviewed = ?, credit = CASE WHEN ? THEN NULL ELSE credit END WHERE id = ? AND status = 'pending'").bind(now(), body.noName === true ? 1 : 0, id).run();
      else if (act === 'reject') { // also takes down one approved earlier; the file itself is deleted
        await env.DB.prepare("UPDATE photos SET status = 'rejected', reviewed = ? WHERE id = ?").bind(now(), id).run();
        await env.PHOTOS.delete(photoFile(id));
        await env.DB.prepare('DELETE FROM photo_reqs WHERE pid = ?').bind('fl:' + id).run();
      } else return json({error:'action'}, 400);
      return json({ok:true});
    }
    if (path === '/removal-decide') { // keep, remove here, remove everywhere, or put back
      const pid = clean(body.pid, 800), key = clean(body.key, 200), act = body.action;
      if (!pid || !key) return json({error:'photo'}, 400);
      if (act === 'keep') await env.DB.prepare("UPDATE photo_reqs SET status = 'kept' WHERE pid = ? AND key = ? AND status = 'open'").bind(pid, key).run();
      else if (act === 'restore') await env.DB.prepare('DELETE FROM photo_blocks WHERE pid = ? AND key = ?').bind(pid, key).run();
      else if (act === 'here' || act === 'all') {
        const q = await env.DB.prepare('SELECT title, src, cap FROM photo_reqs WHERE pid = ? AND key = ? LIMIT 1').bind(pid, key).first();
        if (!q) return json({error:'not found'}, 404);
        await env.DB.prepare('INSERT OR REPLACE INTO photo_blocks (pid, key, title, src, cap, created) VALUES (?, ?, ?, ?, ?, ?)').bind(pid, act === 'all' ? '*' : key, q.title, q.src, q.cap, now()).run();
        if (act === 'all') await env.DB.prepare('DELETE FROM photo_reqs WHERE pid = ?').bind(pid).run();
        else await env.DB.prepare('DELETE FROM photo_reqs WHERE pid = ? AND key = ?').bind(pid, key).run();
      } else return json({error:'action'}, 400);
      return json({ok:true});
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
      const {results} = await env.DB.prepare("UPDATE photos SET status = 'rejected', reviewed = ? WHERE device = ? AND status = 'pending' RETURNING id").bind(now(), body.target).all();
      if (results.length) await env.PHOTOS.delete(results.map(x => photoFile(x.id)));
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
