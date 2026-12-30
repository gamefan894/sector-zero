#!/usr/bin/env node
/*
 * SECTOR ZERO LAN server
 * - Serves the game files over HTTP
 * - GET /lan/info returns active rooms
 * - WebSocket /lan relays host <-> guest messages
 * No npm dependencies. Requires Node 18+.
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const HOST = process.env.HOST || '0.0.0.0';
const TLS_DIR = process.env.NEON_TLS_DIR || '/sdcard/dsh/neon-lan-certs';
// Render（以及任何反向代理平台）会终止 TLS，由平台提供 https:// 和 wss://，
// Node 内部只需要监听 HTTP，绝不能再读自签证书 / 做 301 跳转。
const IS_RENDER = !!(process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.RENDER_EXTERNAL_HOSTNAME);
const PUBLIC_URL = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
/* ---------------- 账号 / 云存档配置 ----------------
 * Render 免费实例的文件系统是临时的（休眠 / 重启 / 重新部署都会清空），
 * 所以线上必须用外部数据库。这里接 Supabase REST（无需 npm 依赖）；
 * 没有配置 Supabase 时：非 Render 环境用本地 JSON 文件，方便测试；
 * Render 环境则关闭云存档，避免玩家误以为存档是永久的。
 */
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const SUPABASE_READY = !!(SUPABASE_URL && SUPABASE_KEY);
const ACCOUNTS_ENABLED = SUPABASE_READY || !IS_RENDER;
const ACCOUNT_SECRET = process.env.ACCOUNT_SECRET || SUPABASE_KEY || 'sector-zero-local-dev-secret';
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
let tlsCredentials = null;
try {
  if (IS_RENDER) throw new Error('TLS terminated by proxy platform');
  tlsCredentials = {
    key: fs.readFileSync(path.join(TLS_DIR, 'key.pem')),
    cert: fs.readFileSync(path.join(TLS_DIR, 'cert.pem'))
  };
} catch (e) { tlsCredentials = null; }
const rooms = new Map();
const clients = new Set();
const HOST_GRACE_MS = 60 * 1000; // 主机意外断线后房间保留 60 秒，允许用 hostKey 重连
function hashPass(pass) {
  const p = String(pass || '').slice(0, 32);
  return p ? crypto.createHash('sha256').update(p).digest('hex') : '';
}
function cleanPid(v) {
  const n = Number(v);
  return (Number.isInteger(n) && n > 0 && n < 2147483647) ? n : 0;
}
function sendError(conn, code, message) {
  send(conn, { type: 'error', code, message });
}
let currentLanUrls = [];
let currentHttpsUrls = [];
const LAN_ADDRESS_FILE = path.join(__dirname, 'lan-address.txt');

/* 自动检测本机 Wi-Fi/热点 IPv4 地址：变化时刷新日志、写入 lan-address.txt，并通过 /lan/info 提供给游戏页面 */
function listLanIPv4() {
  const addrs = [];
  try {
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const n of nets[name] || []) {
        if (n && n.family === 'IPv4' && !n.internal && n.address && !n.address.startsWith('169.254.')) {
          addrs.push(n.address);
        }
      }
    }
  } catch (e) { /* 忽略 */ }
  // 优先 192.168.*，其余按字典序，保证列表顺序稳定
  addrs.sort((a, b) => {
    const pa = a.startsWith('192.168.') ? 0 : 1;
    const pb = b.startsWith('192.168.') ? 0 : 1;
    return pa - pb || a.localeCompare(b);
  });
  return [...new Set(addrs)];
}

