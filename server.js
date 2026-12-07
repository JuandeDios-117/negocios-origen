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

// Configuración Discord OAuth2 y Bot (desde Environment Variables en Render)
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '').trim();
const DISCORD_CLIENT_SECRET = (process.env.DISCORD_CLIENT_SECRET || '').trim();
const DISCORD_REDIRECT_URI = (process.env.DISCORD_REDIRECT_URI || '').trim();
const DISCORD_BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || '').trim();
const DISCORD_GUILD_ID = (process.env.DISCORD_GUILD_ID || '').trim();
const DISCORD_GLOBAL_BOSS_ROLE_ID = (process.env.DISCORD_GLOBAL_BOSS_ROLE_ID || '').trim();
const DISCORD_GLOBAL_SUBBOSS_ROLE_ID = (process.env.DISCORD_GLOBAL_SUBBOSS_ROLE_ID || '').trim();

const EXPIRING_SOON_DAYS = 5;
const BUSINESS_TYPES = [
  'Sin categoría',
  'Ocio / Nocturno',
  'Taller / Mecánico',
  'Comercio / Tienda',
  'Gastronomía / Bar',
  'Servicios / Legal',
  'Otro'
];
const STOCK_OPTIONS = ['Sí', 'No'];
const ACTIVITY_OPTIONS = ['Sí', 'No', 'Nula'];
const SANCTION_OPTIONS = ['Ninguna', 'Aviso', 'Warn', 'Multa', 'Cierre Temporal', 'Retiro de Negocio'];

// Permiso VIEW_CHANNEL en Discord bitmask = 1 << 10 = 1024
const VIEW_CHANNEL_BIT = '1024';

app.use(express.json());

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/logo.png', (req, res) => {
  const logoPath = path.join(__dirname, 'logo.png');
  if (fs.existsSync(logoPath)) return res.sendFile(logoPath);
  return res.status(404).end();
});

// ========================
// GARANTÍA DE ESQUEMA EN TURSO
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
      status TEXT NOT NULL DEFAULT 'Pendiente',
      admin_notes TEXT DEFAULT '',
      reviewed_by TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
  ];

  for (const sql of tables) {
    await db.execute(sql);
  }

  const alterColumns = [
    'ALTER TABLE businesses ADD COLUMN capital REAL NOT NULL DEFAULT 0',
    'ALTER TABLE businesses ADD COLUMN portal_active INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE businesses ADD COLUMN business_type TEXT DEFAULT 'Sin categoría'",
    "ALTER TABLE businesses ADD COLUMN discord_role_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN category_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN sub_bosses_json TEXT NOT NULL DEFAULT '[]'"
  ];

  for (const sql of alterColumns) {
    try {
      await db.execute(sql);
    } catch {
      // La columna ya existe
    }
  }
}

// ========================
// UTILIDADES DE FECHAS Y FORMATO
// ========================

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function addDaysISO(baseDateStr, days) {
  const base = baseDateStr && /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr) ? baseDateStr : todayISO();
  const [y, m, d] = base.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function diffDaysFromToday(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const [y, m, d] = dateStr.split('-').map(Number);
  const targetUtc = Date.UTC(y, m - 1, d);
  return Math.floor((targetUtc - todayUtc) / 86400000);
}

function getMondayStartISO() {
  const now = new Date();
  const day = now.getUTCDay();
  const diffToMonday = day === 0 ? 6 : day - 1;
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMonday));
  return monday.toISOString().slice(0, 10) + ' 00:00:00';
}

function computeBusinessStatus(row) {
  const hasOwner = Boolean((row.owner_name || '').trim() || (row.owner_discord_id || '').trim());
  if (Number(row.manual_available) === 1 || !hasOwner) {
    return { status: 'Disponible', days_left: null };
  }
  const daysLeft = diffDaysFromToday(row.renewal_date);
  if (daysLeft === null) return { status: 'Activo', days_left: null };
  if (daysLeft < 0) return { status: 'Expirado', days_left: daysLeft };
  if (daysLeft <= EXPIRING_SOON_DAYS) return { status: 'Vence pronto', days_left: daysLeft };
  return { status: 'Activo', days_left: daysLeft };
}

function parseIdList(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '[]');
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      list = raw.split(/[\s,]+/);
    }
  }
  const seen = new Set();
  const clean = [];
  for (const item of list) {
    const val = String(typeof item === 'string' ? item : item?.discord_id || item?.id || '').replace(/\D/g, '');
    if (val && !seen.has(val)) {
      seen.add(val);
      clean.push(val);
    }
  }
  return clean;
}

function parseWorkers(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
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
    const role = typeof item === 'object' && item?.role === 'Sub-usuario' ? 'Sub-usuario' : 'Empleado';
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
  const subBosses = parseIdList(row.sub_bosses_json);
  const effectiveBossRole = String(row.discord_role_id || row.boss_role_id || '').replace(/\D/g, '');

  const workers = Array.isArray(teamRows)
    ? teamRows.map((t) => ({
        id: Number(t.id),
        discord_id: String(t.discord_id || '').replace(/\D/g, ''),
        name: t.name || '',
        role: t.role || 'Empleado'
      }))
    : parseWorkers(row.workers_json);

  return {
    id: Number(row.id),
    name: row.name,
    price: Number(row.price || 0),
    capital: Number(row.capital || 0),
    owner_name: row.owner_name || '',
    owner_discord_id: String(row.owner_discord_id || '').replace(/\D/g, ''),
    renewal_date: row.renewal_date || '',
    manual_available: Number(row.manual_available || 0),
    portal_active: row.portal_active === undefined || row.portal_active === null ? 1 : Number(row.portal_active),
    business_type: row.business_type || 'Sin categoría',
    discord_role_id: effectiveBossRole,
    category_id: String(row.category_id || '').replace(/\D/g, ''),
    sub_bosses: subBosses,
    encargado_user_id: row.encargado_user_id ? Number(row.encargado_user_id) : null,
    encargado_name: row.encargado_name || '',
    boss_role_id: effectiveBossRole,
    worker_role_id: String(row.worker_role_id || '').replace(/\D/g, ''),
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
      sql: "SELECT * FROM business_team WHERE business_id = ? ORDER BY CASE role WHEN 'Sub-usuario' THEN 1 ELSE 2 END, name ASC, id ASC",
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
      args: [businessId, w.discord_id, w.name || '', w.role || 'Empleado']
    });
  }
  await db.execute({
    sql: 'UPDATE businesses SET workers_json = ? WHERE id = ?',
    args: [JSON.stringify(clean), businessId]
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
// BOT DE DISCORD (ROLES + CATEGORÍA + CANALES)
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
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok || res.status === 204, status: res.status, data: json };
}

async function discordRoleRequest(method, discordUserId, roleId) {
  if (!isBotConfigured() || !discordUserId || !roleId) {
    return { ok: false, skipped: true };
  }
  const cleanUser = String(discordUserId).replace(/\D/g, '');
  const cleanRole = String(roleId).replace(/\D/g, '');
  if (!cleanUser || !cleanRole) {
    return { ok: false, error: `ID inválido (usuario: ${discordUserId}, rol: ${roleId})` };
  }

  try {
    const r = await discordApi(`/guilds/${DISCORD_GUILD_ID}/members/${cleanUser}/roles/${cleanRole}`, method);
    if (r.ok) return { ok: true };
    return {
      ok: false,
      error: `Discord (${r.status}): ${r.data?.message || 'Sin permisos o usuario fuera del servidor'}`
    };
  } catch (err) {
    return { ok: false, error: `Error de red con Discord: ${err.message}` };
  }
}

