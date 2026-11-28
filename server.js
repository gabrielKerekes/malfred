// HTTP static file server + WebSocket game server. One process, no build step.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Game, TICK, SKIN_IDS } from './shared/game.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.m4a': 'audio/mp4', '.png': 'image/png', '.webp': 'image/webp',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const BRAWL_MAX_HUMANS = 14;
const BRAWL_MIN_FIGHTERS = 6;
const ROOM_MAX = 10;
// abuse limits: every room is simulated 30x/s on one thread, so keep their number bounded
const MAX_ROOMS = 200;
const MAX_CONNS_PER_IP = 16;          // open sockets at once (a LAN party fits)
const MAX_CONNECTS_PER_MIN = 30;      // new sockets per IP per minute (a failed join closes the socket)
const MAX_BUFFERED = 64 * 1024;       // skip snapshots for a client this far behind
const CODE_LEN = 5;                   // ~28.6M room codes
const ROSTER_MIN_TICKS = 6;           // at most ~5 roster broadcasts a second per room
// MALFRED_DEV=1: every human starts with all spells at max level (for testing)
const DEV = process.env.MALFRED_DEV === '1';

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); res.end('bad request'); return; }
  if (p === '/healthz') { res.writeHead(200); res.end('ok'); return; }
  if (p === '/') p = '/index.html';
  // /shared/* is served from ./shared, everything else from ./public; never above either
  const shared = p.startsWith('/shared/');
  const base = path.join(ROOT, shared ? 'shared' : 'public');
  const file = path.normalize(path.join(base, shared ? p.slice('/shared'.length) : p));
  if (!file.startsWith(base + path.sep) || !MIME[path.extname(file)]) { res.writeHead(404); res.end('not found'); return; }
  loadStatic(file).then((f) => {
    if (!f) { res.writeHead(404); res.end('not found'); return; }
    // vendored three.js only changes with a version bump; everything else revalidates
    // each load (a 304 via the ETag), so a deploy is picked up straight away
    const headers = {
      'Content-Type': MIME[path.extname(file)], ETag: f.etag, Vary: 'Accept-Encoding',
      'Cache-Control': p.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache',
    };
    if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); res.end(); return; }
    const gz = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (gz) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(gz ? f.gz : f.raw);
  });
});

// Static files are read once and kept in memory (gzipped too, for text); a changed mtime or
// size reloads them. The whole public folder is a few MB.
const COMPRESS = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.gltf']);
const fileCache = new Map(); // path -> { mtimeMs, size, raw, gz, etag }
async function loadStatic(file) {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile()) return null;
    const c = fileCache.get(file);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c;
    const raw = await fs.promises.readFile(file);
    const gz = COMPRESS.has(path.extname(file)) ? zlib.gzipSync(raw) : null;
    const f = { mtimeMs: st.mtimeMs, size: st.size, raw, gz, etag: `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"` };
    fileCache.set(file, f);
    return f;
  } catch { return null; }
}

const rooms = new Map(); // code -> room

function makeCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: CODE_LEN },() => A[Math.floor(Math.random() * A.length)]).join(''); } while (rooms.has(c));
  return c;
}

// mode: 'brawl' | 'rounds' | 'tutorial' (a private solo brawl against a training dummy)
function createRoom(mode) {
  const tutorial = mode === 'tutorial';
  const game = new Game(tutorial ? 'brawl' : mode, { allSpells: DEV, tutorial, terrain: 1 });
  const room = { code: makeCode(), mode, game, conns: new Map(), host: 0, bots: mode === 'rounds' ? 3 : 0 };
  rooms.set(room.code, room);
  if (tutorial) game.addDummy(); else syncBots(room);
  return room;
}