function refreshLanAddresses(announce) {
  const addrs = listLanIPv4();
  const urls = addrs.map(a => 'http://' + a + ':' + PORT + '/');
  const httpsUrls = tlsCredentials ? addrs.map(a => 'https://' + a + ':' + HTTPS_PORT + '/') : [];
  const key = urls.join('|') + '#' + httpsUrls.join('|');
  if (key === currentLanUrls.join('|') + '#' + currentHttpsUrls.join('|')) return;
  currentLanUrls = urls;
  currentHttpsUrls = httpsUrls;
  try {
    // 对外地址一律使用 HTTPS（HTTP 只做跳转）；没有证书时才退回 HTTP
    // 公网平台（Render）上不写本地文件，避免只读文件系统报错
    if (!IS_RENDER) {
      const lines = httpsUrls.length ? httpsUrls : urls;
      fs.writeFileSync(LAN_ADDRESS_FILE, (lines.length ? lines.join('\n') : '(no LAN IPv4)') + '\n');
    }
  } catch (e) { /* 忽略写文件失败 */ }
  if (announce) {
    if (httpsUrls.length) console.log('[lan] address updated: ' + httpsUrls.join('  '));
    else if (urls.length) console.log('[lan] address updated (HTTP fallback): ' + urls.join('  '));
    else console.log('[lan] no LAN IPv4 address currently');
  }
}
refreshLanAddresses(false);
setInterval(() => { try { refreshLanAddresses(true); } catch (e) {} }, 4000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.svg': 'image/svg+xml'
};

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function roomInfo() {
  return Array.from(rooms.values()).map(room => ({
    code: room.code,
    host: room.hostName || (room.host && room.host.name) || '主机',
    players: 1 + room.clients.size,
    maxPlayers: 4,
    map: room.map || 'training',
    mode: room.mode || 'standard',
    playMode: room.playMode || 'survival',
    theme: room.theme || 'day',
    locked: !!room.pass,
    hostOffline: !!room.hostOffline
  }));
}

function makeRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  } while (rooms.has(code));
  return code;
}

function listPlayers(room) {
  const list = [{ id: room.hostId || (room.host && room.host.id) || 1, name: room.hostName || (room.host && room.host.name) || '主机', role: 'host' }];
  for (const c of room.clients.values()) list.push({ id: c.id, name: c.name, role: 'guest' });
  return list;
}

function staticFile(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const target = path.resolve(ROOT, '.' + rel);
    if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.stat(target, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
      const ext = path.extname(target).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
      fs.createReadStream(target).pipe(res);
    });
  } catch (e) {
    res.writeHead(400); res.end('Bad request');
  }
}