async function unlockCategoryWithRole(categoryId, roleId) {
  const catId = String(categoryId || '').replace(/\D/g, '');
  const rId = String(roleId || '').replace(/\D/g, '');
  if (!isBotConfigured() || !catId || !rId) return { ok: false, skipped: true };

  const errors = [];
  let unlockedChannels = 0;

  const allowOverwrite = {
    id: rId,
    type: 0, // Rol
    allow: VIEW_CHANNEL_BIT,
    deny: '0'
  };

  try {
    const catRes = await discordApi(`/channels/${catId}`);
    if (!catRes.ok || !catRes.data) {
      return { ok: false, error: `Categoría ${catId} no encontrada o sin acceso (${catRes.status})` };
    }

    const existingCatOverwrites = Array.isArray(catRes.data.permission_overwrites) ? catRes.data.permission_overwrites : [];
    const mergedCatOverwrites = [
      ...existingCatOverwrites.filter((ow) => String(ow.id) !== rId),
      allowOverwrite
    ];

    const patchCat = await discordApi(`/channels/${catId}`, 'PATCH', {
      permission_overwrites: mergedCatOverwrites
    });
    if (!patchCat.ok) {
      errors.push(`No se pudo desbloquear categoría ${catId}: ${patchCat.data?.message || patchCat.status}`);
    } else {
      unlockedChannels++;
    }

    const guildChannels = await discordApi(`/guilds/${DISCORD_GUILD_ID}/channels`);
    if (guildChannels.ok && Array.isArray(guildChannels.data)) {
      const children = guildChannels.data.filter((ch) => String(ch.parent_id || '') === catId);
      for (const ch of children) {
        const prevOw = Array.isArray(ch.permission_overwrites) ? ch.permission_overwrites : [];
        const nextOw = [...prevOw.filter((ow) => String(ow.id) !== rId), allowOverwrite];
        const patchCh = await discordApi(`/channels/${ch.id}`, 'PATCH', { permission_overwrites: nextOw });
        if (patchCh.ok) unlockedChannels++;
      }
    }
  } catch (err) {
    errors.push(`Error desbloqueando categoría: ${err.message}`);
  }

  return { ok: errors.length === 0, unlockedChannels, errors };
}

async function resetCategoryChannelsOnLiberate(biz) {
  const catId = String(biz.category_id || '').replace(/\D/g, '');
  if (!isBotConfigured() || !catId) return { ok: false, skipped: true };

  try {
    const guildChannels = await discordApi(`/guilds/${DISCORD_GUILD_ID}/channels`);
    if (!guildChannels.ok || !Array.isArray(guildChannels.data)) {
      return { ok: false, error: 'No se pudieron consultar los canales de la categoría.' };
    }

    const children = guildChannels.data.filter((ch) => String(ch.parent_id || '') === catId);
    const templates = children
      .filter((ch) => ch.type === 0 || ch.type === 2)
      .map((ch) => ({
        name: ch.name,
        type: ch.type,
        topic: ch.topic || '',
        position: ch.position ?? 0
      }));

    for (const ch of children) {
      await discordApi(`/channels/${ch.id}`, 'DELETE');
    }

    const toCreate = templates.length > 0 ? templates : [{ name: 'general', type: 0, topic: '', position: 0 }];
    let recreated = 0;
    let avisosChannelId = null;

    for (const tpl of toCreate) {
      const created = await discordApi(`/guilds/${DISCORD_GUILD_ID}/channels`, 'POST', {
        name: tpl.name,
        type: tpl.type,
        parent_id: catId,
        topic: tpl.topic || undefined,
        position: tpl.position
      });
      if (created.ok && created.data) {
        recreated++;
        if (String(created.data.name || '').toLowerCase() === 'avisos-renovacion') {
          avisosChannelId = created.data.id;
        }
      }
    }

    if (avisosChannelId) {
      await discordApi(`/channels/${avisosChannelId}/messages`, 'POST', {
        content: `🔓 **Negocio liberado:** **${biz.name}** ha quedado disponible. Canales reiniciados automáticamente.`
      });
    }

    return { ok: true, recreated };
  } catch (err) {
    return { ok: false, error: `Error reiniciando canales: ${err.message}` };
  }
}

