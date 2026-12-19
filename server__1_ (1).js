'use strict';
/*
 * DRAGON GRAND WARS - backend online REAL (sin dependencias npm).
 * Cuentas, chat global/clan, clanes, matchmaking contra snapshots de
 * bases de jugadores reales, raids asincronos y leaderboard.
 * Persistencia: Supabase (tabla dgw_state, 1 fila JSON) si hay
 * SUPABASE_URL + SUPABASE_SECRET_KEY (sb_secret_... nueva) o
 * SUPABASE_SERVICE_ROLE_KEY (JWT legacy); si no, archivo local
 * DATA_FILE (solo para desarrollo: en Render gratis el disco se borra).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8787', 10);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const SUPA_URL = ((process.env.SUPABASE_URL || '').match(/https?:\/\/[^\s\]\)]+/) || [''])[0].replace(/\/+$/, '');
const SUPA_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
// Claves nuevas sb_secret_ NO son JWT: van solo en apikey.
// La service_role legacy (JWT) va en apikey + Authorization Bearer.
function supaHeaders(extra) {
  const h = Object.assign({ apikey: SUPA_KEY }, extra || {});
  if (!SUPA_KEY.startsWith('sb_secret_')) h.Authorization = 'Bearer ' + SUPA_KEY;
  return h;
}
const ADMIN_KEY = process.env.ADMIN_KEY || '';

let db = { users: {}, clans: {}, chat: [], raids: [], seq: 1 };
let saveTimer = null, saving = false, saveAgain = false;

function emptyDb() { return { users: {}, clans: {}, chat: [], raids: [], seq: 1 }; }

async function loadDb() {
  if (SUPA_URL && SUPA_KEY) {
    const r = await fetch(SUPA_URL + '/rest/v1/dgw_state?id=eq.1&select=data', {
      headers: supaHeaders()
    });
    if (!r.ok) throw new Error('Supabase load HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const rows = await r.json();
    if (rows.length && rows[0].data && rows[0].data.users) db = Object.assign(emptyDb(), rows[0].data);
    console.log('DB cargada desde Supabase. Jugadores:', Object.keys(db.users).length);
  } else if (fs.existsSync(DATA_FILE)) {
    db = Object.assign(emptyDb(), JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
    console.log('DB cargada desde archivo local', DATA_FILE, 'Jugadores:', Object.keys(db.users).length);
  } else {
    console.log('DB nueva (archivo local). OJO: en Render gratis esto se borra; configura Supabase.');
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; persist(); }, 400);
}
async function persist() {
  if (saving) { saveAgain = true; return; }
  saving = true;
  try {
    if (SUPA_URL && SUPA_KEY) {
      const r = await fetch(SUPA_URL + '/rest/v1/dgw_state', {
        method: 'POST',
        headers: supaHeaders({
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal'
        }),
        body: JSON.stringify([{ id: 1, data: db, updated_at: new Date().toISOString() }])
      });
      if (!r.ok) console.error('Supabase save HTTP', r.status, (await r.text()).slice(0, 200));
    } else {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, DATA_FILE);
    }
  } catch (e) { console.error('persist error', e.message); }
  saving = false;
  if (saveAgain) { saveAgain = false; persist(); }
}

// ---------- utilidades ----------
const now = () => Date.now();
function id() { return crypto.randomBytes(9).toString('base64url'); }
function hashPw(pw, salt) {
  return crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}
function hashToken(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function clampInt(v, lo, hi, def) {
  v = parseInt(v, 10); if (!isFinite(v)) v = def;
  return Math.max(lo, Math.min(hi, v));
}
function publicUser(u) {
  const clan = u.clanId && db.clans[u.clanId] ? db.clans[u.clanId].name : '';
  return {
    id: u.id, name: u.name, th: u.th, trophies: u.trophies, stars: u.stars,
    clanId: u.clanId || null, clanName: clan, avatar: u.avatar || 0,
    lastSeen: u.lastSeen
  };
}
function snapshotOf(u) {
  // Lo que otro jugador real ve/ataca: snapshot asincrono de su base.
  return {
    playerId: u.id, name: u.name, clanName: u.clanId && db.clans[u.clanId] ? db.clans[u.clanId].name : '',
    th: u.th, trophies: u.trophies, avatar: u.avatar || 0,
    base: u.base || {}, // {bLevel:[], defLevel:[], heroLevel:[]}
    loot: {
      gold: Math.min(20000, Math.floor((u.gold || 0) * 0.2) + 300),
      elixir: Math.min(20000, Math.floor((u.elixir || 0) * 0.2) + 300),
      dark: Math.min(3000, Math.floor((u.dark || 0) * 0.2) + 40)
    }
  };
}

// rate limit simple por IP+clave
const buckets = new Map();
function rateOk(key, limit, windowMs) {
  const t = now(); let b = buckets.get(key);
  if (!b || t - b.start > windowMs) { b = { start: t, n: 0 }; buckets.set(key, b); }
  b.n++; return b.n <= limit;
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 65536) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('json invalido')); }
    });
    req.on('error', reject);
  });
}
function authUser(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const th = hashToken(h.slice(7));
  for (const u of Object.values(db.users)) if (u.tokenHash === th) return u;
  return null;
}
function issueToken(u) {
  const t = crypto.randomBytes(32).toString('base64url');
  u.tokenHash = hashToken(t); u.lastSeen = now();
  return t;
}

// ---------- rutas ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  if (req.method === 'OPTIONS') return send(res, 204, {});
  if (!rateOk(ip, 600, 60000)) return send(res, 429, { error: 'demasiadas peticiones, espera un minuto' });

  if (p === '/' || p === '/health') {
    return send(res, 200, {
      ok: true, game: 'Dragon Grand Wars', online: true,
      players: Object.keys(db.users).length, clans: Object.keys(db.clans).length,
      storage: (SUPA_URL && SUPA_KEY) ? 'supabase' : 'archivo-local (solo desarrollo)'
    });
  }

  // --- cuentas ---
  if (p === '/api/register' && req.method === 'POST') {
    if (!rateOk(ip + ':reg', 10, 3600000)) return send(res, 429, { error: 'muchos registros desde esta red' });
    const b = await readBody(req);
    const username = clean(b.username, 24).toLowerCase();
    const name = clean(b.name || b.username, 18);
    const pw = String(b.password || '');
    if (!/^[a-z0-9_.-]{3,24}$/.test(username)) return send(res, 400, { error: 'usuario: 3-24 letras/numeros/_.-' });
    if (pw.length < 6 || pw.length > 72) return send(res, 400, { error: 'contrasena minimo 6 caracteres' });
    if (Object.values(db.users).some(u => u.username === username)) return send(res, 409, { error: 'ese usuario ya existe, inicia sesion' });
    const salt = crypto.randomBytes(16).toString('hex');
    const u = {
      id: id(), username, name: name || username, salt, pwHash: hashPw(pw, salt),
      tokenHash: '', th: 1, trophies: 0, stars: 0, gold: 500, elixir: 500, dark: 300,
      avatar: 0, clanId: null, base: {}, shieldUntil: 0, createdAt: now(), lastSeen: now()
    };
    db.users[u.id] = u;
    const token = issueToken(u); scheduleSave();
    return send(res, 201, { token, user: publicUser(u) });
  }
  if (p === '/api/login' && req.method === 'POST') {
    if (!rateOk(ip + ':login', 30, 600000)) return send(res, 429, { error: 'muchos intentos, espera 10 min' });
    const b = await readBody(req);
    const username = clean(b.username, 24).toLowerCase();
    const u = Object.values(db.users).find(x => x.username === username);
    if (!u || hashPw(String(b.password || ''), u.salt) !== u.pwHash)
      return send(res, 401, { error: 'usuario o contrasena incorrectos' });
    const token = issueToken(u); scheduleSave();
    return send(res, 200, { token, user: publicUser(u) });
  }

  const me = authUser(req);
  if (p.startsWith('/api/') && !me) return send(res, 401, { error: 'inicia sesion' });
  if (me) me.lastSeen = now();

  if (p === '/api/me' && req.method === 'GET') return send(res, 200, { user: publicUser(me) });

  // Sincroniza perfil + snapshot de base (lo que otros atacan).
  // El servidor recorta valores: el cliente no puede inventar trofeos infinitos
  // de golpe; los cambios grandes se aceptan solo via raids validados.
  if (p === '/api/profile' && req.method === 'PUT') {
    const b = await readBody(req);
    if (b.name) me.name = clean(b.name, 18) || me.name;
    me.th = clampInt(b.th, 1, 18, me.th);
    me.avatar = clampInt(b.avatar, 0, 5, me.avatar || 0);
    me.gold = clampInt(b.gold, 0, 40000000, me.gold);
    me.elixir = clampInt(b.elixir, 0, 40000000, me.elixir);
    me.dark = clampInt(b.dark, 0, 650000, me.dark);
    // Primera sincronizacion: importa el progreso offline existente una vez.
    // Despues, trofeos/estrellas solo suben poco a poco (anti-trampa basico;
    // las subidas legitimas grandes llegan via /api/raid).
    const t = clampInt(b.trophies, 0, 100000, me.trophies);
    const s = clampInt(b.stars, 0, 100000, me.stars);
    if (!me.imported) {
      me.trophies = Math.min(t, 20000); me.stars = Math.min(s, 20000); me.imported = true;
    } else {
      me.trophies = t > me.trophies ? Math.min(t, me.trophies + 60) : t;
      me.stars = s > me.stars ? Math.min(s, me.stars + 30) : s;
    }
    if (b.base && typeof b.base === 'object') {
      const arr = (v, n, hi) => Array.isArray(v) ? v.slice(0, n).map(x => clampInt(x, 0, hi, 0)) : [];
      me.base = {
        bLevel: arr(b.base.bLevel, 27, 5),
        defLevel: arr(b.base.defLevel, 13, 10),
        heroLevel: arr(b.base.heroLevel, 6, 100)
      };
    }
    scheduleSave();
    return send(res, 200, { user: publicUser(me) });
  }

  // --- clanes reales ---
  if (p === '/api/clans' && req.method === 'GET') {
    const list = Object.values(db.clans).map(c => ({
      id: c.id, name: c.name, members: c.members.length, trophies: c.trophies || 0,
      leaderName: (db.users[c.leaderId] || {}).name || ''
    })).sort((a, b) => b.trophies - a.trophies).slice(0, 50);
    return send(res, 200, { clans: list });
  }
  if (p === '/api/clans' && req.method === 'POST') {
    const b = await readBody(req);
    const name = clean(b.name, 22);
    if (name.length < 3) return send(res, 400, { error: 'nombre de clan minimo 3 caracteres' });
    if (Object.values(db.clans).some(c => c.name.toLowerCase() === name.toLowerCase()))
      return send(res, 409, { error: 'ya existe un clan con ese nombre' });
    leaveClan(me);
    const c = { id: id(), name, leaderId: me.id, members: [me.id], trophies: me.trophies, createdAt: now() };
    db.clans[c.id] = c; me.clanId = c.id; scheduleSave();
    return send(res, 201, { clan: { id: c.id, name: c.name, members: 1 }, user: publicUser(me) });
  }
  const clanJoin = p.match(/^\/api\/clans\/([\w-]+)\/join$/);
  if (clanJoin && req.method === 'POST') {
    const c = db.clans[clanJoin[1]];
    if (!c) return send(res, 404, { error: 'clan no encontrado' });
    if (c.members.length >= 50) return send(res, 409, { error: 'clan lleno (50)' });
    leaveClan(me);
    c.members.push(me.id); me.clanId = c.id; recalcClan(c); scheduleSave();
    return send(res, 200, { clan: { id: c.id, name: c.name, members: c.members.length }, user: publicUser(me) });
  }
  if (p === '/api/clans/leave' && req.method === 'POST') {
    leaveClan(me); scheduleSave();
    return send(res, 200, { user: publicUser(me) });
  }
  if (p === '/api/clan' && req.method === 'GET') {
    const c = me.clanId && db.clans[me.clanId];
    if (!c) return send(res, 200, { clan: null, members: [] });
    return send(res, 200, {
      clan: { id: c.id, name: c.name, members: c.members.length, trophies: c.trophies || 0 },
      members: c.members.map(mid => db.users[mid]).filter(Boolean).map(publicUser)
        .sort((a, b) => b.trophies - a.trophies)
    });
  }

  // --- chat real (global / clan) ---
  if (p === '/api/chat' && req.method === 'GET') {
    const channel = url.searchParams.get('channel') === 'clan' ? 'clan' : 'global';
    const since = parseInt(url.searchParams.get('since') || '0', 10) || 0;
    if (channel === 'clan' && !me.clanId) return send(res, 400, { error: 'unete a un clan para usar su chat' });
    const msgs = db.chat.filter(m => m.channel === channel &&
      (channel === 'global' || m.clanId === me.clanId) && m.seq > since).slice(-60);
    return send(res, 200, { messages: msgs, seq: db.seq - 1 });
  }
  if (p === '/api/chat' && req.method === 'POST') {
    if (!rateOk(me.id + ':chat', 20, 60000)) return send(res, 429, { error: 'vas muy rapido, espera' });
    const b = await readBody(req);
    const channel = b.channel === 'clan' ? 'clan' : 'global';
    const text = clean(b.text, 180);
    if (!text) return send(res, 400, { error: 'mensaje vacio' });
    if (channel === 'clan' && !me.clanId) return send(res, 400, { error: 'unete a un clan para usar su chat' });
    const m = {
      seq: db.seq++, channel, clanId: channel === 'clan' ? me.clanId : null,
      userId: me.id, name: me.name, th: me.th, trophies: me.trophies,
      clanName: me.clanId && db.clans[me.clanId] ? db.clans[me.clanId].name : '',
      text, at: now()
    };
    db.chat.push(m);
    if (db.chat.length > 2000) db.chat = db.chat.slice(-2000);
    scheduleSave();
    return send(res, 201, { message: m });
  }

  // --- matchmaking: rival REAL (snapshot), nunca bots disfrazados ---
  if (p === '/api/match' && req.method === 'GET') {
    const pool = Object.values(db.users).filter(u =>
      u.id !== me.id && u.base && Object.keys(u.base).length &&
      (u.shieldUntil || 0) < now() &&
      !(me.clanId && u.clanId === me.clanId));
    if (!pool.length) return send(res, 404, {
      error: 'todavia no hay otros jugadores reales con base publicada. Invita amigos a crear cuenta y sincronizar su aldea.'
    });
    pool.sort((a, b) => Math.abs(a.trophies - me.trophies) - Math.abs(b.trophies - me.trophies));
    const near = pool.slice(0, Math.min(8, pool.length));
    const rival = near[Math.floor(Math.random() * near.length)];
    const snap = snapshotOf(rival);
    const battleMode = url.searchParams.get('mode') === 'recursos' ? 'recursos' : 'liga';
    snap.mode = battleMode;
    if (battleMode === 'recursos') { snap.loot.gold = Math.round(snap.loot.gold*1.8); snap.loot.elixir = Math.round(snap.loot.elixir*1.8); snap.loot.dark = Math.round(snap.loot.dark*1.8); }
    snap.offerTrophies = battleMode === 'recursos' ? 0 : Math.max(4, Math.min(40, 20 + Math.round((rival.trophies - me.trophies) / 40)));
    snap.raidToken = id();
    me.pendingRaid = { token: snap.raidToken, defenderId: rival.id, loot: snap.loot, offer: snap.offerTrophies, mode: battleMode, at: now() };
    scheduleSave();
    return send(res, 200, { rival: snap });
  }

  // Resultado del raid asincrono. El servidor recorta botin/trofeos a lo ofrecido.
  if (p === '/api/raid' && req.method === 'POST') {
    const b = await readBody(req);
    const pend = me.pendingRaid;
    if (!pend || pend.token !== b.raidToken) return send(res, 409, { error: 'raid no valido o ya reportado; busca rival otra vez' });
    if (now() - pend.at > 15 * 60000) { me.pendingRaid = null; return send(res, 409, { error: 'raid vencido; busca rival otra vez' }); }
    const defender = db.users[pend.defenderId];
    me.pendingRaid = null;
    const stars = clampInt(b.stars, 0, 3, 0);
    const pct = clampInt(b.percent, 0, 100, 0);
    const loot = {
      gold: Math.min(pend.loot.gold, clampInt(b.gold, 0, pend.loot.gold, 0)),
      elixir: Math.min(pend.loot.elixir, clampInt(b.elixir, 0, pend.loot.elixir, 0)),
      dark: Math.min(pend.loot.dark, clampInt(b.dark, 0, pend.loot.dark, 0))
    };
    const trophyDelta = pend.mode === 'recursos' ? 0 : (stars > 0 ? Math.max(4, Math.round(pend.offer * stars / 3)) : -(8 + Math.round(pend.offer / 3)));
    me.trophies = Math.max(0, me.trophies + trophyDelta);
    me.stars += stars;
    me.gold += loot.gold; me.elixir += loot.elixir; me.dark += loot.dark;
    if (defender) {
      defender.gold = Math.max(0, (defender.gold || 0) - loot.gold);
      defender.elixir = Math.max(0, (defender.elixir || 0) - loot.elixir);
      defender.dark = Math.max(0, (defender.dark || 0) - loot.dark);
      defender.trophies = Math.max(0, defender.trophies - Math.max(0, trophyDelta));
      defender.shieldUntil = now() + (stars >= 2 ? 12 : stars === 1 ? 8 : 0) * 3600000;
      if (defender.clanId && db.clans[defender.clanId]) recalcClan(db.clans[defender.clanId]);
    }
    if (me.clanId && db.clans[me.clanId]) recalcClan(db.clans[me.clanId]);
    db.raids.push({ at: now(), attacker: me.id, defender: pend.defenderId, mode: pend.mode || 'liga', stars, pct, loot, trophyDelta });
    if (db.raids.length > 1000) db.raids = db.raids.slice(-1000);
    scheduleSave();
    return send(res, 200, { ok: true, stars, loot, trophyDelta, user: publicUser(me) });
  }

  if (p === '/api/leaderboard' && req.method === 'GET') {
    const players = Object.values(db.users).map(publicUser)
      .sort((a, b) => b.trophies - a.trophies || b.stars - a.stars).slice(0, 50);
    const clans = Object.values(db.clans).map(c => ({
      id: c.id, name: c.name, members: c.members.length, trophies: c.trophies || 0
    })).sort((a, b) => b.trophies - a.trophies).slice(0, 50);
    return send(res, 200, { players, clans });
  }

  if (p === '/api/admin/stats' && req.method === 'GET') {
    if (!ADMIN_KEY || req.headers['x-admin-key'] !== ADMIN_KEY) return send(res, 403, { error: 'no' });
    return send(res, 200, {
      players: Object.keys(db.users).length, clans: Object.keys(db.clans).length,
      messages: db.chat.length, raids: db.raids.length
    });
  }

  return send(res, 404, { error: 'ruta no encontrada' });
}
function leaveClan(u) {
  if (!u.clanId) return;
  const c = db.clans[u.clanId];
  if (c) {
    c.members = c.members.filter(m => m !== u.id);
    if (!c.members.length) delete db.clans[c.id];
    else { if (c.leaderId === u.id) c.leaderId = c.members[0]; recalcClan(c); }
  }
  u.clanId = null;
}
function recalcClan(c) {
  c.trophies = c.members.reduce((s, mid) => s + ((db.users[mid] || {}).trophies || 0), 0);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    console.error(e);
    if (!res.headersSent) send(res, 400, { error: e.message || 'error' });
  });
});
loadDb().then(() => {
  server.listen(PORT, () => console.log('Dragon Grand Wars online en puerto', PORT));
}).catch(e => { console.error('No se pudo cargar la DB:', e.message); process.exit(1); });