/* ---------------- 账号系统 / 云存档 ---------------- */
let localAccountsCache = null;
function loadLocalAccounts() {
  if (localAccountsCache) return localAccountsCache;
  try {
    localAccountsCache = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')) || {};
  } catch (e) {
    localAccountsCache = {};
  }
  return localAccountsCache;
}
function saveLocalAccounts() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = ACCOUNTS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(localAccountsCache, null, 2));
    fs.renameSync(tmp, ACCOUNTS_FILE);
  } catch (e) {
    console.warn('[accounts] local save failed:', e && e.message);
  }
}
function supabaseError(action, status, text) {
  const e = new Error('Supabase ' + action + ' HTTP ' + status + ' ' + String(text || '').slice(0, 200));
  if (/does not exist|42P01|Could not find the table/i.test(String(text || ''))) {
    e.publicMessage = '云数据库表不存在，请先在 Supabase SQL Editor 执行 supabase-schema.sql';
  } else if (status === 401 || status === 403) {
    e.publicMessage = '云数据库密钥无效，请检查 SUPABASE_SERVICE_ROLE_KEY';
  }
  return e;
}
function supabaseHeaders(extra = {}) {
  return Object.assign({
    apikey: SUPABASE_KEY,
    Authorization: 'Bearer ' + SUPABASE_KEY,
    'Content-Type': 'application/json'
  }, extra);
}
async function accountGet(username) {
  if (SUPABASE_READY) {
    const url = SUPABASE_URL + '/rest/v1/game_accounts?username=eq.' + encodeURIComponent(username) + '&select=*';
    const r = await fetch(url, { headers: supabaseHeaders() });
    if (!r.ok) throw supabaseError('select', r.status, await r.text());
    const rows = await r.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  }
  if (!ACCOUNTS_ENABLED) return null;
  const accounts = loadLocalAccounts();
  return accounts[username] || null;
}
async function accountCreate(record) {
  if (SUPABASE_READY) {
    const r = await fetch(SUPABASE_URL + '/rest/v1/game_accounts', {
      method: 'POST',
      headers: supabaseHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify(record)
    });
    if (r.status === 409) {
      const e = new Error('账号已存在'); e.code = 'EXISTS'; throw e;
    }
    if (!r.ok) throw supabaseError('insert', r.status, await r.text());
    const rows = await r.json();
    return Array.isArray(rows) && rows[0] ? rows[0] : record;
  }
  const accounts = loadLocalAccounts();
  if (accounts[record.username]) {
    const e = new Error('账号已存在'); e.code = 'EXISTS'; throw e;
  }
  const now = new Date().toISOString();
  accounts[record.username] = Object.assign({ created_at: now, updated_at: now }, record);
  saveLocalAccounts();
  return accounts[record.username];
}
async function accountUpdateProfile(username, profile) {
  if (SUPABASE_READY) {
    const url = SUPABASE_URL + '/rest/v1/game_accounts?username=eq.' + encodeURIComponent(username);
    const r = await fetch(url, {
      method: 'PATCH',
      headers: supabaseHeaders({ Prefer: 'return=minimal' }),
      body: JSON.stringify({ profile, updated_at: new Date().toISOString() })
    });
    if (!r.ok) throw supabaseError('update', r.status, await r.text());
    return;
  }
  const accounts = loadLocalAccounts();
  if (!accounts[username]) {
    const e = new Error('账号不存在'); e.code = 'NOT_FOUND'; throw e;
  }
  accounts[username].profile = profile;
  accounts[username].updated_at = new Date().toISOString();
  saveLocalAccounts();
}
function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}
function validUsername(u) {
  return /^[a-z0-9_\u4e00-\u9fa5]{3,16}$/.test(u);
}
function hashPassword(password, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return { salt: s, hash: crypto.scryptSync(password, s, 32).toString('hex') };
}
function verifyPassword(password, salt, hashHex) {
  try {
    const actual = crypto.scryptSync(password, String(salt || ''), 32);
    const expected = Buffer.from(String(hashHex || ''), 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}
function signAccountToken(username) {
  const payload = Buffer.from(JSON.stringify({ u: username, e: Date.now() + 30 * 86400000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', ACCOUNT_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyAccountToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', ACCOUNT_SECRET).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!data || typeof data.u !== 'string' || !(Number(data.e) > Date.now())) return null;
    return data.u;
  } catch (e) {
    return null;
  }
}
function accountAuthUser(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? verifyAccountToken(m[1].trim()) : null;
}
const CLOUD_PROFILE_KEYS = ['coins', 'xp', 'level', 'weaponUpgrades', 'achievements', 'daily', 'totals'];
function sanitizeCloudProfile(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  if (Number.isFinite(Number(src.coins))) out.coins = Math.max(0, Math.min(999999999, Math.floor(Number(src.coins))));
  if (Number.isFinite(Number(src.xp))) out.xp = Math.max(0, Math.min(999999999, Math.floor(Number(src.xp))));
  if (Number.isFinite(Number(src.level))) out.level = Math.max(1, Math.min(9999, Math.floor(Number(src.level))));
  for (const key of ['weaponUpgrades', 'achievements', 'daily', 'totals']) {
    if (src[key] && typeof src[key] === 'object' && !Array.isArray(src[key])) out[key] = src[key];
  }
  if (Buffer.byteLength(JSON.stringify(out)) > 32 * 1024) {
    const e = new Error('profile too large'); e.status = 413; e.publicMessage = '云存档数据过大'; throw e;
  }
  return out;
}
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let failed = false;
    req.on('data', chunk => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        const e = new Error('body too large'); e.status = 413; e.publicMessage = '请求数据过大';
        reject(e);
        try { req.destroy(); } catch (err) { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8') || '{}';
        const data = JSON.parse(text);
        resolve(data && typeof data === 'object' ? data : {});
      } catch (e) {
        const err = new Error('invalid json'); err.status = 400; err.publicMessage = '请求格式错误';
        reject(err);
      }
    });
    req.on('error', reject);
  });
}
async function handleApi(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const reply = (status, obj) => { if (!res.headersSent) sendJson(res, obj, status); };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS'
    });
    res.end();
    return;
  }
  try {
    if (req.method === 'GET' && pathname === '/api/account/config') {
      reply(200, {
        enabled: ACCOUNTS_ENABLED,
        storage: SUPABASE_READY ? 'supabase' : (ACCOUNTS_ENABLED ? 'file' : 'none'),
        hint: ACCOUNTS_ENABLED ? '' : '云存档尚未配置：请在 Render 设置 SUPABASE_URL 和 SUPABASE_SERVICE_ROLE_KEY'
      });
      return;
    }
    if (!ACCOUNTS_ENABLED) {
      reply(503, { error: '云存档尚未配置：请在 Render 设置 SUPABASE_URL 和 SUPABASE_SERVICE_ROLE_KEY' });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/account/register') {
      const body = await readJsonBody(req);
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!validUsername(username)) {
        reply(400, { error: '账号需为 3–16 位字母、数字、下划线或中文' });
        return;
      }
      if (password.length < 6 || password.length > 64) {
        reply(400, { error: '密码需为 6–64 位' });
        return;
      }
      const profile = sanitizeCloudProfile(body.profile);
      const existing = await accountGet(username);
      if (existing) { reply(409, { error: '账号已存在，请直接登录' }); return; }
      const pw = hashPassword(password);
      try {
        await accountCreate({ username, password_salt: pw.salt, password_hash: pw.hash, profile });
      } catch (e) {
        if (e.code === 'EXISTS') { reply(409, { error: '账号已存在，请直接登录' }); return; }
        throw e;
      }
      reply(200, { ok: true, token: signAccountToken(username), username, profile });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/account/login') {
      const body = await readJsonBody(req);
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!validUsername(username) || !password) {
        reply(400, { error: '请输入账号和密码' });
        return;
      }
      const account = await accountGet(username);
      if (!account || !verifyPassword(password, account.password_salt, account.password_hash)) {
        reply(401, { error: '账号或密码错误' });
        return;
      }
      reply(200, { ok: true, token: signAccountToken(username), username, profile: sanitizeCloudProfile(account.profile) });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/account/profile') {
      const username = accountAuthUser(req);
      if (!username) { reply(401, { error: '登录已失效，请重新登录' }); return; }
      const account = await accountGet(username);
      if (!account) { reply(404, { error: '账号不存在' }); return; }
      reply(200, { ok: true, username, profile: sanitizeCloudProfile(account.profile) });
      return;
    }
    if (req.method === 'PUT' && pathname === '/api/account/profile') {
      const username = accountAuthUser(req);
      if (!username) { reply(401, { error: '登录已失效，请重新登录' }); return; }
      const body = await readJsonBody(req);
      const profile = sanitizeCloudProfile(body.profile);
      try {
        await accountUpdateProfile(username, profile);
      } catch (e) {
        if (e.code === 'NOT_FOUND') { reply(404, { error: '账号不存在' }); return; }
        throw e;
      }
      reply(200, { ok: true, username, profile, updatedAt: new Date().toISOString() });
      return;
    }
    if (req.method === 'POST' && pathname === '/api/account/logout') {
      reply(200, { ok: true });
      return;
    }
    reply(404, { error: '接口不存在' });
  } catch (e) {
    console.warn('[account] ' + (e && e.message ? e.message : e));
    reply(e && e.status ? e.status : 500, { error: (e && e.publicMessage) || '云存档服务暂时不可用，请稍后重试' });
  }
}