async function syncBusinessRolesWithDiscord(oldBiz, newBiz, options = {}) {
  if (!isBotConfigured()) {
    return { configured: false, applied: 0, removed: 0, unlocked: 0, errors: [] };
  }

  try {
    const desiredPairs = new Set();
    const previousPairs = new Set();

    const collectPairs = (biz, targetSet) => {
      if (!biz) return;
      const bossId = String(biz.owner_discord_id || '').replace(/\D/g, '');
      const bizRoleId = String(biz.discord_role_id || biz.boss_role_id || '').replace(/\D/g, '');
      const subBosses = parseIdList(biz.sub_bosses || biz.sub_bosses_json);
      const isAvail = Number(biz.manual_available) === 1 || !bossId;

      if (!isAvail) {
        if (bossId) {
          if (bizRoleId) targetSet.add(`${bossId}:${bizRoleId}`);
          if (DISCORD_GLOBAL_BOSS_ROLE_ID) targetSet.add(`${bossId}:${DISCORD_GLOBAL_BOSS_ROLE_ID}`);
        }
        for (const sbId of subBosses) {
          if (bizRoleId) targetSet.add(`${sbId}:${bizRoleId}`);
          if (DISCORD_GLOBAL_SUBBOSS_ROLE_ID) targetSet.add(`${sbId}:${DISCORD_GLOBAL_SUBBOSS_ROLE_ID}`);
        }
        if (biz.worker_role_id) {
          const workers = Array.isArray(biz.workers) ? biz.workers : parseWorkers(biz.workers_json);
          for (const w of workers) {
            if (w.discord_id) targetSet.add(`${w.discord_id}:${biz.worker_role_id}`);
          }
        }
      }
    };

    collectPairs(oldBiz, previousPairs);
    collectPairs(newBiz, desiredPairs);

    let applied = 0;
    let removed = 0;
    let unlocked = 0;
    const errors = [];

    for (const pair of previousPairs) {
      if (!desiredPairs.has(pair)) {
        const [uId, rId] = pair.split(':');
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

    if (newBiz && Number(newBiz.manual_available) !== 1 && (newBiz.owner_discord_id || newBiz.sub_bosses?.length)) {
      const bizRoleId = String(newBiz.discord_role_id || newBiz.boss_role_id || '').replace(/\D/g, '');
      const catId = String(newBiz.category_id || '').replace(/\D/g, '');
      if (catId && bizRoleId) {
        const uRes = await unlockCategoryWithRole(catId, bizRoleId);
        unlocked = uRes.unlockedChannels || 0;
        if (uRes.errors?.length) errors.push(...uRes.errors);
      }
    }

    if (options.onLiberate && oldBiz && oldBiz.category_id) {
      const resetRes = await resetCategoryChannelsOnLiberate(oldBiz);
      if (!resetRes.ok && resetRes.error) errors.push(resetRes.error);
    }

    return { configured: true, applied, removed, unlocked, errors };
  } catch (err) {
    console.error('Error en syncBusinessRolesWithDiscord:', err);
    return { configured: true, applied: 0, removed: 0, unlocked: 0, errors: [err.message] };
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
// MIDDLEWARES DE SEGURIDAD Y ACCESO A PANELES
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
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Usuario no encontrado' });
    }
    req.user = formatUser(result.rows[0]);
    next();
  } catch {
    return res.status(401).json({ error: 'Sesión inválida o expirada' });
  }
}

function requireAdminApproved(req, res, next) {
  if (!['owner', 'principal', 'encargado', 'visual'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Tu cuenta no tiene acceso al Panel de Administración' });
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
  const subBosses = parseIdList(biz.sub_bosses || biz.sub_bosses_json);
  const isAdminMaster = ['owner', 'principal'].includes(user.role);

  const isOccupied = Number(biz.manual_available) !== 1 && Boolean(ownerDiscord);
  const portalEnabled = biz.portal_active === undefined ? true : Number(biz.portal_active) === 1;

  if (isOccupied && portalEnabled && myDiscord && ownerDiscord === myDiscord) {
    return { allowed: true, biz, canManage: true, panelRole: 'Jefe' };
  }

  if (isOccupied && portalEnabled && myDiscord && subBosses.includes(myDiscord)) {
    return { allowed: true, biz, canManage: true, panelRole: 'Sub-jefe' };
  }

  const teamMember = biz.workers.find((w) => String(w.discord_id).replace(/\D/g, '') === myDiscord) || null;
  if (teamMember && biz.status !== 'Disponible' && portalEnabled) {
    const isSub = teamMember.role === 'Sub-usuario';
    return { allowed: true, biz, canManage: isSub || isAdminMaster, panelRole: teamMember.role };
  }

  if (isAdminMaster) {
    return { allowed: true, biz, canManage: true, panelRole: 'Administración' };
  }

  return { allowed: false, biz };
}

async function getUserDestinations(user) {
  const canAccessAdmin = ['owner', 'principal', 'encargado', 'visual'].includes(user.role);
  const myDiscord = String(user.discord_id || '').replace(/\D/g, '');

  const allBizRes = await db.execute(`
    SELECT id, name, owner_name, owner_discord_id, renewal_date, manual_available, portal_active, sub_bosses_json, price
    FROM businesses
    ORDER BY name ASC
  `);

  let teamRows = [];
  try {
    const teamRes = await db.execute({
      sql: 'SELECT business_id, role AS team_role FROM business_team WHERE discord_id = ?',
      args: [myDiscord]
    });
    teamRows = teamRes.rows || [];
  } catch {
    teamRows = [];
  }
  const teamMap = new Map(teamRows.map((r) => [Number(r.business_id), r.team_role || 'Empleado']));

  const bizMap = new Map();
  for (const row of allBizRes.rows) {
    const id = Number(row.id);
    const st = computeBusinessStatus(row);
    const isOccupied = st.status !== 'Disponible';
    const portalEnabled = row.portal_active === undefined || row.portal_active === null ? true : Number(row.portal_active) === 1;
    const ownerDiscord = String(row.owner_discord_id || '').replace(/\D/g, '');
    const subBosses = parseIdList(row.sub_bosses_json);

    if (isOccupied && portalEnabled && myDiscord) {
      if (ownerDiscord === myDiscord) {
        bizMap.set(id, { id, name: row.name, role: 'Jefe', status: st.status });
        continue;
      }
      if (subBosses.includes(myDiscord)) {
        bizMap.set(id, { id, name: row.name, role: 'Sub-jefe', status: st.status });
        continue;
      }
      if (teamMap.has(id)) {
        bizMap.set(id, { id, name: row.name, role: teamMap.get(id), status: st.status });
      }
    }
  }

  return {
    canAccessAdmin,
    adminRole: user.role,
    businesses: Array.from(bizMap.values())
  };
}

// ========================
// CONFIG & LOGIN EXCLUSIVO CON DISCORD OAUTH2
// ========================

app.get('/api/config', (req, res) => {
  res.json({
    oauthEnabled: Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET),
    botConfigured: isBotConfigured(),
    globalBossRoleConfigured: Boolean(DISCORD_GLOBAL_BOSS_ROLE_ID),
    globalSubBossRoleConfigured: Boolean(DISCORD_GLOBAL_SUBBOSS_ROLE_ID),
    expiringSoonDays: EXPIRING_SOON_DAYS,
    businessTypes: BUSINESS_TYPES,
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
    if (!code) {
      return res.redirect('/?auth_error=' + encodeURIComponent('Inicio de sesión cancelado en Discord.'));
    }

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
      console.error('Error OAuth2 token:', tokenData);
      return res.redirect('/?auth_error=' + encodeURIComponent('Error al validar sesión con Discord. Revisa DISCORD_REDIRECT_URI y Client Secret.'));
    }

    const meRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const dUser = await meRes.json();
    if (!meRes.ok || !dUser.id) {
      return res.redirect('/?auth_error=' + encodeURIComponent('No se pudo leer tu perfil de Discord.'));
    }

    const discordId = String(dUser.id);
    const displayName = dUser.global_name || dUser.username || `Usuario ${discordId.slice(-4)}`;
    const avatarUrl = dUser.avatar
      ? `https://cdn.discordapp.com/avatars/${discordId}/${dUser.avatar}.png?size=128`
      : '';

    const ownerEnv = (process.env.OWNER_DISCORD_ID || '').trim();
    const existing = await db.execute({
      sql: 'SELECT * FROM users WHERE discord_id = ?',
      args: [discordId]
    });

    let userId;
    if (existing.rows.length > 0) {
      userId = Number(existing.rows[0].id);
      const isEnvOwner = ownerEnv !== '' && ownerEnv === discordId;
      await db.execute({
        sql: isEnvOwner
          ? "UPDATE users SET name = ?, avatar_url = ?, role = 'owner' WHERE id = ?"
          : 'UPDATE users SET name = ?, avatar_url = ? WHERE id = ?',
        args: [displayName, avatarUrl, userId]
      });
    } else {
      const countRes = await db.execute('SELECT COUNT(*) as total FROM users');
      const totalUsers = Number(countRes.rows[0].total);
      const isOwner = totalUsers === 0 || (ownerEnv !== '' && ownerEnv === discordId);
      const role = isOwner ? 'owner' : 'pendiente';

      const ins = await db.execute({
        sql: 'INSERT INTO users (name, discord_id, avatar_url, role) VALUES (?, ?, ?, ?)',
        args: [displayName, discordId, avatarUrl, role]
      });
      userId = Number(ins.lastInsertRowid);
      io.emit('users:updated');
    }

    const jwtToken = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '7d' });
    res.redirect(`/#token=${jwtToken}`);
  } catch (err) {
    console.error('Error en callback de Discord:', err);
    res.redirect('/?auth_error=' + encodeURIComponent('Error interno conectando con Discord.'));
  }
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const dest = await getUserDestinations(req.user);
    res.json({ user: req.user, destinations: dest });
  } catch (err) {
    console.error('Error en /api/auth/me:', err);
    res.status(500).json({ error: 'No se pudo cargar tu perfil.' });
  }
});

// ========================
// CATÁLOGO DE IDS DE ROLES DISCORD
// ========================

app.get('/api/discord-roles', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    const result = await db.execute('SELECT * FROM discord_roles ORDER BY category ASC, label ASC');
    res.json(
      result.rows.map((r) => ({
        id: Number(r.id),
        label: r.label,
        role_id: r.role_id,
        category: r.category,
        created_at: r.created_at
      }))
    );
  } catch {
    res.status(500).json({ error: 'Error al cargar catálogo de roles.' });
  }
});

app.post('/api/discord-roles', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const label = (req.body.label || '').trim();
    const role_id = (req.body.role_id || '').replace(/\D/g, '');
    const category = ['jefe', 'trabajador', 'general'].includes(req.body.category) ? req.body.category : 'jefe';

    if (!label || !role_id) {
      return res.status(400).json({ error: 'Ingresa el nombre del rol y su ID numérico de Discord.' });
    }

    const exists = await db.execute({ sql: 'SELECT id FROM discord_roles WHERE role_id = ?', args: [role_id] });
    if (exists.rows.length > 0) {
      return res.status(409).json({ error: 'Esa ID de rol ya está guardada en el catálogo.' });
    }

    const ins = await db.execute({
      sql: 'INSERT INTO discord_roles (label, role_id, category) VALUES (?, ?, ?)',
      args: [label, role_id, category]
    });
    const newId = Number(ins.lastInsertRowid);

    await recordAudit({
      user: req.user,
      action: 'CREATE_ROLE_CATALOG',
      entity_type: 'role_catalog',
      entity_id: newId,
      summary: `Guardó el rol de Discord "${label}" (${role_id}) como ${category}.`,
      after: { id: newId, label, role_id, category }
    });

    io.emit('roles:updated');
    res.status(201).json({ id: newId, message: 'Rol guardado en el catálogo.' });
  } catch {
    res.status(500).json({ error: 'No se pudo guardar el rol.' });
  }
});

