const { createClient } = require('@libsql/client');

const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'file:negocios_origen.db',
  authToken: process.env.TURSO_AUTH_TOKEN || undefined
});

async function initDB() {
  // Usuarios del panel (Discord OAuth2 o acceso manual)
  await db.execute(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      discord_id TEXT UNIQUE NOT NULL,
      avatar_url TEXT DEFAULT '',
      password_hash TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'pendiente',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Catálogo de IDs de roles de Discord para negocios
  await db.execute(`
    CREATE TABLE IF NOT EXISTS discord_roles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      role_id TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL DEFAULT 'jefe',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Censo de negocios
  await db.execute(`
    CREATE TABLE IF NOT EXISTS businesses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      owner_name TEXT DEFAULT '',
      owner_discord_id TEXT DEFAULT '',
      renewal_date TEXT DEFAULT '',
      manual_available INTEGER NOT NULL DEFAULT 1,
      encargado_user_id INTEGER DEFAULT NULL,
      boss_role_id TEXT DEFAULT '',
      worker_role_id TEXT DEFAULT '',
      workers_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Informes semanales de negocios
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

  // Auditoría detallada con snapshots para revertir cambios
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

  const mode = process.env.TURSO_DATABASE_URL ? 'Turso (Nube)' : 'SQLite Local';
  console.log(`✅ Base de datos de Negocios lista en modo: ${mode}`);
}

module.exports = { db, initDB };