function handleRequest(req, res) {
  const isTls = !!(req.socket && req.socket.encrypted);
  // 有 HTTPS 证书时，HTTP 端口只负责 301 跳转到 HTTPS（所有连接统一走带陀螺仪的地址）
  if (tlsCredentials && !isTls) {
    let host = '127.0.0.1';
    try { host = new URL('http://' + (req.headers.host || '127.0.0.1')).hostname; } catch (e) {}
    const target = 'https://' + host + ':' + HTTPS_PORT + (req.url || '/');
    res.writeHead(301, { Location: target, 'Cache-Control': 'no-store' });
    res.end('Redirecting to ' + target);
    return;
  }
  if (req.url && req.url.startsWith('/api/')) {
    handleApi(req, res);
    return;
  }
  if (req.url && req.url.startsWith('/lan/info')) {
    sendJson(res, { game: 'neon-strike', version: 1, rooms: roomInfo(), urls: currentLanUrls, httpsUrls: currentHttpsUrls });
    return;
  }
  staticFile(req, res);
}
const server = http.createServer(handleRequest);

/* ---------------- minimal WebSocket server ---------------- */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
let nextClientId = 1;

function frame(conn, opcode, payload) {
  if (!conn || conn.closed || conn.socket.destroyed) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 4294967296), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  try { conn.socket.write(Buffer.concat([header, payload])); } catch (e) { /* ignore */ }
}
function send(conn, obj) {
  if (!conn) return;
  frame(conn, 0x1, Buffer.from(JSON.stringify(obj)));
}
function broadcast(room, obj, except = null) {
  if (!room) return;
  if (room.host && room.host !== except) send(room.host, obj);
  for (const c of room.clients.values()) if (c !== except) send(c, obj);
}
function decodeFrames(conn) {
  while (conn.buffer.length >= 2) {
    const b = conn.buffer;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return;
      const hi = b.readUInt32BE(2);
      const lo = b.readUInt32BE(6);
      len = hi * 4294967296 + lo;
      off = 10;
    }
    if (len > 4 * 1024 * 1024) { try { conn.socket.destroy(); } catch (e) {} return; }
    let mask = null;
    if (masked) {
      if (b.length < off + 4) return;
      mask = b.slice(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return;
    const payload = Buffer.from(b.slice(off, off + len));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    conn.buffer = b.slice(off + len);

    if (opcode === 0x8) { closeConn(conn); return; }
    if (opcode === 0x9) { frame(conn, 0xA, payload); continue; }
    if (opcode === 0xA) continue;
    if (opcode === 0x1 || opcode === 0x0) {
      if (!fin) {
        conn.fragments = (conn.fragments || []).concat(payload);
        continue;
      }
      let full = payload;
      if (conn.fragments && conn.fragments.length) {
        full = Buffer.concat(conn.fragments.concat(payload));
        conn.fragments = [];
      }
      handleMessage(conn, full.toString('utf8'));
    }
  }
}
function closeConn(conn) {
  if (conn.closed) return;
  conn.closed = true;
  clients.delete(conn);
  leaveRoom(conn);
  try { conn.socket.end(); } catch (e) {}
}
function closeRoomNow(room, message) {
  if (!room) return;
  if (room.graceTimer) { clearTimeout(room.graceTimer); room.graceTimer = null; }
  for (const c of room.clients.values()) {
    c.room = null;
    send(c, { type: 'hostLeft', message: message || '主机已离开房间' });
  }
  if (room.host) { room.host.room = null; }
  rooms.delete(room.code);
}
function leaveRoom(conn) {
  const room = conn.room;
  if (!room) return;
  conn.room = null;
  if (conn.role === 'host') {
    if (rooms.get(room.code) !== room) return;
    // 主机意外断线：保留房间 60 秒等待重连；超时后通知客人并关闭房间
    room.host = null;
    room.hostOffline = true;
    broadcast(room, { type: 'hostDisconnected', graceMs: HOST_GRACE_MS, hostName: room.hostName });
    if (room.graceTimer) clearTimeout(room.graceTimer);
    room.graceTimer = setTimeout(() => {
      if (room.hostOffline && rooms.get(room.code) === room) {
        closeRoomNow(room, '主机掉线超过 60 秒，房间已关闭');
      }
    }, HOST_GRACE_MS);
  } else {
    room.clients.delete(conn.id);
    broadcast(room, { type: 'roomInfo', room: room.code, players: listPlayers(room) });
    if (room.host) send(room.host, { type: 'guestLeft', id: conn.id });
  }
}
function handleMessage(conn, text) {
  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg.type !== 'string') return;

  // 基础限频：防刷屏/放大攻击；PvP 命中消息单独更严格限频
  const nowMs = Date.now();
  if (!conn.rate || nowMs - conn.rate.t > 1000) conn.rate = { t: nowMs, n: 0, hits: 0 };
  conn.rate.n++;
  if (conn.rate.n > 260) return;
  if (msg.type === 'pvpHit') {
    conn.rate.hits++;
    if (conn.rate.hits > 32) return;
  }

  if (msg.type === 'create') {
    if (conn.room) return;
    const code = makeRoomCode();
    const pid = cleanPid(msg.pid);
    if (pid && !Array.from(clients).some(c => c !== conn && !c.closed && c.id === pid)) conn.id = pid;
    conn.role = 'host';
    conn.name = String(msg.name || '主机').slice(0, 16);
    const room = {
      code,
      host: conn,
      hostId: conn.id,
      hostName: conn.name,
      hostKey: crypto.randomBytes(12).toString('hex'),
      pass: hashPass(msg.pass),
      clients: new Map(),
      hostOffline: false,
      graceTimer: null,
      started: false,
      map: msg.map || 'training',
      mode: msg.mode || 'standard',
      playMode: msg.playMode || 'survival',
      theme: msg.theme || 'day'
    };
    conn.room = room;
    rooms.set(code, room);
    send(conn, {
      type: 'roomCreated', room: code, you: conn.id, hostKey: room.hostKey,
      players: listPlayers(room), map: room.map, mode: room.mode,
      playMode: room.playMode, theme: room.theme, locked: !!room.pass
    });
    return;
  }
  if (msg.type === 'join') {
    if (conn.room) return;
    const room = rooms.get(String(msg.room || '').toUpperCase());
    if (!room) { sendError(conn, 'roomNotFound', '房间不存在'); return; }
    if (room.pass && hashPass(msg.pass) !== room.pass) {
      sendError(conn, 'badPassword', '房间密码错误');
      return;
    }
    const pid = cleanPid(msg.pid);
    let old = pid ? room.clients.get(pid) : null;
    if (room.clients.size >= 3 && !old) { sendError(conn, 'roomFull', '房间已满'); return; }
    // 同一玩家重连：替换旧连接，沿用同一个 id（主机端队友/比分不丢失）
    if (old && old !== conn) {
      old.room = null;
      room.clients.delete(pid);
      try { old.closed = true; old.socket.destroy(); } catch (e) { /* 忽略 */ }
      clients.delete(old);
    }
    if (pid) {
      const takenByOther = Array.from(clients).some(c => c !== conn && !c.closed && c.id === pid);
      if (!takenByOther) conn.id = pid;
    }
    conn.role = 'guest';
    conn.name = String(msg.name || '玩家').slice(0, 16);
    conn.room = room;
    room.clients.set(conn.id, conn);
    send(conn, {
      type: 'joined', room: room.code, you: conn.id, players: listPlayers(room),
      map: room.map, mode: room.mode, playMode: room.playMode, theme: room.theme,
      hostOffline: !!room.hostOffline, started: !!room.started, locked: !!room.pass
    });
    broadcast(room, { type: 'roomInfo', room: room.code, players: listPlayers(room) });
    if (room.host) {
      send(room.host, { type: 'guestJoined', id: conn.id, name: conn.name });
      const st = room.started ? '（对局进行中，已恢复连接）' : '';
      send(room.host, { type: 'guestReconnected', id: conn.id, name: conn.name, message: `玩家 ${conn.name} 已重新连接${st}` });
    }
    return;
  }
  if (msg.type === 'rehost') {
    if (conn.room) return;
    const room = rooms.get(String(msg.room || '').toUpperCase());
    if (!room || !room.hostOffline || msg.hostKey !== room.hostKey) {
      sendError(conn, 'roomExpired', '房间已失效（服务器重启或等待超时），请重新创建房间');
      return;
    }
    if (room.graceTimer) { clearTimeout(room.graceTimer); room.graceTimer = null; }
    conn.id = room.hostId;
    conn.role = 'host';
    conn.name = room.hostName;
    conn.room = room;
    room.host = conn;
    room.hostOffline = false;
    send(conn, {
      type: 'hostRejoined', room: room.code, you: conn.id, players: listPlayers(room),
      map: room.map, mode: room.mode, playMode: room.playMode, theme: room.theme,
      started: !!room.started, locked: !!room.pass
    });
    broadcast(room, { type: 'hostReconnected' }, conn);
    broadcast(room, { type: 'roomInfo', room: room.code, players: listPlayers(room) }, conn);
    return;
  }
  if (msg.type === 'start') {
    if (conn.role === 'host' && conn.room) {
      broadcast(conn.room, { ...msg, type: 'start' }, conn);
      conn.room.started = true;
    }
    return;
  }
  if (msg.type === 'ping') { send(conn, { type: 'pong', t: msg.t || 0 }); return; }
  if (msg.type === 'leave') {
    if (msg.close && conn.role === 'host' && conn.room) {
      const room = conn.room;
      conn.room = null;
      closeRoomNow(room, '主机已离开房间');
    } else {
      leaveRoom(conn);
    }
    return;
  }
  if (msg.type === 'roomSettings') {
    if (conn.role === 'host' && conn.room) {
      if (typeof msg.map === 'string' && msg.map) conn.room.map = msg.map.slice(0, 20);
      if (typeof msg.mode === 'string' && msg.mode) conn.room.mode = msg.mode.slice(0, 20);
      if (typeof msg.playMode === 'string' && msg.playMode) conn.room.playMode = msg.playMode.slice(0, 20);
      if (typeof msg.theme === 'string' && msg.theme) conn.room.theme = msg.theme.slice(0, 20);
      broadcast(conn.room, {
        type: 'roomUpdated', room: conn.room.code,
        map: conn.room.map, mode: conn.room.mode, playMode: conn.room.playMode, theme: conn.room.theme
      });
    }
    return;
  }

  // Relay game messages (state / snapshot / hit / gameOver / etc.)
  if (conn.room) {
    broadcast(conn.room, { ...msg, from: conn.id }, conn);
  }
}