app.delete('/api/discord-roles/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldRes = await db.execute({ sql: 'SELECT * FROM discord_roles WHERE id = ?', args: [id] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Rol no encontrado.' });
    const oldRow = oldRes.rows[0];

    await db.execute({ sql: 'DELETE FROM discord_roles WHERE id = ?', args: [id] });

    await recordAudit({
      user: req.user,
      action: 'DELETE_ROLE_CATALOG',
      entity_type: 'role_catalog',
      entity_id: id,
      summary: `Eliminó el rol del catálogo "${oldRow.label}" (${oldRow.role_id}).`,
      before: { id, label: oldRow.label, role_id: oldRow.role_id, category: oldRow.category }
    });

    io.emit('roles:updated');
    res.json({ message: 'Rol eliminado del catálogo.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar el rol.' });
  }
});

// ========================
// ADMIN: NEGOCIOS (CREAR, EDITAR, ELIMINAR, RENOVAR, LIBERAR)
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
    } catch {
      teamRows = [];
    }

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
    console.error('Error cargando negocios:', err);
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
    res.json(
      result.rows.map((u) => ({
        id: Number(u.id),
        name: u.name,
        discord_id: u.discord_id,
        role: u.role
      }))
    );
  } catch {
    res.status(500).json({ error: 'Error al cargar encargados.' });
  }
});

app.post('/api/businesses', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    const price = Math.max(0, Number(req.body.price || 0));
    const capital = Math.max(0, Number(req.body.capital || 0));
    const owner_name = (req.body.owner_name || '').trim();
    const owner_discord_id = String(req.body.owner_discord_id || '').replace(/\D/g, '');
    const hasOwnerData = Boolean(owner_name || owner_discord_id);
    const manual_available = hasOwnerData ? 0 : 1;

    const portalRequested = Boolean(req.body.portal_active);
    if (portalRequested && !owner_discord_id) {
      return res.status(400).json({ error: 'Para activar el portal del propietario, el campo Discord (OOC) debe ser un ID numérico.' });
    }
    const portal_active = !manual_available && portalRequested && owner_discord_id ? 1 : 0;

    const renewal_date = manual_available ? '' : (req.body.renewal_date || '').trim() || addDaysISO(todayISO(), 30);
    const business_type = BUSINESS_TYPES.includes(req.body.business_type) ? req.body.business_type : 'Sin categoría';
    const discord_role_id = String(req.body.discord_role_id || req.body.boss_role_id || '').replace(/\D/g, '');
    const category_id = String(req.body.category_id || '').replace(/\D/g, '');
    const sub_bosses = parseIdList(req.body.sub_bosses);
    const encargado_user_id = req.body.encargado_user_id ? Number(req.body.encargado_user_id) : null;
    const worker_role_id = String(req.body.worker_role_id || '').replace(/\D/g, '');
    const workers = parseWorkers(req.body.workers);
    const notes = (req.body.notes || '').trim();

    if (!name) return res.status(400).json({ error: 'El nombre del negocio es obligatorio.' });

    if (discord_role_id) {
      const dupRole = await db.execute({
        sql: 'SELECT id, name FROM businesses WHERE discord_role_id = ?',
        args: [discord_role_id]
      });
      if (dupRole.rows.length > 0) {
        return res.status(409).json({ error: `Ese Discord Rol ID ya está asignado a "${dupRole.rows[0].name}".` });
      }
    }

    const ins = await db.execute({
      sql: `INSERT INTO businesses
            (name, price, capital, owner_name, owner_discord_id, renewal_date, manual_available, portal_active,
             business_type, discord_role_id, category_id, sub_bosses_json, encargado_user_id, boss_role_id, worker_role_id, workers_json, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        name,
        price,
        capital,
        manual_available ? '' : owner_name,
        manual_available ? '' : owner_discord_id,
        renewal_date,
        manual_available,
        portal_active,
        business_type,
        discord_role_id,
        category_id,
        JSON.stringify(manual_available ? [] : sub_bosses),
        encargado_user_id,
        discord_role_id,
        worker_role_id,
        JSON.stringify(manual_available ? [] : workers),
        notes
      ]
    });

    const newId = Number(ins.lastInsertRowid);
    if (!manual_available && workers.length > 0) {
      await syncTeamTable(newId, workers);
    }

    const createdBiz = await fetchBusinessById(newId);
    const discordSync = await syncBusinessRolesWithDiscord(null, createdBiz);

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
    console.error('Error creando negocio:', err);
    res.status(500).json({ error: `Error al registrar el negocio: ${err.message}` });
  }
});

app.put('/api/businesses/:id', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    const name = (req.body.name || '').trim();
    const price = req.body.price !== undefined ? Math.max(0, Number(req.body.price || 0)) : oldBiz.price;
    const capital = req.body.capital !== undefined ? Math.max(0, Number(req.body.capital || 0)) : oldBiz.capital;
    const owner_name = req.body.owner_name !== undefined ? String(req.body.owner_name || '').trim() : oldBiz.owner_name;
    const owner_discord_id =
      req.body.owner_discord_id !== undefined
        ? String(req.body.owner_discord_id || '').replace(/\D/g, '')
        : oldBiz.owner_discord_id;

    const hasOwnerData = Boolean(owner_name || owner_discord_id);
    const manual_available = hasOwnerData ? 0 : 1;

    const portalRequested =
      req.body.portal_active !== undefined ? Boolean(req.body.portal_active) : Number(oldBiz.portal_active) === 1;

    if (!manual_available && portalRequested && !owner_discord_id) {
      return res.status(400).json({ error: 'Para activar el portal del propietario, el campo Discord (OOC) debe ser un ID numérico.' });
    }
    const portal_active = !manual_available && portalRequested && owner_discord_id ? 1 : 0;

    const renewal_date =
      manual_available ? '' : (req.body.renewal_date || '').trim() || oldBiz.renewal_date || addDaysISO(todayISO(), 30);

    const business_type =
      req.body.business_type !== undefined && BUSINESS_TYPES.includes(req.body.business_type)
        ? req.body.business_type
        : oldBiz.business_type;

    const discord_role_id =
      req.body.discord_role_id !== undefined || req.body.boss_role_id !== undefined
        ? String(req.body.discord_role_id ?? req.body.boss_role_id ?? '').replace(/\D/g, '')
        : oldBiz.discord_role_id;

    const category_id =
      req.body.category_id !== undefined ? String(req.body.category_id || '').replace(/\D/g, '') : oldBiz.category_id;

    const sub_bosses =
      req.body.sub_bosses !== undefined ? parseIdList(req.body.sub_bosses) : oldBiz.sub_bosses;

    const encargado_user_id =
      req.body.encargado_user_id !== undefined
        ? req.body.encargado_user_id
          ? Number(req.body.encargado_user_id)
          : null
        : oldBiz.encargado_user_id;

    const worker_role_id =
      req.body.worker_role_id !== undefined
        ? String(req.body.worker_role_id || '').replace(/\D/g, '')
        : oldBiz.worker_role_id;

    const notes = req.body.notes !== undefined ? String(req.body.notes || '').trim() : oldBiz.notes;

    if (!name) return res.status(400).json({ error: 'El nombre del negocio es obligatorio.' });

    if (discord_role_id) {
      const dupRole = await db.execute({
        sql: 'SELECT id, name FROM businesses WHERE discord_role_id = ? AND id != ?',
        args: [discord_role_id, id]
      });
      if (dupRole.rows.length > 0) {
        return res.status(409).json({ error: `Ese Discord Rol ID ya está asignado a "${dupRole.rows[0].name}".` });
      }
    }

    await db.execute({
      sql: `UPDATE businesses SET
            name = ?, price = ?, capital = ?, owner_name = ?, owner_discord_id = ?, renewal_date = ?,
            manual_available = ?, portal_active = ?, business_type = ?, discord_role_id = ?, category_id = ?,
            sub_bosses_json = ?, encargado_user_id = ?, boss_role_id = ?, worker_role_id = ?,
            notes = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [
        name,
        price,
        capital,
        manual_available ? '' : owner_name,
        manual_available ? '' : owner_discord_id,
        renewal_date,
        manual_available,
        portal_active,
        business_type,
        discord_role_id,
        category_id,
        JSON.stringify(manual_available ? [] : sub_bosses),
        encargado_user_id,
        discord_role_id,
        worker_role_id,
        notes,
        id
      ]
    });

    if (manual_available) {
      await syncTeamTable(id, []);
    }

    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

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
    console.error('Error actualizando negocio:', err);
    res.status(500).json({ error: `No se pudo actualizar el negocio: ${err.message}` });
  }
});

