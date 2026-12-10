const { createClient } = require('@libsql/client');

const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:negocios_origen.db',
  authToken: process.env.TURSO_AUTH_TOKEN || undefined
});

async function initDB() {
  // Usuarios autenticados con Discord OAuth2
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      discord_id TEXT UNIQUE NOT NULL,
      avatar_url TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'pendiente',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Catálogo de IDs de roles de Discord
  await db.execute(`
    CREATE TABLE IF NOT EXISTS discord_roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      role_id TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL DEFAULT 'negocio',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Censo general de negocios (con IDs independientes para Dueño, Jefe y Sub-jefe)
  await db.execute(`
    CREATE TABLE IF NOT EXISTS businesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      capital REAL NOT NULL DEFAULT 0,
      owner_name TEXT DEFAULT '',
      owner_discord_id TEXT DEFAULT '',
      jefe_discord_id TEXT DEFAULT '',
      subboss_discord_id TEXT DEFAULT '',
      renewal_date TEXT DEFAULT '',
      manual_available INTEGER NOT NULL DEFAULT 1,
      portal_active INTEGER NOT NULL DEFAULT 1,
      business_type TEXT DEFAULT 'Sin categoría',
      discord_role_id TEXT DEFAULT '',
      category_id TEXT DEFAULT '',
      sub_bosses_json TEXT NOT NULL DEFAULT '[]',
      encargado_user_id INTEGER DEFAULT NULL,
      boss_role_id TEXT DEFAULT '',
      worker_role_id TEXT DEFAULT '',
      workers_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Equipo con acceso al panel propio de cada negocio
  await db.execute(`
    CREATE TABLE IF NOT EXISTS business_team (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      discord_id TEXT NOT NULL,
      name TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'Empleado',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(business_id, discord_id)
    )
  `);

  // Productos / servicios de la calculadora de cada negocio
  await db.execute(`
    CREATE TABLE IF NOT EXISTS business_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      category TEXT DEFAULT 'General',
      cost_price REAL NOT NULL DEFAULT 0,
      sell_price REAL NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Historial de ventas
  await db.execute(`
    CREATE TABLE IF NOT EXISTS business_sales (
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
    )
  `);

  // Solicitudes de eventos
  await db.execute(`
    CREATE TABLE IF NOT EXISTS business_events (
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
    )
  `);

  // Informes semanales
  await db.execute(`
    CREATE TABLE IF NOT EXISTS weekly_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id INTEGER NOT NULL,
      business_name TEXT NOT NULL,
      author_user_id INTEGER NOT NULL,
      author_name TEXT NOT NULL,
      author_discord_id TEXT NOT NULL,
      has_stock TEXT NOT NULL DEFAULT 'Sí',
      activity TEXT NOT NULL DEFAULT 'Sí',
      sanction TEXT NOT NULL DEFAULT 'Ninguna',
      observations TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Auditoría detallada
  await db.execute(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id INTEGER,
      actor_name TEXT NOT NULL,
      actor_discord_id TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      summary TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      reverted INTEGER NOT NULL DEFAULT 0,
      reverted_by TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Configuración global (Banner + 12 Canales de Logs)
  await db.execute(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const defaultBanner = JSON.stringify({
    type: 'info',
    title: '',
    message: '',
    active: false
  });

  const defaultLogChannels = JSON.stringify({
    negocio_creado: '',
    negocio_entregado: '',
    negocio_editado: '',
    negocio_renovado: '',
    negocio_liberado: '',
    negocio_expirado: '',
    jefe_anadido: '',
    jefe_retirado: '',
    subusuario_anadido: '',
    subusuario_retirado: '',
    subjefe_ascendido: '',
    subjefe_degradado: ''
  });

  await db.execute({
    sql: "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('banner', ?)",
    args: [defaultBanner]
  });
  await db.execute({
    sql: "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('log_channels', ?)",
    args: [defaultLogChannels]
  });
  await db.execute("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('expired_logged', '[]')");

  // Migraciones seguras para tablas ya existentes en Turso
  const safeMigrations = [
    'ALTER TABLE businesses ADD COLUMN capital REAL NOT NULL DEFAULT 0',
    'ALTER TABLE businesses ADD COLUMN portal_active INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE businesses ADD COLUMN discord_role_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN sub_bosses_json TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE businesses ADD COLUMN jefe_discord_id TEXT DEFAULT ''",
    "ALTER TABLE businesses ADD COLUMN subboss_discord_id TEXT DEFAULT ''"
  ];

  for (const sql of safeMigrations) {
    try {
      await db.execute(sql);
    } catch {
      // Columna ya existente
    }
  }

  const mode = process.env.TURSO_DATABASE_URL ? 'Turso (Nube)' : 'SQLite Local';
  console.log(`✅ Base de datos Dual de Negocios lista en modo: ${mode}`);
}

module.exports = { db, initDB };