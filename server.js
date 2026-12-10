const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { db, initDB } = require('./database');

const app = express();
app.set('trust proxy', 1);

const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'clave_secreta_negocios_origen_2026';

// Variables de entorno en Render
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '').trim();
const DISCORD_CLIENT_SECRET = (process.env.DISCORD_CLIENT_SECRET || '').trim();
const DISCORD_REDIRECT_URI = (process.env.DISCORD_REDIRECT_URI || '').trim();
const DISCORD_BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
const DISCORD_GUILD_ID = (process.env.DISCORD_GUILD_ID || '').trim();
const DISCORD_GLOBAL_OWNER_ROLE_ID = (process.env.DISCORD_GLOBAL_OWNER_ROLE_ID || '').trim();
const DISCORD_GLOBAL_BOSS_ROLE_ID = (process.env.DISCORD_GLOBAL_BOSS_ROLE_ID || '').trim();
const DISCORD_GLOBAL_SUBBOSS_ROLE_ID = (process.env.DISCORD_GLOBAL_SUBBOSS_ROLE_ID || '').trim();

const EXPIRING_SOON_DAYS = 5;
const STOCK_OPTIONS = ['Sí', 'No'];
const ACTIVITY_OPTIONS = ['Sí', 'No', 'Nula'];
const SANCTION_OPTIONS = ['Ninguna', 'Aviso', 'Warn', 'Multa', 'Cierre Temporal', 'Retiro de Negocio'];

const LOG_CHANNEL_KEYS = [
  'negocio_creado',
  'negocio_entregado',
  'negocio_editado',
  'negocio_renovado',
  'negocio_liberado',
  'negocio_expirado',
  'jefe_anadido',
  'jefe_retirado',
  'subusuario_anadido',
  'subusuario_retirado',
  'subjefe_ascendido',
  'subjefe_degradado'
];

app.use(express.json({ limit: '10mb' }));

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/styles.css', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'styles.css'));
});

app.get('/app.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'app.js'));
});

app.get('/logo.png', (req, res) => {
  const logoPath = path.join(__dirname, 'logo.png');
  if (fs.existsSync(logoPath)) return res.sendFile(logoPath);
  return res.status(404).end();
});

// ========================
// ESQUEMA Y SETTINGS EN TURSO
// ========================

async function ensureSchema() {
  const tables = [
    `CREATE TABLE IF NOT EXISTS business_team (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      discord_id TEXT NOT NULL,
      name TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'Empleado',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(business_id, discord_id)
    )`,
    `CREATE TABLE IF NOT EXISTS business_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'General',
      cost_price REAL NOT NULL DEFAULT 0,
      sell_price REAL NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS business_sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      seller_user_id INTEGER,
      seller_name TEXT NOT NULL,
      seller_discord_id TEXT NOT NULL,
      items_json TEXT NOT NULL DEFAULT '[]',
      total_sale REAL NOT NULL DEFAULT 0,
      total_cost REAL NOT NULL DEFAULT 0,
      total_profit REAL NOT NULL DEFAULT 0,
      client_name TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS business_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      business_name TEXT NOT NULL,
      requester_user_id INTEGER,
      requester_name TEXT NOT NULL,
      requester_discord_id TEXT NOT NULL,
      title TEXT NOT NULL,
      event_date TEXT DEFAULT '',
      event_time TEXT DEFAULT '',
      location TEXT DEFAULT '',
      description TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      discord_message_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'Pendiente',
      admin_notes TEXT DEFAULT '',
      reviewed_by TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
  ];

  for (const sql of tables) await db.execute(sql);

  const defaultBanner = JSON.stringify({ type: 'info', title: '', message: '', active: false });
  const defaultLogs = JSON.stringify(Object.fromEntries(LOG_CHANNEL_KEYS.map((k) => [k, ''])));

  await db.execute({ sql: "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('banner', ?)", args: [defaultBanner] });
  await db.execute({ sql: "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('log_channels', ?)", args: [defaultLogs] });
  await db.execute("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('expired_logged', '[]')");
  await db.execute("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('events_channel', '{\"channel_id\":\"\"}')");

  const alterColumns = [
    'ALTER TABLE businesses ADD COLUMN capital REAL NOT NULL DEFAULT 0',
    'ALTER TABLE businesses ADD COLUMN portal_active INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE businesses ADD COLUMN discord_role_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN sub_bosses_json TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE businesses ADD COLUMN jefe_discord_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN subboss_discord_id TEXT DEFAULT ''",
    "ALTER TABLE business_events ADD COLUMN image_url TEXT DEFAULT ''",
    "ALTER TABLE business_events ADD COLUMN discord_message_id TEXT DEFAULT ''"
  ];

  for (const sql of alterColumns) {
    try { await db.execute(sql); } catch {}
  }
}

async function getSetting(key, fallback) {
  try {
    const res = await db.execute({ sql: 'SELECT value FROM app_settings WHERE key = ?', args: [key] });
    if (!res.rows || res.rows.length === 0) return fallback;
    return JSON.parse(res.rows[0].value);
  } catch {
    return fallback;
  }
}

async function setSetting(key, val) {
  await db.execute({
    sql: `INSERT INTO app_settings (key, value, updated_at)
          VALUES (?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    args: [key, JSON.stringify(val)]
  });
}

// ========================
// UTILIDADES
// ========================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function addDaysISO(baseDateStr, days) {
  const base = baseDateStr && /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr) ? baseDateStr : todayISO();
  const [y, m, d] = base.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function diffDaysFromToday(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const [y, m, d] = dateStr.split('-').map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - todayUtc) / 86400000);
}

function getMondayStartISO() {
  const now = new Date();
  const day = now.getUTCDay();
  const diff = day === 0 ? 6 : day - 1;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diff)).toISOString().slice(0, 10) + ' 00:00:00';
}

function computeBusinessStatus(row) {
  const hasAuthority = Boolean(
    (row.owner_name || '').trim() ||
    (row.owner_discord_id || '').trim() ||
    (row.jefe_discord_id || '').trim() ||
    (row.subboss_discord_id || '').trim()
  );
  if (Number(row.manual_available) === 1 || !hasAuthority) {
    return { status: 'Disponible', days_left: null };
  }
  const daysLeft = diffDaysFromToday(row.renewal_date);
  if (daysLeft === null) return { status: 'Activo', days_left: null };
  if (daysLeft < 0) return { status: 'Expirado', days_left: daysLeft };
  if (daysLeft <= EXPIRING_SOON_DAYS) return { status: 'Vence pronto', days_left: daysLeft };
  return { status: 'Activo', days_left: daysLeft };
}

function normalizeTeamRole(role) {
  const r = String(role || '').trim().toLowerCase();
  if (r === 'sub-jefe' || r === 'subjefe' || r === 'sub-usuario') return 'Sub-jefe';
  return 'Empleado';
}

function parseWorkers(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '[]');
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = [];
    }
  }
  const seen = new Set();
  const clean = [];
  for (const item of list) {
    const discord_id = String(typeof item === 'string' ? item : item?.discord_id || '').replace(/\D/g, '');
    const name = String(typeof item === 'object' ? item?.name || '' : '').trim();
    const role = normalizeTeamRole(typeof item === 'object' ? item?.role : 'Empleado');
    if (discord_id && !seen.has(discord_id)) {
      seen.add(discord_id);
      clean.push({ discord_id, name, role });
    }
  }
  return clean;
}

function formatUser(row) {
  return {
    id: Number(row.id),
    name: row.name,
    discord_id: String(row.discord_id || '').replace(/\D/g, ''),
    avatar_url: row.avatar_url || '',
    role: row.role,
    created_at: row.created_at
  };
}