app.post('/api/businesses/:id/renew', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const days = Number(req.body.days || 30);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });
    if (oldBiz.status === 'Disponible') {
      return res.status(400).json({ error: 'Un negocio disponible no se puede renovar hasta asignarle dueño.' });
    }

    const baseDate = oldBiz.days_left !== null && oldBiz.days_left >= 0 ? oldBiz.renewal_date : todayISO();
    const newRenewal = addDaysISO(baseDate, days);

    await db.execute({
      sql: 'UPDATE businesses SET renewal_date = ?, manual_available = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [newRenewal, id]
    });

    const newBiz = await fetchBusinessById(id);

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
            owner_name = '', owner_discord_id = '', renewal_date = '',
            manual_available = 1, portal_active = 0, sub_bosses_json = '[]', workers_json = '[]',
            updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [id]
    });
    await syncTeamTable(id, []);

    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz, { onLiberate: true });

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
    console.error('Error liberando negocio:', err);
    res.status(500).json({ error: `Error al liberar el negocio: ${err.message}` });
  }
});

app.put('/api/businesses/:id/roles-staff', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const oldBiz = await fetchBusinessById(id);
    if (!oldBiz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    const owner_name = req.body.owner_name !== undefined ? String(req.body.owner_name || '').trim() : oldBiz.owner_name;
    const owner_discord_id =
      req.body.owner_discord_id !== undefined
        ? String(req.body.owner_discord_id || '').replace(/\D/g, '')
        : oldBiz.owner_discord_id;
    const boss_role_id =
      req.body.boss_role_id !== undefined || req.body.discord_role_id !== undefined
        ? String(req.body.boss_role_id ?? req.body.discord_role_id ?? '').replace(/\D/g, '')
        : oldBiz.boss_role_id;
    const category_id =
      req.body.category_id !== undefined ? String(req.body.category_id || '').replace(/\D/g, '') : oldBiz.category_id;
    const worker_role_id =
      req.body.worker_role_id !== undefined ? String(req.body.worker_role_id || '').replace(/\D/g, '') : oldBiz.worker_role_id;
    const sub_bosses = req.body.sub_bosses !== undefined ? parseIdList(req.body.sub_bosses) : oldBiz.sub_bosses;
    const workers = req.body.workers !== undefined ? parseWorkers(req.body.workers) : oldBiz.workers;

    const manual_available = !owner_name && !owner_discord_id ? 1 : 0;
    const renewal_date = manual_available ? '' : oldBiz.renewal_date || addDaysISO(todayISO(), 30);
    const portal_active = manual_available ? 0 : owner_discord_id ? 1 : 0;

    await db.execute({
      sql: `UPDATE businesses SET
            owner_name = ?, owner_discord_id = ?, renewal_date = ?, manual_available = ?, portal_active = ?,
            discord_role_id = ?, boss_role_id = ?, category_id = ?, worker_role_id = ?, sub_bosses_json = ?,
            updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`,
      args: [
        owner_name,
        owner_discord_id,
        renewal_date,
        manual_available,
        portal_active,
        boss_role_id,
        boss_role_id,
        category_id,
        worker_role_id,
        JSON.stringify(manual_available ? [] : sub_bosses),
        id
      ]
    });

    await syncTeamTable(id, manual_available ? [] : workers);

    const newBiz = await fetchBusinessById(id);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await recordAudit({
      user: req.user,
      action: 'UPDATE_BUSINESS_ROLES',
      entity_type: 'business',
      entity_id: id,
      summary: `Actualizó jefe/equipo/sub-jefes y roles Discord en "${newBiz.name}".`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('businesses:updated');
    io.emit('panel:updated', { businessId: id });
    res.json({ business: newBiz, discordSync, message: 'Personal y roles actualizados.' });
  } catch (err) {
    console.error('Error actualizando personal:', err);
    res.status(500).json({ error: `No se pudo actualizar el personal: ${err.message}` });
  }
});

app.post('/api/businesses/:id/sync-discord', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const biz = await fetchBusinessById(id);
    if (!biz) return res.status(404).json({ error: 'Negocio no encontrado.' });
    if (!isBotConfigured()) {
      return res.status(400).json({ error: 'Falta configurar DISCORD_BOT_TOKEN y DISCORD_GUILD_ID en Render.' });
    }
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

    const cleanupQueries = [
      'DELETE FROM business_team WHERE business_id = ?',
      'DELETE FROM business_items WHERE business_id = ?',
      'DELETE FROM business_sales WHERE business_id = ?',
      'DELETE FROM business_events WHERE business_id = ?',
      'DELETE FROM weekly_reports WHERE business_id = ?'
    ];
    for (const sql of cleanupQueries) {
      try {
        await db.execute({ sql, args: [id] });
      } catch {
        // Ignorar si alguna tabla auxiliar aún está vacía
      }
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
    console.error('Error eliminando negocio:', err);
    res.status(500).json({ error: `No se pudo eliminar el negocio: ${err.message}` });
  }
});

// ========================
// PANEL PROPIO DE CADA NEGOCIO ("MI NEGOCIO")
// ========================

app.get('/api/panel/:id/overview', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    if (!Number.isInteger(businessId) || businessId <= 0) {
      return res.status(400).json({ error: 'ID de negocio inválido.' });
    }

    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.biz) {
      return res.status(403).json({ error: 'No tienes acceso al panel de este negocio.' });
    }

    let orders_count = 0;
    let total_sales = 0;
    let total_profit = 0;

    try {
      const totalsRes = await db.execute({
        sql: `SELECT COUNT(*) AS orders_count,
                     COALESCE(SUM(total_sale), 0) AS total_sales,
                     COALESCE(SUM(total_profit), 0) AS total_profit
              FROM business_sales
              WHERE business_id = ?`,
        args: [businessId]
      });
      const t = totalsRes.rows?.[0] || {};
      orders_count = Number(t.orders_count || 0);
      total_sales = Number(t.total_sales || 0);
      total_profit = Number(t.total_profit || 0);
    } catch (sqlErr) {
      console.error('Aviso business_sales totals:', sqlErr.message);
    }

    let weeklyLeaderboard = [];
    try {
      const mondayStart = getMondayStartISO();
      const weekRes = await db.execute({
        sql: `SELECT seller_name, seller_discord_id,
                     COUNT(*) AS orders_count,
                     COALESCE(SUM(total_sale), 0) AS total_sales,
                     COALESCE(SUM(total_profit), 0) AS total_profit
              FROM business_sales
              WHERE business_id = ? AND created_at >= ?
              GROUP BY seller_discord_id, seller_name
              ORDER BY total_sales DESC, orders_count DESC
              LIMIT 5`,
        args: [businessId, mondayStart]
      });
      weeklyLeaderboard = (weekRes.rows || []).map((r) => ({
        seller_name: r.seller_name || 'Empleado',
        seller_discord_id: r.seller_discord_id || '',
        orders_count: Number(r.orders_count || 0),
        total_sales: Number(r.total_sales || 0),
        total_profit: Number(r.total_profit || 0)
      }));
    } catch (weekErr) {
      console.error('Aviso weeklyLeaderboard:', weekErr.message);
    }

    res.json({
      business: access.biz,
      access: {
        canManage: Boolean(access.canManage),
        panelRole: access.panelRole || 'Empleado'
      },
      stats: {
        orders_count,
        total_sales,
        total_profit
      },
      weeklyLeaderboard
    });
  } catch (err) {
    console.error('Error en /api/panel/:id/overview:', err);
    res.status(500).json({ error: `No se pudo cargar el resumen del negocio: ${err.message}` });
  }
});