// Private rooms only add or drop bots in the lobby and the countdown (the tick loop catches
// up then), so nobody vanishes mid-fight or from under a winner banner. The room may briefly
// hold more than ROOM_MAX wizards: humans who join mid-round sit it out anyway.
const botsSettable = (room) => room.mode !== 'rounds' || room.game.phase === 'lobby' || room.game.phase === 'inter';
function syncBots(room) {
  if (room.mode === 'tutorial' || !botsSettable(room)) return;
  const g = room.game;
  const bots = [...g.players.values()].filter((p) => p.bot);
  const humans = g.players.size - bots.length;
  const want = room.mode === 'brawl'
    ? Math.max(0, BRAWL_MIN_FIGHTERS - humans)
    : Math.min(room.bots, ROOM_MAX - humans);
  for (let i = bots.length; i < want; i++) g.addPlayer('', true);
  for (let i = bots.length; i > want; i--) g.removePlayer(bots[i - 1].id);
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

function sendRoster(room) {
  const msg = JSON.stringify({ t: 'roster', host: room.host, bots: room.bots, terrain: room.game.terrain, list: room.game.roster() });
  for (const ws of room.conns.keys()) if (ws.readyState === 1) ws.send(msg);
  room.game.dirty = false;
}

function join(ws, m) {
  const name = String(m.name || '').replace(/[^\p{L}\p{N} _\-.!?]/gu, '').trim().slice(0, 14) || 'Mage';
  // a failed join closes the socket, so guessing room codes costs a new connection per try
  const fail = (msg) => { send(ws, { t: 'err', m: msg }); ws.close(1008); };
  const full = rooms.size >= MAX_ROOMS;
  let room;
  if (m.mode === 'brawl') {
    room = [...rooms.values()].find((r) => r.mode === 'brawl' && r.conns.size < BRAWL_MAX_HUMANS);
    if (!room) { if (full) return fail('Server is full, try again in a moment.'); room = createRoom('brawl'); }
  } else if (m.mode === 'create' || m.mode === 'tutorial') {
    if (full) return fail('Server is full, try again in a moment.');
    room = createRoom(m.mode === 'create' ? 'rounds' : 'tutorial');
  } else {
    room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room || room.mode !== 'rounds') return fail('Room not found.');
    if (room.conns.size >= ROOM_MAX) return fail('Room is full.');
  }
  // in a full private room, syncBots below drops a bot to make space (after the round, if one is on)
  const p = room.game.addPlayer(name, false, typeof m.skin === 'string' ? m.skin : '');
  ws.room = room; ws.pid = p.id; ws.obsVer = -1;
  room.conns.set(ws, p.id);
  if (!room.host) room.host = p.id;
  syncBots(room);
  send(ws, { t: 'joined', id: p.id, code: room.code, mode: room.mode });
  sendRoster(room);
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  room.conns.delete(ws);
  room.game.removePlayer(ws.pid);
  if (room.conns.size === 0) { rooms.delete(room.code); return; }
  if (room.host === ws.pid) room.host = room.conns.values().next().value;
  syncBots(room);
  sendRoster(room);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-5000, Math.min(5000, v)) : null);

function onMessage(ws, raw) {
  let m;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m !== 'object') return;
  if (!ws.room) { if (m.t === 'join') join(ws, m); return; }
  const room = ws.room, g = room.game, id = ws.pid;
  const x = num(m.x), y = num(m.y);
  switch (m.t) {
    case 'move': if (x !== null && y !== null) g.setMove(id, x, y); break;
    case 'stop': g.stop(id); break;
    case 'cast': if (x !== null && y !== null && typeof m.s === 'string') g.cast(id, m.s, x, y); break;
    case 'up': if (typeof m.s === 'string') g.upgrade(id, m.s); break;
    case 'start': if (id === room.host) g.start(); break;
    case 'bots':
      if (id === room.host && room.mode === 'rounds' && g.phase === 'lobby' && Number.isInteger(m.n)) {
        room.bots = Math.max(0, Math.min(ROOM_MAX - 1, m.n));
        syncBots(room);
        sendRoster(room);
      }
      break;
    case 'terrain':
      if (id === room.host && room.mode === 'rounds' && g.phase === 'lobby' && [0, 1, 2].includes(m.n)) {
        g.terrain = m.n;
        sendRoster(room);
      }
      break;
    case 'skin':
      if (typeof m.s === 'string' && SKIN_IDS.includes(m.s)) {
        const p = g.players.get(id);
        if (p && p.skin !== m.s) { p.skin = m.s; g.dirty = true; } // roster sends are throttled in the tick loop
      }
      break;
  }
}