function formatBusiness(row, teamRows = null) {
  const { status, days_left } = computeBusinessStatus(row);
  const bizRoleId = String(row.discord_role_id || row.boss_role_id || '').replace(/\D/g, '');

  const workers = Array.isArray(teamRows)
    ? teamRows.map((t) => ({
        id: Number(t.id),
        discord_id: String(t.discord_id || '').replace(/\D/g, ''),
        name: t.name || '',
        role: normalizeTeamRole(t.role)
      }))
    : parseWorkers(row.workers_json);

  return {
    id: Number(row.id),
    name: row.name,
    price: Number(row.price || 0),
    capital: Number(row.capital || 0),
    owner_name: row.owner_name || '',
    owner_discord_id: String(row.owner_discord_id || '').replace(/\D/g, ''),
    jefe_discord_id: String(row.jefe_discord_id || '').replace(/\D/g, ''),
    subboss_discord_id: String(row.subboss_discord_id || '').replace(/\D/g, ''),
    renewal_date: row.renewal_date || '',
    manual_available: Number(row.manual_available || 0),
    portal_active: row.portal_active === undefined || row.portal_active === null ? 1 : Number(row.portal_active),
    discord_role_id: bizRoleId,
    boss_role_id: bizRoleId,
    encargado_user_id: row.encargado_user_id ? Number(row.encargado_user_id) : null,
    encargado_name: row.encargado_name || '',
    workers,
    notes: row.notes || '',
    status,
    days_left,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function fetchBusinessTeam(businessId) {
  try {
    const res = await db.execute({
      sql: "SELECT * FROM business_team WHERE business_id = ? ORDER BY CASE role WHEN 'Sub-jefe' THEN 1 WHEN 'Sub-usuario' THEN 1 ELSE 2 END, name ASC, id ASC",
      args: [businessId]
    });
    return res.rows || [];
  } catch (err) {
    console.error('Aviso fetchBusinessTeam:', err.message);
    return [];
  }
}

async function syncTeamTable(businessId, workersList) {
  const clean = parseWorkers(workersList);
  await db.execute({ sql: 'DELETE FROM business_team WHERE business_id = ?', args: [businessId] });
  for (const w of clean) {
    await db.execute({
      sql: 'INSERT OR REPLACE INTO business_team (business_id, discord_id, name, role) VALUES (?, ?, ?, ?)',
      args: [businessId, w.discord_id, w.name || '', w.role]
    });
  }
  const subBossIds = clean.filter((w) => w.role === 'Sub-jefe').map((w) => w.discord_id);
  await db.execute({
    sql: 'UPDATE businesses SET workers_json = ?, sub_bosses_json = ? WHERE id = ?',
    args: [JSON.stringify(clean), JSON.stringify(subBossIds), businessId]
  });
}

async function fetchBusinessById(id) {
  const res = await db.execute({
    sql: `SELECT b.*, u.name AS encargado_name
          FROM businesses b
          LEFT JOIN users u ON u.id = b.encargado_user_id
          WHERE b.id = ?`,
    args: [id]
  });
  if (!res.rows || res.rows.length === 0) return null;
  const team = await fetchBusinessTeam(id);
  return formatBusiness(res.rows[0], team.length > 0 ? team : null);
}

// ========================
// BOT DE DISCORD (ROLES + AUTO-DETECCIÓN + LOGS + EVENTOS)
// ========================

function isBotConfigured() {
  return Boolean(DISCORD_BOT_TOKEN && DISCORD_GUILD_ID);
}

async function discordApi(endpoint, method = 'GET', body = null) {
  const opts = {
    method,
    headers: {
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      'X-Audit-Log-Reason': encodeURIComponent('Panel de Negocios Origen RP')
    }
  };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`https://discord.com/api/v10${endpoint}`, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { ok: res.ok || res.status === 204, status: res.status, data: json };
}

async function resolveDiscordDisplayName(discordId) {
  const cleanId = String(discordId || '').replace(/\D/g, '');
  if (!cleanId || !isBotConfigured()) return '';
  try {
    const memberRes = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${cleanId}`);
    if (memberRes.ok && memberRes.data) {
      return memberRes.data.nick || memberRes.data.user?.global_name || memberRes.data.user?.username || '';
    }
    const userRes = await discordApi(`/users/${cleanId}`);
    if (userRes.ok && userRes.data) {
      return userRes.data.global_name || userRes.data.username || '';
    }
  } catch {}
  return '';
}

async function publishEventToDiscord(ev, channelId) {
  if (!DISCORD_BOT_TOKEN) return { ok: false, error: 'Falta configurar DISCORD_BOT_TOKEN en Render.' };
  const cleanChannel = String(channelId || '').replace(/\D/g, '');
  if (!cleanChannel) return { ok: false, error: 'Configura primero el ID del canal de Discord para Eventos.' };

  const lines = [];
  if (ev.title) lines.push(`# ${ev.title}`);
  if (ev.description) lines.push(ev.description);
  lines.push(`-# 🏪 ${ev.business_name} · Origen RP Eventos`);
  const content = lines.join('\n').slice(0, 2000);
  const img = String(ev.image_url || '').trim();

  const dataMatch = img.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,(.+)$/i);
  if (dataMatch) {
    const mime = dataMatch[1].toLowerCase();
    const ext = mime.includes('png') ? 'png' : mime.includes('gif') ? 'gif' : mime.includes('webp') ? 'webp' : 'jpg';
    const buffer = Buffer.from(dataMatch[2], 'base64');
    const form = new FormData();
    form.append('payload_json', JSON.stringify({ content }));
    form.append('files[0]', new Blob([buffer], { type: mime }), `evento_${ev.id || 'img'}.${ext}`);

    const res = await fetch(`https://discord.com/api/v10/channels/${cleanChannel}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bot ${DISCORD_BOT_TOKEN}` },
      body: form
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) return { ok: false, error: `Discord (${res.status}): ${json?.message || 'No se pudo enviar la imagen al canal.'}` };
    return { ok: true, messageId: json?.id || '' };
  }

  if (/^https?:\/\//i.test(img)) {
    const postRes = await discordApi(`/channels/${cleanChannel}/messages`, 'POST', {
      content,
      embeds: [{ color: 0x5865f2, image: { url: img } }]
    });
    if (!postRes.ok) return { ok: false, error: `Discord (${postRes.status}): ${postRes.data?.message || 'Revisa permisos del bot en el canal.'}` };
    return { ok: true, messageId: postRes.data?.id || '' };
  }

  const postRes = await discordApi(`/channels/${cleanChannel}/messages`, 'POST', { content });
  if (!postRes.ok) return { ok: false, error: `Discord (${postRes.status}): ${postRes.data?.message || 'Revisa permisos del bot en el canal.'}` };
  return { ok: true, messageId: postRes.data?.id || '' };
}

async function discordRoleRequest(method, discordUserId, roleId) {
  if (!isBotConfigured() || !discordUserId || !roleId) return { ok: false, skipped: true };
  const cleanUser = String(discordUserId).replace(/\D/g, '');
  const cleanRole = String(roleId).replace(/\D/g, '');
  if (!cleanUser || !cleanRole) return { ok: false, error: `ID inválido (${discordUserId} / ${roleId})` };

  try {
    const r = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${cleanUser}/roles/${cleanRole}`, method);
    if (r.ok) return { ok: true };
    return { ok: false, error: `Discord (${r.status}): ${r.data?.message || 'Sin permisos o usuario fuera del servidor'}` };
  } catch (err) {
    return { ok: false, error: `Error de red Discord: ${err.message}` };
  }
}

async function userHoldsGlobalRoleElsewhere(discordId, roleType, excludeBizId) {
  const cleanId = String(discordId || '').replace(/\D/g, '');
  if (!cleanId) return false;
  try {
    if (roleType === 'owner') {
      const res = await db.execute({
        sql: 'SELECT id FROM businesses WHERE owner_discord_id = ? AND manual_available = 0 AND id != ? LIMIT 1',
        args: [cleanId, excludeBizId || -1]
      });
      return (res.rows || []).length > 0;
    }
    if (roleType === 'boss') {
      const res = await db.execute({
        sql: `SELECT id FROM businesses WHERE (owner_discord_id = ? OR jefe_discord_id = ?) AND manual_available = 0 AND id != ? LIMIT 1`,
        args: [cleanId, cleanId, excludeBizId || -1]
      });
      return (res.rows || []).length > 0;
    }
    if (roleType === 'subboss') {
      const directRes = await db.execute({
        sql: 'SELECT id FROM businesses WHERE subboss_discord_id = ? AND manual_available = 0 AND id != ? LIMIT 1',
        args: [cleanId, excludeBizId || -1]
      });
      if ((directRes.rows || []).length > 0) return true;

      const teamRes = await db.execute({
        sql: `SELECT t.id FROM business_team t INNER JOIN businesses b ON b.id = t.business_id
              WHERE t.discord_id = ? AND t.role IN ('Sub-jefe', 'Sub-usuario') AND b.manual_available = 0 AND b.id != ? LIMIT 1`,
        args: [cleanId, excludeBizId || -1]
      });
      return (teamRes.rows || []).length > 0;
    }
  } catch {
    return false;
  }
  return false;
}

function collectBusinessRolePairs(biz, targetSet) {
  if (!biz) return;
  const ownerId = String(biz.owner_discord_id || '').replace(/\D/g, '');
  const jefeId = String(biz.jefe_discord_id || '').replace(/\D/g, '');
  const subbossId = String(biz.subboss_discord_id || '').replace(/\D/g, '');
  const bizRoleId = String(biz.discord_role_id || biz.boss_role_id || '').replace(/\D/g, '');
  const isAvail = Number(biz.manual_available) === 1 || (!ownerId && !jefeId && !subbossId);
  if (isAvail) return;

  if (ownerId) {
    if (bizRoleId) targetSet.add(`${ownerId}:${bizRoleId}`);
    if (DISCORD_GLOBAL_BOSS_ROLE_ID) targetSet.add(`${ownerId}:${DISCORD_GLOBAL_BOSS_ROLE_ID}`);
    if (DISCORD_GLOBAL_OWNER_ROLE_ID) targetSet.add(`${ownerId}:${DISCORD_GLOBAL_OWNER_ROLE_ID}`);
  }
  if (jefeId) {
    if (bizRoleId) targetSet.add(`${jefeId}:${bizRoleId}`);
    if (DISCORD_GLOBAL_BOSS_ROLE_ID) targetSet.add(`${jefeId}:${DISCORD_GLOBAL_BOSS_ROLE_ID}`);
  }
  if (subbossId) {
    if (bizRoleId) targetSet.add(`${subbossId}:${bizRoleId}`);
    if (DISCORD_GLOBAL_SUBBOSS_ROLE_ID) targetSet.add(`${subbossId}:${DISCORD_GLOBAL_SUBBOSS_ROLE_ID}`);
  }

  const workers = Array.isArray(biz.workers) ? biz.workers : parseWorkers(biz.workers_json);
  for (const w of workers) {
    const wId = String(w.discord_id || '').replace(/\D/g, '');
    if (!wId) continue;
    if (bizRoleId) targetSet.add(`${wId}:${bizRoleId}`);
    if (normalizeTeamRole(w.role) === 'Sub-jefe' && DISCORD_GLOBAL_SUBBOSS_ROLE_ID) {
      targetSet.add(`${wId}:${DISCORD_GLOBAL_SUBBOSS_ROLE_ID}`);
    }
  }
}

async function syncBusinessRolesWithDiscord(oldBiz, newBiz) {
  if (!isBotConfigured()) return { configured: false, applied: 0, removed: 0, errors: [] };

  try {
    const desiredPairs = new Set();
    const previousPairs = new Set();
    const bizIdRef = newBiz?.id || oldBiz?.id || -1;

    collectBusinessRolePairs(oldBiz, previousPairs);
    collectBusinessRolePairs(newBiz, desiredPairs);

    let applied = 0, removed = 0;
    const errors = [];

    for (const pair of previousPairs) {
      if (!desiredPairs.has(pair)) {
        const [uId, rId] = pair.split(':');
        if (rId === DISCORD_GLOBAL_OWNER_ROLE_ID && (await userHoldsGlobalRoleElsewhere(uId, 'owner', bizIdRef))) continue;
        if (rId === DISCORD_GLOBAL_BOSS_ROLE_ID && (await userHoldsGlobalRoleElsewhere(uId, 'boss', bizIdRef))) continue;
        if (rId === DISCORD_GLOBAL_SUBBOSS_ROLE_ID && (await userHoldsGlobalRoleElsewhere(uId, 'subboss', bizIdRef))) continue;
        const r = await discordRoleRequest('DELETE', uId, rId);
        if (r.ok) removed++;
        else if (r.error) errors.push(r.error);
      }
    }

    for (const pair of desiredPairs) {
      if (!previousPairs.has(pair) || !oldBiz) {
        const [uId, rId] = pair.split(':');
        const r = await discordRoleRequest('PUT', uId, rId);
        if (r.ok) applied++;
        else if (r.error) errors.push(r.error);
      }
    }

    return { configured: true, applied, removed, errors };
  } catch (err) {
    console.error('Error en syncBusinessRolesWithDiscord:', err);
    return { configured: true, applied: 0, removed: 0, errors: [err.message] };
  }
}

async function buildRequiredRolesMapByUser(onlyUserId = null) {
  const filterId = onlyUserId ? String(onlyUserId).replace(/\D/g, '') : '';
  const allBizRes = await db.execute('SELECT * FROM businesses WHERE manual_available = 0');
  let teamRows = [];
  try {
    const tRes = await db.execute('SELECT * FROM business_team');
    teamRows = tRes.rows || [];
  } catch {}

  const teamByBiz = new Map();
  for (const t of teamRows) {
    const bId = Number(t.business_id);
    if (!teamByBiz.has(bId)) teamByBiz.set(bId, []);
    teamByBiz.get(bId).push(t);
  }

  const userRolesMap = new Map();
  for (const row of allBizRes.rows || []) {
    const bId = Number(row.id);
    const biz = formatBusiness(row, teamByBiz.has(bId) ? teamByBiz.get(bId) : null);
    if (biz.status === 'Disponible') continue;

    const pairs = new Set();
    collectBusinessRolePairs(biz, pairs);

    for (const pair of pairs) {
      const [uId, rId] = pair.split(':');
      if (!uId || !rId) continue;
      if (filterId && uId !== filterId) continue;
      if (!userRolesMap.has(uId)) userRolesMap.set(uId, new Set());
      userRolesMap.get(uId).add(rId);
    }
  }
  return userRolesMap;
}

async function syncSingleUserRolesAcrossBusinesses(discordId) {
  const cleanId = String(discordId || '').replace(/\D/g, '');
  if (!cleanId || !isBotConfigured()) return { applied: 0 };

  try {
    const map = await buildRequiredRolesMapByUser(cleanId);
    const required = map.get(cleanId);
    if (!required || required.size === 0) return { applied: 0 };

    const memberRes = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${cleanId}`);
    if (!memberRes.ok || !Array.isArray(memberRes.data?.roles)) return { applied: 0 };

    const currentRoles = new Set(memberRes.data.roles);
    let applied = 0;

    for (const roleId of required) {
      if (!currentRoles.has(roleId)) {
        const res = await discordRoleRequest('PUT', cleanId, roleId);
        if (res.ok) applied++;
        await sleep(200);
      }
    }
    return { applied };
  } catch (err) {
    console.error(`Aviso syncSingleUserRolesAcrossBusinesses (${cleanId}):`, err.message);
    return { applied: 0 };
  }
}

let isAutoSyncRunning = false;
async function autoSyncAllActiveMembersRoles() {
  if (!isBotConfigured() || isAutoSyncRunning) return;
  isAutoSyncRunning = true;
  try {
    const userRolesMap = await buildRequiredRolesMapByUser();
    let totalApplied = 0;

    for (const [uId, requiredRoles] of userRolesMap.entries()) {
      if (requiredRoles.size === 0) continue;
      const memberRes = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${uId}`);
      if (memberRes.ok && Array.isArray(memberRes.data?.roles)) {
        const currentRoles = new Set(memberRes.data.roles);
        for (const rId of requiredRoles) {
          if (!currentRoles.has(rId)) {
            const putRes = await discordRoleRequest('PUT', uId, rId);
            if (putRes.ok) totalApplied++;
            await sleep(250);
          }
        }
      }
      await sleep(300);
    }

    if (totalApplied > 0) {
      console.log(`🤖 Auto-detección Discord: ${totalApplied} rol(es) asignados automáticamente.`);
    }
  } catch (err) {
    console.error('Aviso autoSyncAllActiveMembersRoles:', err.message);
  } finally {
    isAutoSyncRunning = false;
  }
}

// ========================
// LOGS DE DISCORD (FORMATO EXACTO DE ORIGEN RP · LOGS)
// ========================

function formatActorForLog(actor) {
  if (!actor) return '';
  const cleanId = String(actor.discord_id || '').replace(/\D/g, '');
  if (cleanId && cleanId !== '0') return `${actor.name} (<@${cleanId}>)`;
  return actor.name || 'Sistema';
}

function formatMentionWithName(discordId, name = '') {
  const cleanId = String(discordId || '').replace(/\D/g, '');
  const cleanName = String(name || '').trim();
  if (cleanId && cleanName) return `<@${cleanId}> (${cleanName})`;
  if (cleanId) return `<@${cleanId}>`;
  return cleanName || '—';
}

function buildEditChangesLines(oldBiz, newBiz) {
  const lines = [];
  const pushDiff = (label, a, b) => {
    const vA = a === '' || a === null || a === undefined ? '—' : String(a);
    const vB = b === '' || b === null || b === undefined ? '—' : String(b);
    if (vA !== vB) lines.push(`**${label}:** \`${vA}\` → \`${vB}\``);
  };

  pushDiff('Nombre', oldBiz.name, newBiz.name);
  pushDiff('Dueño', oldBiz.owner_name || '', newBiz.owner_name || '');
  pushDiff('Renovación', oldBiz.renewal_date || '', newBiz.renewal_date || '');
  if (Number(oldBiz.price || 0) !== Number(newBiz.price || 0)) {
    pushDiff('Precio', `${Number(oldBiz.price || 0)} XP`, `${Number(newBiz.price || 0)} XP`);
  }
  if (Number(oldBiz.capital || 0) !== Number(newBiz.capital || 0)) {
    pushDiff('Capital', `$${Number(oldBiz.capital || 0).toLocaleString('es-ES')}`, `$${Number(newBiz.capital || 0).toLocaleString('es-ES')}`);
  }
  pushDiff('Rol Discord', oldBiz.discord_role_id || '', newBiz.discord_role_id || '');
  return lines;
}