app.post('/api/panel/:id/capital', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para ajustar el capital.' });
    }

    const type = req.body.type === 'remove' ? 'remove' : 'add';
    const amount = Math.abs(Number(req.body.amount || 0));
    if (!amount || isNaN(amount)) {
      return res.status(400).json({ error: 'Ingresa un importe válido mayor a 0.' });
    }

    const currentCapital = Number(access.biz.capital || 0);
    const newCapital = type === 'add' ? currentCapital + amount : currentCapital - amount;
    if (newCapital < 0) {
      return res.status(400).json({ error: 'No puedes dejar el capital en negativo.' });
    }

    await db.execute({
      sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [newCapital, businessId]
    });

    await recordAudit({
      user: req.user,
      action: 'ADJUST_CAPITAL',
      entity_type: 'business',
      entity_id: businessId,
      summary: `${type === 'add' ? 'Añadió' : 'Retiró'} $${amount.toLocaleString()} en capital de "${access.biz.name}".`,
      before: access.biz,
      after: { ...access.biz, capital: newCapital }
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.json({ capital: newCapital, message: `Capital actualizado: $${newCapital.toLocaleString()}` });
  } catch {
    res.status(500).json({ error: 'No se pudo ajustar el capital.' });
  }
});

// AJUSTES: Items calculadora
app.get('/api/panel/:id/items', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({
      sql: 'SELECT * FROM business_items WHERE business_id = ? ORDER BY category ASC, name ASC',
      args: [businessId]
    });

    res.json(
      result.rows.map((r) => ({
        id: Number(r.id),
        business_id: Number(r.business_id),
        name: r.name,
        category: r.category || 'General',
        cost_price: Number(r.cost_price || 0),
        sell_price: Number(r.sell_price || 0),
        profit: Number(r.sell_price || 0) - Number(r.cost_price || 0)
      }))
    );
  } catch {
    res.status(500).json({ error: 'No se pudieron cargar los productos.' });
  }
});

app.post('/api/panel/:id/items', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para configurar la calculadora.' });
    }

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
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para editar la calculadora.' });
    }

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
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar ítems.' });
    }

    await db.execute({
      sql: 'DELETE FROM business_items WHERE id = ? AND business_id = ?',
      args: [itemId, businessId]
    });

    io.emit('panel:updated', { businessId });
    res.json({ message: 'Ítem eliminado.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar el ítem.' });
  }
});

// CALCULADORA & VENTAS
app.get('/api/panel/:id/sales', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({
      sql: 'SELECT * FROM business_sales WHERE business_id = ? ORDER BY created_at DESC, id DESC LIMIT 200',
      args: [businessId]
    });

    res.json(
      result.rows.map((r) => ({
        id: Number(r.id),
        business_id: Number(r.business_id),
        seller_name: r.seller_name,
        seller_discord_id: r.seller_discord_id,
        items: JSON.parse(r.items_json || '[]'),
        total_sale: Number(r.total_sale || 0),
        total_cost: Number(r.total_cost || 0),
        total_profit: Number(r.total_profit || 0),
        client_name: r.client_name || '',
        notes: r.notes || '',
        created_at: r.created_at
      }))
    );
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

    if (rawItems.length === 0) {
      return res.status(400).json({ error: 'Selecciona al menos un producto para registrar la venta.' });
    }

    const dbItemsRes = await db.execute({
      sql: 'SELECT * FROM business_items WHERE business_id = ?',
      args: [businessId]
    });
    const itemMap = new Map(dbItemsRes.rows.map((r) => [Number(r.id), r]));

    const finalItems = [];
    let total_sale = 0;
    let total_cost = 0;

    for (const entry of rawItems) {
      const qty = Math.max(1, Math.floor(Number(entry.qty || 1)));
      const dbItem = itemMap.get(Number(entry.item_id));
      if (!dbItem) continue;
      const cost = Number(dbItem.cost_price || 0);
      const sell = Number(dbItem.sell_price || 0);
      total_cost += cost * qty;
      total_sale += sell * qty;
      finalItems.push({
        item_id: Number(dbItem.id),
        name: dbItem.name,
        qty,
        cost_price: cost,
        sell_price: sell,
        subtotal: sell * qty
      });
    }

    if (finalItems.length === 0) {
      return res.status(400).json({ error: 'Los productos seleccionados ya no existen en la calculadora.' });
    }

    const total_profit = total_sale - total_cost;

    const ins = await db.execute({
      sql: `INSERT INTO business_sales
            (business_id, seller_user_id, seller_name, seller_discord_id, items_json, total_sale, total_cost, total_profit, client_name, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        businessId,
        req.user.id,
        req.user.name,
        req.user.discord_id,
        JSON.stringify(finalItems),
        total_sale,
        total_cost,
        total_profit,
        client_name,
        notes
      ]
    });

    const nextCapital = Math.max(0, Number(access.biz.capital || 0) + total_profit);
    await db.execute({
      sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [nextCapital, businessId]
    });

    io.emit('panel:updated', { businessId });
    res.status(201).json({
      id: Number(ins.lastInsertRowid),
      total_sale,
      total_profit,
      capital: nextCapital,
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
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para eliminar ventas.' });
    }

    const saleRes = await db.execute({
      sql: 'SELECT * FROM business_sales WHERE id = ? AND business_id = ?',
      args: [saleId, businessId]
    });
    if (saleRes.rows.length === 0) return res.status(404).json({ error: 'Venta no encontrada.' });

    const profit = Number(saleRes.rows[0].total_profit || 0);
    await db.execute({ sql: 'DELETE FROM business_sales WHERE id = ? AND business_id = ?', args: [saleId, businessId] });

    const nextCapital = Math.max(0, Number(access.biz.capital || 0) - profit);
    await db.execute({
      sql: 'UPDATE businesses SET capital = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [nextCapital, businessId]
    });

    io.emit('panel:updated', { businessId });
    res.json({ message: 'Venta eliminada del historial.' });
  } catch {
    res.status(500).json({ error: 'No se pudo eliminar la venta.' });
  }
});

// SOLICITAR EVENTO
app.get('/api/panel/:id/events', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const result = await db.execute({
      sql: 'SELECT * FROM business_events WHERE business_id = ? ORDER BY created_at DESC, id DESC',
      args: [businessId]
    });

    res.json(
      result.rows.map((e) => ({
        id: Number(e.id),
        business_id: Number(e.business_id),
        business_name: e.business_name,
        requester_name: e.requester_name,
        requester_discord_id: e.requester_discord_id,
        title: e.title,
        event_date: e.event_date || '',
        event_time: e.event_time || '',
        location: e.location || '',
        description: e.description || '',
        status: e.status,
        admin_notes: e.admin_notes || '',
        reviewed_by: e.reviewed_by || '',
        created_at: e.created_at
      }))
    );
  } catch {
    res.status(500).json({ error: 'Error al cargar eventos del negocio.' });
  }
});

app.post('/api/panel/:id/events', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    const title = (req.body.title || '').trim();
    const event_date = (req.body.event_date || '').trim();
    const event_time = (req.body.event_time || '').trim();
    const location = (req.body.location || '').trim();
    const description = (req.body.description || '').trim();

    if (!title || !event_date) {
      return res.status(400).json({ error: 'Indica al menos el título y la fecha propuesta del evento.' });
    }

    const ins = await db.execute({
      sql: `INSERT INTO business_events
            (business_id, business_name, requester_user_id, requester_name, requester_discord_id, title, event_date, event_time, location, description, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pendiente')`,
      args: [
        businessId,
        access.biz.name,
        req.user.id,
        req.user.name,
        req.user.discord_id,
        title,
        event_date,
        event_time,
        location,
        description
      ]
    });

    const newId = Number(ins.lastInsertRowid);
    await recordAudit({
      user: req.user,
      action: 'CREATE_EVENT_REQUEST',
      entity_type: 'event',
      entity_id: newId,
      summary: `Solicitó evento "${title}" para "${access.biz.name}" (${event_date} ${event_time}).`,
      after: { id: newId, business_id: businessId, title, event_date }
    });

    io.emit('events:updated');
    io.emit('panel:updated', { businessId });
    res.status(201).json({ id: newId, message: 'Solicitud enviada al equipo de Eventos.' });
  } catch {
    res.status(500).json({ error: 'No se pudo enviar la solicitud de evento.' });
  }
});

