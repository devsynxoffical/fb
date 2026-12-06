import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { config } from './config.js';

let pgPool = null;
let sqliteDb = null;
let dbMode = 'sqlite';

function toSqliteSql(sql) {
  let idx = 0;
  return sql.replace(/\$\d+/g, () => {
    idx += 1;
    return '?';
  });
}

export function getDbMode() {
  return dbMode;
}

export async function initDb() {
  if (config.databaseUrl) {
    dbMode = 'postgres';
    const isLocalOrInternal =
      config.databaseUrl.includes('localhost') ||
      config.databaseUrl.includes('127.0.0.1') ||
      config.databaseUrl.includes('.railway.internal');

    pgPool = new Pool({
      connectionString: config.databaseUrl,
      ssl: isLocalOrInternal ? false : { rejectUnauthorized: false },
    });

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS groups (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        source_mode TEXT NOT NULL DEFAULT 'playwright',
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        last_checked_at TIMESTAMPTZ,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        post_hash TEXT NOT NULL UNIQUE,
        post_url TEXT,
        group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
        group_name TEXT,
        author_name TEXT,
        author_url TEXT,
        post_text TEXT NOT NULL,
        language TEXT DEFAULT 'unknown',
        is_buyer BOOLEAN NOT NULL DEFAULT FALSE,
        intent_score INTEGER NOT NULL DEFAULT 0,
        category TEXT DEFAULT 'general',
        summary TEXT,
        phone_number TEXT,
        contact_info TEXT,
        suggested_reply TEXT,
        status TEXT NOT NULL DEFAULT 'new',
        source TEXT NOT NULL DEFAULT 'playwright',
        raw_timestamp TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      ALTER TABLE groups ADD COLUMN IF NOT EXISTS source_mode TEXT NOT NULL DEFAULT 'playwright';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'playwright';
      ALTER TABLE leads ADD COLUMN IF NOT EXISTS phone_number TEXT;

      CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
      CREATE INDEX IF NOT EXISTS idx_leads_is_buyer ON leads(is_buyer);
      CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);

      CREATE TABLE IF NOT EXISTS runs (
        id SERIAL PRIMARY KEY,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ,
        status TEXT NOT NULL DEFAULT 'running',
        groups_checked INTEGER NOT NULL DEFAULT 0,
        posts_scanned INTEGER NOT NULL DEFAULT 0,
        new_leads INTEGER NOT NULL DEFAULT 0,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    console.log('[DB] Connected to PostgreSQL');
    return;
  }

  // Fallback to Node built-in SQLite for local dev/testing
  dbMode = 'sqlite';
  const { DatabaseSync } = await import('node:sqlite');
  const resolvedPath = path.resolve(config.sqlitePath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  sqliteDb = new DatabaseSync(resolvedPath);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');

  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      source_mode TEXT NOT NULL DEFAULT 'playwright',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_checked_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      post_hash TEXT NOT NULL UNIQUE,
      post_url TEXT,
      group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL,
      group_name TEXT,
      author_name TEXT,
      author_url TEXT,
      post_text TEXT NOT NULL,
      language TEXT DEFAULT 'unknown',
      is_buyer INTEGER NOT NULL DEFAULT 0,
      intent_score INTEGER NOT NULL DEFAULT 0,
      category TEXT DEFAULT 'general',
      summary TEXT,
      phone_number TEXT,
      contact_info TEXT,
      suggested_reply TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      source TEXT NOT NULL DEFAULT 'playwright',
      raw_timestamp TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
    CREATE INDEX IF NOT EXISTS idx_leads_is_buyer ON leads(is_buyer);
    CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      groups_checked INTEGER NOT NULL DEFAULT 0,
      posts_scanned INTEGER NOT NULL DEFAULT 0,
      new_leads INTEGER NOT NULL DEFAULT 0,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Safe migrations for existing SQLite databases
  const groupCols = sqliteDb.prepare('PRAGMA table_info(groups)').all().map((c) => c.name);
  if (!groupCols.includes('source_mode')) {
    sqliteDb.exec("ALTER TABLE groups ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'playwright';");
  }
  const leadCols = sqliteDb.prepare('PRAGMA table_info(leads)').all().map((c) => c.name);
  if (!leadCols.includes('source')) {
    sqliteDb.exec("ALTER TABLE leads ADD COLUMN source TEXT NOT NULL DEFAULT 'playwright';");
  }
  if (!leadCols.includes('phone_number')) {
    sqliteDb.exec('ALTER TABLE leads ADD COLUMN phone_number TEXT;');
  }

  console.log(`[DB] Connected to SQLite (${resolvedPath})`);
}

async function query(sql, params = []) {
  if (dbMode === 'postgres') {
    const res = await pgPool.query(sql, params);
    return res.rows;
  }

  const normalizedParams = params.map((v) => {
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (v === undefined) return null;
    return v;
  });

  const sqliteSql = toSqliteSql(sql);
  const stmt = sqliteDb.prepare(sqliteSql);
  const trimmed = sqliteSql.trim().toUpperCase();
  if (trimmed.startsWith('SELECT') || sqliteSql.toUpperCase().includes('RETURNING')) {
    return stmt.all(...normalizedParams);
  }
  stmt.run(...normalizedParams);
  return [];
}

function normalizeLead(row) {
  if (!row) return null;
  return {
    ...row,
    is_buyer: Boolean(row.is_buyer),
  };
}

function normalizeGroup(row) {
  if (!row) return null;
  return {
    ...row,
    enabled: Boolean(row.enabled),
  };
}

// --- Groups ---

export async function listGroups() {
  const rows = await query('SELECT * FROM groups ORDER BY created_at DESC');
  return rows.map(normalizeGroup);
}

export async function getEnabledGroups() {
  const rows = await query('SELECT * FROM groups WHERE enabled = $1 ORDER BY id ASC', [true]);
  return rows.map(normalizeGroup);
}

export async function addGroup({ name, url, source_mode = 'playwright' }) {
  const allowedModes = new Set(['playwright', 'apify', 'extension']);
  const cleanMode = allowedModes.has(source_mode) ? source_mode : 'playwright';
  const cleanUrl = normalizeGroupUrl(url);
  const cleanName = (name || '').trim() || extractGroupSlug(cleanUrl);
  const rows = await query(
    `INSERT INTO groups (name, url, source_mode, enabled)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (url) DO UPDATE SET name = EXCLUDED.name, source_mode = EXCLUDED.source_mode, enabled = $4
     RETURNING *`,
    [cleanName, cleanUrl, cleanMode, true]
  );
  return normalizeGroup(rows[0]);
}

export async function updateGroup(id, { enabled, source_mode }) {
  const allowedModes = new Set(['playwright', 'apify', 'extension']);
  if (source_mode !== undefined && allowedModes.has(source_mode) && enabled !== undefined) {
    const rows = await query(
      'UPDATE groups SET enabled = $1, source_mode = $2 WHERE id = $3 RETURNING *',
      [Boolean(enabled), source_mode, Number(id)]
    );
    return normalizeGroup(rows[0]);
  }
  if (source_mode !== undefined && allowedModes.has(source_mode)) {
    const rows = await query(
      'UPDATE groups SET source_mode = $1 WHERE id = $2 RETURNING *',
      [source_mode, Number(id)]
    );
    return normalizeGroup(rows[0]);
  }
  return toggleGroup(id, enabled);
}

export async function toggleGroup(id, enabled) {
  const rows = await query(
    'UPDATE groups SET enabled = $1 WHERE id = $2 RETURNING *',
    [Boolean(enabled), Number(id)]
  );
  return normalizeGroup(rows[0]);
}

export async function deleteGroup(id) {
  await query('DELETE FROM groups WHERE id = $1', [Number(id)]);
}

export async function updateGroupCheck(id, errorMessage = null) {
  const now = new Date().toISOString();
  await query(
    'UPDATE groups SET last_checked_at = $1, last_error = $2 WHERE id = $3',
    [now, errorMessage, Number(id)]
  );
}

export function normalizeGroupUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  if (!u.startsWith('http')) {
    u = `https://www.facebook.com/groups/${u.replace(/^\/+/, '')}`;
  }
  const parsed = new URL(u);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `https://www.facebook.com${cleanPath}`;
}

function extractGroupSlug(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] || 'Facebook Group';
  } catch {
    return 'Facebook Group';
  }
}