async function sendDiscordLog(eventKey, data = {}) {
  if (!DISCORD_BOT_TOKEN) return;
  try {
    const channels = await getSetting('log_channels', {});
    const channelId = String(channels[eventKey] || '').replace(/\D/g, '');
    if (!channelId) return;

    const bizName = String(data.businessName || '—');
    const ownerName = String(data.ownerName || 'Disponible');
    const renewalDate = String(data.renewalDate || '—');
    const actorLine = formatActorForLog(data.actor);
    const embed = {
      fields: [],
      footer: { text: 'Origen RP · Logs' },
      timestamp: new Date().toISOString()
    };

    switch (eventKey) {
      case 'negocio_creado': {
        embed.title = '🆕 Negocio creado';
        embed.color = 0x22c55e;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Dueño', value: ownerName, inline: true },
          { name: '💰 Precio', value: `${Number(data.price || 0)} XP`, inline: true },
          { name: '📅 Renovación', value: renewalDate, inline: false }
        );
        const bossIds = [...new Set((data.bossIds || []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean))];
        if (bossIds.length > 0) {
          embed.fields.push({ name: '👑 Jefes', value: bossIds.map((id) => `<@${id}>`).join(' '), inline: false });
        }
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'negocio_entregado': {
        embed.title = '🎉 Negocio entregado';
        embed.color = 0x10b981;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Dueño', value: ownerName, inline: true },
          { name: '📅 Renovación', value: renewalDate, inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'negocio_editado': {
        embed.title = '✏️ Negocio editado';
        embed.color = 0x3b82f6;
        if (Array.isArray(data.changes) && data.changes.length > 0) {
          embed.description = data.changes.join('\n');
        }
        embed.fields.push({ name: '🏪 Negocio', value: bizName, inline: false });
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'negocio_renovado': {
        embed.title = '🔄 Negocio renovado';
        embed.color = 0x22c55e;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Dueño', value: ownerName, inline: true },
          { name: '📅 Nueva fecha', value: renewalDate, inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'negocio_liberado': {
        embed.title = '🔓 Negocio liberado';
        embed.color = 0xf59e0b;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Dueño anterior', value: ownerName, inline: true }
        );
        const affected = [...new Set((data.affectedIds || []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean))];
        if (affected.length > 0) {
          embed.fields.push({ name: '👥 Miembros afectados', value: affected.map((id) => `<@${id}>`).join(' '), inline: false });
        }
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'negocio_expirado': {
        embed.title = '❌ Negocio expirado';
        embed.color = 0xef4444;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Dueño', value: ownerName, inline: true },
          { name: '📅 Vencía', value: renewalDate, inline: true }
        );
        break;
      }

      case 'jefe_anadido': {
        embed.title = '👑 Jefe añadido';
        embed.color = 0xa855f7;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👑 Jefe', value: data.targetId ? `<@${String(data.targetId).replace(/\D/g, '')}>` : '—', inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'jefe_retirado': {
        embed.title = '👑 Jefe retirado';
        embed.color = 0xec4899;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👑 Jefe', value: data.targetId ? `<@${String(data.targetId).replace(/\D/g, '')}>` : '—', inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'subusuario_anadido': {
        embed.title = '👤 Sub-usuario añadido';
        embed.color = 0x06b6d4;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Sub-usuario', value: formatMentionWithName(data.targetId, data.targetName), inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'subusuario_retirado': {
        embed.title = '👤 Sub-usuario retirado';
        embed.color = 0xf97316;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '👤 Sub-usuario', value: formatMentionWithName(data.targetId, data.targetName), inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'subjefe_ascendido': {
        embed.title = '🧑‍💼 Sub-jefe ascendido';
        embed.color = 0x14b8a6;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '🧑‍💼 Sub-jefe', value: formatMentionWithName(data.targetId, data.targetName), inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      case 'subjefe_degradado': {
        embed.title = '🧑‍💼 Sub-jefe degradado';
        embed.color = 0xd946ef;
        embed.fields.push(
          { name: '🏪 Negocio', value: bizName, inline: true },
          { name: '🧑‍💼 Sub-jefe', value: formatMentionWithName(data.targetId, data.targetName), inline: true }
        );
        if (actorLine) embed.fields.push({ name: '🛠️ Acción por', value: actorLine, inline: false });
        break;
      }

      default:
        return;
    }

    const r = await discordApi(`/channels/${channelId}/messages`, 'POST', {
      embeds: [embed],
      allowed_mentions: { parse: [] }
    });
    if (!r.ok) {
      console.error(`Error Discord log (${eventKey} -> ${channelId}): ${r.status} ${r.data?.message || ''}`);
    }
  } catch (err) {
    console.error(`Aviso enviando log (${eventKey}):`, err.message);
  }
}

async function emitAuthorityDiffLogs(oldBiz, newBiz, actor) {
  const oldBosses = new Set([oldBiz?.owner_discord_id, oldBiz?.jefe_discord_id].filter(Boolean));
  const newBosses = new Set([newBiz?.owner_discord_id, newBiz?.jefe_discord_id].filter(Boolean));

  for (const id of newBosses) {
    if (!oldBosses.has(id)) {
      await sendDiscordLog('jefe_anadido', { businessName: newBiz.name, targetId: id, actor });
    }
  }
  for (const id of oldBosses) {
    if (!newBosses.has(id)) {
      await sendDiscordLog('jefe_retirado', { businessName: newBiz.name, targetId: id, actor });
    }
  }

  const oldSub = oldBiz?.subboss_discord_id || '';
  const newSub = newBiz?.subboss_discord_id || '';
  if (oldSub && oldSub !== newSub) {
    await sendDiscordLog('subjefe_degradado', { businessName: newBiz.name, targetId: oldSub, actor });
  }
  if (newSub && newSub !== oldSub) {
    await sendDiscordLog('subjefe_ascendido', { businessName: newBiz.name, targetId: newSub, actor });
  }
}

async function checkExpiredBusinessesAndLog() {
  if (!DISCORD_BOT_TOKEN) return;
  try {
    const channels = await getSetting('log_channels', {});
    const expChannelId = String(channels.negocio_expirado || '').replace(/\D/g, '');
    if (!expChannelId) return;

    const alreadyLogged = await getSetting('expired_logged', []);
    const loggedSet = new Set(Array.isArray(alreadyLogged) ? alreadyLogged : []);
    const res = await db.execute('SELECT * FROM businesses WHERE manual_available = 0');
    let changed = false;

    for (const row of res.rows || []) {
      const st = computeBusinessStatus(row);
      if (st.status === 'Expirado' && row.renewal_date) {
        const key = `${row.id}:${row.renewal_date}`;
        if (!loggedSet.has(key)) {
          loggedSet.add(key);
          changed = true;
          await sendDiscordLog('negocio_expirado', {
            businessName: row.name,
            ownerName: row.owner_name || '—',
            renewalDate: row.renewal_date
          });
        }
      }
    }

    if (changed) {
      await setSetting('expired_logged', Array.from(loggedSet).slice(-500));
    }
  } catch (err) {
    console.error('Aviso checkExpiredBusinessesAndLog:', err.message);
  }
}

// ========================
// AUDITORÍA
// ========================

async function recordAudit({ user, action, entity_type, entity_id, summary, before = null, after = null }) {
  try {
    await db.execute({
      sql: `INSERT INTO audit_logs
            (actor_user_id, actor_name, actor_discord_id, action, entity_type, entity_id, summary, before_json, after_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        user ? user.id : null,
        user ? user.name : 'Sistema',
        user ? user.discord_id : '0',
        action,
        entity_type,
        entity_id || null,
        summary,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null
      ]
    });
    io.emit('audit:updated');
  } catch (err) {
    console.error('Error registrando auditoría:', err);
  }
}

// ========================
// MIDDLEWARES DE SEGURIDAD
// ========================

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token no proporcionado' });
  }
  try {
    const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
    const result = await db.execute({
      sql: 'SELECT id, name, discord_id, avatar_url, role, created_at FROM users WHERE id = ?',
      args: [decoded.id]
    });
    if (result.rows.length === 0) return res.status(401).json({ error: 'Usuario no encontrado' });
    req.user = formatUser(result.rows[0]);
    next();
  } catch {
    return res.status(401).json({ error: 'Sesión inválida o expirada' });
  }
}

function requireAdminApproved(req, res, next) {
  if (!['owner', 'principal', 'encargado', 'visual'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Sin acceso al Panel de Administración' });
  }
  next();
}

function requirePrincipal(req, res, next) {
  if (!['owner', 'principal'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Solo el Propietario o un Encargado Principal puede realizar esta acción' });
  }
  next();
}

async function getUserBusinessAccess(user, businessId) {
  const biz = await fetchBusinessById(businessId);
  if (!biz) return { allowed: false, biz: null };

  const myDiscord = String(user.discord_id || '').replace(/\D/g, '');
  const ownerDiscord = String(biz.owner_discord_id || '').replace(/\D/g, '');
  const jefeDiscord = String(biz.jefe_discord_id || '').replace(/\D/g, '');
  const subbossDiscord = String(biz.subboss_discord_id || '').replace(/\D/g, '');
  const isPrincipalAdmin = ['owner', 'principal'].includes(user.role);
  const isOccupied = Number(biz.manual_available) !== 1 && Boolean(ownerDiscord || jefeDiscord || subbossDiscord);
  const portalEnabled = biz.portal_active === undefined ? true : Number(biz.portal_active) === 1;

  if (isOccupied && portalEnabled && myDiscord) {
    if (ownerDiscord && ownerDiscord === myDiscord) return { allowed: true, biz, canManage: true, isPrincipalAdmin, panelRole: 'Dueño' };
    if (jefeDiscord && jefeDiscord === myDiscord) return { allowed: true, biz, canManage: true, isPrincipalAdmin, panelRole: 'Jefe' };
    if (subbossDiscord && subbossDiscord === myDiscord) return { allowed: true, biz, canManage: true, isPrincipalAdmin, panelRole: 'Sub-jefe' };
  }

  const teamMember = biz.workers.find((w) => String(w.discord_id).replace(/\D/g, '') === myDiscord) || null;
  if (teamMember && biz.status !== 'Disponible' && portalEnabled) {
    const isSubBoss = normalizeTeamRole(teamMember.role) === 'Sub-jefe';
    return { allowed: true, biz, canManage: isSubBoss || isPrincipalAdmin, isPrincipalAdmin, panelRole: isSubBoss ? 'Sub-jefe' : 'Empleado' };
  }

  if (isPrincipalAdmin) {
    return { allowed: true, biz, canManage: true, isPrincipalAdmin: true, panelRole: 'Administración' };
  }

  return { allowed: false, biz };
}

async function getUserDestinations(user) {
  const canAccessAdmin = ['owner', 'principal', 'encargado', 'visual'].includes(user.role);
  const myDiscord = String(user.discord_id || '').replace(/\D/g, '');

  const allBizRes = await db.execute('SELECT * FROM businesses ORDER BY name ASC');

  let teamRows = [];
  try {
    const teamRes = await db.execute({ sql: 'SELECT business_id, role AS team_role FROM business_team WHERE discord_id = ?', args: [myDiscord] });
    teamRows = teamRes.rows || [];
  } catch {}
  const teamMap = new Map(teamRows.map((r) => [Number(r.business_id), normalizeTeamRole(r.team_role)]));

  const bizMap = new Map();
  for (const row of allBizRes.rows || []) {
    const id = Number(row.id);
    const st = computeBusinessStatus(row);
    const isOccupied = st.status !== 'Disponible';
    const portalEnabled = row.portal_active === undefined || row.portal_active === null ? true : Number(row.portal_active) === 1;
    const ownerDiscord = String(row.owner_discord_id || '').replace(/\D/g, '');
    const jefeDiscord = String(row.jefe_discord_id || '').replace(/\D/g, '');
    const subbossDiscord = String(row.subboss_discord_id || '').replace(/\D/g, '');

    if (isOccupied && portalEnabled && myDiscord) {
      if (ownerDiscord && ownerDiscord === myDiscord) { bizMap.set(id, { id, name: row.name, role: 'Dueño', status: st.status }); continue; }
      if (jefeDiscord && jefeDiscord === myDiscord) { bizMap.set(id, { id, name: row.name, role: 'Jefe', status: st.status }); continue; }
      if (subbossDiscord && subbossDiscord === myDiscord) { bizMap.set(id, { id, name: row.name, role: 'Sub-jefe', status: st.status }); continue; }
      if (teamMap.has(id)) bizMap.set(id, { id, name: row.name, role: teamMap.get(id), status: st.status });
    }
  }

  return { canAccessAdmin, adminRole: user.role, businesses: Array.from(bizMap.values()) };
}

// ========================
// CONFIG & LOGIN EXCLUSIVO CON DISCORD
// ========================

app.get('/api/config', (req, res) => {
  res.json({
    oauthEnabled: Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET),
    botConfigured: isBotConfigured(),
    globalBossRoleConfigured: Boolean(DISCORD_GLOBAL_BOSS_ROLE_ID),
    globalSubBossRoleConfigured: Boolean(DISCORD_GLOBAL_SUBBOSS_ROLE_ID),
    expiringSoonDays: EXPIRING_SOON_DAYS,
    stockOptions: STOCK_OPTIONS,
    activityOptions: ACTIVITY_OPTIONS,
    sanctionOptions: SANCTION_OPTIONS
  });
});

function getRedirectUri(req) {
  return DISCORD_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/discord/callback`;
}

app.get('/auth/discord', (req, res) => {
  if (!DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET) {
    return res.redirect('/?auth_error=' + encodeURIComponent('Falta configurar DISCORD_CLIENT_ID y DISCORD_CLIENT_SECRET en Render.'));
  }
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: getRedirectUri(req),
    response_type: 'code',
    scope: 'identify'
  });
  res.redirect(`https://discord.com/oauth2/authorize?${params.toString()}`);
});

app.get('/auth/discord/callback', async (req, res) => {
  try {
    const code = req.query.code;
    if (!code) return res.redirect('/?auth_error=' + encodeURIComponent('Inicio de sesión cancelado en Discord.'));

    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code: String(code),
        redirect_uri: getRedirectUri(req)
      })
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.redirect('/?auth_error=' + encodeURIComponent(`Discord rechazó el login: ${tokenData.error_description || tokenData.error || 'revisa DISCORD_CLIENT_SECRET y DISCORD_REDIRECT_URI'}`));
    }

    const meRes = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${tokenData.access_token}` } });
    const dUser = await meRes.json();
    if (!meRes.ok || !dUser.id) return res.redirect('/?auth_error=' + encodeURIComponent('No se pudo leer tu perfil de Discord.'));

    const discordId = String(dUser.id);
    const displayName = dUser.global_name || dUser.username || `Usuario ${discordId.slice(-4)}`;
    const avatarUrl = dUser.avatar ? `https://cdn.discordapp.com/avatars/${discordId}/${dUser.avatar}.png?size=128` : '';
    const ownerEnv = (process.env.OWNER_DISCORD_ID || '').trim();

    const existing = await db.execute({ sql: 'SELECT * FROM users WHERE discord_id = ?', args: [discordId] });
    let userId;
    if (existing.rows.length > 0) {
      userId = Number(existing.rows[0].id);
      const isEnvOwner = ownerEnv !== '' && ownerEnv === discordId;
      await db.execute({
        sql: isEnvOwner ? "UPDATE users SET name = ?, avatar_url = ?, role = 'owner' WHERE id = ?" : 'UPDATE users SET name = ?, avatar_url = ? WHERE id = ?',
        args: [displayName, avatarUrl, userId]
      });
    } else {
      const countRes = await db.execute('SELECT COUNT(*) as total FROM users');
      const totalUsers = Number(countRes.rows[0].total);
      const role = totalUsers === 0 || (ownerEnv !== '' && ownerEnv === discordId) ? 'owner' : 'pendiente';
      const ins = await db.execute({
        sql: 'INSERT INTO users (name, discord_id, avatar_url, role) VALUES (?, ?, ?, ?)',
        args: [displayName, discordId, avatarUrl, role]
      });
      userId = Number(ins.lastInsertRowid);
      io.emit('users:updated');
    }

    syncSingleUserRolesAcrossBusinesses(discordId).catch(() => {});

    const jwtToken = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '7d' });
    res.redirect(`/?token=${encodeURIComponent(jwtToken)}`);
  } catch (err) {
    res.redirect('/?auth_error=' + encodeURIComponent(`Error interno conectando con Discord: ${err.message}`));
  }
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    syncSingleUserRolesAcrossBusinesses(req.user.discord_id).catch(() => {});
    const dest = await getUserDestinations(req.user);
    res.json({ user: req.user, destinations: dest });
  } catch (err) {
    res.status(500).json({ error: `No se pudo cargar tu perfil: ${err.message}` });
  }
});

// ========================
// ROLES DEL SERVIDOR DE DISCORD
// ========================

app.get('/api/discord/roles', requireAuth, requirePrincipal, async (req, res) => {
  try {
    if (!isBotConfigured()) return res.status(400).json({ error: 'Bot de Discord no configurado.' });

    const [meRes, rolesRes, bizRes] = await Promise.all([
      discordApi('/users/@me'),
      discordApi(`/guilds/${DISCORD_GUILD_ID}/roles`),
      db.execute('SELECT id, name, discord_role_id, boss_role_id FROM businesses')
    ]);

    if (!meRes.ok || !meRes.data?.id) return res.status(400).json({ error: 'No se pudo identificar al bot en Discord.' });
    if (!rolesRes.ok || !Array.isArray(rolesRes.data)) return res.status(400).json({ error: 'No se pudieron leer los roles del servidor.' });

    const botMemberRes = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${meRes.data.id}`);
    if (!botMemberRes.ok || !Array.isArray(botMemberRes.data?.roles)) {
      return res.status(400).json({ error: 'El bot no se encuentra dentro del servidor de Discord.' });
    }

    const botRoleIds = new Set(botMemberRes.data.roles);
    let botMaxPos = 0;
    for (const r of rolesRes.data) {
      if (botRoleIds.has(r.id) && Number(r.position) > botMaxPos) botMaxPos = Number(r.position);
    }

    const usedRoleMap = new Map();
    for (const b of bizRes.rows || []) {
      const rId = String(b.discord_role_id || b.boss_role_id || '').replace(/\D/g, '');
      if (rId) usedRoleMap.set(rId, { id: Number(b.id), name: b.name });
    }

    const excludedGlobals = new Set(
      [DISCORD_GUILD_ID, DISCORD_GLOBAL_OWNER_ROLE_ID, DISCORD_GLOBAL_BOSS_ROLE_ID, DISCORD_GLOBAL_SUBBOSS_ROLE_ID].filter(Boolean)
    );

    const assignable = rolesRes.data
      .filter((r) => !r.managed && !excludedGlobals.has(r.id) && Number(r.position) < botMaxPos)
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }))
      .map((r) => {
        const usedBy = usedRoleMap.get(r.id) || null;
        return {
          id: r.id,
          name: r.name,
          position: Number(r.position),
          assigned_business_id: usedBy ? usedBy.id : null,
          assigned_business_name: usedBy ? usedBy.name : ''
        };
      });

    res.json(assignable);
  } catch (err) {
    res.status(500).json({ error: `Error leyendo roles de Discord: ${err.message}` });
  }
});

// ========================
// COMUNICADOS, DIFUSIÓN, CANAL DE EVENTOS Y LOGS
// ========================

app.get('/api/settings/banner', async (req, res) => {
  try {
    const banner = await getSetting('banner', { type: 'info', title: '', message: '', active: false });
    res.json({
      type: ['info', 'aviso', 'alerta', 'exito'].includes(banner.type) ? banner.type : 'info',
      title: String(banner.title || ''),
      message: String(banner.message || ''),
      active: Boolean(banner.active)
    });
  } catch {
    res.json({ type: 'info', title: '', message: '', active: false });
  }
});

app.put('/api/settings/banner', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const type = ['info', 'aviso', 'alerta', 'exito'].includes(req.body.type) ? req.body.type : 'info';
    const title = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();
    const active = Boolean(req.body.active);

    const prev = await getSetting('banner', { type: 'info', title: '', message: '', active: false });
    const next = { type, title, message, active };
    await setSetting('banner', next);

    await recordAudit({
      user: req.user,
      action: 'UPDATE_BANNER',
      entity_type: 'settings',
      entity_id: null,
      summary: active ? `Publicó banner "${title || 'Comunicado'}" (${type}).` : 'Retiró o guardó el banner global.',
      before: prev,
      after: next
    });

    io.emit('banner:updated');
    res.json({ banner: next, message: active ? 'Banner publicado en todos los portales.' : 'Banner actualizado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo guardar el banner.' });
  }
});

app.post('/api/settings/broadcast', requireAuth, requirePrincipal, async (req, res) => {
  try {
    if (!isBotConfigured()) return res.status(400).json({ error: 'Configura DISCORD_BOT_TOKEN y DISCORD_GUILD_ID en Render.' });
    const channel_id = String(req.body.channel_id || '').replace(/\D/g, '');
    const title = String(req.body.title || '').trim();
    const message = String(req.body.message || '').trim();
    if (!channel_id || !title || !message) return res.status(400).json({ error: 'Indica el ID del canal de Discord, el título y el mensaje.' });

    const postRes = await discordApi(`/channels/${channel_id}/messages`, 'POST', {
      embeds: [{
        title: `📢 ${title}`,
        description: message,
        color: 0x38bdf8,
        fields: [{ name: '🛠️ Enviado por', value: `${req.user.name} (<@${req.user.discord_id}>)`, inline: false }],
        footer: { text: 'Origen RP · Comunicados' },
        timestamp: new Date().toISOString()
      }]
    });

    if (!postRes.ok) {
      return res.status(400).json({ error: `Discord rechazó el envío (${postRes.status}): ${postRes.data?.message || 'Revisa permisos del bot'}` });
    }

    await recordAudit({
      user: req.user,
      action: 'BROADCAST_GLOBAL',
      entity_type: 'settings',
      entity_id: null,
      summary: `Envió comunicado "${title}" al canal ${channel_id}.`
    });

    res.json({ message: 'Comunicado enviado al canal de Discord.' });
  } catch (err) {
    res.status(500).json({ error: `Error enviando comunicado: ${err.message}` });
  }
});

app.get('/api/settings/events-channel', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const saved = await getSetting('events_channel', { channel_id: '' });
    res.json({ channel_id: String(saved.channel_id || '').replace(/\D/g, '') });
  } catch {
    res.json({ channel_id: '' });
  }
});

app.put('/api/settings/events-channel', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const channel_id = String(req.body.channel_id || '').replace(/\D/g, '');
    await setSetting('events_channel', { channel_id });
    res.json({ channel_id, message: channel_id ? `Canal de eventos guardado (${channel_id}).` : 'Canal de eventos limpiado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo guardar el canal de eventos.' });
  }
});

app.get('/api/settings/log-channels', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const saved = await getSetting('log_channels', {});
    const clean = {};
    for (const key of LOG_CHANNEL_KEYS) clean[key] = String(saved[key] || '').replace(/\D/g, '');
    res.json(clean);
  } catch {
    res.json(Object.fromEntries(LOG_CHANNEL_KEYS.map((k) => [k, ''])));
  }
});

app.put('/api/settings/log-channels', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const clean = {};
    for (const key of LOG_CHANNEL_KEYS) clean[key] = String(req.body[key] || '').replace(/\D/g, '');
    await setSetting('log_channels', clean);
    const activeCount = Object.values(clean).filter(Boolean).length;

    await recordAudit({
      user: req.user,
      action: 'UPDATE_LOG_CHANNELS',
      entity_type: 'settings',
      entity_id: null,
      summary: `Actualizó los canales de logs de Discord (${activeCount}/12 activos).`
    });

    res.json({ channels: clean, message: `Canales de logs guardados (${activeCount}/12 configurados).` });
  } catch {
    res.status(500).json({ error: 'No se pudieron guardar los canales de logs.' });
  }
});

// ========================
// ADMIN: NEGOCIOS
// ========================

app.get('/api/businesses', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    let sql = `
      SELECT b.*, u.name AS encargado_name
      FROM businesses b
      LEFT JOIN users u ON u.id = b.encargado_user_id
    `;
    const args = [];
    if (req.user.role === 'encargado') {
      sql += ' WHERE b.encargado_user_id = ?';
      args.push(req.user.id);
    }
    sql += ' ORDER BY b.name ASC';

    const result = await db.execute({ sql, args });
    let teamRows = [];
    try {
      const allTeams = await db.execute('SELECT * FROM business_team');
      teamRows = allTeams.rows || [];
    } catch {}

    const teamByBiz = new Map();
    for (const t of teamRows) {
      const bId = Number(t.business_id);
      if (!teamByBiz.has(bId)) teamByBiz.set(bId, []);
      teamByBiz.get(bId).push(t);
    }

    res.json(
      result.rows.map((row) => {
        const bId = Number(row.id);
        const tRows = teamByBiz.get(bId);
        return formatBusiness(row, tRows && tRows.length > 0 ? tRows : null);
      })
    );
  } catch (err) {
    res.status(500).json({ error: 'No se pudo cargar el censo de negocios.' });
  }
});

app.get('/api/encargados', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const result = await db.execute(`
      SELECT id, name, discord_id, role
      FROM users
      WHERE role IN ('owner', 'principal', 'encargado')
      ORDER BY name ASC
    `);
    res.json(result.rows.map((u) => ({ id: Number(u.id), name: u.name, discord_id: u.discord_id, role: u.role })));
  } catch {
    res.status(500).json({ error: 'Error al cargar encargados.' });
  }
});

app.post('/api/businesses', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const price = Math.max(0, Number(req.body.price || 0));
    const capital = Math.max(0, Number(req.body.capital || 0));
    const owner_discord_id = String(req.body.owner_discord_id || '').replace(/\D/g, '');
    const jefe_discord_id = String(req.body.jefe_discord_id || '').replace(/\D/g, '');
    const subboss_discord_id = String(req.body.subboss_discord_id || '').replace(/\D/g, '');
    const discord_role_id = String(req.body.discord_role_id || req.body.boss_role_id || '').replace(/\D/g, '');

    let owner_name = (req.body.owner_name || '').trim();
    if (!owner_name && (owner_discord_id || jefe_discord_id || subboss_discord_id)) {
      owner_name = await resolveDiscordDisplayName(owner_discord_id || jefe_discord_id || subboss_discord_id);
    }

    const hasAnyDiscord = Boolean(owner_discord_id || jefe_discord_id || subboss_discord_id);
    const hasAuthority = Boolean(owner_name || hasAnyDiscord);
    const manual_available = hasAuthority ? 0 : 1;
    const portal_active = !manual_available && hasAnyDiscord ? (req.body.portal_active === false ? 0 : 1) : 0;
    const renewal_date = manual_available ? '' : (req.body.renewal_date || '').trim() || addDaysISO(todayISO(), 30);
    const encargado_user_id = req.body.encargado_user_id ? Number(req.body.encargado_user_id) : null;
    const notes = (req.body.notes || '').trim();

    if (!name) return res.status(400).json({ error: 'El nombre del negocio es obligatorio.' });

    if (discord_role_id) {
      const dupRole = await db.execute({ sql: 'SELECT id, name FROM businesses WHERE discord_role_id = ?', args: [discord_role_id] });
      if (dupRole.rows.length > 0) return res.status(409).json({ error: `Ese rol ya está asignado a "${dupRole.rows[0].name}".` });
    }

    const ins = await db.execute({
      sql: `INSERT INTO businesses
            (name, price, capital, owner_name, owner_discord_id, jefe_discord_id, subboss_discord_id,
             renewal_date, manual_available, portal_active, discord_role_id, boss_role_id,
             encargado_user_id, workers_json, sub_bosses_json, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?)`,
      args: [
        name, price, capital,
        manual_available ? '' : owner_name,
        manual_available ? '' : owner_discord_id,
        manual_available ? '' : jefe_discord_id,
        manual_available ? '' : subboss_discord_id,
        renewal_date, manual_available, portal_active,
        discord_role_id, discord_role_id, encargado_user_id, notes
      ]
    });

    const newId = Number(ins.lastInsertRowid);
    const createdBiz = await fetchBusinessById(newId);
    const discordSync = await syncBusinessRolesWithDiscord(null, createdBiz);

    await sendDiscordLog('negocio_creado', {
      businessName: createdBiz.name,
      ownerName: createdBiz.owner_name || 'Disponible',
      price: createdBiz.price,
      renewalDate: createdBiz.renewal_date || '—',
      bossIds: [createdBiz.owner_discord_id, createdBiz.jefe_discord_id],
      actor: req.user
    });

    if (createdBiz.status !== 'Disponible') {
      await sendDiscordLog('negocio_entregado', {
        businessName: createdBiz.name,
        ownerName: createdBiz.owner_name || '—',
        renewalDate: createdBiz.renewal_date || '—',
        actor: req.user
      });
      await emitAuthorityDiffLogs(null, createdBiz, req.user);
    }

    await recordAudit({
      user: req.user,
      action: 'CREATE_BUSINESS',
      entity_type: 'business',
      entity_id: newId,
      summary: `Creó el negocio "${createdBiz.name}" (${createdBiz.status}) · ${createdBiz.price} XP.`,
      after: createdBiz
    });

    io.emit('businesses:updated');
    res.status(201).json({ id: newId, business: createdBiz, discordSync, message: 'Negocio creado correctamente.' });
  } catch (err) {
    res.status(500).json({ error: `Error al registrar el negocio: ${err.message}` });
  }
});

app.put('/api/businesses/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    const name = (req.body.name !== undefined ? req.body.name : oldBiz.name).trim();
    const price = req.body.price !== undefined ? Math.max(0, Number(req.body.price || 0)) : oldBiz.price;
    const capital = req.body.capital !== undefined ? Math.max(0, Number(req.body.capital || 0)) : oldBiz.capital;
    const owner_discord_id = req.body.owner_discord_id !== undefined ? String(req.body.owner_discord_id || '').replace(/\D/g, '') : oldBiz.owner_discord_id;
    const jefe_discord_id = req.body.jefe_discord_id !== undefined ? String(req.body.jefe_discord_id || '').replace(/\D/g, '') : oldBiz.jefe_discord_id;
    const subboss_discord_id = req.body.subboss_discord_id !== undefined ? String(req.body.subboss_discord_id || '').replace(/\D/g, '') : oldBiz.subboss_discord_id;
    const discord_role_id = req.body.discord_role_id !== undefined || req.body.boss_role_id !== undefined
      ? String(req.body.discord_role_id ?? req.body.boss_role_id ?? '').replace(/\D/g, '') : oldBiz.discord_role_id;

    let owner_name = req.body.owner_name !== undefined ? String(req.body.owner_name || '').trim() : oldBiz.owner_name;
    if (!owner_name && (owner_discord_id || jefe_discord_id || subboss_discord_id)) {
      owner_name = await resolveDiscordDisplayName(owner_discord_id || jefe_discord_id || subboss_discord_id);
    }

    const hasAnyDiscord = Boolean(owner_discord_id || jefe_discord_id || subboss_discord_id);
    const hasAuthority = Boolean(owner_name || hasAnyDiscord);
    const manual_available = hasAuthority ? 0 : 1;
    const portalRequested = req.body.portal_active !== undefined ? Boolean(req.body.portal_active) : Number(oldBiz.portal_active) === 1;
    const portal_active = !manual_available && hasAnyDiscord && portalRequested ? 1 : 0;
    const renewal_date = manual_available ? '' : (req.body.renewal_date || '').trim() || oldBiz.renewal_date || addDaysISO(todayISO(), 30);
    const encargado_user_id = req.body.encargado_user_id !== undefined ? (req.body.encargado_user_id ? Number(req.body.encargado_user_id) : null) : oldBiz.encargado_user_id;
    const notes = req.body.notes !== undefined ? String(req.body.notes || '').trim() : oldBiz.notes;

    if (!name) return res.status(400).json({ error: 'El nombre del negocio es obligatorio.' });

    if (discord_role_id) {
      const dupRole = await db.execute({ sql: 'SELECT id, name FROM businesses WHERE discord_role_id = ? AND id != ?', args: [discord_role_id, id] });
      if (dupRole.rows.length > 0) return res.status(409).json({ error: `Ese rol ya está asignado a "${dupRole.rows[0].name}".` });
    }

    await db.execute({
      sql: `UPDATE businesses SET
            name = ?, price = ?, capital = ?, owner_name = ?, owner_discord_id = ?, jefe_discord_id = ?,
            subboss_discord_id = ?, renewal_date = ?, manual_available = ?, portal_active = ?,
            discord_role_id = ?, boss_role_id = ?, encargado_user_id = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [
        name, price, capital,
        manual_available ? '' : owner_name,
        manual_available ? '' : owner_discord_id,
        manual_available ? '' : jefe_discord_id,
        manual_available ? '' : subboss_discord_id,
        renewal_date, manual_available, portal_active,
        discord_role_id, discord_role_id, encargado_user_id, notes, id
      ]
    });

    if (manual_available) await syncTeamTable(id, []);

    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    const changes = buildEditChangesLines(oldBiz, newBiz);
    if (changes.length > 0) {
      await sendDiscordLog('negocio_editado', { businessName: newBiz.name, changes, actor: req.user });
    }

    if (oldBiz.status === 'Disponible' && newBiz.status !== 'Disponible') {
      await sendDiscordLog('negocio_entregado', {
        businessName: newBiz.name,
        ownerName: newBiz.owner_name || '—',
        renewalDate: newBiz.renewal_date || '—',
        actor: req.user
      });
    }

    await emitAuthorityDiffLogs(oldBiz, newBiz, req.user);

    await recordAudit({
      user: req.user,
      action: 'UPDATE_BUSINESS',
      entity_type: 'business',
      entity_id: id,
      summary: `Editó el negocio "${newBiz.name}" (${newBiz.price} XP · Dueño: ${newBiz.owner_name || 'Disponible'}).`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('businesses:updated');
    io.emit('panel:updated', { businessId: id });
    res.json({ business: newBiz, discordSync, message: 'Negocio actualizado.' });
  } catch (err) {
    res.status(500).json({ error: `No se pudo actualizar el negocio: ${err.message}` });
  }
});

app.post('/api/businesses/:id/renew', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const days = Number(req.body.days || 30);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });
    if (oldBiz.status === 'Disponible') return res.status(400).json({ error: 'Un negocio disponible no se puede renovar.' });

    const baseDate = oldBiz.days_left !== null && oldBiz.days_left >= 0 ? oldBiz.renewal_date : todayISO();
    const newRenewal = addDaysISO(baseDate, days);

    await db.execute({ sql: 'UPDATE businesses SET renewal_date = ?, manual_available = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [newRenewal, id] });
    const newBiz = await fetchBusinessById(id);

    await sendDiscordLog('negocio_renovado', {
      businessName: newBiz.name,
      ownerName: newBiz.owner_name || '—',
      renewalDate: newRenewal,
      actor: req.user
    });

    await recordAudit({
      user: req.user,
      action: 'RENEW_BUSINESS',
      entity_type: 'business',
      entity_id: id,
      summary: `Renovó "${newBiz.name}" por +${days} días (nueva fecha: ${newRenewal}).`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('businesses:updated');
    io.emit('panel:updated', { businessId: id });
    res.json({ business: newBiz, message: `Renovado hasta ${newRenewal}.` });
  } catch (err) {
    res.status(500).json({ error: `Error al renovar negocio: ${err.message}` });
  }
});

app.post('/api/businesses/:id/liberate', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    await db.execute({
      sql: `UPDATE businesses SET
            owner_name = '', owner_discord_id = '', jefe_discord_id = '', subboss_discord_id = '',
            renewal_date = '', manual_available = 1, portal_active = 0,
            sub_bosses_json = '[]', workers_json = '[]', updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [id]
    });
    await syncTeamTable(id, []);

    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    const affectedIds = [
      oldBiz.owner_discord_id,
      oldBiz.jefe_discord_id,
      oldBiz.subboss_discord_id,
      ...(oldBiz.workers || []).map((w) => w.discord_id)
    ].filter(Boolean);

    await sendDiscordLog('negocio_liberado', {
      businessName: newBiz.name,
      ownerName: oldBiz.owner_name || '—',
      affectedIds,
      actor: req.user
    });

    await emitAuthorityDiffLogs(oldBiz, newBiz, req.user);
    for (const w of oldBiz.workers || []) {
      const evKey = normalizeTeamRole(w.role) === 'Sub-jefe' ? 'subjefe_degradado' : 'subusuario_retirado';
      await sendDiscordLog(evKey, { businessName: newBiz.name, targetId: w.discord_id, targetName: w.name, actor: req.user });
    }

    await recordAudit({
      user: req.user,
      action: 'LIBERATE_BUSINESS',
      entity_type: 'business',
      entity_id: id,
      summary: `Liberó el negocio "${newBiz.name}" (anterior dueño: ${oldBiz.owner_name || 'N/A'}).`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('businesses:updated');
    io.emit('panel:updated', { businessId: id });
    res.json({ business: newBiz, discordSync, message: `Negocio "${newBiz.name}" liberado.` });
  } catch (err) {
    res.status(500).json({ error: `Error al liberar el negocio: ${err.message}` });
  }
});

app.put('/api/businesses/:id/roles-staff', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    const owner_discord_id = req.body.owner_discord_id !== undefined ? String(req.body.owner_discord_id || '').replace(/\D/g, '') : oldBiz.owner_discord_id;
    const jefe_discord_id = req.body.jefe_discord_id !== undefined ? String(req.body.jefe_discord_id || '').replace(/\D/g, '') : oldBiz.jefe_discord_id;
    const subboss_discord_id = req.body.subboss_discord_id !== undefined ? String(req.body.subboss_discord_id || '').replace(/\D/g, '') : oldBiz.subboss_discord_id;
    const discord_role_id = req.body.discord_role_id !== undefined || req.body.boss_role_id !== undefined
      ? String(req.body.discord_role_id ?? req.body.boss_role_id ?? '').replace(/\D/g, '') : oldBiz.discord_role_id;
    const workers = req.body.workers !== undefined ? parseWorkers(req.body.workers) : oldBiz.workers;

    let owner_name = req.body.owner_name !== undefined ? String(req.body.owner_name || '').trim() : oldBiz.owner_name;
    if (!owner_name && (owner_discord_id || jefe_discord_id || subboss_discord_id)) {
      owner_name = await resolveDiscordDisplayName(owner_discord_id || jefe_discord_id || subboss_discord_id);
    }

    if (discord_role_id) {
      const dupRole = await db.execute({ sql: 'SELECT id, name FROM businesses WHERE discord_role_id = ? AND id != ?', args: [discord_role_id, id] });
      if (dupRole.rows.length > 0) return res.status(409).json({ error: `Ese rol ya está asignado a "${dupRole.rows[0].name}".` });
    }

    const hasAnyDiscord = Boolean(owner_discord_id || jefe_discord_id || subboss_discord_id);
    const manual_available = !owner_name && !hasAnyDiscord ? 1 : 0;
    const renewal_date = manual_available ? '' : oldBiz.renewal_date || addDaysISO(todayISO(), 30);
    const portal_active = manual_available ? 0 : hasAnyDiscord ? 1 : 0;

    await db.execute({
      sql: `UPDATE businesses SET
            owner_name = ?, owner_discord_id = ?, jefe_discord_id = ?, subboss_discord_id = ?,
            renewal_date = ?, manual_available = ?, portal_active = ?,
            discord_role_id = ?, boss_role_id = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [owner_name, owner_discord_id, jefe_discord_id, subboss_discord_id, renewal_date, manual_available, portal_active, discord_role_id, discord_role_id, id]
    });

    await syncTeamTable(id, manual_available ? [] : workers);
    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await emitAuthorityDiffLogs(oldBiz, newBiz, req.user);

    const oldMap = new Map((oldBiz.workers || []).map((w) => [w.discord_id, w]));
    const newMap = new Map((newBiz.workers || []).map((w) => [w.discord_id, w]));

    for (const [dId, w] of newMap.entries()) {
      const prev = oldMap.get(dId);
      if (!prev) {
        const key = normalizeTeamRole(w.role) === 'Sub-jefe' ? 'subjefe_ascendido' : 'subusuario_anadido';
        await sendDiscordLog(key, { businessName: newBiz.name, targetId: dId, targetName: w.name, actor: req.user });
      } else if (normalizeTeamRole(prev.role) !== normalizeTeamRole(w.role)) {
        const key = normalizeTeamRole(w.role) === 'Sub-jefe' ? 'subjefe_ascendido' : 'subjefe_degradado';
        await sendDiscordLog(key, { businessName: newBiz.name, targetId: dId, targetName: w.name, actor: req.user });
      }
    }
    for (const [dId, prev] of oldMap.entries()) {
      if (!newMap.has(dId)) {
        const key = normalizeTeamRole(prev.role) === 'Sub-jefe' ? 'subjefe_degradado' : 'subusuario_retirado';
        await sendDiscordLog(key, { businessName: newBiz.name, targetId: dId, targetName: prev.name, actor: req.user });
      }
    }

    await recordAudit({
      user: req.user,
      action: 'UPDATE_BUSINESS_ROLES',
      entity_type: 'business',
      entity_id: id,
      summary: `Actualizó mandos, equipo y rol Discord en "${newBiz.name}".`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('businesses:updated');
    io.emit('panel:updated', { businessId: id });
    res.json({ business: newBiz, discordSync, message: 'Equipo y roles sincronizados.' });
  } catch (err) {
    res.status(500).json({ error: `No se pudo actualizar el personal: ${err.message}` });
  }
});

app.post('/api/businesses/:id/sync-discord', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const biz = await fetchBusinessById(id);
    if (!biz) return res.status(404).json({ error: 'Negocio no encontrado.' });
    if (!isBotConfigured()) return res.status(400).json({ error: 'Falta configurar DISCORD_BOT_TOKEN y DISCORD_GUILD_ID en Render.' });
    const discordSync = await syncBusinessRolesWithDiscord(null, biz);
    res.json({ discordSync, message: `Sincronización terminada: ${discordSync.applied} rol(es) aplicados.` });
  } catch (err) {
    res.status(500).json({ error: `Error al sincronizar con Discord: ${err.message}` });
  }
});