function handleUpgrade(req, socket) {
  // WebSocket 也只接受 HTTPS 端口上的 wss（未加密的 ws 直接拒绝）
  if (tlsCredentials && !(req.socket && req.socket.encrypted)) { socket.destroy(); return; }
  if (!req.url || !req.url.startsWith('/lan')) { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  const conn = {
    id: nextClientId++,
    socket,
    buffer: Buffer.alloc(0),
    fragments: [],
    closed: false,
    room: null,
    role: null,
    name: 'Player'
  };
  clients.add(conn);
  socket.on('data', chunk => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    decodeFrames(conn);
  });
  // HTTP upgrade 后的 socket 可能处于 allowHalfOpen 状态：只收到 FIN 时不会触发 close，
  // 必须额外监听 end，否则强制退出/断网的客户端会留下僵尸房间。
  socket.on('end', () => closeConn(conn));
  socket.on('close', () => closeConn(conn));
  socket.on('error', () => closeConn(conn));
}
server.on('upgrade', handleUpgrade);

let httpsServer = null;
if (tlsCredentials) {
  try {
    httpsServer = https.createServer(tlsCredentials, handleRequest);
    httpsServer.on('upgrade', handleUpgrade);
    httpsServer.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) {} });
  } catch (e) {
    console.warn('[https] init failed:', e && e.message);
    httpsServer = null;
  }
}