// --- Leads ---

export async function hasPostHash(postHash) {
  const rows = await query('SELECT id FROM leads WHERE post_hash = $1 LIMIT 1', [postHash]);
  return rows.length > 0;
}

export async function insertLead(lead) {
  const now = new Date().toISOString();
  const rows = await query(
    `INSERT INTO leads (
      post_hash, post_url, group_id, group_name, author_name, author_url,
      post_text, language, is_buyer, intent_score, category, summary,
      phone_number, contact_info, suggested_reply, status, source, raw_timestamp, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6,
      $7, $8, $9, $10, $11, $12,
      $13, $14, $15, $16, $17, $18, $19, $20
    )
    ON CONFLICT (post_hash) DO NOTHING
    RETURNING *`,
    [
      lead.post_hash,
      lead.post_url || null,
      lead.group_id || null,
      lead.group_name || null,
      lead.author_name || 'Unknown',
      lead.author_url || null,
      lead.post_text,
      lead.language || 'unknown',
      Boolean(lead.is_buyer),
      Number(lead.intent_score || 0),
      lead.category || 'general',
      lead.summary || null,
      lead.phone_number || null,
      lead.contact_info || null,
      lead.suggested_reply || null,
      lead.status || 'new',
      lead.source || 'playwright',
      lead.raw_timestamp || null,
      now,
      now,
    ]
  );
  return normalizeLead(rows[0]);
}