app.delete('/api/businesses/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    for (const sql of [
      'DELETE FROM business_team WHERE business_id = ?',
      'DELETE FROM business_items WHERE business_id = ?',
      'DELETE FROM business_sales WHERE business_id = ?',
      'DELETE FROM business_events WHERE business_id = ?',
      'DELETE FROM weekly_reports WHERE business_id = ?'
    ]) {
      try { await db.execute({ sql, args: [id] }); } catch {}
    }

    await db.execute({ sql: 'DELETE FROM businesses WHERE id = ?', args: [id] });
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, null);

    await recordAudit({
      user: req.user,
      action: 'DELETE_BUSINESS',
      entity_type: 'business',
      entity_id: id,
      summary: `Eliminó el negocio "${oldBiz.name}" del censo.`,
      before: oldBiz
    });

    io.emit('businesses:updated');
    io.emit('events:updated');
    io.emit('reports:updated');
    res.json({ discordSync, message: `Negocio "${oldBiz.name}" eliminado correctamente.` });
  } catch (err) {
    res.status(500).json({ error: `No se pudo eliminar el negocio: ${err.message}` });
  }
});

// ========================
// PANEL PROPIO DE CADA NEGOCIO ("MI NEGOCIO")
// ========================

app.get('/api/panel/:id/overview', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    if (!Number.isInteger(businessId) || businessId <= 0) return res.status(400).json({ error: 'ID de negocio inválido.' });

    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.biz) return res.status(403).json({ error: 'No tienes acceso al panel de este negocio.' });

    let orders_count = 0, total_sales = 0, total_profit = 0;
    try {
      const totalsRes = await db.execute({
        sql: `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_sale), 0) AS total_sales, COALESCE(SUM(total_profit), 0) AS total_profit
              FROM business_sales WHERE business_id = ?`,
        args: [businessId]
      });
      const t = totalsRes.rows?.[0] || {};
      orders_count = Number(t.orders_count || 0);
      total_sales = Number(t.total_sales || 0);
      total_profit = Number(t.total_profit || 0);
    } catch {}

    let weeklyLeaderboard = [];
    try {
      const weekRes = await db.execute({
        sql: `SELECT seller_name, seller_discord_id, COUNT(*) AS orders_count,
                     COALESCE(SUM(total_sale), 0) AS total_sales, COALESCE(SUM(total_profit), 0) AS total_profit
              FROM business_sales WHERE business_id = ? AND created_at >= ?
              GROUP BY seller_discord_id, seller_name ORDER BY total_sales DESC, orders_count DESC LIMIT 5`,
        args: [businessId, getMondayStartISO()]
      });
      weeklyLeaderboard = (weekRes.rows || []).map((r) => ({
        seller_name: r.seller_name || 'Empleado',
        seller_discord_id: r.seller_discord_id || '',
        orders_count: Number(r.orders_count || 0),
        total_sales: Number(r.total_sales || 0),
        total_profit: Number(r.total_profit || 0)
      }));
    } catch {}

    res.json({
      business: access.biz,
      access: {
        canManage: Boolean(access.canManage),
        isPrincipalAdmin: Boolean(access.isPrincipalAdmin),
        panelRole: access.panelRole || 'Empleado'
      },
      stats: { orders_count, total_sales, total_profit },
      weeklyLeaderboard
    });
  } catch (err) {
    res.status(500).json({ error: `No se pudo cargar el resumen del negocio: ${err.message}` });
  }
});