// Client address for the per-IP limits. On Render (which sets RENDER) traffic arrives through
// its proxy, which appends the real address as the last X-Forwarded-For entry; anything before
// that is client-supplied. Elsewhere the header is ignored, since anyone could set it.
function clientIp(req) {
  const xff = process.env.RENDER ? req.headers['x-forwarded-for'] : null;
  if (typeof xff === 'string' && xff) return xff.split(',').pop().trim();
  return req.socket.remoteAddress || '?';
}
const ips = new Map(); // ip -> { open, recent: [timestamps] }
function admit(ip) {
  const now = Date.now();
  const e = ips.get(ip) || { open: 0, recent: [] };
  e.recent = e.recent.filter((t) => now - t < 60000);
  if (e.open >= MAX_CONNS_PER_IP || e.recent.length >= MAX_CONNECTS_PER_MIN) { ips.set(ip, e); return false; }
  e.open++; e.recent.push(now); ips.set(ip, e);
  return true;
}
function release(ip) {
  const e = ips.get(ip);
  if (e) e.open--;
}
// forget idle addresses so the map doesn't grow forever
setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of ips) if (e.open <= 0 && !e.recent.some((t) => now - t < 60000)) ips.delete(ip);
}, 60000);

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2048 });
wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  if (!admit(ip)) { send(ws, { t: 'err', m: 'Too many connections, try again in a minute.' }); ws.close(1008); return; }
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => onMessage(ws, raw));
  ws.on('close', () => { release(ip); leave(ws); });
  ws.on('error', () => {});
});

// simulation loop: 30 ticks/s, a snapshot every tick (lower input-to-screen delay).
// Terrain rarely changes, so it only goes to connections that haven't seen the current
// version; clients keep the last obstacle list they got.
setInterval(() => {
  for (const room of rooms.values()) {
    const g = room.game;
    // a bug in one room must not take down every other room with it
    try { g.step(); } catch (e) { console.error(`room ${room.code} step failed:`, e); continue; }
    const s = g.snapshot(), O = s.O;
    delete s.O;
    const snap = JSON.stringify(s);
    let full = null;
    for (const [ws, pid] of room.conns) {
      // a stalled client would otherwise queue 30 snapshots/s in memory until the heartbeat
      // drops it; skip it until it catches up (it still gets terrain once it does)
      if (ws.readyState !== 1 || ws.bufferedAmount > MAX_BUFFERED) continue;
      let body = snap;
      if (ws.obsVer !== g.obsVer) {
        full ??= `${snap.slice(0, -1)},"O":${JSON.stringify(O)}}`;
        body = full; ws.obsVer = g.obsVer;
      }
      ws.send(`{"t":"s","s":${body},"me":${JSON.stringify(g.priv(pid))}}`);
    }
    if (room.mode === 'rounds') syncBots(room); // applies bot changes held back during a round
    // changes pile up into one roster message at most every ROSTER_MIN_TICKS, however
    // often a client triggers them (joins and leaves still send theirs straight away)
    if (g.dirty && g.tick - (room.rosterTick ?? -1e9) >= ROSTER_MIN_TICKS) { sendRoster(room); room.rosterTick = g.tick; }
  }
}, 1000 / TICK);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`Malfred listening on http://localhost:${PORT}${DEV ? ' (DEV: all spells unlocked)' : ''}`));