export async function listLeads({ status, onlyBuyers = true, hasPhone = false, search = '', limit = 100 } = {}) {
  const clauses = [];
  const params = [];

  if (onlyBuyers) {
    params.push(true);
    clauses.push(`is_buyer = $${params.length}`);
  }
  if (hasPhone) {
    clauses.push(`(phone_number IS NOT NULL AND TRIM(phone_number) <> '')`);
  }
  if (status && status !== 'all') {
    params.push(status);
    clauses.push(`status = $${params.length}`);
  }
  if (search && search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    params.push(q);
    const idx = params.length;
    clauses.push(
      `(LOWER(post_text) LIKE $${idx} OR LOWER(COALESCE(summary, '')) LIKE $${idx} OR LOWER(COALESCE(author_name, '')) LIKE $${idx} OR LOWER(COALESCE(group_name, '')) LIKE $${idx} OR LOWER(COALESCE(phone_number, '')) LIKE $${idx} OR LOWER(COALESCE(contact_info, '')) LIKE $${idx})`
    );
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(Math.min(500, Math.max(1, Number(limit) || 100)));
  const limitIdx = params.length;

  const rows = await query(
    `SELECT * FROM leads ${where} ORDER BY created_at DESC LIMIT $${limitIdx}`,
    params
  );
  return rows.map(normalizeLead);
}

export async function updateLeadStatus(id, status) {
  const allowed = new Set(['new', 'contacted', 'replied', 'won', 'ignored']);
  if (!allowed.has(status)) {
    throw new Error(`Invalid status: ${status}`);
  }
  const now = new Date().toISOString();
  const rows = await query(
    'UPDATE leads SET status = $1, updated_at = $2 WHERE id = $3 RETURNING *',
    [status, now, Number(id)]
  );
  return normalizeLead(rows[0]);
}

export async function getStats() {
  const [counts] = await query(`
    SELECT
      COUNT(*) AS total_scanned,
      SUM(CASE WHEN is_buyer = ${dbMode === 'postgres' ? 'TRUE' : '1'} THEN 1 ELSE 0 END) AS total_buyers,
      SUM(CASE WHEN is_buyer = ${dbMode === 'postgres' ? 'TRUE' : '1'} AND status = 'new' THEN 1 ELSE 0 END) AS new_leads,
      SUM(CASE WHEN status = 'contacted' THEN 1 ELSE 0 END) AS contacted_leads,
      SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS won_leads
    FROM leads
  `);

  const [groupCounts] = await query(`
    SELECT
      COUNT(*) AS total_groups,
      SUM(CASE WHEN enabled = ${dbMode === 'postgres' ? 'TRUE' : '1'} THEN 1 ELSE 0 END) AS active_groups
    FROM groups
  `);

  return {
    totalScanned: Number(counts?.total_scanned || 0),
    totalBuyers: Number(counts?.total_buyers || 0),
    newLeads: Number(counts?.new_leads || 0),
    contactedLeads: Number(counts?.contacted_leads || 0),
    wonLeads: Number(counts?.won_leads || 0),
    totalGroups: Number(groupCounts?.total_groups || 0),
    activeGroups: Number(groupCounts?.active_groups || 0),
  };
}

// --- Runs ---

export async function createRun() {
  const now = new Date().toISOString();
  const rows = await query(
    `INSERT INTO runs (started_at, status) VALUES ($1, 'running') RETURNING *`,
    [now]
  );
  return rows[0];
}

export async function finishRun(id, { status, groupsChecked = 0, postsScanned = 0, newLeads = 0, errorMessage = null }) {
  const now = new Date().toISOString();
  const rows = await query(
    `UPDATE runs
     SET finished_at = $1, status = $2, groups_checked = $3, posts_scanned = $4, new_leads = $5, error_message = $6
     WHERE id = $7
     RETURNING *`,
    [now, status, groupsChecked, postsScanned, newLeads, errorMessage, Number(id)]
  );
  return rows[0];
}

export async function listRuns(limit = 20) {
  return query('SELECT * FROM runs ORDER BY id DESC LIMIT $1', [Number(limit)]);
}

// --- Settings ---

export async function getSetting(key) {
  const rows = await query('SELECT value FROM settings WHERE key = $1 LIMIT 1', [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  const now = new Date().toISOString();
  await query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, String(value ?? ''), now]
  );
}

export async function getAllSettings() {
  const rows = await query('SELECT key, value FROM settings');
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
}

export async function closeDb() {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
}