app.post('/api/panel/:id/capital', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const biz = await fetchBusinessById(businessId);
    if (!biz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    const type = req.body.type === 'remove' ? 'remove' : 'add';
    const amount = Math.abs(Number(req.body.amount || 0));
    if (!amount || isNaN(amount)) return res.status(400).json({ error: 'Ingresa un importe mayor a 0.' });

    const newCapital = type === 'add' ? Number(biz.capital || 0) + amount : Number(biz.capital || 0) - amount;
    if (newCapital < 0) return res.status(400).json({ error: 'No puedes dejar el capital en negativo.' });

    await db.execute({ sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [newCapital, businessId] });

    await recordAudit({
      user: req.user,
      action: 'ADJUST_CAPITAL',
      entity_type: 'business',
      entity_id: businessId,
      summary: `${type === 'add' ? 'Añadió' : 'Retiró'} $${amount.toLocaleString()} en capital de "${biz.name}".`,
      before: biz,
      after: { ...biz, capital: newCapital }
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.json({ capital: newCapital, message: `Capital actualizado: $${newCapital.toLocaleString()}` });
  } catch {
    res.status(500).json({ error: 'No se pudo ajustar el capital.' });
  }
});

app.get('/api/panel/:id/items', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({ sql: 'SELECT * FROM business_items WHERE business_id = ? ORDER BY category ASC, name ASC', args: [businessId] });
    res.json(result.rows.map((r) => ({
      id: Number(r.id), business_id: Number(r.business_id), name: r.name, category: r.category || 'General',
      cost_price: Number(r.cost_price || 0), sell_price: Number(r.sell_price || 0),
      profit: Number(r.sell_price || 0) - Number(r.cost_price || 0)
    })));
  } catch {
    res.status(500).json({ error: 'No se pudieron cargar los productos.' });
  }
});