// EQUIPO DEL NEGOCIO
app.get('/api/panel/:id/team', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed) return res.status(403).json({ error: 'Sin acceso a este negocio.' });

    res.json({
      owner: {
        name: access.biz.owner_name,
        discord_id: access.biz.owner_discord_id
      },
      sub_bosses: access.biz.sub_bosses,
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
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para gestionar el equipo.' });
    }

    const discord_id = String(req.body.discord_id || '').replace(/\D/g, '');
    const name = (req.body.name || '').trim();
    const role = req.body.role === 'Sub-usuario' ? 'Sub-usuario' : 'Empleado';

    if (!discord_id) return res.status(400).json({ error: 'Ingresa la ID numérica de Discord del miembro.' });
    if (discord_id === access.biz.owner_discord_id) {
      return res.status(400).json({ error: 'Esa ID ya es el Jefe principal del negocio.' });
    }

    const oldBiz = access.biz;
    const nextWorkers = [...oldBiz.workers.filter((w) => w.discord_id !== discord_id), { discord_id, name, role }];
    await syncTeamTable(businessId, nextWorkers);

    const newBiz = await fetchBusinessById(businessId);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await recordAudit({
      user: req.user,
      action: 'ADD_TEAM_MEMBER',
      entity_type: 'business',
      entity_id: businessId,
      summary: `Agregó a ${name || discord_id} (${role}) al equipo de "${newBiz.name}".`,
      before: oldBiz,
      after: newBiz
    });

    io.emit('panel:updated', { businessId });
    io.emit('businesses:updated');
    res.status(201).json({ discordSync, message: 'Miembro añadido al equipo del negocio.' });
  } catch {
    res.status(500).json({ error: 'No se pudo agregar al miembro.' });
  }
});