server.listen(PORT, HOST, () => {
  console.log('SECTOR ZERO server');
  console.log('Accounts: ' + (SUPABASE_READY ? 'Supabase cloud' : (ACCOUNTS_ENABLED ? 'local file ' + ACCOUNTS_FILE : 'disabled (Render free filesystem is ephemeral; set SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)')));
  if (IS_RENDER) {
    console.log('Public: ' + (PUBLIC_URL || ('https://' + (process.env.RENDER_EXTERNAL_HOSTNAME || '<service>.onrender.com'))));
    console.log('Listening on ' + HOST + ':' + PORT + ' (HTTP only; Render terminates TLS, WebSocket endpoint: /lan)');
    console.log('Free instance: ~15 min idle spin-down; WebSocket traffic keeps it awake.');
    return;
  }
  if (httpsServer) {
    console.log('Game:  https://127.0.0.1:' + HTTPS_PORT + '/');
    if (currentHttpsUrls.length) for (const u of currentHttpsUrls) console.log('LAN:   ' + u);
    else console.log('LAN:   (no LAN IPv4 found)');
    console.log('HTTP:  http://<this-phone-ip>:' + PORT + '/  ->  301 redirect to HTTPS :' + HTTPS_PORT);
    console.log('Info:  https://<this-phone-ip>:' + HTTPS_PORT + '/lan/info');
    httpsServer.listen(HTTPS_PORT, HOST, () => {
      console.log('HTTPS certificate is self-signed: guests tap "Advanced / Continue" once; HTTPS enables gyroscope.');
    });
    httpsServer.on('error', err => console.warn('[https] listen failed:', err && err.message));
  } else {
    console.log('Game:  http://127.0.0.1:' + PORT + '/');
    if (currentLanUrls.length) for (const u of currentLanUrls) console.log('LAN:   ' + u);
    else console.log('LAN:   (no LAN IPv4 found)');
    console.log('Info:  http://<this-phone-ip>:' + PORT + '/lan/info');
    console.log('HTTPS: disabled (missing ' + TLS_DIR + '/key.pem or cert.pem)');
  }
  console.log('Press Ctrl+C to stop.');
});