app.post('/api/panel/:id/items', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para configurar la calculadora.' });

    const name = (req.body.name || '').trim();
    const category = (req.body.category || 'General').trim() || 'General';
    const cost_price = Math.max(0, Number(req.body.cost_price || 0));
    const sell_price = Math.max(0, Number(req.body.sell_price || 0));
    if (!name) return res.status(400).json({ error: 'El nombre del ítem es obligatorio.' });

    const ins = await db.execute({
      sql: 'INSERT INTO business_items (business_id, name, category, cost_price, sell_price) VALUES (?, ?, ?, ?, ?)',
      args: [businessId, name, category, cost_price, sell_price]
    });
    io.emit('panel:updated', { businessId });
    res.status(201).json({ id: Number(ins.lastInsertRowid), message: 'Ítem agregado a la calculadora.' });
  } catch {
    res.status(500).json({ error: 'No se pudo guardar el ítem.' });
  }
});

app.put('/api/panel/:id/items/:itemId', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const itemId = Number(req.params.itemId);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para editar ítems.' });

    const name = (req.body.name || '').trim();
    const category = (req.body.category || 'General').trim() || 'General';
    const cost_price = Math.max(0, Number(req.body.cost_price || 0));
    const sell_price = Math.max(0, Number(req.body.sell_price || 0));
    if (!name) return res.status(400).json({ error: 'El nombre del ítem es obligatorio.' });

    await db.execute({
      sql: 'UPDATE business_items SET name = ?, category = ?, cost_price = ?, sell_price = ? WHERE id = ? AND business_id = ?',
      args: [name, category, cost_price, sell_price, itemId, businessId]
    });
    io.emit('panel:updated', { businessId });
    res.json({ message: 'Ítem actualizado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo actualizar el ítem.' });
  }
});

app.delete('/api/panel/:id/items/:itemId', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const itemId = Number(req.params.itemId);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para eliminar ítems.' });

    await db.execute({ sql: 'DELETE FROM business_items WHERE id = ? AND business_id = ?', args: [itemId, businessId] });
    io.emit('panel:updated', { businessId });
    res.json({ message: 'Ítem eliminado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar el ítem.' });
  }
});

app.get('/api/panel/:id/sales', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({
      sql: 'SELECT * FROM business_sales WHERE business_id = ? ORDER BY created_at DESC, id DESC LIMIT 200',
      args: [businessId]
    });
    res.json(result.rows.map((r) => ({
      id: Number(r.id), business_id: Number(r.business_id), seller_name: r.seller_name, seller_discord_id: r.seller_discord_id,
      items: JSON.parse(r.items_json || '[]'), total_sale: Number(r.total_sale || 0),
      total_cost: Number(r.total_cost || 0), total_profit: Number(r.total_profit || 0),
      client_name: r.client_name || '', notes: r.notes || '', created_at: r.created_at
    })));
  } catch {
    res.status(500).json({ error: 'No se pudo cargar el historial de ventas.' });
  }
});