app.delete('/api/panel/:id/team/:discordId', requireAuth, async (req, res) => {
  try {
    const businessId = Number(req.params.id);
    const targetDiscordId = String(req.params.discordId || '').replace(/\D/g, '');
    const access = await getUserBusinessAccess(req.user, businessId);
    if (!access.allowed || !access.canManage) {
      return res.status(403).json({ error: 'No tienes permiso para quitar miembros del equipo.' });
    }

    const oldBiz = access.biz;
    const nextWorkers = oldBiz.workers.filter((w) => w.discord_id !== targetDiscordId);
    const nextSubBosses = oldBiz.sub_bosses.filter((id) => id !== targetDiscordId);
    await db.execute({
      sql: 'UPDATE businesses SET sub_bosses_json = ? WHERE id = ?',
      args: [JSON.stringify(nextSubBosses), businessId]
    });
    await syncTeamTable(businessId, nextWorkers);

    const newBiz = await fetchBusinessById(businessId);
    const discordSync = await syncBusinessRolesWithDiscord(oldBiz, newBiz);

    await recordAudit({
      user: req.user,
      action: 'REMOVE_TEAM_MEMBER',
      entity_type: 'business',
      entity_id: businessId,
      summary: `Retiró a ${targetDiscordId} del equipo de "${newBiz.name}".`,
      before: oldBiz,
      after: newBiz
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

app.get('/api/events', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    const result = await db.execute(
      "SELECT * FROM business_events ORDER BY CASE status WHEN 'Pendiente' THEN 1 WHEN 'Aprobado' THEN 2 ELSE 3 END, created_at DESC"
    );
    res.json(
      result.rows.map((e) => ({
        id: Number(e.id),
        business_id: Number(e.business_id),
        business_name: e.business_name,
        requester_name: e.requester_name,
        requester_discord_id: e.requester_discord_id,
        title: e.title,
        event_date: e.event_date || '',
        event_time: e.event_time || '',
        location: e.location || '',
        description: e.description || '',
        status: e.status,
        admin_notes: e.admin_notes || '',
        reviewed_by: e.reviewed_by || '',
        created_at: e.created_at
      }))
    );
  } catch (err) {
    console.error('Error cargando eventos:', err);
    res.status(500).json({ error: 'No se pudieron cargar las solicitudes de eventos.' });
  }
});

app.patch('/api/events/:id/status', requireAuth, requirePrincipal, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const status = ['Pendiente', 'Aprobado', 'Rechazado'].includes(req.body.status) ? req.body.status : 'Pendiente';
    const admin_notes = (req.body.admin_notes || '').trim();

    const oldRes = await db.execute({ sql: 'SELECT * FROM business_events WHERE id = ?', args: [id] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Evento no encontrado.' });
    const oldRow = oldRes.rows[0];

    await db.execute({
      sql: 'UPDATE business_events SET status = ?, admin_notes = ?, reviewed_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      args: [status, admin_notes, req.user.name, id]
    });

    await recordAudit({
      user: req.user,
      action: 'UPDATE_EVENT_STATUS',
      entity_type: 'event',
      entity_id: id,
      summary: `Marcó el evento "${oldRow.title}" (${oldRow.business_name}) como ${status}.`,
      before: { id, status: oldRow.status, admin_notes: oldRow.admin_notes || '' },
      after: { id, status, admin_notes }
    });

    io.emit('events:updated');
    io.emit('panel:updated', { businessId: Number(oldRow.business_id) });
    res.json({ message: `Evento marcado como ${status}.` });
  } catch {
    res.status(500).json({ error: 'No se pudo actualizar el evento.' });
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
    res.json(
      result.rows.map((r) => ({
        id: Number(r.id),
        business_id: Number(r.business_id),
        business_name: r.business_name,
        author_user_id: Number(r.author_user_id),
        author_name: r.author_name,
        author_discord_id: r.author_discord_id,
        has_stock: r.has_stock,
        activity: r.activity,
        sanction: r.sanction,
        observations: r.observations || '',
        created_at: r.created_at
      }))
    );
  } catch {
    res.status(500).json({ error: 'No se pudieron cargar los informes semanales.' });
  }
});

app.post('/api/reports', requireAuth, requireAdminApproved, async (req, res) => {
  try {
    if (req.user.role === 'visual') {
      return res.status(403).json({ error: 'Tu cuenta es solo visual y no puede registrar informes.' });
    }

    const business_id = Number(req.body.business_id);
    const has_stock = STOCK_OPTIONS.includes(req.body.has_stock) ? req.body.has_stock : 'Sí';
    const activity = ACTIVITY_OPTIONS.includes(req.body.activity) ? req.body.activity : 'Sí';
    const sanction = SANCTION_OPTIONS.includes(req.body.sanction) ? req.body.sanction : 'Ninguna';
    const observations = (req.body.observations || '').trim();

    const biz = await fetchBusinessById(business_id);
    if (!biz) return res.status(404).json({ error: 'Negocio no encontrado.' });

    if (req.user.role === 'encargado' && biz.encargado_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Solo puedes subir informes de los negocios asignados a tu cargo.' });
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
      summary: `Eliminó informe semanal #${id} del local "${oldRow.business_name}".`,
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
      ORDER BY CASE role
        WHEN 'owner' THEN 1
        WHEN 'pendiente' THEN 2
        WHEN 'principal' THEN 3
        WHEN 'encargado' THEN 4
        WHEN 'visual' THEN 5
        ELSE 6
      END, created_at DESC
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

    if (!['principal', 'encargado', 'visual', 'pendiente', 'rechazado'].includes(newRole)) {
      return res.status(400).json({ error: 'Rol no válido.' });
    }
    if (targetId === req.user.id) {
      return res.status(400).json({ error: 'No puedes cambiar tu propio rol.' });
    }

    const oldRes = await db.execute({ sql: 'SELECT * FROM users WHERE id = ?', args: [targetId] });
    if (oldRes.rows.length === 0) return res.status(404).json({ error: 'Cuenta no encontrada.' });
    const target = formatUser(oldRes.rows[0]);

    if (target.role === 'owner') return res.status(403).json({ error: 'No se puede modificar al Propietario Principal.' });
    if (req.user.role !== 'owner' && (target.role === 'principal' || newRole === 'principal')) {
      return res.status(403).json({ error: 'Solo el Propietario puede asignar o modificar Encargados Principales.' });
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
    if (req.user.role !== 'owner' && target.role === 'principal') {
      return res.status(403).json({ error: 'Solo el Propietario puede eliminar a un Encargado Principal.' });
    }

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
    res.json(
      result.rows.map((row) => ({
        id: Number(row.id),
        actor_name: row.actor_name,
        actor_discord_id: row.actor_discord_id,
        action: row.action,
        entity_type: row.entity_type,
        entity_id: row.entity_id ? Number(row.entity_id) : null,
        summary: row.summary,
        before: row.before_json ? JSON.parse(row.before_json) : null,
        after: row.after_json ? JSON.parse(row.after_json) : null,
        reverted: Boolean(Number(row.reverted || 0)),
        reverted_by: row.reverted_by || '',
        created_at: row.created_at
      }))
    );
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
    if (['REVERT', 'DELETE_USER', 'DELETE_EVENT', 'CREATE_EVENT_REQUEST'].includes(log.action)) {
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
        const subBossesArr = parseIdList(before.sub_bosses || before.sub_bosses_json);
        const bRole = String(before.discord_role_id || before.boss_role_id || '').replace(/\D/g, '');
        if (currentBiz) {
          await db.execute({
            sql: `UPDATE businesses SET
                  name = ?, price = ?, capital = ?, owner_name = ?, owner_discord_id = ?, renewal_date = ?,
                  manual_available = ?, portal_active = ?, business_type = ?, discord_role_id = ?, category_id = ?,
                  sub_bosses_json = ?, encargado_user_id = ?, boss_role_id = ?, worker_role_id = ?,
                  notes = ?, updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?`,
            args: [
              before.name,
              Number(before.price || 0),
              Number(before.capital || 0),
              before.owner_name || '',
              before.owner_discord_id || '',
              before.renewal_date || '',
              Number(before.manual_available || 0),
              before.portal_active === undefined ? 1 : Number(before.portal_active),
              before.business_type || 'Sin categoría',
              bRole,
              before.category_id || '',
              JSON.stringify(subBossesArr),
              before.encargado_user_id || null,
              bRole,
              before.worker_role_id || '',
              before.notes || '',
              before.id
            ]
          });
        } else {
          await db.execute({
            sql: `INSERT INTO businesses
                  (id, name, price, capital, owner_name, owner_discord_id, renewal_date, manual_available, portal_active,
                   business_type, discord_role_id, category_id, sub_bosses_json, encargado_user_id, boss_role_id, worker_role_id, notes)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
              before.id,
              before.name,
              Number(before.price || 0),
              Number(before.capital || 0),
              before.owner_name || '',
              before.owner_discord_id || '',
              before.renewal_date || '',
              Number(before.manual_available || 0),
              before.portal_active === undefined ? 1 : Number(before.portal_active),
              before.business_type || 'Sin categoría',
              bRole,
              before.category_id || '',
              JSON.stringify(subBossesArr),
              before.encargado_user_id || null,
              bRole,
              before.worker_role_id || '',
              before.notes || ''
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
            before.id,
            before.business_id,
            before.business_name,
            before.author_user_id,
            before.author_name,
            before.author_discord_id,
            before.has_stock,
            before.activity,
            before.sanction,
            before.observations || '',
            before.created_at || new Date().toISOString()
          ]
        });
      }
      io.emit('reports:updated');
    } else if (log.entity_type === 'role_catalog') {
      if (log.action === 'CREATE_ROLE_CATALOG' && after) {
        await db.execute({ sql: 'DELETE FROM discord_roles WHERE id = ?', args: [after.id] });
      } else if (log.action === 'DELETE_ROLE_CATALOG' && before) {
        await db.execute({
          sql: 'INSERT INTO discord_roles (id, label, role_id, category) VALUES (?, ?, ?, ?)',
          args: [before.id, before.label, before.role_id, before.category]
        });
      }
      io.emit('roles:updated');
    } else if (log.entity_type === 'event' && log.action === 'UPDATE_EVENT_STATUS' && before) {
      await db.execute({
        sql: 'UPDATE business_events SET status = ?, admin_notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        args: [before.status, before.admin_notes || '', before.id]
      });
      io.emit('events:updated');
    } else if (log.entity_type === 'user' && log.action === 'UPDATE_USER_ROLE' && before) {
      if (req.user.role !== 'owner' && before.role === 'principal') {
        return res.status(403).json({ error: 'Solo el Propietario puede revertir roles de Encargado Principal.' });
      }
      await db.execute({
        sql: "UPDATE users SET role = ? WHERE id = ? AND role != 'owner'",
        args: [before.role, before.id]
      });
      io.emit('users:updated');
      io.emit('user:roleChanged', { userId: before.id, role: before.role });
    } else {
      return res.status(400).json({ error: 'No se encontró estado previo para revertir.' });
    }

    await db.execute({
      sql: 'UPDATE audit_logs SET reverted = 1, reverted_by = ? WHERE id = ?',
      args: [req.user.name, auditId]
    });

    await recordAudit({
      user: req.user,
      action: 'REVERT',
      entity_type: log.entity_type,
      entity_id: log.entity_id,
      summary: `Revirtió el movimiento #${auditId}: "${log.summary}"`
    });

    res.json({ message: `Movimiento #${auditId} revertido correctamente.` });
  } catch (err) {
    console.error('Error al revertir:', err);
    res.status(500).json({ error: 'No se pudo revertir el cambio.' });
  }
});

// ========================
// ARRANQUE
// ========================

initDB()
  .then(async () => {
    await ensureSchema();
    server.listen(PORT, () => {
      console.log(`🚀 Panel Dual de Negocios corriendo en el puerto ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('❌ Error al iniciar la base de datos:', err);
    process.exit(1);
  });