app.post('/api/panel/:id/sales', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const client_name = (req.body.client_name || '').trim();
    const notes = (req.body.notes || '').trim();
    if (rawItems.length === 0) return res.status(400).json({ error: 'Selecciona al menos un producto.' });

    const dbItemsRes = await db.execute({ sql: 'SELECT * FROM business_items WHERE business_id = ?', args: [businessId] });
    const itemMap = new Map(dbItemsRes.rows.map((r) => [Number(r.id), r]));

    const finalItems = [];
    let total_sale = 0, total_cost = 0;

    for (const entry of rawItems) {
      const qty = Math.max(1, Math.floor(Number(entry.qty || 1)));
      const dbItem = itemMap.get(Number(entry.item_id));
      if (!dbItem) continue;
      const cost = Number(dbItem.cost_price || 0);
      const sell = Number(dbItem.sell_price || 0);
      total_cost += cost * qty;
      total_sale += sell * qty;
      finalItems.push({ item_id: Number(dbItem.id), name: dbItem.name, qty, cost_price: cost, sell_price: sell, subtotal: sell * qty });
    }

    if (finalItems.length === 0) return res.status(400).json({ error: 'Los productos ya no existen.' });

    const total_profit = total_sale - total_cost;
    const ins = await db.execute({
      sql: `INSERT INTO business_sales
            (business_id, seller_user_id, seller_name, seller_discord_id, items_json, total_sale, total_cost, total_profit, client_name, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [businessId, req.user.id, req.user.name, req.user.discord_id, JSON.stringify(finalItems), total_sale, total_cost, total_profit, client_name, notes]
    });

    const nextCapital = Math.max(0, Number(access.biz.capital || 0) + total_profit);
    await db.execute({ sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [nextCapital, businessId] });

    io.emit('panel:updated', { businessId });
    res.status(201).json({
      id: Number(ins.lastInsertRowid), total_sale, total_profit, capital: nextCapital,
      message: `Venta registrada: $${total_sale.toLocaleString()} (Beneficio: $${total_profit.toLocaleString()})`
    });
  } catch {
    res.status(500).json({ error: 'No se pudo registrar la venta.' });
  }
});

app.delete('/api/panel/:id/sales/:saleId', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const saleId = Number(req.params.saleId);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para eliminar ventas.' });

    const saleRes = await db.execute({ sql: 'SELECT * FROM business_sales WHERE id = ? AND business_id = ?', args: [saleId, businessId] });
    if (saleRes.rows.length === 0) return res.status(404).json({ error: 'Venta no encontrada.' });

    const profit = Number(saleRes.rows[0].total_profit || 0);
    await db.execute({ sql: 'DELETE FROM business_sales WHERE id = ? AND business_id = ?', args: [saleId, businessId] });
    const nextCapital = Math.max(0, Number(access.biz.capital || 0) - profit);
    await db.execute({ sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', args: [nextCapital, businessId] });

    io.emit('panel:updated', { businessId });
    res.json({ message: 'Venta eliminada del historial.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar la venta.' });
  }
});

app.get('/api/panel/:id/events', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({
      sql: 'SELECT * FROM business_events WHERE business_id = ? ORDER BY created_at DESC, id DESC',
      args: [businessId]
    });
    res.json(result.rows.map((e) => ({
      id: Number(e.id), business_id: Number(e.business_id), business_name: e.business_name,
      requester_name: e.requester_name, requester_discord_id: e.requester_discord_id,
      title: e.title || '', description: e.description || '', image_url: e.image_url || '',
      status: e.status, admin_notes: e.admin_notes || '', reviewed_by: e.reviewed_by || '', created_at: e.created_at
    })));
  } catch {
    res.status(500).json({ error: 'Error al cargar eventos del negocio.' });
  }
});

app.post('/api/panel/:id/events', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const title = String(req.body.title || '').trim();
    const description = String(req.body.description || '').trim();
    const image_url = String(req.body.image_url || '').trim();

    if (!title && !description) return res.status(400).json({ error: 'Escribe al menos el título o el mensaje del evento.' });
    if (image_url.length > 6_000_000) return res.status(400).json({ error: 'La imagen supera el límite de 4MB.' });

    const ins = await db.execute({
      sql: `INSERT INTO business_events
            (business_id, business_name, requester_user_id, requester_name, requester_discord_id,
             title, event_date, event_time, location, description, image_url, status)
            VALUES (?, ?, ?, ?, ?, ?, '', '', '', ?, ?, 'Pendiente')`,
      args: [businessId, access.biz.name, req.user.id, req.user.name, req.user.discord_id, title || 'Evento', description, image_url]
    });

    const newId = Number(ins.lastInsertRowid);
    await recordAudit({
      user: req.user,
      action: 'CREATE_EVENT_REQUEST',
      entity_type: 'event',
      entity_id: newId,
      summary: `Solicitó anuncio de evento "${title || 'Sin título'}" para "${access.biz.name}".`,
      after: { id: newId, business_id: businessId, title }
    });

    io.emit('events:updated');
    io.emit('panel:updated', { businessId });
    res.status(201).json({ id: newId, message: 'Solicitud enviada a los Encargados Principales.' });
  } catch (err) {
    res.status(500).json({ error: `No se pudo enviar la solicitud: ${err.message}` });
  }
});

// EQUIPO DEL NEGOCIO
app.get('/api/panel/:id/team', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    res.json({
      owner: { name: access.biz.owner_name, discord_id: access.biz.owner_discord_id },
      jefe: { discord_id: access.biz.jefe_discord_id },
      subboss: { discord_id: access.biz.subboss_discord_id },
      discord_role_id: access.biz.discord_role_id,
      members: access.biz.workers
    });
  } catch {
    res.status(500).json({ error: 'Error al cargar el equipo.' });
  }
});

app.post('/api/panel/:id/team', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para gestionar el equipo.' });

    const discord_id = String(req.body.discord_id || '').replace(/\D/g, '');
    let name = (req.body.name || '').trim();
    const role = normalizeTeamRole(req.body.role);

    if (!discord_id) return res.status(400).json({ error: 'Ingresa el ID numérico de Discord del miembro.' });
    if ([access.biz.owner_discord_id, access.biz.jefe_discord_id, access.biz.subboss_discord_id].includes(discord_id)) {
      return res.status(400).json({ error: 'Esa ID ya está asignada como mando titular del negocio.' });
    }
    if (!name) name = await resolveDiscordDisplayName(discord_id);

    const oldBiz = access.biz;
    const nextWorkers = [...oldBiz.workers.filter((w) => w.discord_id !== discord_id), { discord_id, name, role }];
    await syncTeamTable(businessId, nextWorkers);

    const newBiz = await fetchBusinessById(businessId);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await sendDiscordLog(role === 'Sub-jefe' ? 'subjefe_ascendido' : 'subusuario_anadido', {
      businessName: newBiz.name,
      targetId: discord_id,
      targetName: name,
      actor: req.user
    });

    await recordAudit({
      user: req.user,
      action: 'ADD_TEAM_MEMBER',
      entity_type: 'business',
      entity_id: businessId,
      summary: `Agregó a ${name || discord_id} como ${role} en "${newBiz.name}".`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.status(201).json({ discordSync, message: `${name || discord_id} añadido como ${role}.` });
  } catch {
    res.status(500).json({ error: 'No se pudo agregar al miembro.' });
  }
});

app.patch('/api/panel/:id/team/:discordId/role', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const targetDiscordId = String(req.params.discordId || '').replace(/\D/g, '');
    const nextRole = normalizeTeamRole(req.body.role);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para cambiar roles.' });

    const oldBiz = access.biz;
    const target = oldBiz.workers.find((w) => w.discord_id === targetDiscordId);
    if (!target) return res.status(404).json({ error: 'Miembro no encontrado en el equipo.' });
    if (target.role === nextRole) return res.json({ message: 'Sin cambios.' });

    const nextWorkers = oldBiz.workers.map((w) => (w.discord_id === targetDiscordId ? { ...w, role: nextRole } : w));
    await syncTeamTable(businessId, nextWorkers);

    const newBiz = await fetchBusinessById(businessId);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await sendDiscordLog(nextRole === 'Sub-jefe' ? 'subjefe_ascendido' : 'subjefe_degradado', {
      businessName: newBiz.name,
      targetId: targetDiscordId,
      targetName: target.name,
      actor: req.user
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.json({ discordSync, message: `Rol cambiado a ${nextRole}.` });
  } catch {
    res.status(500).json({ error: 'No se pudo cambiar el rol.' });
  }
});

app.delete('/api/panel/:id/team/:discordId', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const targetDiscordId = String(req.params.discordId || '').replace(/\D/g, '');
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) return res.status(403).json({ error: 'No tienes permiso para retirar miembros.' });

    const oldBiz = access.biz;
    const removedMember = oldBiz.workers.find((w) => w.discord_id === targetDiscordId) || null;
    const nextWorkers = oldBiz.workers.filter((w) => w.discord_id !== targetDiscordId);
    await syncTeamTable(businessId, nextWorkers);

    const newBiz = await fetchBusinessById(businessId);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    const isSub = removedMember && normalizeTeamRole(removedMember.role) === 'Sub-jefe';
    await sendDiscordLog(isSub ? 'subjefe_degradado' : 'subusuario_retirado', {
      businessName: newBiz.name,
      targetId: targetDiscordId,
      targetName: removedMember?.name || '',
      actor: req.user
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.json({ discordSync, message: 'Miembro retirado del equipo.' });
  } catch {
    res.status(500).json({ error: 'No se pudo retirar al miembro.' });
  }
});

// ========================
// ADMIN: EVENTOS, INFORMES, ACCESOS Y AUDITORÍA
// ========================

app.get('/api/events', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const result = await db.execute(
      "SELECT * FROM business_events ORDER BY CASE status WHEN 'Pendiente' THEN 1 WHEN 'Aprobado' THEN 2 ELSE 3 END, created_at DESC"
    );
    res.json(result.rows.map((e) => ({
      id: Number(e.id), business_id: Number(e.business_id), business_name: e.business_name,
      requester_name: e.requester_name, requester_discord_id: e.requester_discord_id,
      title: e.title || '', description: e.description || '', image_url: e.image_url || '',
      discord_message_id: e.discord_message_id || '', status: e.status,
      admin_notes: e.admin_notes || '', reviewed_by: e.reviewed_by || '', created_at: e.created_at
    })));
  } catch {
    res.status(500).json({ error: 'No se pudieron cargar las solicitudes de eventos.' });
  }
});

app.patch('/api/events/:id/status', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const status = ['Pendiente', 'Aprobado', 'Rechazado'].includes(req.body.status) ? req.body.status : 'Pendiente';
    const admin_notes = String(req.body.admin_notes || '').trim();

    const oldRes = await db.execute({ sql: 'SELECT * FROM business_events WHERE id = ?', args: [id] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Evento no encontrado.' });
    const oldRow = oldRes.rows[0];

    let discordMessageId = oldRow.discord_message_id || '';
    if (status === 'Aprobado') {
      const savedCh = await getSetting('events_channel', { channel_id: '' });
      const targetChannel = String(req.body.channel_id || savedCh.channel_id || '').replace(/\D/g, '');
      const pub = await publishEventToDiscord(oldRow, targetChannel);
      if (!pub.ok) return res.status(400).json({ error: pub.error });
      discordMessageId = pub.messageId || '';
    }

    await db.execute({
      sql: 'UPDATE business_events SET status = ?, admin_notes = ?, reviewed_by = ?, discord_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [status, admin_notes, req.user.name, discordMessageId, id]
    });

    await recordAudit({
      user: req.user,
      action: 'UPDATE_EVENT_STATUS',
      entity_type: 'event',
      entity_id: id,
      summary: status === 'Aprobado'
        ? `Autorizó y publicó en Discord el evento "${oldRow.title}" (${oldRow.business_name}).`
        : `Marcó el evento "${oldRow.title}" (${oldRow.business_name}) como ${status}.`,
      before: { id, status: oldRow.status, admin_notes: oldRow.admin_notes || '' },
      after: { id, status, admin_notes }
    });

    io.emit('events:updated');
    io.emit('panel:updated', { businessId: Number(oldRow.business_id) });
    res.json({
      message: status === 'Aprobado'
        ? 'Evento autorizado y publicado en Discord correctamente.'
        : `Evento marcado como ${status}.`
    });
  } catch (err) {
    res.status(500).json({ error: `No se pudo actualizar el evento: ${err.message}` });
  }
});

app.delete('/api/events/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldRes = await db.execute({ sql: 'SELECT * FROM business_events WHERE id = ?', args: [id] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Evento no encontrado.' });
    const oldRow = oldRes.rows[0];

    await db.execute({ sql: 'DELETE FROM business_events WHERE id = ?', args: [id] });
    await recordAudit({
      user: req.user,
      action: 'DELETE_EVENT',
      entity_type: 'event',
      entity_id: id,
      summary: `Eliminó solicitud de evento "${oldRow.title}" (${oldRow.business_name}).`
    });

    io.emit('events:updated');
    io.emit('panel:updated', { businessId: Number(oldRow.business_id) });
    res.json({ message: 'Solicitud de evento eliminada.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar el evento.' });
  }
});

app.get('/api/reports', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    const result = await db.execute('SELECT * FROM weekly_reports ORDER BY created_at DESC, id DESC');
    res.json(result.rows.map((r) => ({
      id: Number(r.id), business_id: Number(r.business_id), business_name: r.business_name,
      author_user_id: Number(r.author_user_id), author_name: r.author_name, author_discord_id: r.author_discord_id,
      has_stock: r.has_stock, activity: r.activity, sanction: r.sanction, observations: r.observations || '', created_at: r.created_at
    })));
  } catch {
    res.status(500).json({ error: 'No se pudieron cargar los informes.' });
  }
});

app.post('/api/reports', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    if (req.user.role === 'visual') return res.status(403).json({ error: 'Tu cuenta es solo visual.' });

    const business_id = Number(req.body.business_id);
    const has_stock = STOCK_OPTIONS.includes(req.body.has_stock) ? req.body.has_stock : 'Sí';
    const activity = ACTIVITY_OPTIONS.includes(req.body.activity) ? req.body.activity : 'Sí';
    const sanction = SANCTION_OPTIONS.includes(req.body.sanction) ? req.body.sanction : 'Ninguna';
    const observations = (req.body.observations || '').trim();

    const biz = await fetchBusinessById(business_id);
    if (!biz) return res.status(404).json({ error: 'Negocio no encontrado.' });
    if (req.user.role === 'encargado' && biz.encargado_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Solo puedes subir informes de tus locales asignados.' });
    }

    const ins = await db.execute({
      sql: `INSERT INTO weekly_reports
            (business_id, business_name, author_user_id, author_name, author_discord_id, has_stock, activity, sanction, observations)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [business_id, biz.name, req.user.id, req.user.name, req.user.discord_id, has_stock, activity, sanction, observations]
    });

    const newId = Number(ins.lastInsertRowid);
    await recordAudit({
      user: req.user,
      action: 'CREATE_REPORT',
      entity_type: 'report',
      entity_id: newId,
      summary: `Registró informe semanal de "${biz.name}" (Stock: ${has_stock}, Actividad: ${activity}, Sanción: ${sanction}).`,
      after: { id: newId, business_id, business_name: biz.name, has_stock, activity, sanction }
    });

    io.emit('reports:updated');
    res.status(201).json({ id: newId, message: 'Informe semanal registrado.' });
  } catch {
    res.status(500).json({ error: 'Error al registrar el informe.' });
  }
});

app.delete('/api/reports/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldRes = await db.execute({ sql: 'SELECT * FROM weekly_reports WHERE id = ?', args: [id] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Informe no encontrado.' });
    const oldRow = oldRes.rows[0];

    await db.execute({ sql: 'DELETE FROM weekly_reports WHERE id = ?', args: [id] });
    await recordAudit({
      user: req.user,
      action: 'DELETE_REPORT',
      entity_type: 'report',
      entity_id: id,
      summary: `Eliminó informe semanal #${id} de "${oldRow.business_name}".`,
      before: oldRow
    });

    io.emit('reports:updated');
    res.json({ message: 'Informe eliminado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar el informe.' });
  }
});

app.get('/api/users', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const result = await db.execute(`
      SELECT id, name, discord_id, avatar_url, role, created_at
      FROM users
      ORDER BY CASE role WHEN 'owner' THEN 1 WHEN 'pendiente' THEN 2 WHEN 'principal' THEN 3 WHEN 'encargado' THEN 4 WHEN 'visual' THEN 5 ELSE 6 END, created_at DESC
    `);
    res.json(result.rows.map(formatUser));
  } catch {
    res.status(500).json({ error: 'Error al cargar usuarios.' });
  }
});

app.patch('/api/users/:id/role', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    const newRole = req.body.role;
    if (!['principal', 'encargado', 'visual', 'pendiente', 'rechazado'].includes(newRole)) return res.status(400).json({ error: 'Rol no válido.' });
    if (targetId === req.user.id) return res.status(400).json({ error: 'No puedes cambiar tu propio rol.' });

    const oldRes = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [targetId] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const target = formatUser(oldRes.rows[0]);

    if (target.role === 'owner') return res.status(403).json({ error: 'No se puede modificar al Propietario.' });
    if (req.user.role !== 'owner' && (target.role === 'principal' || newRole === 'principal')) {
      return res.status(403).json({ error: 'Solo el Propietario puede asignar Encargados Principales.' });
    }

    await db.execute({ sql: "UPDATE users SET role = ? WHERE id = ? AND role != 'owner'", args: [newRole, targetId] });
    await recordAudit({
      user: req.user,
      action: 'UPDATE_USER_ROLE',
      entity_type: 'user',
      entity_id: targetId,
      summary: `Cambió permiso de "${target.name}" (${target.discord_id}): ${target.role} → ${newRole}.`,
      before: { id: targetId, name: target.name, role: target.role },
      after: { id: targetId, name: target.name, role: newRole }
    });

    io.emit('users:updated');
    io.emit('user:roleChanged', { userId: targetId, role: newRole });
    res.json({ message: 'Permiso actualizado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo actualizar el permiso.' });
  }
});

app.delete('/api/users/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (targetId === req.user.id) return res.status(400).json({ error: 'No puedes eliminar tu propia cuenta.' });

    const oldRes = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [targetId] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const target = formatUser(oldRes.rows[0]);

    if (target.role === 'owner') return res.status(403).json({ error: 'No puedes eliminar al Propietario.' });
    if (req.user.role !== 'owner' && target.role === 'principal') return res.status(403).json({ error: 'Solo el Propietario puede eliminar a un Encargado Principal.' });

    await db.execute({ sql: 'UPDATE businesses SET encargado_user_id = NULL WHERE encargado_user_id = ?', args: [targetId] });
    await db.execute({ sql: "DELETE FROM users WHERE id = ? AND role != 'owner'", args: [targetId] });

    await recordAudit({
      user: req.user,
      action: 'DELETE_USER',
      entity_type: 'user',
      entity_id: targetId,
      summary: `Eliminó la cuenta de "${target.name}" (${target.discord_id}).`
    });

    io.emit('users:updated');
    io.emit('businesses:updated');
    io.emit('user:roleChanged', { userId: targetId, role: 'deleted' });
    res.json({ message: 'Cuenta eliminada.' });
  } catch {
    res.status(500).json({ error: 'Error al eliminar la cuenta.' });
  }
});

app.get('/api/audit', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const result = await db.execute('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 150');
    res.json(result.rows.map((row) => ({
      id: Number(row.id), actor_name: row.actor_name, actor_discord_id: row.actor_discord_id,
      action: row.action, entity_type: row.entity_type, entity_id: row.entity_id ? Number(row.entity_id) : null,
      summary: row.summary,
      before: row.before_json ? JSON.parse(row.before_json) : null,
      after: row.after_json ? JSON.parse(row.after_json) : null,
      reverted: Boolean(Number(row.reverted || 0)), reverted_by: row.reverted_by || '', created_at: row.created_at
    })));
  } catch {
    res.status(500).json({ error: 'No se pudo cargar la auditoría.' });
  }
});

app.post('/api/audit/:id/revert', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const auditId = Number(req.params.id);
    const logRes = await db.execute({ sql: 'SELECT * FROM audit_logs WHERE id = ?', args: [auditId] });
    if (logRes.rows.length === 0) return res.status(404).json({ error: 'Registro no encontrado.' });

    const log = logRes.rows[0];
    if (Number(log.reverted) === 1) return res.status(400).json({ error: 'Este cambio ya fue revertido.' });
    if (['REVERT', 'DELETE_USER', 'DELETE_EVENT', 'CREATE_EVENT_REQUEST', 'BROADCAST_GLOBAL', 'UPDATE_LOG_CHANNELS'].includes(log.action)) {
      return res.status(400).json({ error: 'Esta acción no es reversible.' });
    }

    const before = log.before_json ? JSON.parse(log.before_json) : null;
    const after = log.after_json ? JSON.parse(log.after_json) : null;

    if (log.entity_type === 'business') {
      if (log.action === 'CREATE_BUSINESS' && after) {
        const currentBiz = await fetchBusinessById(after.id);
        await db.execute({ sql: 'DELETE FROM business_team WHERE business_id = ?', args: [after.id] });
        await db.execute({ sql: 'DELETE FROM businesses WHERE id = ?', args: [after.id] });
        if (currentBiz) await syncBusinessRolesWithDiscord(currentBiz, null);
      } else if (before) {
        const currentBiz = await fetchBusinessById(before.id);
        const workersArr = parseWorkers(before.workers || before.workers_json);
        const bRole = String(before.discord_role_id || before.boss_role_id || '').replace(/\D/g, '');
        if (currentBiz) {
          await db.execute({
            sql: `UPDATE businesses SET
                  name = ?, price = ?, capital = ?, owner_name = ?, owner_discord_id = ?, jefe_discord_id = ?,
                  subboss_discord_id = ?, renewal_date = ?, manual_available = ?, portal_active = ?,
                  discord_role_id = ?, boss_role_id = ?, encargado_user_id = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [
              before.name, Number(before.price || 0), Number(before.capital || 0), before.owner_name || '',
              before.owner_discord_id || '', before.jefe_discord_id || '', before.subboss_discord_id || '',
              before.renewal_date || '', Number(before.manual_available || 0),
              before.portal_active === undefined ? 1 : Number(before.portal_active),
              bRole, bRole, before.encargado_user_id || null, before.notes || '', before.id
            ]
          });
        } else {
          await db.execute({
            sql: `INSERT INTO businesses
                  (id, name, price, capital, owner_name, owner_discord_id, jefe_discord_id, subboss_discord_id,
                   renewal_date, manual_available, portal_active, discord_role_id, boss_role_id, encargado_user_id, notes)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              before.id, before.name, Number(before.price || 0), Number(before.capital || 0), before.owner_name || '',
              before.owner_discord_id || '', before.jefe_discord_id || '', before.subboss_discord_id || '',
              before.renewal_date || '', Number(before.manual_available || 0),
              before.portal_active === undefined ? 1 : Number(before.portal_active),
              bRole, bRole, before.encargado_user_id || null, before.notes || ''
            ]
          });
        }
        await syncTeamTable(before.id, workersArr);
        const restored = await fetchBusinessById(before.id);
        await syncBusinessRolesWithDiscord(currentBiz, restored);
        io.emit('panel:updated', { businessId: before.id });
      }
      io.emit('businesses:updated');
    } else if (log.entity_type === 'report') {
      if (log.action === 'CREATE_REPORT' && after) {
        await db.execute({ sql: 'DELETE FROM weekly_reports WHERE id = ?', args: [after.id] });
      } else if (log.action === 'DELETE_REPORT' && before) {
        await db.execute({
          sql: `INSERT INTO weekly_reports
                (id, business_id, business_name, author_user_id, author_name, author_discord_id, has_stock, activity, sanction, observations, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            before.id, before.business_id, before.business_name, before.author_user_id, before.author_name,
            before.author_discord_id, before.has_stock, before.activity, before.sanction, before.observations || '',
            before.created_at || new Date().toISOString()
          ]
        });
      }
      io.emit('reports:updated');
    } else if (log.entity_type === 'event' && log.action === 'UPDATE_EVENT_STATUS' && before) {
      await db.execute({
        sql: 'UPDATE business_events SET status = ?, admin_notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        args: [before.status, before.admin_notes || '', before.id]
      });
      io.emit('events:updated');
    } else if (log.entity_type === 'settings' && log.action === 'UPDATE_BANNER' && before) {
      await setSetting('banner', before);
      io.emit('banner:updated');
    } else if (log.entity_type === 'user' && log.action === 'UPDATE_USER_ROLE' && before) {
      if (req.user.role !== 'owner' && before.role === 'principal') {
        return res.status(403).json({ error: 'Solo el Propietario puede revertir roles de Encargado Principal.' });
      }
      await db.execute({ sql: "UPDATE users SET role = ? WHERE id = ? AND role != 'owner'", args: [before.role, before.id] });
      io.emit('users:updated');
      io.emit('user:roleChanged', { userId: before.id, role: before.role });
    } else {
      return res.status(400).json({ error: 'No se encontró estado previo para revertir.' });
    }

    await db.execute({ sql: 'UPDATE audit_logs SET reverted = 1, reverted_by = ? WHERE id = ?', args: [req.user.name, auditId] });
    await recordAudit({
      user: req.user,
      action: 'REVERT',
      entity_type: log.entity_type,
      entity_id: log.entity_id,
      summary: `Revirtió el movimiento #${auditId}: "${log.summary}"`
    });

    res.json({ message: `Movimiento #${auditId} revertido correctamente.` });
  } catch (err) {
    res.status(500).json({ error: `No se pudo revertir el cambio: ${err.message}` });
  }
});

// ========================
// ARRANQUE Y TAREAS AUTOMÁTICAS
// ========================

initDB()
  .then(async () => {
    await ensureSchema();
    server.listen(PORT, () => {
      console.log(`🚀 Panel Dual de Negocios corriendo en el puerto ${PORT}`);
      setTimeout(autoSyncAllActiveMembersRoles, 10000);
      setInterval(autoSyncAllActiveMembersRoles, 2 * 60 * 1000);
      setTimeout(checkExpiredBusinessesAndLog, 20000);
      setInterval(checkExpiredBusinessesAndLog, 15 * 60 * 1000);
    });
  })
  .catch((err) => {
    console.error('❌ Error al iniciar la base de datos:', err);
    process.exit(1);
  });