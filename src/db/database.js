const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { app } = require('electron');
const crypto = require('crypto');
// One set of readers for every file the app imports; ESM, loaded with require().
const {
  splitCsvLine: _splitCsvLine, detectDelimiter, normalizeStatementDate, detectNumericDateOrder,
  parseStatementAmount: _parseStatementAmount, decodeXmlEntities,
  parseCsvLines, looksLikeHeader, inferColumns,
} = require('../utils/importParse.mjs');
const { transferRule } = require('../utils/transferRule.mjs');
const { csvField } = require('../utils/csvSafe.mjs');
const { unitPriceFromPack, round6 } = require('../utils/ingredientCost.mjs');
const { STRINGS } = require('../services/mainStrings.cjs');
const { WRITTEN_OFF, isCashPayment } = require('../utils/invoiceStatus.mjs');
const { CHEQUE_ISSUED, CHEQUE_RECEIVED, chequeNumberFromDescription, normalizeChequeNumber } = require('../utils/chequeNumber.mjs');

// The document table helpers live with the migration chain so the migration and the store share them.
const { MIGRATIONS, DOCUMENT_KINDS, documentColumns, isStorableDocumentList, importDocumentsFromKv, ensureCloseAccounts, ensureTaxAccounts, GIFI_STANDARD } = require('./migrations.js');
// GIFI codes on the accounts, and the kinds of journal entry.
const { isAssignableGifi, gifiFitsType } = require('../utils/gifi.mjs');
const { ADJUSTING_KIND, entryKindOf } = require('../utils/journalSources.mjs');
// Book depreciation of the fixed assets: the amounts and the entry's lines.
const {
  BOOK_METHODS, DEPRECIATION_SOURCE, DEPRECIATION_EXPENSE, periodKey, periodOfKey, depreciationFor, depreciationEntryLines,
} = require('../utils/depreciation.mjs');
// One calculation of a day's sales, shared with every screen (and its tax rates).
const { salesForDay, GST_RATE, QST_RATE } = require('../utils/daySales.mjs');
const {
  periodBounds, periodsOverlap, savedFiguresFrom, doubleCountRisk,
  TAX_FORMULA, TAX_BASIS, TAX_FILING_SOURCE, TAX_ACCOUNTS, TAX_SALE_SOURCES, TAX_PURCHASE_SOURCES, TAX_CLOSE_SOURCE, TAX_BANK_SOURCE,
  ownFigures, ownOfRow, carriedOf, settledOf, outstandingOf, carriesByDefault, sumFigures, isZeroFigures, figuresNet, filingEntryLines, returnBoxes,
} = require('../utils/taxPeriod.mjs');
// A closed day as one ledger entry: the figures and the lines.
const {
  CLOSE_SOURCE, CLOSE_ACCOUNTS, CLOSE_CLEARING_KEYS, CLOSE_MEMOS, closeFigures, closeEntryLines, netByAccount, sameNet, closeDescription,
} = require('../utils/closePosting.mjs');
const { shiftBefore } = require('../utils/shiftOrder.mjs');

let db;
// The folder holding this company's database. The main process sets it before the
// first query (see companies.js); it defaults to the app's data folder.
let dataDir = null;
function setDataDir(dir) {
  if (db) throw new Error('setDataDir called after the database was opened');
  dataDir = dir || null;
}
function getDataDir() {
  return dataDir || app.getPath('userData');
}

// ── Schema Migration System ──────────────────────────────────────────────────
// Each entry runs exactly once, in version order.
// Version 1 = baseline covering all tables through v1.23.0.
// New tables for Items 2–6 and beyond go here as new migrations - never as
// raw CREATE TABLE calls scattered through getDb().
// The list itself lives in migrations.js (required above): one list for the app
// and for the tests.

// The newest schema this build knows. Anything on disk below it has migrations
// waiting; a backup restore above it cannot be read by this build.
function latestSchemaVersion() {
  return MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0);
}

// Migrations change the schema before anything else runs, and the daily backup
// is an export taken through the open database - after them. A migration that
// went wrong therefore had no same-day copy to fall back on. Before the first
// open, if the file on disk is behind this build, the file itself is copied
// aside: the database and its write-ahead log, exactly as they are. Only the
// last few are kept; each one is a full copy.
function preMigrationSnapshot(dataDir, backupDir, keep = 5) {
  const file = path.join(dataDir, 'balanceiq.db');
  if (!fs.existsSync(file)) return { taken: false, reason: 'no_database' };
  let onDisk;
  try {
    const probe = new Database(file, { readonly: true, fileMustExist: true });
    onDisk = probe.pragma('user_version', { simple: true });
    probe.close();
  } catch (e) {
    return { taken: false, reason: 'unreadable', error: e.message };
  }
  const latest = latestSchemaVersion();
  if (onDisk >= latest) return { taken: false, reason: 'up_to_date', onDisk, latest };

  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `pre-migration-v${onDisk}-to-v${latest}-${stamp}`;
  const files = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const src = file + suffix;
    if (!fs.existsSync(src)) continue;
    const dest = path.join(backupDir, `${base}.db${suffix}`);
    fs.copyFileSync(src, dest);
    files.push(dest);
  }
  const olds = fs.readdirSync(backupDir).filter(f => /^pre-migration-v.*\.db$/.test(f)).sort();
  for (const f of olds.slice(0, Math.max(0, olds.length - keep))) {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(path.join(backupDir, f + suffix)); } catch (_) { /* already gone */ }
    }
  }
  return { taken: true, onDisk, latest, files };
}

// Runs all pending migrations in ascending version order.
// If any migration fails the error is re-thrown - the app must not start
// with a partially-migrated schema.
function runMigrations(database) {
  const currentVersion = database.pragma('user_version', { simple: true });
  const pending = MIGRATIONS
    .filter(m => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) return;

  for (const migration of pending) {
    console.log(`[DB] Running migration v${migration.version}: ${migration.description}`);
    try {
      database.transaction(() => {
        migration.up(database);
        database.pragma(`user_version = ${migration.version}`);
      })();
      console.log(`[DB] Migration v${migration.version} complete.`);
    } catch (err) {
      const msg = `[DB] Migration v${migration.version} FAILED: ${err.message}`;
      console.error(msg);
      throw new Error(msg);
    }
  }
}

function getDb() {
  if (!db) {
    const dbPath = path.join(getDataDir(), 'balanceiq.db');
    db = new Database(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        device_id TEXT NOT NULL,
        user_name TEXT DEFAULT 'local',
        module TEXT NOT NULL,
        action TEXT NOT NULL,
        record_type TEXT NOT NULL,
        record_id TEXT NOT NULL,
        field_name TEXT,
        old_value TEXT,
        new_value TEXT,
        reason TEXT,
        metadata TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_module    ON audit_log(module);
      CREATE INDEX IF NOT EXISTS idx_audit_record    ON audit_log(record_type, record_id);
      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);

      CREATE TABLE IF NOT EXISTS daily_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        snapshot_timestamp TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        data TEXT NOT NULL,
        device_id TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snap_date ON daily_snapshots(date);

      CREATE TABLE IF NOT EXISTS checklist_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title_fr TEXT NOT NULL,
        title_en TEXT NOT NULL,
        required INTEGER DEFAULT 0,
        frequency TEXT DEFAULT 'daily',
        category TEXT DEFAULT 'custom',
        sort_order INTEGER DEFAULT 0,
        active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS checklist_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        template_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        completed INTEGER DEFAULT 0,
        completed_by TEXT,
        completed_at TEXT,
        notes TEXT,
        UNIQUE(template_id, date)
      );

      CREATE INDEX IF NOT EXISTS idx_checklist_date ON checklist_entries(date);

      CREATE TABLE IF NOT EXISTS forecast_products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT DEFAULT '',
        base_quantity INTEGER DEFAULT 0,
        shelf_life_days INTEGER DEFAULT 1,
        weather_sensitivity INTEGER DEFAULT 0,
        active INTEGER DEFAULT 1,
        notes TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS forecast_daily_sales (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        date TEXT NOT NULL,
        quantity_made INTEGER,
        quantity_sold INTEGER NOT NULL,
        quantity_remaining INTEGER,
        stockout INTEGER DEFAULT 0,
        source TEXT DEFAULT 'manual',
        entered_at TEXT DEFAULT (datetime('now','localtime')),
        FOREIGN KEY (product_id) REFERENCES forecast_products(id),
        UNIQUE(product_id, date)
      );

      CREATE INDEX IF NOT EXISTS idx_fcast_sales_date ON forecast_daily_sales(date);
      CREATE INDEX IF NOT EXISTS idx_fcast_sales_prod ON forecast_daily_sales(product_id);

      CREATE TABLE IF NOT EXISTS forecast_csv_mappings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mapping TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime'))
      );

      CREATE TABLE IF NOT EXISTS forecast_imports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT NOT NULL,
        target_date TEXT NOT NULL,
        imported_at TEXT DEFAULT (datetime('now','localtime')),
        record_count INTEGER,
        replaced INTEGER DEFAULT 0,
        replaced_by INTEGER
      );

      CREATE TABLE IF NOT EXISTS forecast_weather (
        date TEXT PRIMARY KEY,
        temp_max REAL,
        temp_min REAL,
        precipitation REAL,
        weather_code INTEGER,
        source TEXT DEFAULT 'auto',
        fetched_at TEXT DEFAULT (datetime('now','localtime'))
      );
    `);

    // ── Column migrations (safe - columns may already exist) ─────────────────
    try { db.prepare("ALTER TABLE forecast_products ADD COLUMN unit_cost REAL").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE forecast_products ADD COLUMN sell_price REAL").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE forecast_products ADD COLUMN recipe_id TEXT").run(); } catch(e) {}

    // ── Learning Engine Tables ──────────────────────────────────────────────

    db.prepare(`CREATE TABLE IF NOT EXISTS learned_patterns (
      id TEXT PRIMARY KEY,
      pattern_type TEXT NOT NULL,
      entity TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      confidence REAL DEFAULT 0,
      sample_size INTEGER DEFAULT 0,
      last_updated TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(pattern_type, entity, key)
    )`).run();

    db.prepare(`CREATE INDEX IF NOT EXISTS idx_patterns_type ON learned_patterns(pattern_type)`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_patterns_entity ON learned_patterns(entity)`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS prediction_accuracy (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL,
      date TEXT NOT NULL,
      predicted INTEGER,
      actual INTEGER,
      error_pct REAL,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      UNIQUE(product_id, date)
    )`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS learning_insights (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      entity TEXT,
      message_fr TEXT NOT NULL,
      message_en TEXT NOT NULL,
      severity TEXT DEFAULT 'info',
      read INTEGER DEFAULT 0,
      financial_impact REAL,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    // TODO: add rush_hour pattern when POS hourly data is available

    // ── Recipe Costing Tables ─────────────────────────────────────────────
    db.prepare(`CREATE TABLE IF NOT EXISTS ingredients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_fr TEXT NOT NULL,
      name_en TEXT DEFAULT '',
      category TEXT DEFAULT 'other',
      default_unit TEXT DEFAULT 'kg',
      current_unit_price REAL,
      last_price_update TEXT,
      supplier_id TEXT DEFAULT '',
      sku TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_ingredients_name ON ingredients(name_fr)`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS ingredient_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient_id INTEGER NOT NULL,
      alias TEXT NOT NULL,
      supplier_id TEXT DEFAULT '',
      match_count INTEGER DEFAULT 0,
      UNIQUE(alias, supplier_id)
    )`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS supplier_price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient_id INTEGER NOT NULL,
      supplier_name TEXT DEFAULT '',
      unit_price REAL NOT NULL,
      quantity REAL,
      unit TEXT DEFAULT 'kg',
      invoice_date TEXT NOT NULL,
      invoice_ref TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_price_hist ON supplier_price_history(ingredient_id, invoice_date DESC)`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS recipes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_fr TEXT NOT NULL,
      name_en TEXT DEFAULT '',
      category TEXT DEFAULT 'main',
      yield_qty REAL DEFAULT 1,
      yield_unit TEXT DEFAULT 'portions',
      active INTEGER DEFAULT 1,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS recipe_ingredients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipe_id INTEGER NOT NULL,
      ingredient_id INTEGER NOT NULL,
      quantity REAL NOT NULL,
      unit TEXT NOT NULL,
      notes TEXT DEFAULT ''
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_rec_ing ON recipe_ingredients(recipe_id)`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS invoice_line_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_ref TEXT DEFAULT '',
      invoice_date TEXT DEFAULT '',
      supplier_name TEXT DEFAULT '',
      raw_description TEXT NOT NULL,
      quantity REAL,
      unit TEXT DEFAULT '',
      unit_price REAL,
      extended_price REAL,
      ingredient_id INTEGER,
      match_status TEXT DEFAULT 'unmatched',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_line_items_date ON invoice_line_items(invoice_date)`).run();

    // ── Food Waste Tracking ───────────────────────────────────────────────
    db.prepare(`CREATE TABLE IF NOT EXISTS waste_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      ingredient_id INTEGER,
      category TEXT NOT NULL DEFAULT 'other',
      quantity REAL NOT NULL,
      unit TEXT DEFAULT 'kg',
      reason TEXT NOT NULL DEFAULT 'other',
      shift TEXT DEFAULT 'evening',
      unit_cost REAL,
      dollar_value REAL,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_waste_date ON waste_entries(date)`).run();

    // ── Tip Pooling ───────────────────────────────────────────────────────
    db.prepare(`CREATE TABLE IF NOT EXISTS tip_pool_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      method TEXT NOT NULL DEFAULT 'equal',
      manager_included INTEGER DEFAULT 0,
      roles TEXT DEFAULT '[]',
      notes TEXT DEFAULT ''
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS tip_pool_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL UNIQUE,
      total_tips REAL NOT NULL,
      method_used TEXT NOT NULL,
      distributions TEXT NOT NULL DEFAULT '[]',
      finalized INTEGER DEFAULT 0,
      finalized_by TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_tip_date ON tip_pool_sessions(date)`).run();
    // ── Écocontribution ──
    db.prepare(`CREATE TABLE IF NOT EXISTS packaging_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name_fr TEXT NOT NULL,
      name_en TEXT DEFAULT '',
      material_category TEXT NOT NULL,
      unit_weight_grams REAL NOT NULL DEFAULT 0,
      supplier_id INTEGER,
      active INTEGER DEFAULT 1,
      notes TEXT DEFAULT ''
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS eco_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      year INTEGER NOT NULL DEFAULT 2025,
      takeout_percentage REAL NOT NULL DEFAULT 80,
      dine_in_percentage REAL NOT NULL DEFAULT 20,
      methodology_notes TEXT DEFAULT '',
      num_quebec_locations INTEGER DEFAULT 1
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS eco_rates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      material_category TEXT NOT NULL,
      rate_per_tonne REAL NOT NULL,
      malus_percentage REAL DEFAULT 0,
      recycled_credit_percentage REAL DEFAULT 0,
      UNIQUE(year, material_category)
    )`).run();
    db.prepare(`CREATE TABLE IF NOT EXISTS eco_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      year INTEGER NOT NULL,
      packaging_item_id INTEGER NOT NULL,
      annual_units REAL NOT NULL DEFAULT 0,
      source TEXT DEFAULT 'manual',
      location_id TEXT DEFAULT 'all',
      notes TEXT DEFAULT '',
      UNIQUE(year, packaging_item_id, location_id)
    )`).run();
    // ── POS Report Scan ─────────────────────────────────────────────────────
    db.prepare(`CREATE TABLE IF NOT EXISTS pos_scan_templates (
      id TEXT PRIMARY KEY,
      pos_system TEXT NOT NULL,
      pos_version TEXT DEFAULT '',
      language TEXT DEFAULT 'fr',
      patterns TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      is_community INTEGER DEFAULT 0,
      uploaded INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_pos_tpl_system ON pos_scan_templates(pos_system)`).run();

    db.prepare(`CREATE TABLE IF NOT EXISTS pos_scan_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_key TEXT NOT NULL,
      caisse_index INTEGER DEFAULT 0,
      template_id TEXT,
      raw_text TEXT,
      extracted_values TEXT DEFAULT '{}',
      applied_values TEXT DEFAULT '{}',
      corrections_made INTEGER DEFAULT 0,
      scan_source TEXT DEFAULT 'file',
      ocr_engine TEXT DEFAULT 'tesseract',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`).run();
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_pos_hist_date ON pos_scan_history(date_key)`).run();

    // Seed 2025 PFP rates on first run
    const ecoRateCount = db.prepare('SELECT COUNT(*) as cnt FROM eco_rates WHERE year=2025').get();
    if (ecoRateCount.cnt === 0) {
      const ins2025 = db.prepare(`INSERT OR IGNORE INTO eco_rates (year,material_category,rate_per_tonne,malus_percentage) VALUES (?,?,?,?)`);
      [['corrugated',539.67,0],['flat_cardboard',712.91,0],['paper_laminates',1199.99,0],
       ['pp_plastic',1194.26,0],['pet_plastic',1006.09,0],['hdpe_film',1781.92,0],
       ['polystyrene_pvc_pla',3391.42,50],['aluminum',444.57,0],['printed_matter',737.12,0]
      ].forEach(([cat,rate,malus])=>ins2025.run(2025,cat,rate,malus));
    }

    // Run pending schema migrations (sequential, version-ordered, transactional)
    runMigrations(db);
    // Only now: a migration may rebuild a table, and enforcement during that
    // would refuse the very rows it is moving.
    enableForeignKeys(db);
  }
  return db;
}

// Every REFERENCES clause in the schema was decorative: SQLite enforces foreign
// keys only when asked, per connection, and nothing asked. Orphan rows - a
// transaction pointing at a deleted statement, a line at a missing account -
// were possible and silent. Enforcement is switched on after migrations, and
// suspended only around a backup restore, which replaces rows in no particular
// order.
function enableForeignKeys(db) {
  db.pragma('foreign_keys = ON');
  return db.pragma('foreign_keys', { simple: true }) === 1;
}

// Returns the persistent device UUID, creating it on first call
function getDeviceId() {
  const db = getDb();
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get('balanceiq-device-id');
  if (row) return row.value;
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('balanceiq-device-id', id);
  return id;
}

// Insert one audit entry - APPEND ONLY, never update or delete
function auditInsert(entry) {
  const deviceId = getDeviceId();
  getDb().prepare(`
    INSERT INTO audit_log
      (device_id, user_name, module, action, record_type, record_id,
       field_name, old_value, new_value, reason, metadata)
    VALUES
      (@deviceId, @userName, @module, @action, @recordType, @recordId,
       @fieldName, @oldValue, @newValue, @reason, @metadata)
  `).run({
    deviceId,
    userName:   entry.userName   ?? 'local',
    module:     entry.module,
    action:     entry.action,
    recordType: entry.recordType,
    recordId:   String(entry.recordId),
    fieldName:  entry.fieldName  ?? null,
    oldValue:   entry.oldValue   != null ? String(entry.oldValue) : null,
    newValue:   entry.newValue   != null ? String(entry.newValue) : null,
    reason:     entry.reason     ?? null,
    metadata:   entry.metadata   != null ? (typeof entry.metadata === 'string' ? entry.metadata : JSON.stringify(entry.metadata)) : null,
  });
  return true;
}

// Query audit entries with optional filters
function auditQuery({ module, action, recordType, recordId, dateFrom, dateTo, limit, offset } = {}) {
  let sql = 'SELECT * FROM audit_log WHERE 1=1';
  const params = [];
  if (module)     { sql += ' AND module = ?';      params.push(module); }
  if (action)     { sql += ' AND action = ?';      params.push(action); }
  if (recordType) { sql += ' AND record_type = ?'; params.push(recordType); }
  if (recordId)   { sql += ' AND record_id = ?';   params.push(String(recordId)); }
  if (dateFrom)   { sql += ' AND timestamp >= ?';  params.push(dateFrom); }
  if (dateTo)     { sql += ' AND timestamp <= ?';  params.push(dateTo); }
  sql += ' ORDER BY timestamp DESC';
  if (limit)  { sql += ` LIMIT ${parseInt(limit, 10)}`; }
  if (offset) { sql += ` OFFSET ${parseInt(offset, 10)}`; }
  return getDb().prepare(sql).all(...params);
}

// Maximum byte length for a kv_store value. A whole company's invoice list is ONE
// value (dicann-fac-factures), so the cap has to leave room for years of invoices;
// it was 10 MB, which a busy company reaches. Guards against runaway payloads
// from bugs or malicious input writing unbounded data into SQLite.
const KV_MAX_MB = 64;
const KV_MAX_BYTES = KV_MAX_MB * 1024 * 1024;

// Maximum length for individual free-text fields stored inside JSON values. It was
// 500 characters and silently cut long invoice notes; it is now far above any real
// note, and the invoice / customer / quote keys are never cut at all.
const FIELD_MAX_LEN = 20000;
const UNCLAMPED_KV_PREFIX = 'dicann-fac-';

// Clamp free-text fields inside a parsed object to FIELD_MAX_LEN characters.
// Only touches known free-text keys; numeric and date fields are left alone.
const FREE_TEXT_KEYS = new Set([
  'notes', 'note', 'nom', 'name', 'prénom', 'reason', 'description',
  'adresse', 'address', 'ville', 'city', 'telephone', 'email', 'courriel',
  'companyName', 'nomEntreprise', 'footerText', 'defaultNotes',
  'whiteLabelName', 'cashierName', 'caissierNom',
]);

function clampFreeTextFields(obj) {
  if (typeof obj !== 'object' || obj === null) return obj;
  if (Array.isArray(obj)) return obj.map(clampFreeTextFields);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && FREE_TEXT_KEYS.has(k) && v.length > FIELD_MAX_LEN) {
      out[k] = v.slice(0, FIELD_MAX_LEN);
    } else if (typeof v === 'object' && v !== null) {
      out[k] = clampFreeTextFields(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function storageGet(key) {
  const row = getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
  return row ? { key, value: row.value } : null;
}

function storageSet(key, value) {
  if (typeof value !== 'string') {
    throw new TypeError(`storageSet: value must be a JSON string, got ${typeof value}`);
  }
  if (Buffer.byteLength(value, 'utf8') > KV_MAX_BYTES) {
    // The renderer shows this text in its save-failed banner: both languages, never a silent drop.
    const fill = (str) => str.replace('{key}', key).replace('{mb}', String(KV_MAX_MB));
    throw new RangeError(`${fill(STRINGS.fr.storageTooLarge)} / ${fill(STRINGS.en.storageTooLarge)}`);
  }
  // Clamp free-text fields to prevent unbounded string storage
  let sanitised = value;
  try {
    if (key.startsWith(UNCLAMPED_KV_PREFIX)) throw new Error('unclamped');
    const parsed = JSON.parse(value);
    sanitised = JSON.stringify(clampFreeTextFields(parsed));
  } catch {
    // Not JSON (e.g. raw string values) - store as-is, size already checked above
  }
  getDb().prepare('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)').run(key, sanitised);
  return true;
}

// ── Documents: invoices and credit notes, one row each ──────────────────────
// The screen used to hold each list as ONE kv_store value and rewrite all of it
// on every change, so a stale copy could overwrite newer invoices. Each document
// is now a row; the kv_store list stays as a mirror, rewritten inside the same
// transaction as every change, so every reader of the old key (backups, cloud
// sync, the ledger tabs) keeps working and an older app version loses nothing.
// The mirror is written with plain SQL, not storageSet: the size cap and the
// field clamping must never apply to it.
const DOCUMENT_KEYS = Object.fromEntries(Object.entries(DOCUMENT_KINDS).map(([k, v]) => [v, k]));

// Runs fn inside one transaction on the app's connection and returns its result.
// If fn throws, everything it wrote is rolled back and the error propagates.
function withTransaction(fn, _db) {
  const conn = _db || getDb();
  return conn.transaction(() => fn())();
}

function documentsList(kind, _db) {
  const conn = _db || getDb();
  return conn.prepare('SELECT doc FROM documents WHERE kind = ? ORDER BY position, rowid').all(kind)
    .map(r => JSON.parse(r.doc));
}

// The list as the screen should load it. Every write to the table rewrites the
// kv mirror in the same transaction, so the table can never be ahead of the
// mirror. A mirror that differs was therefore written by something that does
// not know the table (an older version of the app after a rollback, a restore
// of an old backup): it is the newer of the two, and the table takes it.
function documentsListReconciled(kind, _db) {
  const conn = _db || getDb();
  const key = DOCUMENT_KEYS[kind];
  const docs = documentsList(kind, conn);
  if (!key) return docs;
  const row = conn.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
  if (!row) return docs;
  let mirror = null;
  try { mirror = JSON.parse(row.value); } catch (_) { mirror = null; }
  if (!Array.isArray(mirror) || JSON.stringify(mirror) === JSON.stringify(docs)) return docs;
  if (!isStorableDocumentList(mirror)) return docs;
  const res = documentsReplaceAll(kind, mirror, conn);
  return res && res.ok === false ? docs : documentsList(kind, conn);
}

function _writeDocumentsMirror(conn, kind) {
  const key = DOCUMENT_KEYS[kind];
  if (!key) return;
  const rows = conn.prepare('SELECT doc FROM documents WHERE kind = ? ORDER BY position, rowid').all(kind);
  // Built from the stored text so the mirror holds each document exactly as it was saved.
  conn.prepare('INSERT OR REPLACE INTO kv_store (key, value) VALUES (?, ?)').run(key, '[' + rows.map(r => r.doc).join(',') + ']');
}

function _upsertDocument(conn, kind, doc, position) {
  const c = documentColumns(doc);
  conn.prepare(
    `INSERT INTO documents (kind, id, position, numero, client_id, statut, doc_date, total_cents, doc, updated_at)
     VALUES (@kind, @id, @position, @numero, @client_id, @statut, @doc_date, @total_cents, @doc, datetime('now'))
     ON CONFLICT(kind, id) DO UPDATE SET
       numero = excluded.numero, client_id = excluded.client_id,
       statut = excluded.statut, doc_date = excluded.doc_date, total_cents = excluded.total_cents,
       doc = excluded.doc, updated_at = datetime('now')`
  ).run({ kind, position, ...c, doc: JSON.stringify(doc) });
}

function _validDocumentKind(kind) {
  return Object.values(DOCUMENT_KINDS).includes(kind);
}

// Applies a set of changes in one transaction. upserts are full documents,
// deletes are ids, order is every id in display order (ids not stored are ignored).
function documentsSaveChanges(kind, { upserts = [], deletes = [], order } = {}, _db) {
  if (!_validDocumentKind(kind)) return { ok: false, error: 'invalid_kind' };
  if (!Array.isArray(upserts) || !Array.isArray(deletes)) return { ok: false, error: 'invalid_documents' };
  if (!isStorableDocumentList(upserts)) return { ok: false, error: 'invalid_documents' };
  const conn = _db || getDb();
  return conn.transaction(() => {
    const maxPos = () => conn.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM documents WHERE kind = ?').get(kind).m;
    for (const doc of upserts) {
      _upsertDocument(conn, kind, doc, maxPos() + 1);
    }
    for (const id of deletes) conn.prepare('DELETE FROM documents WHERE kind = ? AND id = ?').run(kind, String(id));
    if (Array.isArray(order)) {
      const stored = conn.prepare('SELECT id FROM documents WHERE kind = ? ORDER BY position, rowid').all(kind).map(r => r.id);
      const storedSet = new Set(stored);
      const seen = new Set();
      const ordered = [];
      for (const id of order.map(String)) if (storedSet.has(id) && !seen.has(id)) { seen.add(id); ordered.push(id); }
      const final = ordered.concat(stored.filter(id => !seen.has(id)));
      const setPos = conn.prepare('UPDATE documents SET position = ? WHERE kind = ? AND id = ? AND position <> ?');
      final.forEach((id, i) => setPos.run(i, kind, id, i));
    }
    _writeDocumentsMirror(conn, kind);
    return { ok: true };
  })();
}

// Makes the table equal to list: changed documents upserted, missing ones deleted,
// positions set from the list. Used when something writes the whole list.
function documentsReplaceAll(kind, list, _db) {
  if (!_validDocumentKind(kind)) return { ok: false, error: 'invalid_kind' };
  if (!isStorableDocumentList(list)) return { ok: false, error: 'invalid_documents' };
  const conn = _db || getDb();
  return conn.transaction(() => {
    const current = new Map(conn.prepare('SELECT id, position, doc FROM documents WHERE kind = ?').all(kind).map(r => [r.id, r]));
    const keep = new Set();
    list.forEach((doc, position) => {
      const id = String(doc.id);
      keep.add(id);
      const json = JSON.stringify(doc);
      const row = current.get(id);
      if (!row || row.doc !== json) _upsertDocument(conn, kind, doc, position);
      if (row && row.position !== position) conn.prepare('UPDATE documents SET position = ? WHERE kind = ? AND id = ?').run(position, kind, id);
    });
    for (const id of current.keys()) if (!keep.has(id)) conn.prepare('DELETE FROM documents WHERE kind = ? AND id = ?').run(kind, id);
    _writeDocumentsMirror(conn, kind);
    return { ok: true };
  })();
}

function storageGetAll() {
  const rows = getDb().prepare('SELECT key, value FROM kv_store').all();
  const result = {};
  rows.forEach(row => {
    try { result[row.key] = JSON.parse(row.value); } catch { result[row.key] = row.value; }
  });
  return result;
}

// Save an immutable daily snapshot - APPEND ONLY, never update or delete
function snapshotSave(date, data) {
  const deviceId = getDeviceId();
  getDb().prepare(`
    INSERT INTO daily_snapshots (date, data, device_id) VALUES (?, ?, ?)
  `).run(date, typeof data === 'string' ? data : JSON.stringify(data), deviceId);
  return true;
}

// Get all snapshots for a date (newest first)
function snapshotGetByDate(date) {
  return getDb().prepare('SELECT * FROM daily_snapshots WHERE date = ? ORDER BY snapshot_timestamp DESC').all(date);
}

// Get latest snapshot for a date
function snapshotGetLatest(date) {
  return getDb().prepare('SELECT * FROM daily_snapshots WHERE date = ? ORDER BY snapshot_timestamp DESC LIMIT 1').get(date);
}

// List all dates that have at least one snapshot
function snapshotListDates() {
  return getDb().prepare('SELECT date, COUNT(*) as count, MAX(snapshot_timestamp) as latest FROM daily_snapshots GROUP BY date ORDER BY date DESC').all();
}

// ── FORECAST: Clear all demo data ──
function forecastClearAll(_db) {
  const db = _db || getDb();
  db.prepare('DELETE FROM forecast_daily_sales').run();
  db.prepare('DELETE FROM forecast_products').run();
  db.prepare('DELETE FROM forecast_weather').run();
  db.prepare('DELETE FROM learned_patterns').run();
  db.prepare('DELETE FROM learning_insights').run();
  db.prepare('DELETE FROM prediction_accuracy').run();
  return true;
}

// ── DEMO PURGE ────────────────────────────────────────────────────────────────
// Removes the SQLite-side rows written by the demo seeders so "Clear demo data"
// leaves a genuinely empty book. Without this, posted journal entries with
// source_type='demo' survive the clear and silently contaminate the trial
// balance, P&L and balance sheet once real invoices are entered.
//
// Deliberately conservative: only rows that carry an unambiguous demo marker are
// removed. Anything the user could plausibly have created by hand is left alone.
// kv_store key the demo loader must set (to '1') when it fills a company with demo
// data. Tables below with no per-row demo marker are only emptied when it is set.
const DEMO_COMPANY_KEY = 'balanceiq-demo-company';
// Where a company stands for the demo tools: whether it was filled by the demo
// loader, and whether it holds books that are not demo data. Loading a demo
// refuses a company with real books; clearing refuses one that is not a demo.
function demoCompanyStatus(_db) {
  const db = _db || getDb();
  const kv = (k) => { try { return db.prepare('SELECT value FROM kv_store WHERE key = ?').get(k)?.value ?? null; } catch (_) { return null; } };
  const n = (sql) => { try { return db.prepare(sql).get().n; } catch (_) { return 0; } };
  const filled = (k) => { try { const v = JSON.parse(kv(k) || 'null'); return Array.isArray(v) ? v.length > 0 : !!v && Object.keys(v).length > 0; } catch (_) { return false; } };
  const isDemo = kv(DEMO_COMPANY_KEY) === '1';
  const hasBooks = n(`SELECT COUNT(*) AS n FROM bank_accounts`) > 0
    || n(`SELECT COUNT(*) AS n FROM supplier_bills`) > 0
    || n(`SELECT COUNT(*) AS n FROM journal_entries WHERE COALESCE(source_type,'') NOT IN ('demo','opening_balance')`) > 0
    || filled('dicann-fac-factures') || filled('dicann-fac-clients') || filled('dicann-v7');
  return { isDemo, hasRealData: hasBooks && !isDemo };
}

function demoPurgeSqlite(_db) {
  const db = _db || getDb();
  const removed = {};
  let isDemoCompany = false;
  try {
    isDemoCompany = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(DEMO_COMPANY_KEY)?.value === '1';
  } catch (_) { /* no kv_store: not flagged */ }
  const has = (name) => !!db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?`
  ).get(name);
  const del = (label, sql, ...params) => {
    if (!has(label.split('.')[0])) return;
    try { removed[label] = (removed[label] || 0) + db.prepare(sql).run(...params).changes; }
    catch (_) { /* table shape differs on older installs - skip, never abort the purge */ }
  };

  db.transaction(() => {
    // Journal lines first (FK child), then the demo entries themselves.
    // 'demo' = weekly sales/expense seed rows; 'opening_balance' = the seeded
    // opening entry. Both are created only by the demo seeder.
    if (has('journal_entries') && has('journal_lines')) {
      del('journal_lines',
        `DELETE FROM journal_lines WHERE entry_id IN (
           SELECT id FROM journal_entries WHERE source_type IN ('demo','opening_balance'))`);
      del('journal_entries',
        `DELETE FROM journal_entries WHERE source_type IN ('demo','opening_balance')`);
    }

    // The rest has no per-row demo marker, so deleting it would also delete real
    // books. It only runs for a company flagged as a demo company.
    if (!isDemoCompany) return;

    // Accounting seed tables - these are populated exclusively by the demo seeder.
    del('bank_transactions',      `DELETE FROM bank_transactions`);
    del('bank_statements',        `DELETE FROM bank_statements`);
    del('bank_accounts',          `DELETE FROM bank_accounts`);
    del('supplier_payments',      `DELETE FROM supplier_payments`);
    del('supplier_bills',         `DELETE FROM supplier_bills`);
    del('tax_periods',            `DELETE FROM tax_periods`);
    del('balance_sheet_snapshots',`DELETE FROM balance_sheet_snapshots`);
    // A period still carrying real entries stays; only empty ones go.
    del('accounting_periods',     `DELETE FROM accounting_periods WHERE id NOT IN (SELECT DISTINCT period_id FROM journal_entries)`);

    // Operational demo rows.
    del('waste_entries',      `DELETE FROM waste_entries`);
    del('recipe_ingredients', `DELETE FROM recipe_ingredients`);
    del('recipes',            `DELETE FROM recipes`);
    del('ingredients',        `DELETE FROM ingredients`);
    del('daily_snapshots',    `DELETE FROM daily_snapshots`);
    del('register_count_denominations', `DELETE FROM register_count_denominations`);
    del('safe_drop_events',   `DELETE FROM safe_drop_events`);
    del('register_closures',  `DELETE FROM register_closures`);
    del('close_approvals',    `DELETE FROM close_approvals`);
    del('close_exceptions',   `DELETE FROM close_exceptions`);
    del('close_sessions',     `DELETE FROM close_sessions`);
    del('tip_pool_sessions',  `DELETE FROM tip_pool_sessions`);

    // Forecast tables, each guarded individually - a partial schema (restored
    // backup, test fixture) must not abort the whole purge.
    del('forecast_daily_sales', `DELETE FROM forecast_daily_sales`);
    del('forecast_products',    `DELETE FROM forecast_products`);
    del('forecast_weather',     `DELETE FROM forecast_weather`);
    del('learned_patterns',     `DELETE FROM learned_patterns`);
    del('learning_insights',    `DELETE FROM learning_insights`);
    del('prediction_accuracy',  `DELETE FROM prediction_accuracy`);
    // The company is empty now, so it stops being a demo company.
    db.prepare('DELETE FROM kv_store WHERE key = ?').run(DEMO_COMPANY_KEY);
  })();

  if (!isDemoCompany) return { ok: false, error: 'not_demo_company', removed };
  return { ok: true, removed };
}

// ── FORECAST: Products ──
function forecastProductsGetAll(_db) {
  return (_db || getDb()).prepare('SELECT * FROM forecast_products ORDER BY category, name').all();
}
function forecastProductUpsert(p) {
  getDb().prepare(`
    INSERT INTO forecast_products (id, name, category, base_quantity, shelf_life_days, weather_sensitivity, active, notes, unit_cost, sell_price, recipe_id)
    VALUES (@id, @name, @category, @base_quantity, @shelf_life_days, @weather_sensitivity, @active, @notes, @unit_cost, @sell_price, @recipe_id)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, category=excluded.category, base_quantity=excluded.base_quantity,
      shelf_life_days=excluded.shelf_life_days, weather_sensitivity=excluded.weather_sensitivity,
      active=excluded.active, notes=excluded.notes,
      unit_cost=excluded.unit_cost, sell_price=excluded.sell_price, recipe_id=excluded.recipe_id
  `).run({ unit_cost: null, sell_price: null, recipe_id: null, ...p });
  return true;
}

// ── FORECAST: Daily Sales ──
function forecastSalesGetForDate(date) {
  return getDb().prepare('SELECT * FROM forecast_daily_sales WHERE date = ?').all(date);
}
function forecastSalesGetForProduct(productId, limit = 90) {
  return getDb().prepare('SELECT * FROM forecast_daily_sales WHERE product_id = ? ORDER BY date DESC LIMIT ?').all(productId, limit);
}
function forecastSalesGetRange(dateFrom, dateTo) {
  return getDb().prepare('SELECT * FROM forecast_daily_sales WHERE date >= ? AND date <= ? ORDER BY date').all(dateFrom, dateTo);
}
function forecastSalesUpsert(record) {
  getDb().prepare(`
    INSERT INTO forecast_daily_sales (id, product_id, date, quantity_made, quantity_sold, quantity_remaining, stockout, source)
    VALUES (@id, @product_id, @date, @quantity_made, @quantity_sold, @quantity_remaining, @stockout, @source)
    ON CONFLICT(product_id, date) DO UPDATE SET
      quantity_made=excluded.quantity_made, quantity_sold=excluded.quantity_sold,
      quantity_remaining=excluded.quantity_remaining, stockout=excluded.stockout,
      source=excluded.source, entered_at=datetime('now','localtime')
  `).run(record);
  return true;
}
function forecastSalesDeleteForDate(date) {
  getDb().prepare('DELETE FROM forecast_daily_sales WHERE date = ?').run(date);
  return true;
}

// ── FORECAST: Import log ──
function forecastImportsGetAll() {
  return getDb().prepare('SELECT * FROM forecast_imports ORDER BY imported_at DESC').all();
}
function forecastImportLog(record) {
  const info = getDb().prepare(
    'INSERT INTO forecast_imports (filename, target_date, record_count, replaced) VALUES (?, ?, ?, ?)'
  ).run(record.filename, record.target_date, record.record_count, record.replaced ? 1 : 0);
  return info.lastInsertRowid;
}
function forecastImportDelete(id) {
  getDb().prepare('DELETE FROM forecast_imports WHERE id = ?').run(id);
  return true;
}
function forecastImportMarkReplaced(targetDate, replacedById) {
  getDb().prepare(
    'UPDATE forecast_imports SET replaced = 1, replaced_by = ? WHERE target_date = ? AND replaced = 0 AND id != ?'
  ).run(replacedById, targetDate, replacedById);
  return true;
}

// ── FORECAST: Weather ──
function forecastWeatherGetRange(dateFrom, dateTo) {
  return getDb().prepare('SELECT * FROM forecast_weather WHERE date >= ? AND date <= ?').all(dateFrom, dateTo);
}
function forecastWeatherUpsert(record) {
  getDb().prepare(`
    INSERT INTO forecast_weather (date, temp_max, temp_min, precipitation, weather_code, source, fetched_at)
    VALUES (@date, @temp_max, @temp_min, @precipitation, @weather_code, @source, datetime('now','localtime'))
    ON CONFLICT(date) DO UPDATE SET
      temp_max=excluded.temp_max, temp_min=excluded.temp_min,
      precipitation=excluded.precipitation, weather_code=excluded.weather_code,
      source=excluded.source, fetched_at=datetime('now','localtime')
  `).run(record);
  return true;
}

// ── FORECAST: CSV Mappings ──
function forecastCsvMappingsGetAll() {
  return getDb().prepare('SELECT * FROM forecast_csv_mappings ORDER BY created_at DESC').all();
}
function forecastCsvMappingSave(mapping) {
  getDb().prepare(`
    INSERT INTO forecast_csv_mappings (id, name, mapping) VALUES (@id, @name, @mapping)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, mapping=excluded.mapping
  `).run(mapping);
  return true;
}

// ── Learned Patterns ──
function learnedPatternsGetAll() {
  return getDb().prepare("SELECT * FROM learned_patterns").all();
}
function learnedPatternUpsert(p) {
  getDb().prepare(`INSERT INTO learned_patterns (id,pattern_type,entity,key,value,confidence,sample_size,last_updated)
    VALUES (@id,@pattern_type,@entity,@key,@value,@confidence,@sample_size,datetime('now','localtime'))
    ON CONFLICT(pattern_type,entity,key) DO UPDATE SET
      value=excluded.value, confidence=excluded.confidence,
      sample_size=excluded.sample_size, last_updated=excluded.last_updated`).run(p);
  return true;
}

// ── Prediction Accuracy ──
function predAccuracyGetAll() {
  return getDb().prepare("SELECT * FROM prediction_accuracy ORDER BY date DESC").all();
}
function predAccuracyGetForProduct(productId) {
  return getDb().prepare("SELECT * FROM prediction_accuracy WHERE product_id=? ORDER BY date DESC LIMIT 60").all(productId);
}
function predAccuracyUpsert(r) {
  getDb().prepare(`INSERT INTO prediction_accuracy (id,product_id,date,predicted,actual,error_pct)
    VALUES (@id,@product_id,@date,@predicted,@actual,@error_pct)
    ON CONFLICT(product_id,date) DO UPDATE SET
      predicted=COALESCE(excluded.predicted,predicted),
      actual=COALESCE(excluded.actual,actual),
      error_pct=excluded.error_pct`).run(r);
  return true;
}

// ── Learning Insights ──
function insightsGetAll() {
  return getDb().prepare("SELECT * FROM learning_insights ORDER BY read ASC, CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 WHEN 'suggestion' THEN 2 ELSE 3 END ASC, financial_impact DESC NULLS LAST, created_at DESC").all();
}
function insightsGetUnreadCount() {
  return getDb().prepare("SELECT COUNT(*) as count FROM learning_insights WHERE read=0").get().count;
}
function insightUpsert(ins) {
  getDb().prepare(`INSERT OR IGNORE INTO learning_insights (id,type,entity,message_fr,message_en,severity,read,financial_impact)
    VALUES (@id,@type,@entity,@message_fr,@message_en,@severity,0,@financial_impact)`).run(ins);
  return true;
}
function insightMarkRead(id) {
  getDb().prepare("UPDATE learning_insights SET read=1 WHERE id=?").run(id);
  return true;
}
function insightMarkAllRead() {
  getDb().prepare("UPDATE learning_insights SET read=1").run();
  return true;
}

// ── Checklist Templates ──
function checklistTemplatesGetAll() {
  return getDb().prepare('SELECT * FROM checklist_templates ORDER BY sort_order ASC, id ASC').all();
}
function checklistTemplateUpsert(t) {
  if (t.id) {
    getDb().prepare(`UPDATE checklist_templates SET title_fr=@title_fr, title_en=@title_en, required=@required, frequency=@frequency, category=@category, sort_order=@sort_order, active=@active WHERE id=@id`).run(t);
  } else {
    getDb().prepare(`INSERT INTO checklist_templates (title_fr,title_en,required,frequency,category,sort_order,active) VALUES (@title_fr,@title_en,@required,@frequency,@category,@sort_order,@active)`).run(t);
  }
  return true;
}
function checklistTemplateDelete(id) {
  getDb().prepare('UPDATE checklist_templates SET active=0 WHERE id=?').run(id);
  return true;
}

// ── Checklist Entries ──
function checklistEntriesGetForDate(date) {
  return getDb().prepare('SELECT * FROM checklist_entries WHERE date=?').all(date);
}
function checklistEntriesGetRange(dateFrom, dateTo) {
  return getDb().prepare('SELECT * FROM checklist_entries WHERE date>=? AND date<=? ORDER BY date').all(dateFrom, dateTo);
}
function checklistEntryUpsert(entry) {
  getDb().prepare(`
    INSERT INTO checklist_entries (template_id,date,completed,completed_by,completed_at,notes)
    VALUES (@template_id,@date,@completed,@completed_by,@completed_at,@notes)
    ON CONFLICT(template_id,date) DO UPDATE SET
      completed=excluded.completed, completed_by=excluded.completed_by,
      completed_at=excluded.completed_at, notes=excluded.notes
  `).run(entry);
  return true;
}

// ── Ingredients (Recipe Costing Products) ──
function ingredientsGetAll(_db) {
  return (_db || getDb()).prepare('SELECT * FROM ingredients WHERE active=1 ORDER BY category, name_fr').all();
}
function localDateToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// Saves an ingredient. When the caller gives the price of a purchase unit
// (pack_price_cents) and what it holds (pack_qty, pack_unit), the unit price is
// computed HERE (the one place the division happens) and any current_unit_price
// sent is ignored. Returns the numeric id, or { ok:false, error } when refused.
// A real change of the unit price stamps last_price_update and adds a row to
// supplier_price_history.
function ingredientUpsert(p, _db) {
  const db = _db || getDb();
  const unit = p.default_unit || 'kg';
  const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const packCents = num(p.pack_price_cents);
  const packQty = num(p.pack_qty);
  const packMode = packCents > 0 && packQty > 0;

  let newPrice;
  if (packMode) {
    const raw = unitPriceFromPack({ packPriceCents: packCents, packQty, packUnit: p.pack_unit, unit });
    if (raw == null) return { ok: false, error: 'pack_units_incompatible' };
    newPrice = round6(raw);
  } else {
    const v = num(p.current_unit_price);
    newPrice = v !== null && Number.isFinite(v) ? v : null;
  }

  const existing = p.id ? db.prepare('SELECT current_unit_price, last_price_update FROM ingredients WHERE id=?').get(p.id) : null;
  const oldPrice = existing ? existing.current_unit_price : null;
  const changed = newPrice !== null && (oldPrice === null || oldPrice === undefined
    || round6(oldPrice) !== round6(newPrice));
  const today = localDateToday();
  let lastUpdate;
  if (changed) lastUpdate = today;
  else if (p.last_price_update !== undefined && p.last_price_update !== null) lastUpdate = p.last_price_update;
  else lastUpdate = existing ? existing.last_price_update : null;

  const row = {
    name_fr: p.name_fr, name_en: p.name_en || '', category: p.category || 'other', default_unit: unit,
    current_unit_price: newPrice, last_price_update: lastUpdate,
    supplier_id: p.supplier_id || '', sku: p.sku || '', notes: p.notes || '',
    active: p.active === undefined || p.active === null ? 1 : p.active,
    pack_price_cents: packMode ? Math.round(packCents) : null,
    pack_qty: packMode ? packQty : null,
    pack_unit: packMode ? (p.pack_unit || 'count') : null,
    pack_label: packMode ? (p.pack_label || null) : null,
    needs_verify: p.needs_verify ? 1 : 0,
  };

  let id;
  db.transaction(() => {
    if (p.id) {
      db.prepare(`UPDATE ingredients SET name_fr=@name_fr, name_en=@name_en, category=@category,
        default_unit=@default_unit, current_unit_price=@current_unit_price, last_price_update=@last_price_update,
        supplier_id=@supplier_id, sku=@sku, notes=@notes, active=@active,
        pack_price_cents=@pack_price_cents, pack_qty=@pack_qty, pack_unit=@pack_unit, pack_label=@pack_label,
        needs_verify=@needs_verify WHERE id=@id`).run({ ...row, id: p.id });
      id = p.id;
    } else {
      const info = db.prepare(`INSERT INTO ingredients (name_fr,name_en,category,default_unit,current_unit_price,last_price_update,supplier_id,sku,notes,active,
        pack_price_cents,pack_qty,pack_unit,pack_label,needs_verify)
        VALUES (@name_fr,@name_en,@category,@default_unit,@current_unit_price,@last_price_update,@supplier_id,@sku,@notes,@active,
        @pack_price_cents,@pack_qty,@pack_unit,@pack_label,@needs_verify)`).run(row);
      id = info.lastInsertRowid;
    }
    if (changed) {
      priceHistorySave({
        ingredient_id: id, supplier_name: p.supplier_name || 'manual', unit_price: newPrice,
        quantity: null, unit, invoice_date: today, invoice_ref: '',
      }, db);
    }
  })();
  return id;
}
function ingredientDelete(id) {
  getDb().prepare('UPDATE ingredients SET active=0 WHERE id=?').run(id);
  return true;
}

// ── Ingredient Aliases ──
function ingredientAliasesGetForIngredient(ingredientId) {
  return getDb().prepare('SELECT * FROM ingredient_aliases WHERE ingredient_id=? ORDER BY alias').all(ingredientId);
}
function ingredientAliasUpsert(a) {
  getDb().prepare(`INSERT INTO ingredient_aliases (ingredient_id, alias, supplier_id, match_count)
    VALUES (@ingredient_id, @alias, @supplier_id, @match_count)
    ON CONFLICT(alias, supplier_id) DO UPDATE SET match_count=excluded.match_count, ingredient_id=excluded.ingredient_id`).run(a);
  return true;
}
function ingredientAliasDelete(id) {
  getDb().prepare('DELETE FROM ingredient_aliases WHERE id=?').run(id);
  return true;
}
function ingredientAliasFindMatch(alias, supplierName) {
  // Try exact match with supplier first, then any supplier
  const row = getDb().prepare(
    `SELECT a.*, i.name_fr, i.name_en, i.category, i.default_unit, i.current_unit_price
     FROM ingredient_aliases a JOIN ingredients i ON a.ingredient_id=i.id
     WHERE (a.alias=? AND a.supplier_id=?) OR (a.alias=? AND a.supplier_id='')
     ORDER BY CASE WHEN a.supplier_id=? THEN 0 ELSE 1 END LIMIT 1`
  ).get(alias, supplierName||'', alias, supplierName||'');
  return row || null;
}

// ── Supplier Price History ──
function priceHistoryGetForIngredient(ingredientId, limit=20) {
  return getDb().prepare('SELECT * FROM supplier_price_history WHERE ingredient_id=? ORDER BY invoice_date DESC LIMIT ?').all(ingredientId, limit);
}
function priceHistoryGetLastPrice(ingredientId, supplierName) {
  return getDb().prepare(`SELECT * FROM supplier_price_history WHERE ingredient_id=? AND supplier_name=?
    ORDER BY invoice_date DESC LIMIT 1`).get(ingredientId, supplierName||'') || null;
}
function priceHistorySave(record, _db) {
  (_db || getDb()).prepare(`INSERT INTO supplier_price_history (ingredient_id, supplier_name, unit_price, quantity, unit, invoice_date, invoice_ref)
    VALUES (@ingredient_id, @supplier_name, @unit_price, @quantity, @unit, @invoice_date, @invoice_ref)`).run(record);
  return true;
}

// ── Recipes ──
function recipesGetAll(_db) {
  return (_db || getDb()).prepare('SELECT * FROM recipes WHERE active=1 ORDER BY category, name_fr').all();
}
function recipeUpsert(r, _db) {
  const db = _db || getDb();
  // Selling price in integer cents; callers that do not send it keep what is stored.
  const cents = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  const row = {
    name_fr: r.name_fr, name_en: r.name_en || '', category: r.category || 'main',
    yield_qty: r.yield_qty === undefined || r.yield_qty === null ? 1 : r.yield_qty,
    yield_unit: r.yield_unit || 'portions',
    active: r.active === undefined || r.active === null ? 1 : r.active,
    notes: r.notes || '',
    sell_price_cents: cents(r.sell_price_cents),
  };
  if (r.id) {
    if (r.sell_price_cents === undefined) {
      const cur = db.prepare('SELECT sell_price_cents FROM recipes WHERE id=?').get(r.id);
      row.sell_price_cents = cur ? cur.sell_price_cents : null;
    }
    db.prepare(`UPDATE recipes SET name_fr=@name_fr, name_en=@name_en, category=@category,
      yield_qty=@yield_qty, yield_unit=@yield_unit, active=@active, notes=@notes,
      sell_price_cents=@sell_price_cents WHERE id=@id`).run({ ...row, id: r.id });
    return r.id;
  } else {
    const info = db.prepare(`INSERT INTO recipes (name_fr,name_en,category,yield_qty,yield_unit,active,notes,sell_price_cents)
      VALUES (@name_fr,@name_en,@category,@yield_qty,@yield_unit,@active,@notes,@sell_price_cents)`).run(row);
    return info.lastInsertRowid;
  }
}
function recipeDelete(id) {
  getDb().prepare('UPDATE recipes SET active=0 WHERE id=?').run(id);
  return true;
}

// ── Recipe Ingredients ──
function recipeIngredientsGet(recipeId, _db) {
  return (_db || getDb()).prepare(`SELECT ri.*, i.name_fr, i.name_en, i.current_unit_price, i.default_unit, i.needs_verify, i.last_price_update
    FROM recipe_ingredients ri JOIN ingredients i ON ri.ingredient_id=i.id
    WHERE ri.recipe_id=?`).all(recipeId);
}
function recipeIngredientsSetAll(recipeId, ingredients, _db) {
  const db = _db || getDb();
  db.prepare('DELETE FROM recipe_ingredients WHERE recipe_id=?').run(recipeId);
  const ins = db.prepare(`INSERT INTO recipe_ingredients (recipe_id, ingredient_id, quantity, unit, notes)
    VALUES (@recipe_id, @ingredient_id, @quantity, @unit, @notes)`);
  for (const ri of ingredients) ins.run({ ...ri, recipe_id: recipeId });
  return true;
}

// ── Invoice Line Items ──
function invoiceLineItemsSave(items) {
  const ins = getDb().prepare(`INSERT INTO invoice_line_items
    (invoice_ref, invoice_date, supplier_name, raw_description, quantity, unit, unit_price, extended_price, ingredient_id, match_status)
    VALUES (@invoice_ref, @invoice_date, @supplier_name, @raw_description, @quantity, @unit, @unit_price, @extended_price, @ingredient_id, @match_status)`);
  for (const item of items) ins.run(item);
  return true;
}
function invoiceLineItemsGetForInvoice(invoiceRef) {
  return getDb().prepare('SELECT * FROM invoice_line_items WHERE invoice_ref=? ORDER BY id').all(invoiceRef);
}
function invoiceLineItemsGetRecent(limit=50) {
  return getDb().prepare(`SELECT li.*, i.name_fr FROM invoice_line_items li
    LEFT JOIN ingredients i ON li.ingredient_id=i.id
    ORDER BY li.invoice_date DESC, li.id DESC LIMIT ?`).all(limit);
}

// ── Tip Pooling ──
function tipPoolConfigGet() {
  return getDb().prepare('SELECT * FROM tip_pool_config WHERE id=1').get() || { id:1, method:'equal', manager_included:0, roles:'[]', notes:'' };
}
function tipPoolConfigSave(cfg) {
  getDb().prepare(`INSERT INTO tip_pool_config (id,method,manager_included,roles,notes) VALUES (1,@method,@manager_included,@roles,@notes)
    ON CONFLICT(id) DO UPDATE SET method=excluded.method, manager_included=excluded.manager_included, roles=excluded.roles, notes=excluded.notes`).run(cfg);
  return true;
}
function tipPoolSessionGet(date) {
  return getDb().prepare('SELECT * FROM tip_pool_sessions WHERE date=?').get(date) || null;
}
function tipPoolSessionGetRange(dateFrom, dateTo) {
  return getDb().prepare('SELECT * FROM tip_pool_sessions WHERE date>=? AND date<=? ORDER BY date DESC').all(dateFrom, dateTo);
}
function tipPoolSessionSave(session) {
  getDb().prepare(`INSERT INTO tip_pool_sessions (date,total_tips,method_used,distributions,finalized,finalized_by)
    VALUES (@date,@total_tips,@method_used,@distributions,@finalized,@finalized_by)
    ON CONFLICT(date) DO UPDATE SET total_tips=excluded.total_tips, method_used=excluded.method_used,
      distributions=excluded.distributions, finalized=excluded.finalized, finalized_by=excluded.finalized_by`).run(session);
  return true;
}

function searchWasteEntries(query, limit = 5) {
  try {
    const q = `%${query.toLowerCase()}%`;
    return getDb().prepare(`
      SELECT w.id, w.date, w.category, w.reason, w.notes, w.quantity, w.unit, w.dollar_value,
             i.name_fr, i.name_en
      FROM waste_entries w
      LEFT JOIN ingredients i ON i.id = w.ingredient_id
      WHERE lower(w.reason) LIKE ? OR lower(w.notes) LIKE ? OR lower(w.category) LIKE ?
         OR lower(i.name_fr) LIKE ? OR lower(i.name_en) LIKE ?
      ORDER BY w.date DESC
      LIMIT ?
    `).all(q, q, q, q, q, limit);
  } catch (_) { return []; }
}

// ── Food Waste ──
function wasteGetRange(dateFrom, dateTo) {
  return getDb().prepare('SELECT * FROM waste_entries WHERE date>=? AND date<=? ORDER BY date DESC, id DESC').all(dateFrom, dateTo);
}
function wasteSave(entry) {
  const db = getDb();
  if (entry.id) {
    db.prepare(`UPDATE waste_entries SET date=@date, ingredient_id=@ingredient_id, category=@category, quantity=@quantity, unit=@unit, reason=@reason, shift=@shift, unit_cost=@unit_cost, dollar_value=@dollar_value, notes=@notes WHERE id=@id`).run(entry);
    return entry.id;
  } else {
    const info = db.prepare(`INSERT INTO waste_entries (date,ingredient_id,category,quantity,unit,reason,shift,unit_cost,dollar_value,notes) VALUES (@date,@ingredient_id,@category,@quantity,@unit,@reason,@shift,@unit_cost,@dollar_value,@notes)`).run(entry);
    return info.lastInsertRowid;
  }
}
function wasteDelete(id) {
  getDb().prepare('DELETE FROM waste_entries WHERE id=?').run(id);
  return true;
}

// ── Écocontribution ──
function ecoItemsGetAll() {
  return getDb().prepare('SELECT * FROM packaging_items ORDER BY material_category, name_fr').all();
}
function ecoItemUpsert(item) {
  const db = getDb();
  if (item.id) {
    db.prepare(`UPDATE packaging_items SET name_fr=@name_fr,name_en=@name_en,material_category=@material_category,unit_weight_grams=@unit_weight_grams,supplier_id=@supplier_id,active=@active,notes=@notes WHERE id=@id`).run(item);
    return item.id;
  } else {
    return db.prepare(`INSERT INTO packaging_items (name_fr,name_en,material_category,unit_weight_grams,supplier_id,active,notes) VALUES (@name_fr,@name_en,@material_category,@unit_weight_grams,@supplier_id,@active,@notes)`).run(item).lastInsertRowid;
  }
}
function ecoItemDelete(id) {
  getDb().prepare('UPDATE packaging_items SET active=0 WHERE id=?').run(id);
  return true;
}
function ecoConfigGet() {
  return getDb().prepare('SELECT * FROM eco_config WHERE id=1').get() || {id:1,year:new Date().getFullYear(),takeout_percentage:80,dine_in_percentage:20,methodology_notes:'',num_quebec_locations:1};
}
function ecoConfigSave(cfg) {
  getDb().prepare(`INSERT INTO eco_config (id,year,takeout_percentage,dine_in_percentage,methodology_notes,num_quebec_locations) VALUES (1,@year,@takeout_percentage,@dine_in_percentage,@methodology_notes,@num_quebec_locations)
    ON CONFLICT(id) DO UPDATE SET year=excluded.year,takeout_percentage=excluded.takeout_percentage,dine_in_percentage=excluded.dine_in_percentage,methodology_notes=excluded.methodology_notes,num_quebec_locations=excluded.num_quebec_locations`).run(cfg);
  return true;
}
function ecoRatesGetForYear(year) {
  return getDb().prepare('SELECT * FROM eco_rates WHERE year=? ORDER BY material_category').all(year);
}
function ecoRateUpsert(rate) {
  getDb().prepare(`INSERT INTO eco_rates (year,material_category,rate_per_tonne,malus_percentage,recycled_credit_percentage) VALUES (@year,@material_category,@rate_per_tonne,@malus_percentage,@recycled_credit_percentage)
    ON CONFLICT(year,material_category) DO UPDATE SET rate_per_tonne=excluded.rate_per_tonne,malus_percentage=excluded.malus_percentage,recycled_credit_percentage=excluded.recycled_credit_percentage`).run(rate);
  return true;
}
function ecoUsageGetForYear(year) {
  return getDb().prepare('SELECT * FROM eco_usage WHERE year=?').all(year);
}
function ecoUsageUpsert(usage) {
  getDb().prepare(`INSERT INTO eco_usage (year,packaging_item_id,annual_units,source,location_id,notes) VALUES (@year,@packaging_item_id,@annual_units,@source,@location_id,@notes)
    ON CONFLICT(year,packaging_item_id,location_id) DO UPDATE SET annual_units=excluded.annual_units,source=excluded.source,notes=excluded.notes`).run(usage);
  return true;
}
function ecoUsageDelete(year, packaging_item_id, location_id) {
  getDb().prepare('DELETE FROM eco_usage WHERE year=? AND packaging_item_id=? AND location_id=?').run(year, packaging_item_id, location_id || 'all');
  return true;
}

// ── POS Scan Templates ───────────────────────────────────────────────────────
function posScanTemplatesGetAll() {
  return getDb().prepare('SELECT * FROM pos_scan_templates ORDER BY pos_system, created_at').all();
}
function posScanTemplateSave(tpl) {
  const db = getDb();
  if (tpl.id) {
    const existing = db.prepare('SELECT id FROM pos_scan_templates WHERE id=?').get(tpl.id);
    if (existing) {
      db.prepare(`UPDATE pos_scan_templates SET pos_system=@pos_system, pos_version=@pos_version, language=@language, patterns=@patterns, metadata=@metadata, is_community=@is_community, uploaded=@uploaded, updated_at=datetime('now','localtime') WHERE id=@id`).run(tpl);
      return tpl.id;
    }
  }
  db.prepare(`INSERT INTO pos_scan_templates (id,pos_system,pos_version,language,patterns,metadata,is_community,uploaded) VALUES (@id,@pos_system,@pos_version,@language,@patterns,@metadata,@is_community,@uploaded)`).run(tpl);
  return tpl.id;
}
function posScanTemplateDelete(id) {
  getDb().prepare('DELETE FROM pos_scan_templates WHERE id=?').run(id);
  return true;
}
function posScanTemplateMarkUploaded(id) {
  getDb().prepare("UPDATE pos_scan_templates SET uploaded=1, updated_at=datetime('now','localtime') WHERE id=?").run(id);
  return true;
}

// ── POS Scan History ─────────────────────────────────────────────────────────
function posScanHistorySave(entry) {
  return getDb().prepare(`INSERT INTO pos_scan_history (date_key,caisse_index,template_id,raw_text,extracted_values,applied_values,corrections_made,scan_source,ocr_engine) VALUES (@date_key,@caisse_index,@template_id,@raw_text,@extracted_values,@applied_values,@corrections_made,@scan_source,@ocr_engine)`).run(entry).lastInsertRowid;
}
function posScanHistoryGetRecent(limit = 30) {
  return getDb().prepare('SELECT id,date_key,caisse_index,template_id,extracted_values,applied_values,corrections_made,scan_source,ocr_engine,created_at FROM pos_scan_history ORDER BY created_at DESC LIMIT ?').all(limit);
}
function posScanHistoryGetForDate(dateKey) {
  return getDb().prepare('SELECT * FROM pos_scan_history WHERE date_key=? ORDER BY created_at DESC').all(dateKey);
}

// ── Onboarding Checklist ───────────────────────────────────────────────────
function onboardingGetAll() {
  return getDb().prepare('SELECT item_key, completed, completed_at FROM onboarding_progress').all();
}
function onboardingMarkDone(itemKey) {
  getDb().prepare(
    "INSERT OR REPLACE INTO onboarding_progress (item_key, completed, completed_at) VALUES (?, 1, datetime('now','localtime'))"
  ).run(itemKey);
  return true;
}
function onboardingReset() {
  getDb().prepare('DELETE FROM onboarding_progress').run();
  return true;
}

// ── P&L Invoice History (Vendor Price Intelligence) ───────────────────────
// Records a bill entry so we can compare invoice amounts across time.
function plInvoiceHistoryRecord(record) {
  // record: {supplier_key, supplier_name, amount, bill_date, note, month_key, bill_id}
  getDb().prepare(
    `INSERT OR IGNORE INTO pl_invoice_history
      (supplier_key, supplier_name, amount, bill_date, note, month_key, bill_id)
      VALUES (@supplier_key, @supplier_name, @amount, @bill_date, @note, @month_key, @bill_id)`
  ).run(record);
  return true;
}
// Returns the most recent recorded bill for a supplier_key (excluding current bill_id).
function plInvoiceHistoryGetLast(supplierKey, excludeBillId) {
  return getDb().prepare(
    `SELECT * FROM pl_invoice_history WHERE supplier_key=? AND bill_id!=?
     ORDER BY recorded_at DESC, id DESC LIMIT 1`
  ).get(supplierKey, excludeBillId || '') || null;
}
// Returns the last N bills for a supplier_key (most recent first).
function plInvoiceHistoryGetRecent(supplierKey, limit) {
  return getDb().prepare(
    `SELECT * FROM pl_invoice_history WHERE supplier_key=? ORDER BY recorded_at DESC, id DESC LIMIT ?`
  ).all(supplierKey, limit || 5);
}

// ── Upgrade Prompt Dismissals ──────────────────────────────────────────────
// Returns the ISO timestamp when the prompt was last dismissed, or null.
function upgradePromptGetDismissedAt(key) {
  const row = getDb().prepare('SELECT dismissed_at FROM upgrade_prompt_dismissals WHERE prompt_key = ?').get(key);
  return row ? row.dismissed_at : null;
}

// Records a dismissal (upsert - replaces any previous timestamp).
function upgradePromptDismiss(key) {
  getDb().prepare(
    "INSERT OR REPLACE INTO upgrade_prompt_dismissals (prompt_key, dismissed_at) VALUES (?, datetime('now','localtime'))"
  ).run(key);
  return true;
}

// ── Global Search ─────────────────────────────────────────────────────────────
// FTS5 is used for SQLite-backed tables; kv_store data is filtered in main.js.
function _safeFtsQuery(raw) {
  // Strip FTS5 special characters to avoid query syntax errors
  return (raw || '').replace(/["*()\-:^]/g, ' ').trim();
}

function searchIngredients(raw, limit = 6) {
  const safe = _safeFtsQuery(raw);
  if (!safe) return [];
  const q = safe.split(/\s+/).filter(Boolean).map(w => `${w}*`).join(' ');
  try {
    return getDb().prepare(`
      SELECT i.id, i.name_fr, i.name_en, i.category, i.current_unit_price, i.default_unit
      FROM fts_ingredients
      JOIN ingredients i ON fts_ingredients.rowid = i.id
      WHERE fts_ingredients MATCH ?
      ORDER BY rank LIMIT ?
    `).all(q, limit);
  } catch (_) {
    // FTS5 query parse error - fall back to LIKE
    return getDb().prepare(
      `SELECT id, name_fr, name_en, category, current_unit_price, default_unit
       FROM ingredients WHERE name_fr LIKE ? OR COALESCE(name_en,'') LIKE ? LIMIT ?`
    ).all(`%${safe}%`, `%${safe}%`, limit);
  }
}

function searchForecastProducts(raw, limit = 6) {
  const safe = _safeFtsQuery(raw);
  if (!safe) return [];
  const q = safe.split(/\s+/).filter(Boolean).map(w => `${w}*`).join(' ');
  try {
    return getDb().prepare(`
      SELECT fp.id, fp.name, fp.category
      FROM fts_forecast_products
      JOIN forecast_products fp ON fts_forecast_products.fp_id = fp.id
      WHERE fts_forecast_products MATCH ?
      ORDER BY rank LIMIT ?
    `).all(q, limit);
  } catch (_) {
    return getDb().prepare(
      `SELECT id, name, category FROM forecast_products WHERE name LIKE ? LIMIT ?`
    ).all(`%${safe}%`, limit);
  }
}

function searchHistoryGet(limit = 5) {
  try {
    return getDb().prepare(
      'SELECT id, query, result_type, result_id, searched_at FROM search_history ORDER BY searched_at DESC LIMIT ?'
    ).all(limit);
  } catch (_) { return []; }
}

function searchHistorySave(query, result_type, result_id) {
  try {
    getDb().prepare(
      `INSERT INTO search_history (query, result_type, result_id) VALUES (?, ?, ?)`
    ).run(query || '', result_type || null, result_id || null);
    getDb().prepare(
      `DELETE FROM search_history WHERE id NOT IN (SELECT id FROM search_history ORDER BY searched_at DESC LIMIT 20)`
    ).run();
  } catch (_) {}
}

function storageGetByPrefix(prefix) {
  try {
    return getDb().prepare("SELECT key, value FROM kv_store WHERE key LIKE ?").all(prefix + '%');
  } catch (_) { return []; }
}

// ── Chart of Accounts ─────────────────────────────────────────────────────────
function coaList() {
  return getDb().prepare(
    `SELECT id, account_number, name_fr, name_en, type, parent_account_id,
            is_contra, is_archived, is_system, is_simplified, tax_hint, created_at,
            COALESCE(itc_pct, 100) AS itc_pct, COALESCE(capex_watch, 0) AS capex_watch, gifi_code
     FROM chart_of_accounts
     ORDER BY account_number ASC`
  ).all();
}

function coaCreate({ account_number, name_fr, name_en, type, parent_account_id = null, is_contra = 0, is_simplified = 0, tax_hint = null }) {
  const existing = getDb().prepare('SELECT id FROM chart_of_accounts WHERE account_number = ?').get(account_number);
  if (existing) throw new Error(`ERR_ACCOUNT_NUMBER_TAKEN|${account_number}`);
  const info = getDb().prepare(
    `INSERT INTO chart_of_accounts (account_number, name_fr, name_en, type, parent_account_id, is_contra, is_simplified, tax_hint, is_system)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
  ).run(account_number, name_fr, name_en, type, parent_account_id, is_contra ? 1 : 0, is_simplified ? 1 : 0, tax_hint || null);
  return { id: info.lastInsertRowid };
}

function coaUpdate(id, fields) {
  const allowed = ['account_number', 'name_fr', 'name_en', 'type', 'parent_account_id', 'is_contra', 'is_simplified', 'tax_hint'];
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    if (allowed.includes(k)) { sets.push(`${k} = ?`); vals.push(v); }
  }
  if (!sets.length) return false;
  vals.push(id);
  getDb().prepare(`UPDATE chart_of_accounts SET ${sets.join(', ')} WHERE id = ? AND is_system = 0`).run(...vals);
  return true;
}

// The input tax claim rate is a policy the operator's accountant sets, not part of
// the account's structure, so unlike coaUpdate this reaches the seeded accounts
// too - 6810 is a system account, and refusing to let anyone change its rate would
// mean shipping one opinion about the restriction and no way to correct it.
function coaSetItcPct(id, pct, _db) {
  const db = _db || getDb();
  const n = Math.max(0, Math.min(100, Math.round(Number(pct))));
  if (!Number.isFinite(n)) return false;
  db.prepare(`UPDATE chart_of_accounts SET itc_pct = ? WHERE id = ?`).run(n, id);
  return true;
}

// The GIFI code of an account (CRA guide RC4088), or none. Only a code from the
// guide's list that an account may carry is kept: a total is worked out, never typed.
function coaSetGifi(id, code, _db) {
  const db = _db || getDb();
  const c = String(code ?? '').trim();
  if (c && !isAssignableGifi(c)) return { ok: false, error: 'unknown_gifi' };
  const done = db.prepare(`UPDATE chart_of_accounts SET gifi_code = ? WHERE id = ?`).run(c || null, id);
  return done.changes ? { ok: true, gifi_code: c || null } : { ok: false, error: 'not_found' };
}

// The standard chart's codes, for the accounts that have none: the accounts a
// restore brought back without their code, and the ones renamed before the
// codes existed. Only where the account still has its standard number and a
// type the code fits. Returns what it filled in, so the screen can show it.
function coaSuggestGifi(_db) {
  const db = _db || getDb();
  const filled = [];
  db.transaction(() => {
    for (const [number, , code] of GIFI_STANDARD) {
      const acct = db.prepare(
        `SELECT id, type FROM chart_of_accounts WHERE account_number=? AND gifi_code IS NULL AND COALESCE(is_archived, 0) = 0`
      ).get(number);
      if (!acct || !gifiFitsType(code, acct.type)) continue;
      db.prepare(`UPDATE chart_of_accounts SET gifi_code=? WHERE id=?`).run(code, acct.id);
      filled.push({ account_number: number, gifi_code: code });
    }
  })();
  return { ok: true, filled };
}

// A name is a label, not structure. The seeded chart is written for a restaurant
// - "Ventes - repas", "Achats - nourriture", "Equipement de cuisine" - and every
// one of those is wrong for a manufacturer, a consultancy or anyone earning
// royalties. coaUpdate refuses system accounts because the number and the type
// are load-bearing: code posts invoices to '4000' and receivables to '1100' by
// number, and a report groups by type. Renaming touches neither, so it is allowed
// everywhere. Refusing it just meant living with someone else's vocabulary.
function coaRename(id, { name_fr, name_en }, _db) {
  const db = _db || getDb();
  const fr = String(name_fr ?? '').trim();
  const en = String(name_en ?? '').trim();
  if (!fr && !en) return false;
  db.prepare(`UPDATE chart_of_accounts SET name_fr = ?, name_en = ? WHERE id = ?`)
    .run(fr || en, en || fr, id);
  return true;
}

// An account still in use cannot be hidden: it must hold no balance and no
// unpaid supplier bill must be headed for it.
function coaArchive(id, _db) {
  const db = _db || getDb();
  const bal = db.prepare(
    `SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) AS b, COUNT(*) AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE jl.account_id = ? AND je.status = 'posted'`
  ).get(id);
  if (bal && bal.b !== 0) throw new Error('ERR_COA_IN_USE');
  const bills = db.prepare(
    `SELECT COUNT(*) AS n FROM supplier_bills WHERE coa_account_id = ? AND COALESCE(paid, 0) = 0`
  ).get(id);
  if (bills && bills.n > 0) throw new Error('ERR_COA_IN_USE');
  db.prepare(`UPDATE chart_of_accounts SET is_archived = 1 WHERE id = ?`).run(id);
  return true;
}

function coaUnarchive(id) {
  getDb().prepare(`UPDATE chart_of_accounts SET is_archived = 0 WHERE id = ?`).run(id);
  return true;
}

const COA_TYPES = ['asset', 'liability', 'equity', 'revenue', 'cogs', 'expense'];

// A chart of accounts from CSV: account_number, name_fr, name_en, type, tax_hint.
// Splitting on every comma shifted the columns of any name holding one ("Repas,
// représentation"), and an unknown type went straight into the chart.
// The column order is the one this app exports, and a file from anywhere else
// will not match it. columnMap lets the operator say which column is which,
// exactly as the bank statement import does.
const COA_COLUMN_ROLES = ['account_number', 'name_fr', 'name_en', 'type', 'tax_hint'];

function coaImportCSV(csvString, _db, columnMap) {
  const db = _db || getDb();
  const { rows: records, headers } = (() => {
    const { rows: all } = parseCsvLines(csvString);
    if (!all.length) return { rows: [], headers: [] };
    const guessedHeader = all[0].some(c => /account_number|numero|numéro|type/i.test(c));
    const isHeader = (columnMap && typeof columnMap.hasHeader === 'boolean') ? columnMap.hasHeader : guessedHeader;
    const at = (cols, role, fallback) => {
      const idx = columnMap && Number.isInteger(columnMap[role]) ? columnMap[role] : fallback;
      return idx >= 0 ? cols[idx] : undefined;
    };
    return {
      headers: isHeader ? all[0] : [],
      rows: (isHeader ? all.slice(1) : all).map(cols => ({
        line: cols.join(','),
        cols: COA_COLUMN_ROLES.map((role, i) => at(cols, role, columnMap ? -1 : i)),
      })),
    };
  })();
  let created = 0, skipped = 0;
  const errors = [];
  const upsert = db.prepare(
    `INSERT OR IGNORE INTO chart_of_accounts (account_number, name_fr, name_en, type, tax_hint, is_system)
     VALUES (?, ?, ?, ?, ?, 0)`
  );
  db.transaction(() => {
    for (const { line, cols } of records) {
      const [account_number, name_fr, name_en, rawType, tax_hint] = cols;
      const type = String(rawType || '').trim().toLowerCase();
      if (!account_number || !name_fr || !type) {
        errors.push(`Ligne ignorée (données manquantes): ${line}`);
        skipped++;
        continue;
      }
      if (!COA_TYPES.includes(type)) {
        errors.push(`${account_number}: type inconnu "${rawType}" (${COA_TYPES.join(', ')})`);
        skipped++;
        continue;
      }
      try {
        const info = upsert.run(account_number, name_fr, name_en || name_fr, type, tax_hint || null);
        if (info.changes > 0) created++; else skipped++;
      } catch (e) {
        errors.push(`${account_number}: ${e.message}`);
        skipped++;
      }
    }
  })();
  return { created, skipped, errors, headerRow: headers.length > 0 };
}

function coaExportCSV() {
  const rows = coaList();
  const header = 'account_number,name_fr,name_en,type,tax_hint,is_simplified,is_system';
  const lines = rows.map(r =>
    [r.account_number, r.name_fr, r.name_en, r.type, r.tax_hint || '', r.is_simplified, r.is_system].map(csvField).join(',')
  );
  return [header, ...lines].join('\n');
}

// Returns keyword-matched COA suggestions for a list of category/expense names.
// The keywords and their accounts are in src/utils/coaKeywords.mjs.
function coaMappingSuggestions(categoryNames) {
  const accounts = coaList().filter(a => !a.is_archived);
  const byNumber = {};
  for (const a of accounts) byNumber[a.account_number] = a;
  const suggestions = {};
  for (const name of (categoryNames || [])) {
    const matched = suggestAccountNumber(name);
    if (matched && byNumber[matched]) {
      suggestions[name] = { account_number: matched, name_fr: byNumber[matched].name_fr };
    }
  }
  return suggestions;
}

// ── General Ledger Core ───────────────────────────────────────────────────────

function _nextEntryNumber(db, fiscalYear) {
  const row = db.prepare(
    `SELECT entry_number FROM journal_entries
     WHERE entry_number LIKE ? ORDER BY entry_number DESC LIMIT 1`
  ).get(`JE-${fiscalYear}-%`);
  if (!row) return `JE-${fiscalYear}-000001`;
  const seq = parseInt(row.entry_number.split('-')[2], 10) + 1;
  return `JE-${fiscalYear}-${String(seq).padStart(6, '0')}`;
}

function _getDeviceUuid(_db) {
  if (_db) {
    const row = _db.prepare('SELECT value FROM kv_store WHERE key = ?').get('balanceiq-device-id');
    if (row) return row.value;
    const id = crypto.randomUUID();
    _db.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)').run('balanceiq-device-id', id);
    return id;
  }
  return getDeviceId();
}

// Returns or auto-creates the open monthly period for a given date.
function _ensurePeriod(db, entryDate, locationId = null) {
  const d = new Date(entryDate);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const start = `${year}-${month}-01`;
  const lastDay = new Date(year, d.getUTCMonth() + 1, 0).getDate();
  const end = `${year}-${month}-${String(lastDay).padStart(2, '0')}`;
  let period = db.prepare(
    `SELECT * FROM accounting_periods WHERE period_type='month' AND start_date=? AND end_date=? AND (location_id IS ? OR location_id=?)`
  ).get(start, end, locationId, locationId);
  if (!period) {
    const info = db.prepare(
      `INSERT OR IGNORE INTO accounting_periods (period_type, fiscal_year, start_date, end_date, status, location_id)
       VALUES ('month', ?, ?, ?, 'open', ?)`
    ).run(year, start, end, locationId);
    period = db.prepare(`SELECT * FROM accounting_periods WHERE id=?`).get(info.lastInsertRowid || db.prepare(
      `SELECT id FROM accounting_periods WHERE period_type='month' AND start_date=? AND end_date=?`
    ).get(start, end).id);
    if (!period) period = db.prepare(
      `SELECT * FROM accounting_periods WHERE period_type='month' AND start_date=? AND end_date=?`
    ).get(start, end);
  }
  return period;
}

// Draft: save entry + lines without posting (no balance check).
function glDraftEntry({ entry_date, description, source_type = 'manual', source_id = null, lines = [], location_id = null, entry_kind = null }, _db) {
  const db = _db || getDb();
  const uuid = _getDeviceUuid(_db);
  const year = new Date(entry_date).getUTCFullYear();
  const period = _ensurePeriod(db, entry_date, location_id);
  // A closed period takes no new entry, draft included: a draft written there
  // could never be posted, and a stray draft blocks the year from closing.
  if (period && period.status === 'closed') throw new Error('ERR_PERIOD_CLOSED_POST');
  const entryNumber = _nextEntryNumber(db, year);

  return db.transaction(() => {
    const { lastInsertRowid: entryId } = db.prepare(
      `INSERT INTO journal_entries (entry_number, entry_date, period_id, description, source_type, source_id, status, device_uuid, location_id, entry_kind)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`
    ).run(entryNumber, entry_date, period.id, description || null, source_type, source_id || null, uuid, location_id || null, entryKindOf(entry_kind));

    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      db.prepare(
        `INSERT INTO journal_lines (entry_id, line_number, account_id, debit_cents, credit_cents, memo, location_id, contact_id, tax_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(entryId, i + 1, l.account_id, l.debit_cents || 0, l.credit_cents || 0, l.memo || null, l.location_id || null, l.contact_id || null, l.tax_code || null);
    }
    return { entryId, entryNumber };
  })();
}

// Update a draft entry's lines (replaces all lines).
function glUpdateDraft(entryId, { entry_date, description, lines = [], entry_kind }, _db) {
  const db = _db || getDb();
  const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(entryId);
  if (!entry) throw new Error('ERR_ENTRY_NOT_FOUND');
  if (entry.status !== 'draft') throw new Error('ERR_ENTRY_NOT_DRAFT');
  // Moving a draft into a closed period would get round the close.
  let periodId = entry.period_id;
  if (entry_date && entry_date !== entry.entry_date) {
    const target = _ensurePeriod(db, entry_date, entry.location_id);
    if (target && target.status === 'closed') throw new Error('ERR_PERIOD_CLOSED_POST');
    if (target) periodId = target.id;
  }

  return db.transaction(() => {
    const updates = [];
    const vals = [];
    if (entry_date) { updates.push('entry_date=?', 'period_id=?'); vals.push(entry_date, periodId); }
    if (description !== undefined) { updates.push('description=?'); vals.push(description || null); }
    if (entry_kind !== undefined) { updates.push('entry_kind=?'); vals.push(entryKindOf(entry_kind)); }
    if (updates.length) { vals.push(entryId); db.prepare(`UPDATE journal_entries SET ${updates.join(',')} WHERE id=?`).run(...vals); }

    db.prepare(`DELETE FROM journal_lines WHERE entry_id=?`).run(entryId);
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      db.prepare(
        `INSERT INTO journal_lines (entry_id, line_number, account_id, debit_cents, credit_cents, memo, location_id, contact_id, tax_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(entryId, i + 1, l.account_id, l.debit_cents || 0, l.credit_cents || 0, l.memo || null, l.location_id || null, l.contact_id || null, l.tax_code || null);
    }
    return true;
  })();
}

// Post: validate balance, flip status to posted.
function glPostEntry(entryId, _db) {
  const db = _db || getDb();
  const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(entryId);
  if (!entry) throw new Error('ERR_ENTRY_NOT_FOUND');
  if (entry.status === 'posted') throw new Error('ERR_ENTRY_ALREADY_POSTED');
  if (entry.status === 'reversed') throw new Error('ERR_ENTRY_REVERSED');

  const period = db.prepare(`SELECT * FROM accounting_periods WHERE id=?`).get(entry.period_id);
  if (period && period.status === 'closed') throw new Error('ERR_PERIOD_CLOSED_POST');

  // An opening_balance entry must be unique per location - re-running a migration
  // or user error must never result in two opening balance postings.
  if (entry.source_type === 'opening_balance') {
    const existing = db.prepare(
      `SELECT id FROM journal_entries
       WHERE source_type='opening_balance' AND status='posted'
         AND (location_id IS ? OR location_id=?) AND id != ?`
    ).get(entry.location_id, entry.location_id, entryId);
    if (existing) throw new Error('ERR_OPENING_BALANCE_EXISTS');
  }

  const lines = db.prepare(`SELECT * FROM journal_lines WHERE entry_id=?`).all(entryId);
  if (!lines.length) throw new Error('ERR_ENTRY_NO_LINES');

  const totalDebits = lines.reduce((s, l) => s + l.debit_cents, 0);
  const totalCredits = lines.reduce((s, l) => s + l.credit_cents, 0);
  if (totalDebits !== totalCredits) {
    throw new Error(`ERR_ENTRY_UNBALANCED|${totalDebits}|${totalCredits}`);
  }

  const now = new Date().toISOString();
  const uuid = _getDeviceUuid(_db);
  db.prepare(
    `UPDATE journal_entries SET status='posted', posted_at=?, posted_by_device_uuid=?, posting_date=? WHERE id=?`
  ).run(now, uuid, now.slice(0, 10), entryId);

  return { entryNumber: entry.entry_number, postedAt: now };
}

// Reverse a posted entry: creates and immediately posts the mirror entry.
function glReverseEntry(entryId, reason, _db) {
  const db = _db || getDb();
  const orig = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(entryId);
  if (!orig) throw new Error('ERR_ENTRY_NOT_FOUND');
  if (orig.status !== 'posted') throw new Error('ERR_ENTRY_NOT_POSTED');
  if (orig.reversed_by_entry_id) throw new Error('ERR_ENTRY_ALREADY_REVERSED');

  const period = db.prepare(`SELECT * FROM accounting_periods WHERE id=?`).get(orig.period_id);
  if (period && period.status === 'closed') throw new Error('ERR_PERIOD_CLOSED_REVERSE');

  const origLines = db.prepare(`SELECT * FROM journal_lines WHERE entry_id=? ORDER BY line_number`).all(entryId);
  const now = new Date().toISOString();
  const today = now.slice(0, 10);
  // Date the reversal in the SAME period as the entry it cancels, whenever that
  // period is still open. Reversing an August entry always stamped it with
  // today's date, so an as-of-August trial balance showed the original without
  // its mirror - the correction appeared to have done nothing. A correction
  // belongs in the period it corrects; only a closed period forces it forward.
  const reversalDate = (period && period.status === 'closed') ? today : (orig.entry_date || today);
  const uuid = _getDeviceUuid(_db);
  const year = new Date(reversalDate).getUTCFullYear();
  const reversalPeriod = _ensurePeriod(db, reversalDate, orig.location_id);

  return db.transaction(() => {
    const revNumber = _nextEntryNumber(db, year);
    const { lastInsertRowid: revId } = db.prepare(
      `INSERT INTO journal_entries (entry_number, entry_date, period_id, description, source_type, source_id, status, posted_at, posted_by_device_uuid, posting_date, reverses_entry_id, reversal_reason, device_uuid, location_id, entry_kind)
       VALUES (?, ?, ?, ?, 'reversal', ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      revNumber, reversalDate, reversalPeriod.id,
      `Annulation de ${orig.entry_number}${reason ? ': ' + reason : ''}`,
      orig.source_id || null, now, uuid, reversalDate,
      entryId, reason || null, uuid, orig.location_id || null,
      // Undoing an adjusting entry is itself an adjustment.
      entryKindOf(orig.entry_kind)
    );

    for (let i = 0; i < origLines.length; i++) {
      const l = origLines[i];
      db.prepare(
        `INSERT INTO journal_lines (entry_id, line_number, account_id, debit_cents, credit_cents, memo, location_id, contact_id, tax_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(revId, i + 1, l.account_id, l.credit_cents, l.debit_cents, l.memo, l.location_id, l.contact_id, l.tax_code);
    }

    // Lines are in place and balanced - now the mirror can be posted.
    db.prepare(`UPDATE journal_entries SET status='posted' WHERE id=?`).run(revId);

    db.prepare(
      `UPDATE journal_entries SET status='reversed', reversed_by_entry_id=?, reversed_at=?, reversed_by_device_uuid=? WHERE id=?`
    ).run(revId, now, uuid, entryId);

    return { reversalId: revId, reversalNumber: revNumber };
  })();
}

// Correct: atomic reverse + new draft (caller posts the new draft after confirming lines).
function glCorrectEntry(entryId, newData, reason) {
  const { reversalId, reversalNumber } = glReverseEntry(entryId, reason || 'Correction');
  const { entryId: newEntryId, entryNumber: newEntryNumber } = glDraftEntry(newData);
  return { reversalId, reversalNumber, newEntryId, newEntryNumber };
}

function glDeleteDraft(entryId, _db) {
  const db = _db || getDb();
  const entry = db.prepare(`SELECT status FROM journal_entries WHERE id=?`).get(entryId);
  if (!entry) throw new Error('ERR_ENTRY_NOT_FOUND');
  if (entry.status !== 'draft') throw new Error('ERR_ENTRY_NOT_DRAFT_DELETE');
  db.prepare(`DELETE FROM journal_lines WHERE entry_id=?`).run(entryId);
  db.prepare(`DELETE FROM journal_entries WHERE id=?`).run(entryId);
  return true;
}

// Find a posted (or draft) entry created from a given source document. Used to
// keep posting idempotent: recording the same payment twice must not book the
// cash twice.
function glFindEntryBySource(sourceType, sourceId, _db) {
  const db = _db || getDb();
  return db.prepare(
    `SELECT * FROM journal_entries
     WHERE source_type=? AND source_id=? AND status IN ('draft','posted')
     ORDER BY id DESC LIMIT 1`
  ).get(sourceType, String(sourceId)) ?? null;
}

// What the ledger holds for every invoice that is posted: the receivable
// debited (1100) and the taxes credited (2100, 2110), in cents. Used to freeze
// the totals of invoices sent before totals were kept on the document. A
// reversed entry no longer counts. When an invoice has more than one posted
// entry, the latest wins.
function invoicePostedTotals(_db) {
  const db = _db || getDb();
  const rows = db.prepare(
    `SELECT je.id AS entry_id, je.source_id AS invoice_id, coa.account_number AS num,
            COALESCE(SUM(jl.debit_cents),0) AS debit, COALESCE(SUM(jl.credit_cents),0) AS credit
     FROM journal_entries je
     JOIN journal_lines jl ON jl.entry_id = je.id
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.source_type='invoice' AND je.status='posted' AND je.source_id IS NOT NULL
       AND coa.account_number IN ('1100','2100','2110')
     GROUP BY je.id, coa.account_number
     ORDER BY je.id`
  ).all();
  const byEntry = new Map();
  for (const r of rows) {
    let e = byEntry.get(r.entry_id);
    if (!e) { e = { invoiceId: String(r.invoice_id), totalCents: 0, tpsCents: 0, tvqCents: 0 }; byEntry.set(r.entry_id, e); }
    if (r.num === '1100') e.totalCents = r.debit - r.credit;
    else if (r.num === '2100') e.tpsCents = r.credit - r.debit;
    else if (r.num === '2110') e.tvqCents = r.credit - r.debit;
  }
  const out = {};
  for (const e of byEntry.values()) out[e.invoiceId] = { totalCents: e.totalCents, tpsCents: e.tpsCents, tvqCents: e.tvqCents };
  return out;
}

// Compares the stored documents with the ledger and reports every difference.
// Read-only. A sent invoice must be posted for its total, a draft or voided one
// must not be posted, every cash payment must be posted for its amount, and a
// credit note that counts must be posted. Pro forma invoices never reach the ledger.
function booksCheck(_db) {
  const conn = _db || getDb();
  const findings = [];
  const checked = { invoices: 0, payments: 0, creditNotes: 0 };
  // Latest posted entry per source, with what it debited on 1100 and in all.
  const postedBySource = (sourceType) => {
    const map = new Map();
    const rows = conn.prepare(
      `SELECT je.id AS entry_id, je.source_id AS source_id,
              COALESCE(SUM(CASE WHEN coa.account_number = '1100' THEN jl.debit_cents ELSE 0 END), 0) AS ar_debit,
              COALESCE(SUM(jl.debit_cents), 0) AS debit
       FROM journal_entries je
       LEFT JOIN journal_lines jl ON jl.entry_id = je.id
       LEFT JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.source_type = ? AND je.status = 'posted' AND je.source_id IS NOT NULL
       GROUP BY je.id ORDER BY je.id`
    ).all(sourceType);
    for (const r of rows) map.set(String(r.source_id), r);
    return map;
  };
  const invoiceEntries = postedBySource('invoice');
  const paymentEntries = postedBySource('payment');
  const creditEntries = postedBySource('credit_note');
  const add = (code, kind, doc, detail) => findings.push({ code, kind, numero: doc.numero ?? null, id: String(doc.id), detail: detail || {} });
  const notCounted = (d) => d.statut === 'Brouillon' || d.statut === 'Annulée';

  for (const inv of documentsList('facture', conn)) {
    if (inv.documentType === 'proforma') continue;
    checked.invoices++;
    const entry = invoiceEntries.get(String(inv.id));
    if (notCounted(inv)) {
      if (entry) add('draft_or_void_posted', 'invoice', inv, { entryId: entry.entry_id });
      continue;
    }
    if (!entry) { add('invoice_not_posted', 'invoice', inv); }
    else if (inv.totauxCents && Number.isFinite(inv.totauxCents.total) && Math.round(inv.totauxCents.total) !== entry.ar_debit) {
      add('invoice_total_differs', 'invoice', inv, { documentCents: Math.round(inv.totauxCents.total), ledgerCents: entry.ar_debit, entryId: entry.entry_id });
    }
    for (const p of (inv.paiements || [])) {
      // A deposit applied to the invoice is posted as a deposit, not as a payment.
      if (!isCashPayment(p) || p.appliedDeposit || !p.id) continue;
      const cents = Math.round((Number(p.montant) || 0) * 100);
      if (cents <= 0) continue;
      checked.payments++;
      const pe = paymentEntries.get(String(p.id));
      if (!pe) add('payment_not_posted', 'payment', { numero: inv.numero, id: p.id }, { amountCents: cents });
      else if (pe.debit !== cents) add('payment_amount_differs', 'payment', { numero: inv.numero, id: p.id }, { documentCents: cents, ledgerCents: pe.debit, entryId: pe.entry_id });
    }
  }
  for (const cn of documentsList('creditnote', conn)) {
    if (notCounted(cn)) continue;
    checked.creditNotes++;
    if (!creditEntries.get(String(cn.id))) add('credit_note_not_posted', 'credit_note', cn);
  }
  return { ok: findings.length === 0, checked, findings };
}

// ── Bad debts ──────────────────────────────────────────────────────────────
// An invoice the customer will not pay is written off: the receivable goes, the
// unpaid balance becomes a bad-debt expense, and the GST/QST inside it is taken
// back from what is owed to the governments (a bad-debt adjustment on the
// return). The renderer works out the split with badDebtTaxShare; it arrives
// here in cents and must add up. writeOffId names this write-off, so posting it
// twice books it once.
function _badDebtAccounts(db) {
  const find = (num) => db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(num);
  return { ar: find('1100'), expense: find('6430'), gst: find('2100'), qst: find('2110') };
}
function _badDebtLines(db, { amountCents, tpsCents, tvqCents }, memo) {
  const { ar, expense, gst, qst } = _badDebtAccounts(db);
  if (!ar || !expense) return { error: 'missing_coa_accounts' };
  const amount = Math.round(Number(amountCents) || 0);
  // Without a tax account the tax cannot be taken back; it stays in the expense.
  const tps = gst ? Math.round(Number(tpsCents) || 0) : 0;
  const tvq = qst ? Math.round(Number(tvqCents) || 0) : 0;
  if (amount <= 0 || tps < 0 || tvq < 0 || tps + tvq > amount) return { error: 'invalid_amounts' };
  const lines = [{ account_id: expense.id, debit_cents: amount - tps - tvq, credit_cents: 0, memo }];
  if (tps) lines.push({ account_id: gst.id, debit_cents: tps, credit_cents: 0, memo: 'TPS - créance irrécouvrable' });
  if (tvq) lines.push({ account_id: qst.id, debit_cents: tvq, credit_cents: 0, memo: 'TVQ - créance irrécouvrable' });
  lines.push({ account_id: ar.id, debit_cents: 0, credit_cents: amount, memo: 'Comptes clients' });
  return { lines, tps, tvq };
}

function invoiceBadDebtWriteOff({ writeOffId, invoiceId, invoiceNumber, date, amountCents, tpsCents, tvqCents }, _db) {
  const db = _db || getDb();
  if (!writeOffId || !invoiceId || !date) return { ok: false, error: 'invalid_write_off' };
  const existing = glFindEntryBySource('bad_debt', writeOffId, db);
  if (existing && existing.status === 'posted') return { ok: true, entryId: existing.id, alreadyPosted: true };
  const memo = `Créance irrécouvrable ${invoiceNumber || invoiceId}`;
  const built = _badDebtLines(db, { amountCents, tpsCents, tvqCents }, memo);
  if (built.error) return { ok: false, error: built.error };
  const { entryId } = glDraftEntry({ entry_date: date, description: memo, source_type: 'bad_debt', source_id: String(writeOffId), lines: built.lines }, db);
  try { glPostEntry(entryId, db); }
  catch (e) { glDeleteDraft(entryId, db); return { ok: false, error: String(e?.message || e) }; }
  return { ok: true, entryId, tpsCents: built.tps, tvqCents: built.tvq };
}

// The customer paid after all, or the write-off was a mistake. The receivable
// comes back and the tax is owed again, dated the day of the recovery: a
// recovery belongs to the return of the period it happened in, not to the one
// the write-off was claimed on. The payment itself is then recorded as usual.
function invoiceBadDebtRecover({ writeOffId, invoiceId, invoiceNumber, date }, _db) {
  const db = _db || getDb();
  if (!writeOffId || !date) return { ok: false, error: 'invalid_recovery' };
  const done = glFindEntryBySource('bad_debt_recovery', writeOffId, db);
  if (done && done.status === 'posted') return { ok: true, entryId: done.id, alreadyPosted: true };
  const orig = glFindEntryBySource('bad_debt', writeOffId, db);
  if (!orig || orig.status !== 'posted') return { ok: false, error: 'write_off_not_found' };
  const origLines = db.prepare(`SELECT * FROM journal_lines WHERE entry_id=? ORDER BY line_number`).all(orig.id);
  const memo = `Recouvrement de créance ${invoiceNumber || invoiceId || ''}`.trim();
  const lines = origLines.map(l => ({ account_id: l.account_id, debit_cents: l.credit_cents, credit_cents: l.debit_cents, memo: l.memo }));
  const { entryId } = glDraftEntry({ entry_date: date, description: memo, source_type: 'bad_debt_recovery', source_id: String(writeOffId), lines }, db);
  try { glPostEntry(entryId, db); }
  catch (e) { glDeleteDraft(entryId, db); return { ok: false, error: String(e?.message || e) }; }
  return { ok: true, entryId };
}

function glGetEntry(entryId) {
  const db = getDb();
  const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(entryId);
  if (!entry) return null;
  const lines = db.prepare(
    `SELECT jl.*, coa.account_number, coa.name_fr, coa.name_en, coa.type
     FROM journal_lines jl
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE jl.entry_id=? ORDER BY jl.line_number`
  ).all(entryId);
  return { ...entry, lines };
}

function glListEntries({ periodId = null, status = null, sourceType = null, dateFrom = null, dateTo = null, locationId = null, limit = 100, offset = 0 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = [];
  if (periodId) { conditions.push('je.period_id=?'); params.push(periodId); }
  if (status) { conditions.push('je.status=?'); params.push(status); }
  if (sourceType) { conditions.push('je.source_type=?'); params.push(sourceType); }
  if (dateFrom) { conditions.push('je.entry_date>=?'); params.push(dateFrom); }
  if (dateTo) { conditions.push('je.entry_date<=?'); params.push(dateTo); }
  if (locationId != null) { conditions.push('(je.location_id IS ? OR je.location_id=?)'); params.push(locationId, locationId); }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
  params.push(limit, offset);
  const entries = db.prepare(
    `SELECT je.*, ap.start_date AS period_start, ap.end_date AS period_end
     FROM journal_entries je
     LEFT JOIN accounting_periods ap ON ap.id = je.period_id
     ${where}
     ORDER BY je.entry_date DESC, je.id DESC
     LIMIT ? OFFSET ?`
  ).all(...params);

  const total = db.prepare(
    `SELECT COUNT(*) AS n FROM journal_entries je ${where.replace('LIMIT ? OFFSET ?', '')}`
  ).get(...params.slice(0, -2))?.n || 0;

  return { entries, total };
}

function glExportLines({ dateFrom = null, dateTo = null, status = 'posted', locationId = null } = {}) {
  const db = getDb();
  const conds = ['je.status=?'];
  const params = [status];
  if (dateFrom) { conds.push('je.entry_date>=?'); params.push(dateFrom); }
  if (dateTo) { conds.push('je.entry_date<=?'); params.push(dateTo); }
  if (locationId != null) { conds.push('(je.location_id IS ? OR je.location_id=?)'); params.push(locationId, locationId); }
  return db.prepare(
    `SELECT je.id AS entry_id, je.entry_number, je.entry_date, je.description, je.source_type,
            jl.line_number, jl.debit_cents, jl.credit_cents, jl.memo AS line_memo,
            coa.account_number, coa.name_fr AS account_name_fr, coa.name_en AS account_name_en
     FROM journal_entries je
     JOIN journal_lines jl ON jl.entry_id = je.id
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE ${conds.join(' AND ')}
     ORDER BY je.entry_date ASC, je.id ASC, jl.line_number ASC`
  ).all(...params);
}

function glGetAccountHistory(accountId, { dateFrom = null, dateTo = null, locationId = null } = {}) {
  const db = getDb();
  const conds = ['jl.account_id=?', "je.status IN ('posted','reversed')"];
  const params = [accountId];
  if (dateFrom) { conds.push('je.entry_date>=?'); params.push(dateFrom); }
  if (dateTo) { conds.push('je.entry_date<=?'); params.push(dateTo); }
  if (locationId != null) { conds.push('(je.location_id IS ? OR je.location_id=?)'); params.push(locationId, locationId); }
  return db.prepare(
    `SELECT je.entry_number, je.entry_date, je.description, je.source_type,
            jl.debit_cents, jl.credit_cents, jl.memo,
            coa.account_number, coa.name_fr
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE ${conds.join(' AND ')}
     ORDER BY je.entry_date ASC, je.id ASC`
  ).all(...params);
}

// Income statement for a date range: where the money came from and where it went.
// The trial balance answers "is the ledger internally consistent"; this answers the
// question an owner actually asks, and it is the statement an accountant hands back
// at year end. Revenue and expense accounts only - balance sheet accounts have no
// place in a statement of a period's activity.
//
// Signs are normalised so an ordinary figure reads positive: revenue is
// credit-natured and expenses are debit-natured. A contra account needs no
// special case - sales returns hold debits, so credit-minus-debit is already the
// negative that reduces revenue.
function incomeStatement(periodStart, periodEnd, { locationId = null, _db } = {}) {
  const db = _db || getDb();
  const params = [periodStart, periodEnd];
  const locCond = locationId != null ? '(je.location_id IS ? OR je.location_id=?)' : '1=1';
  if (locationId != null) params.push(locationId, locationId);

  const rows = db.prepare(
    `SELECT coa.id AS account_id, coa.account_number, coa.name_fr, coa.name_en,
            coa.type, coa.is_contra,
            COALESCE(SUM(jl.debit_cents), 0)  AS debit_cents,
            COALESCE(SUM(jl.credit_cents), 0) AS credit_cents
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
       AND je.entry_date >= ? AND je.entry_date <= ?
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE coa.type IN ('revenue','cogs','expense') AND ${locCond}
     GROUP BY jl.account_id
     ORDER BY coa.account_number ASC`
  ).all(...params);

  const lines = rows.map((r) => {
    const natural = r.type === 'revenue'
      ? r.credit_cents - r.debit_cents
      : r.debit_cents - r.credit_cents;
    return {
      accountId: r.account_id, accountNumber: r.account_number,
      nameFr: r.name_fr, nameEn: r.name_en, type: r.type,
      isContra: !!r.is_contra,
      // No sign flip for a contra account: the natural calculation already gives
      // it. Sales returns hold debits, so credit-minus-debit is negative, which
      // is exactly the reduction to revenue it should be. Flipping it turned a
      // refund into extra income.
      amountCents: natural,
    };
  }).filter(l => l.amountCents !== 0);

  const sum = (type) => lines.filter(l => l.type === type)
    .reduce((s, l) => s + l.amountCents, 0);

  const revenueCents = sum('revenue');
  const cogsCents    = sum('cogs');
  const expenseCents = sum('expense');
  const grossProfitCents = revenueCents - cogsCents;
  const netIncomeCents   = grossProfitCents - expenseCents;
  // EBITDA: profit before interest, income taxes, depreciation and amortization.
  // Added back from the accounts that hold them, so it moves with the books.
  const addBack = (test) => lines.filter(l => l.type !== 'revenue' && test(l)).reduce((s, l) => s + l.amountCents, 0);
  const interestCents     = addBack(l => EBITDA_INTEREST.includes(l.accountNumber) || /int[ée]r[eê]ts? (pay[ée]s?|paid)|interest (paid|expense)/i.test(`${l.nameFr} ${l.nameEn}`));
  const depreciationCents = addBack(l => EBITDA_DEPRECIATION.includes(l.accountNumber) || /amortissement|depreciation|amortization/i.test(`${l.nameFr} ${l.nameEn}`));
  const incomeTaxCents    = addBack(l => /imp[ôo]ts? sur le revenu|income tax/i.test(`${l.nameFr} ${l.nameEn}`));
  const ebitdaCents = netIncomeCents + interestCents + depreciationCents + incomeTaxCents;

  // Share of revenue is what makes a category legible: "meals are 4% of sales"
  // is a sentence an owner and a reviewer both understand, where a dollar figure
  // on its own is not. Guarded because a period can have costs and no sales.
  const pct = (c) => revenueCents > 0 ? (c / revenueCents) * 100 : null;

  return {
    periodStart, periodEnd,
    lines: lines.map(l => ({ ...l, pctOfRevenue: pct(l.amountCents) })),
    revenueCents, cogsCents, expenseCents,
    grossProfitCents, netIncomeCents,
    grossMarginPct: pct(grossProfitCents),
    netMarginPct: pct(netIncomeCents),
    interestCents, depreciationCents, incomeTaxCents, ebitdaCents,
    ebitdaMarginPct: pct(ebitdaCents),
  };
}

// The accounts EBITDA adds back by number (names are matched too, for accounts
// an operator added with their own number).
const EBITDA_INTEREST = ['6420'];
const EBITDA_DEPRECIATION = ['6700'];

function trialBalance(asOfDate, { locationId = null, _db } = {}) {
  const db = _db || getDb();
  const params = [asOfDate];
  const locCond = locationId != null ? '(je.location_id IS ? OR je.location_id=?)' : '1=1';
  if (locationId != null) params.push(locationId, locationId);

  const rows = db.prepare(
    `SELECT coa.id AS account_id, coa.account_number, coa.name_fr, coa.name_en, coa.type, coa.is_contra,
            SUM(jl.debit_cents) AS total_debit_cents, SUM(jl.credit_cents) AS total_credit_cents
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date <= ?
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE ${locCond}
     GROUP BY jl.account_id
     ORDER BY coa.account_number ASC`
  ).all(...params);

  return rows.map(r => ({
    ...r,
    balance_cents: r.total_debit_cents - r.total_credit_cents,
  }));
}

// ── Accounting Periods ────────────────────────────────────────────────────────

function periodList({ fiscalYear = null, locationId = null } = {}) {
  const db = getDb();
  const conds = [];
  const params = [];
  if (fiscalYear) { conds.push('fiscal_year=?'); params.push(fiscalYear); }
  if (locationId != null) { conds.push('(location_id IS ? OR location_id=?)'); params.push(locationId, locationId); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  return db.prepare(`SELECT * FROM accounting_periods ${where} ORDER BY start_date ASC`).all(...params);
}

function periodOpen({ period_type = 'month', fiscal_year, start_date, end_date, location_id = null }) {
  const db = getDb();
  const info = db.prepare(
    `INSERT OR IGNORE INTO accounting_periods (period_type, fiscal_year, start_date, end_date, status, location_id)
     VALUES (?, ?, ?, ?, 'open', ?)`
  ).run(period_type, fiscal_year, start_date, end_date, location_id || null);
  if (!info.lastInsertRowid) {
    // Already exists - just ensure it's open
    const existing = db.prepare(
      `SELECT id, status FROM accounting_periods WHERE period_type=? AND start_date=? AND end_date=? AND (location_id IS ? OR location_id=?)`
    ).get(period_type, start_date, end_date, location_id, location_id);
    if (existing && existing.status === 'closed') {
      throw new Error('ERR_PERIOD_ALREADY_CLOSED_REOPEN');
    }
    return { periodId: existing?.id };
  }
  return { periodId: info.lastInsertRowid };
}

function periodClose(periodId) {
  const db = getDb();
  const period = db.prepare(`SELECT * FROM accounting_periods WHERE id=?`).get(periodId);
  if (!period) throw new Error('ERR_PERIOD_NOT_FOUND');
  if (period.status === 'closed') throw new Error('ERR_PERIOD_ALREADY_CLOSED');

  // Check for draft entries in this period
  const drafts = db.prepare(
    `SELECT COUNT(*) AS n FROM journal_entries WHERE period_id=? AND status='draft'`
  ).get(periodId);
  if (drafts.n > 0) {
    return { success: false, blockers: [`${drafts.n} écriture(s) en brouillon doivent être comptabilisées ou supprimées avant la fermeture`] };
  }

  const now = new Date().toISOString();
  const uuid = _getDeviceUuid();
  db.prepare(
    `UPDATE accounting_periods SET status='closed', closed_at=?, closed_by_device_uuid=? WHERE id=?`
  ).run(now, uuid, periodId);
  return { success: true };
}

function periodReopen(periodId, reason) {
  const db = getDb();
  const period = db.prepare(`SELECT * FROM accounting_periods WHERE id=?`).get(periodId);
  if (!period) throw new Error('ERR_PERIOD_NOT_FOUND');
  if (period.status !== 'closed') throw new Error('ERR_PERIOD_NOT_CLOSED');
  if (!reason || !reason.trim()) throw new Error('ERR_REOPEN_REASON_REQUIRED');

  const now = new Date().toISOString();
  const uuid = _getDeviceUuid();
  db.prepare(
    `UPDATE accounting_periods SET status='reopened', reopened_at=?, reopened_by_device_uuid=?, reopen_reason=? WHERE id=?`
  ).run(now, uuid, reason.trim(), periodId);
  return { success: true };
}

function glAuditLogList({ entityType = null, entityId = null, dateFrom = null, dateTo = null, limit = 100 } = {}) {
  // Reads from the existing audit_log table, filtered to GL-related actions
  const db = getDb();
  const conds = ["module IN ('GL','PERIOD','LEDGER')"];
  const params = [];
  if (entityType) { conds.push('record_type=?'); params.push(entityType); }
  if (entityId) { conds.push('record_id=?'); params.push(String(entityId)); }
  if (dateFrom) { conds.push('timestamp>=?'); params.push(dateFrom); }
  if (dateTo) { conds.push('timestamp<=?'); params.push(dateTo); }
  params.push(limit);
  return db.prepare(
    `SELECT * FROM audit_log WHERE ${conds.join(' AND ')} ORDER BY timestamp DESC LIMIT ?`
  ).all(...params);
}

// ── Bank Reconciliation ───────────────────────────────────────────────────────

function bankAccountsList() {
  const db = getDb();
  return db.prepare(`
    SELECT ba.*, ca.account_number, ca.name_fr AS coa_name_fr, ca.name_en AS coa_name_en
    FROM bank_accounts ba
    LEFT JOIN chart_of_accounts ca ON ca.id = ba.coa_account_id
    WHERE ba.is_archived = 0
    ORDER BY ba.name
  `).all();
}

function bankAccountCreate(fields) {
  const db = getDb();
  const { name, account_type, coa_account_id, opening_balance, opening_date, currency = 'CAD' } = fields;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO bank_accounts (name, account_type, coa_account_id, opening_balance, opening_date, currency)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(name, account_type || 'bank', coa_account_id, opening_balance || 0, opening_date, currency);
  return db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(lastInsertRowid);
}

function bankAccountUpdate(id, fields, _db) {
  const db = _db || getDb();
  const cols = ['name','account_type','coa_account_id','opening_balance','opening_date','currency','csv_column_map','is_archived'];
  const sets = []; const vals = [];
  for (const c of cols) {
    if (fields[c] !== undefined) { sets.push(`${c}=?`); vals.push(fields[c]); }
  }
  if (!sets.length) return;
  vals.push(id);
  return db.transaction(() => {
    db.prepare(`UPDATE bank_accounts SET ${sets.join(',')} WHERE id=?`).run(...vals);
    // The opening entry was posted from the old figures and stayed that way:
    // correcting an opening balance fixed the reconciliation, which reads the
    // account, and left the ledger on the wrong number or the wrong date.
    const touched = ['opening_balance', 'opening_date', 'coa_account_id'].some(c => fields[c] !== undefined);
    const reposted = touched ? _resyncOpeningEntry(db, id) : false;
    return { ...db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(id), openingReposted: reposted };
  })();
}

// Bring an account's posted opening entry in line with the account: reverse it
// and post it again when its amount, date or account no longer match. An
// opening never posted is left for the operator to post. True when re-posted.
function _resyncOpeningEntry(db, bankAccountId) {
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(bankAccountId);
  if (!account) return false;
  const entry = glFindEntryBySource('bank_opening', `bank:${bankAccountId}`, db);
  if (!entry || entry.status !== 'posted') return false;
  const lines = db.prepare(`SELECT account_id, debit_cents, credit_cents FROM journal_lines WHERE entry_id=?`).all(entry.id);
  const onAccount = lines.find(l => l.account_id === account.coa_account_id);
  const postedCents = onAccount ? (onAccount.debit_cents - onAccount.credit_cents) : null;
  const wantCents = Math.round((Number(account.opening_balance) || 0) * 100);
  const wantDate = account.opening_date || entry.entry_date;
  if (postedCents === wantCents && entry.entry_date === wantDate) return false;
  glReverseEntry(entry.id, 'Solde d\'ouverture corrig\u00e9', db);
  if (wantCents) bankAccountPostOpeningBalance(bankAccountId, db);
  return true;
}

// Openings corrected before the entry followed the account. Run once at start,
// idempotent: nothing to do once every entry matches its account.
function bankResyncOpeningEntries(_db) {
  const db = _db || getDb();
  const fixed = [];
  for (const { id } of db.prepare(`SELECT id FROM bank_accounts`).all()) {
    try { if (db.transaction(() => _resyncOpeningEntry(db, id))()) fixed.push(id); }
    catch (e) { /* a closed period keeps its entry; the account screen still shows the figure */ }
  }
  return { fixed };
}

function bankAccountArchive(id) {
  getDb().prepare(`UPDATE bank_accounts SET is_archived=1 WHERE id=?`).run(id);
  return true;
}

// ── CSV / OFX import ─────────────────────────────────────────────────────────

function _sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function _normDescription(desc) {
  return (desc || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 100);
}

// Parse bank CSV: returns [{date, description, amount, running_balance}]
// ── BANK CSV ─────────────────────────────────────────────────────────────────
// Splitting, dates and amounts come from src/utils/importParse.mjs.
// A statement file's rows, and what shape the file turned out to be. Some banks
// name their columns; plenty export none at all, one transaction per line. A
// header row never carries a date and a transaction always does, which is how
// the two are told apart - reading line one as a header ate a transaction and
// left nothing to import.
function parseBankCsvFile(csvText, columnMap) {
  const { rows: allLines } = parseCsvLines(csvText);
  if (!allLines.length) return { rows: [], meta: { amountsFrom: 'none', hadHeader: false, closingBalance: null } };

  // The operator's own answer about the header wins over the guess.
  const hadHeader = (columnMap && typeof columnMap.hasHeader === 'boolean')
    ? columnMap.hasHeader
    : looksLikeHeader(allLines[0]);
  const records = (hadHeader ? allLines.slice(1) : allLines).filter(r => r.some(c => (c || '').trim()));
  if (!records.length) return { rows: [], meta: { amountsFrom: 'none', hadHeader, closingBalance: null } };

  const map = columnMap || {};
  let dateIdx = -1, descIdx = -1, amtIdx = -1, debitIdx = -1, creditIdx = -1, balIdx = -1;
  if (hadHeader) {
    const headers = allLines[0].map(h => h.toLowerCase());
    const detect = (candidates) => {
      for (const c of candidates) {
        const idx = headers.findIndex(h => h.includes(c));
        if (idx >= 0) return idx;
      }
      return -1;
    };
    dateIdx   = detect(['date', 'dat']);
    descIdx   = detect(['description', 'libellé', 'libelle', 'memo', 'details', 'narrativ']);
    amtIdx    = detect(['amount', 'montant', 'debit/credit', 'transaction amount']);
    debitIdx  = detect(['debit', 'débit', 'withdrawals', 'sortie']);
    creditIdx = detect(['credit', 'crédit', 'deposits', 'entrée']);
    balIdx    = detect(['balance', 'solde', 'running balance', 'closing balance']);
  }
  // No header, or a header that named nothing useful: read the values instead.
  if (dateIdx < 0 || (amtIdx < 0 && debitIdx < 0 && creditIdx < 0)) {
    const guess = inferColumns(records);
    if (dateIdx < 0) dateIdx = guess.dateIdx;
    if (descIdx < 0) descIdx = guess.descIdx;
    if (amtIdx < 0 && debitIdx < 0 && creditIdx < 0) {
      amtIdx = guess.amtIdx; debitIdx = guess.debitIdx; creditIdx = guess.creditIdx;
    }
    if (balIdx < 0) balIdx = guess.balIdx;
  }
  // A saved mapping always wins.
  if (map.date !== undefined) dateIdx = map.date;
  if (map.description !== undefined) descIdx = map.description;
  if (map.amount !== undefined) amtIdx = map.amount;
  if (map.debit !== undefined) debitIdx = map.debit;
  if (map.credit !== undefined) creditIdx = map.credit;
  if (map.balance !== undefined) balIdx = map.balance;

  if (dateIdx < 0) {
    const err = new Error('ERR_CSV_NO_COLUMNS: no date column');
    err.code = 'ERR_CSV_NO_COLUMNS';
    throw err;
  }

  const numericOrder = detectNumericDateOrder(records.map(c => c[dateIdx]));
  const amountsFrom = amtIdx >= 0 ? 'single' : (debitIdx >= 0 || creditIdx >= 0) ? 'debit_credit' : 'none';
  const rows = [];
  for (const clean of records) {
    const rawDate = clean[dateIdx];
    if (!String(rawDate ?? '').trim()) continue;
    const date = normalizeStatementDate(rawDate, numericOrder);
    if (!date) {
      const err = new Error(`ERR_CSV_DATE: ${String(rawDate).slice(0, 30)}`);
      err.code = 'ERR_CSV_DATE';
      throw err;
    }
    let amount = 0;
    if (amountsFrom === 'single') {
      amount = _parseStatementAmount(clean[amtIdx]) || 0;
    } else if (amountsFrom === 'debit_credit') {
      // Separate columns are already a direction: money out less money in.
      const debit  = debitIdx  >= 0 ? Math.abs(_parseStatementAmount(clean[debitIdx])  || 0) : 0;
      const credit = creditIdx >= 0 ? Math.abs(_parseStatementAmount(clean[creditIdx]) || 0) : 0;
      amount = credit - debit;
    }
    rows.push({
      transaction_date: date,
      description: descIdx >= 0 ? (clean[descIdx] || '') : '',
      amount,
      running_balance: balIdx >= 0 ? _parseStatementAmount(clean[balIdx]) : null,
    });
  }

  // The balance carried by the latest-dated row is the closing balance, whether
  // the file runs oldest-first or newest-first. The oldest row gives the other
  // end: its balance less its own amount is what was owed before the file began,
  // which is exactly the opening balance nobody enjoys digging out of a PDF.
  let closingBalance = null, openingBalance = null, openingBefore = null;
  if (balIdx >= 0 && rows.length) {
    const latest = rows.reduce((best, r) => (r.transaction_date >= best.transaction_date ? r : best), rows[0]);
    const oldest = rows.reduce((best, r) => (r.transaction_date <= best.transaction_date ? r : best), rows[0]);
    closingBalance = latest.running_balance;
    if (oldest.running_balance != null) {
      openingBalance = oldest.running_balance;   // file's own convention, before sign handling
      openingBefore = oldest;
    }
  }
  // Charges outnumber payments on a statement, so the sign most rows carry says
  // which way this file writes them. A tie counts as charges-positive: that is
  // how a card export with a single amount column is written.
  const positives = rows.filter(r => r.amount > 0).length;
  const negatives = rows.filter(r => r.amount < 0).length;
  return {
    rows,
    meta: {
      amountsFrom, hadHeader, closingBalance, openingBalance,
      openingRowAmount: openingBefore ? openingBefore.amount : null,
      oldestDate: openingBefore ? openingBefore.transaction_date : (rows.length ? rows.reduce((m, r) => (r.transaction_date < m ? r.transaction_date : m), rows[0].transaction_date) : null),
      mostlyPositive: positives >= negatives,
    },
  };
}

function _parseBankCSV(csvText, columnMap) {
  return parseBankCsvFile(csvText, columnMap).rows;
}

// Parse OFX/QFX/QBO - lightweight regex (no full XML parser needed for stable OFX 1.x)
// Pull the closing ledger balance out of an OFX file: <LEDGERBAL><BALAMT>nnn.
// Returns null when absent so the caller can fall back.
function _parseOFXLedgerBalance(text) {
  const block = text.match(/<LEDGERBAL>([\s\S]*?)<\/LEDGERBAL>/i)?.[1] ?? text;
  const raw = block.match(/<BALAMT>([^<\r\n]+)/i)?.[1];
  if (raw == null) return null;
  const v = parseFloat(String(raw).trim().replace(/,/g, ''));
  return Number.isFinite(v) ? v : null;
}

function _parseBankOFX(text) {
  const rows = [];
  const txBlocks = text.split(/<STMTTRN>|<\/STMTTRN>/i).filter((_, i) => i % 2 === 1);
  for (const block of txBlocks) {
    const get = (tag) => { const m = block.match(new RegExp(`<${tag}>([^<\r\n]+)`, 'i')); return m ? m[1].trim() : ''; };
    const dtRaw = get('DTPOSTED') || get('DTUSER');
    if (!dtRaw) continue;
    // OFX dates: YYYYMMDD[HHMMSS[.XXX][[TZ]]]. One that is not a real date is
    // refused, never stored as written.
    const dateStr = normalizeStatementDate(dtRaw.slice(0, 8));
    if (!dateStr) {
      const err = new Error(`ERR_CSV_DATE: ${String(dtRaw).slice(0, 30)}`);
      err.code = 'ERR_CSV_DATE';
      throw err;
    }
    // Some banks write TRNAMT with a comma decimal; parseFloat read -12,50 as -12.
    const amount = _parseStatementAmount(get('TRNAMT')) || 0;
    // Banks truncate <NAME> (often 32 chars) and put the rest - payee names,
    // e-transfer counterparties - in <MEMO>. Taking NAME alone silently lost that
    // detail, so merge both unless one already contains the other.
    const name = decodeXmlEntities(get('NAME'));
    const memo = decodeXmlEntities(get('MEMO'));
    let description;
    if (name && memo) {
      const n = name.toUpperCase(), m = memo.toUpperCase();
      description = (m.includes(n)) ? memo
                  : (n.includes(m)) ? name
                  : `${name} ${memo}`;
    } else {
      description = name || memo || get('TRNTYPE');
    }
    rows.push({
      transaction_date: dateStr,
      description: description.replace(/\s+/g, ' ').trim(),
      amount,
      running_balance: null,
    });
  }
  return rows;
}

// Run matching engine on newly imported rows
function _runMatchingEngine(db, bankAccountId, txIds) {
  const learned = db.prepare(`SELECT * FROM bank_match_learned ORDER BY match_count DESC`).all();
  const learnedMap = {};
  for (const l of learned) learnedMap[l.description_pattern] = l;

  for (const txId of txIds) {
    const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
    if (!tx) continue;

    const normDesc = _normDescription(tx.description);

    // Check learned rules - auto-match if count >= 3 and amount/date are within window
    const rule = learnedMap[normDesc];
    if (rule && rule.match_count >= 3) {
      db.prepare(`UPDATE bank_transactions SET match_status='suggested', coa_account_id=?, match_reason=? WHERE id=?`)
        .run(rule.coa_account_id, `MATCH_EXACT|${rule.match_count}`, txId);
      continue;
    }

    // Partial description match against learned rules
    for (const [pattern, lrule] of Object.entries(learnedMap)) {
      if (normDesc.includes(pattern) || pattern.includes(normDesc)) {
        db.prepare(`UPDATE bank_transactions SET match_status='suggested', coa_account_id=?, match_reason=? WHERE id=?`)
          .run(lrule.coa_account_id, 'MATCH_PARTIAL', txId);
        break;
      }
    }
  }
}

// Statements from a PDF cover a fixed period each, so one whose period is mostly
// covered by a statement already imported is the same month again, by another
// route (a CSV last time, the PDF now): importing it would double the month.
function _overlappingStatement(db, bankAccountId, start, end) {
  if (!start || !end) return null;
  const len = Math.max(1, (Date.parse(end) - Date.parse(start)) / 86400000 + 1);
  const others = db.prepare(
    `SELECT id, period_start, period_end, reconciled FROM bank_statements
      WHERE bank_account_id=? AND period_start<=? AND period_end>=?`
  ).all(bankAccountId, end, start);
  for (const o of others) {
    const from = o.period_start > start ? o.period_start : start;
    const to = o.period_end < end ? o.period_end : end;
    const shared = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    if (shared / len >= 0.5) return { statementId: o.id, periodStart: o.period_start, periodEnd: o.period_end, reconciled: !!o.reconciled };
  }
  return null;
}

// What the books already hold of a statement read from a PDF, for the review
// screen: a statement covering the same period, and how many of its lines are
// already there by date and amount (descriptions differ between a bank's CSV
// and its PDF, so they cannot be compared).
function bankStatementPdfCheck(bankAccountId, { periodStart, periodEnd, rows } = {}, _db) {
  const db = _db || getDb();
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(bankAccountId);
  if (!account) throw new Error('ERR_BANK_ACCOUNT_NOT_FOUND');
  const owed = account.account_type === 'credit_card' || account.account_type === 'line_of_credit';
  const list = Array.isArray(rows) ? rows : [];
  const dates = list.map(r => r.date).filter(Boolean).sort();
  let alreadyInBooks = 0;
  if (dates.length) {
    const held = new Map();
    for (const t of db.prepare(
      `SELECT transaction_date d, amount a FROM bank_transactions WHERE bank_account_id=? AND transaction_date BETWEEN ? AND ?`
    ).all(bankAccountId, dates[0], dates[dates.length - 1])) {
      const k = t.d + '|' + Math.round(t.a * 100);
      held.set(k, (held.get(k) || 0) + 1);
    }
    for (const r of list) {
      const stored = owed ? -Number(r.amount) : Number(r.amount);
      const k = r.date + '|' + Math.round(stored * 100);
      if (held.get(k)) { alreadyInBooks++; held.set(k, held.get(k) - 1); }
    }
  }
  return {
    overlap: _overlappingStatement(db, bankAccountId, periodStart || dates[0], periodEnd || dates[dates.length - 1]),
    alreadyInBooks,
    owed,
  };
}

function bankStatementImport({ bankAccountId, fileText, fileName, fileType, periodStart, periodEnd, endingBalance, columnMap, pdfStatement, allowOverlap }, _db) {
  const db = _db || getDb();
  const isPdf = String(fileType || '').toLowerCase() === 'pdf';
  if (isPdf && (!pdfStatement || !Array.isArray(pdfStatement.rows))) throw new Error('ERR_NO_TRANSACTIONS');
  const fileHash = isPdf
    ? (/^[0-9a-f]{64}$/.test(String(pdfStatement.sourceHash || '')) ? pdfStatement.sourceHash : _sha256(JSON.stringify(pdfStatement.rows)))
    : _sha256(fileText);

  // Duplicate file check
  const existing = db.prepare(`SELECT id FROM bank_statements WHERE source_file_hash=? AND bank_account_id=?`).get(fileHash, bankAccountId);
  if (existing) throw new Error('ERR_STATEMENT_DUPLICATE');

  // Parse
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(bankAccountId);
  if (!account) throw new Error('ERR_BANK_ACCOUNT_NOT_FOUND');
  // A mapping the operator set by hand for this file wins, and is remembered for
  // the next statement from the same institution.
  let savedMap = null;
  try { savedMap = account.csv_column_map ? JSON.parse(account.csv_column_map) : null; } catch (_) { savedMap = null; }
  const usingMap = columnMap && typeof columnMap === 'object' ? columnMap : savedMap;

  let rows = [];
  let parsedEndingBalance = null;
  let impliedOpening = null, impliedOpeningDate = null;
  const ft = (fileType || '').toLowerCase();
  const isOwedAccount = account.account_type === 'credit_card' || account.account_type === 'line_of_credit';
  if (isPdf) {
    // Read and checked already (statementPdf.mjs), then looked over by the
    // operator. Amounts arrive as the statement prints them: on a card, what
    // is owed goes up with a charge, and the books hold what is owed negative.
    const flip = isOwedAccount ? -1 : 1;
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    rows = pdfStatement.rows
      .filter(r => r && iso.test(String(r.date || '')) && Number.isFinite(Number(r.amount)))
      .map(r => ({
        transaction_date: r.date,
        description: String(r.description || '').slice(0, 500),
        amount: parseFloat((flip * Number(r.amount)).toFixed(2)) || 0,
        notes: r.note ? String(r.note).slice(0, 500) : null,
      }));
    if (pdfStatement.closing != null && Number.isFinite(Number(pdfStatement.closing))) {
      parsedEndingBalance = parseFloat((flip * Number(pdfStatement.closing)).toFixed(2));
    }
    if (pdfStatement.opening != null && Number.isFinite(Number(pdfStatement.opening))) {
      impliedOpening = parseFloat((flip * Number(pdfStatement.opening)).toFixed(2));
      // The opening stands before the first line, which on a card with a second
      // cardholder can fall a day before the period itself.
      const firstLine = rows.reduce((mn, r) => (!mn || r.transaction_date < mn ? r.transaction_date : mn), null);
      const start = pdfStatement.periodStart || null;
      impliedOpeningDate = (start && firstLine && start < firstLine) ? start : (firstLine || start);
    }
    if (!allowOverlap) {
      const firstLine = rows.reduce((mn, r) => (!mn || r.transaction_date < mn ? r.transaction_date : mn), null);
      const lastLine = rows.reduce((mx, r) => (!mx || r.transaction_date > mx ? r.transaction_date : mx), null);
      const clash = _overlappingStatement(db, bankAccountId, periodStart || pdfStatement.periodStart || firstLine, periodEnd || pdfStatement.periodEnd || lastLine);
      if (clash) throw new Error('ERR_STATEMENT_PERIOD_EXISTS');
    }
    if (!periodStart && pdfStatement.periodStart) periodStart = pdfStatement.periodStart;
    if (!periodEnd && pdfStatement.periodEnd) periodEnd = pdfStatement.periodEnd;
  } else if (ft === 'ofx' || ft === 'qfx' || ft === 'qbo') {
    rows = _parseBankOFX(fileText);
    parsedEndingBalance = _parseOFXLedgerBalance(fileText);
  } else {
    const parsed = parseBankCsvFile(fileText, usingMap);
    rows = parsed.rows;
    // A card export with one amount column writes a purchase as a positive
    // number, and in the books a purchase on the card is money out. A file with
    // separate charge and payment columns already carries the direction, and a
    // file whose amounts are mostly negative is already signed: turning either
    // around would reverse every line. A saved mapping overrides all of it.
    const sign = usingMap && (usingMap.amountSign === 1 || usingMap.amountSign === -1)
      ? usingMap.amountSign
      : (isOwedAccount && parsed.meta.amountsFrom === 'single' && parsed.meta.mostlyPositive ? -1 : 1);
    if (sign === -1) rows = rows.map(r => ({ ...r, amount: r.amount === 0 ? 0 : -r.amount }));
    // A running balance in the file is the closing balance, so nobody has to
    // type it. A card statement quotes what is owed as a positive number, while
    // the books hold that as a negative balance.
    if (parsed.meta.closingBalance != null) {
      parsedEndingBalance = isOwedAccount ? -Math.abs(parsed.meta.closingBalance) : parsed.meta.closingBalance;
    }
    if (parsed.meta.openingBalance != null) {
      const storedOldest = isOwedAccount ? -Math.abs(parsed.meta.openingBalance) : parsed.meta.openingBalance;
      const rowAmount = sign === -1 ? -(parsed.meta.openingRowAmount || 0) : (parsed.meta.openingRowAmount || 0);
      impliedOpening = parseFloat((storedOldest - rowAmount).toFixed(2));
      impliedOpeningDate = parsed.meta.oldestDate;
    }
  }
  // A file whose amounts all read as zero was misread, not a month of nothing.
  if (rows.length && rows.every(r => !r.amount)) throw new Error('ERR_CSV_NO_AMOUNTS');

  if (!rows.length) throw new Error('ERR_NO_TRANSACTIONS');

  const start = periodStart || rows.reduce((mn, r) => r.transaction_date < mn ? r.transaction_date : mn, rows[0].transaction_date);
  const end   = periodEnd   || rows.reduce((mx, r) => r.transaction_date > mx ? r.transaction_date : mx, rows[0].transaction_date);
  // Where the closing balance came from matters: a real zero and a figure nobody
  // supplied are the same number. Without this, a CSV imported with the optional
  // field blank stored 0 and the reconciliation could never clear.
  const userGave = endingBalance !== undefined && endingBalance !== null && endingBalance !== '';
  const fileGave = !userGave && parsedEndingBalance != null;
  const endBal = userGave ? endingBalance : (parsedEndingBalance != null ? parsedEndingBalance : 0);
  const endBalSource = userGave ? 'user' : (fileGave ? 'file' : 'none');

  return db.transaction(() => {
    const { lastInsertRowid: stmtId } = db.prepare(
      `INSERT INTO bank_statements (bank_account_id, period_start, period_end, ending_balance, source_file_hash, ending_balance_source, file_opening_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(bankAccountId, start, end, endBal, fileHash, endBalSource, impliedOpening != null ? Math.round(impliedOpening * 100) : null);

    let autoMatched = 0, suggested = 0, unmatched = 0, duplicateRows = 0;
    const newTxIds = [];

    // Statements overlap, so a row the books already hold is skipped. Identical
    // rows inside one file are not duplicates, though: two coffees for the same
    // amount at the same place on the same day are two coffees. A row is skipped
    // only while the books already hold at least as many copies of it as this
    // file has reached - the count includes the copies inserted just above.
    const seenInFile = new Map();
    const countSame = db.prepare(
      `SELECT COUNT(*) AS n FROM bank_transactions WHERE bank_account_id=? AND transaction_date=? AND amount=? AND description=?`
    );
    for (const row of rows) {
      const key = `${row.transaction_date}|${row.amount}|${row.description}`;
      const nth = (seenInFile.get(key) || 0) + 1;
      seenInFile.set(key, nth);
      const already = countSame.get(bankAccountId, row.transaction_date, row.amount, row.description).n;
      if (already >= nth) { duplicateRows++; continue; }

      const { lastInsertRowid: txId } = db.prepare(
        `INSERT INTO bank_transactions (bank_account_id, bank_statement_id, transaction_date, description, amount, running_balance, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(bankAccountId, stmtId, row.transaction_date, row.description, row.amount, row.running_balance || null, row.notes || null);
      newTxIds.push(txId);
    }

    // A first import into an account nobody has set an opening balance for can
    // say what it was: the file's own running balance before its oldest line.
    // Only then - never over a figure somebody entered, and never once the
    // account already holds history.
    let openingSet = null;
    if (impliedOpening != null && !Number(account.opening_balance)) {
      const hadHistory = db.prepare(
        `SELECT COUNT(*) AS n FROM bank_transactions WHERE bank_account_id=? AND id NOT IN (SELECT value FROM json_each(?))`
      ).get(bankAccountId, JSON.stringify(newTxIds)).n;
      const otherStatements = db.prepare(
        `SELECT COUNT(*) AS n FROM bank_statements WHERE bank_account_id=? AND id<>?`
      ).get(bankAccountId, stmtId).n;
      if (!hadHistory && !otherStatements) {
        const dayBefore = impliedOpeningDate
          ? new Date(Date.parse(impliedOpeningDate + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)
          : null;
        db.prepare(`UPDATE bank_accounts SET opening_balance=?, opening_date=COALESCE(?, opening_date) WHERE id=?`)
          .run(impliedOpening, dayBefore, bankAccountId);
        openingSet = { balance: impliedOpening, date: dayBefore };
      }
    }

    // An opening date after the first line puts the opening balance after
    // transactions it comes before. On the account's first import, with no
    // history to disturb, the date moves back to the day before the first line.
    // The amount is never touched here.
    let openingDateMoved = null;
    if (!openingSet && rows.length) {
      const acc = db.prepare(`SELECT opening_date FROM bank_accounts WHERE id=?`).get(bankAccountId);
      const firstLine = rows.reduce((mn, r) => (!mn || r.transaction_date < mn ? r.transaction_date : mn), null);
      const others = db.prepare(`SELECT COUNT(*) AS n FROM bank_statements WHERE bank_account_id=? AND id<>?`).get(bankAccountId, stmtId).n;
      if (!others && firstLine && acc?.opening_date && acc.opening_date >= firstLine) {
        const dayBefore = new Date(Date.parse(firstLine + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
        db.prepare(`UPDATE bank_accounts SET opening_date=? WHERE id=?`).run(dayBefore, bankAccountId);
        _resyncOpeningEntry(db, bankAccountId);
        openingDateMoved = { from: acc.opening_date, to: dayBefore };
      }
    }

    // Remember a mapping set by hand, so the next file from the same place needs
    // no answering again.
    if (columnMap && typeof columnMap === 'object') {
      db.prepare(`UPDATE bank_accounts SET csv_column_map=? WHERE id=?`).run(JSON.stringify(columnMap), bankAccountId);
    }

    // Run matching engine
    _runMatchingEngine(db, bankAccountId, newTxIds);

    // Count results
    for (const txId of newTxIds) {
      const tx = db.prepare(`SELECT match_status FROM bank_transactions WHERE id=?`).get(txId);
      if (tx.match_status === 'matched') autoMatched++;
      else if (tx.match_status === 'suggested') suggested++;
      else unmatched++;
    }

    return { statementId: stmtId, rowCount: newTxIds.length, autoMatched, suggested, unmatched, duplicateRows, openingSet, openingDateMoved, closingFromFile: parsedEndingBalance != null && !userGave };
  })();
}

function bankTransactionsList(bankAccountId, { dateFrom, dateTo, statusFilter, limit = 500 } = {}) {
  const db = getDb();
  const conds = ['bt.bank_account_id=?'];
  const params = [bankAccountId];
  if (dateFrom) { conds.push('bt.transaction_date>=?'); params.push(dateFrom); }
  if (dateTo)   { conds.push('bt.transaction_date<=?'); params.push(dateTo); }
  if (statusFilter && statusFilter !== 'all') { conds.push('bt.match_status=?'); params.push(statusFilter); }
  params.push(limit);
  return db.prepare(`
    SELECT bt.*, ca.account_number, ca.name_fr AS coa_name_fr, ca.name_en AS coa_name_en
    FROM bank_transactions bt
    LEFT JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
    WHERE ${conds.join(' AND ')}
    ORDER BY bt.transaction_date DESC, bt.id DESC
    LIMIT ?
  `).all(...params);
}

// A line on a reconciled statement is part of a closed reconciliation: it is
// changed only after the reconciliation is reopened.
function _assertLineNotReconciled(db, txId) {
  const row = db.prepare(`SELECT reconciled FROM bank_transactions WHERE id=?`).get(txId);
  if (row && row.reconciled) throw new Error('ERR_TRANSACTION_RECONCILED');
}

function bankTransactionUnmatch(txId, _db) {
  const db = _db || getDb();
  _assertLineNotReconciled(db, txId);
  db.transaction(() => {
    // Clearing the classification must also unwind whatever it posted.
    _reverseBankTransactionEntry(db, txId);
    // A bill this line paid goes back to unpaid: the proof of payment is gone,
    // so the payable is owing again.
    // Every bill this line paid goes back to unpaid, however many there were.
    db.prepare(
      `UPDATE supplier_bills SET paid=0, payment_date=NULL, payment_method=NULL, bank_transaction_id=NULL
        WHERE bank_transaction_id=?`
    ).run(txId);
    // A cheque that cleared on this line is outstanding again; it stays written.
    db.prepare(
      `UPDATE cheques SET status='outstanding', bank_transaction_id=NULL, cleared_date=NULL WHERE bank_transaction_id=?`
    ).run(txId);
    db.prepare(
      `UPDATE bank_transactions SET match_status='unmatched', matched_entity_type=NULL, matched_entity_id=NULL, coa_account_id=NULL WHERE id=?`
    ).run(txId);
  })();
  return true;
}

// ── Monthly summary ────────────────────────────────────────────────────────
// What one bank or card account paid for over a period, grouped by account the
// way a bookkeeper's expense sheet is laid out: a row per category with the
// amount before tax, the GST and QST entered, and the total. A line that paid
// supplier bills is shown as those bills (their accounts and their tax); a line
// where a cheque cleared as what the cheque was for. Money in is grouped the
// same way in its own table, transfers are counted apart, and uncategorized
// lines are listed so nothing is missing from the sheet without being noticed.
// period: { statementId } for a statement, or { monthKey: 'YYYY-MM' }.
function bankMonthlySummary({ bankAccountId = null, statementId = null, monthKey = null } = {}, _db) {
  const db = _db || getDb();
  const conds = ['1=1']; const args = [];
  let period = null;
  if (statementId) {
    const st = db.prepare(`SELECT * FROM bank_statements WHERE id=?`).get(statementId);
    if (!st) return { ok: false, error: 'statement_not_found' };
    conds.push('bt.bank_statement_id=?'); args.push(statementId);
    period = { from: st.period_start, to: st.period_end, statementId: st.id, bankAccountId: st.bank_account_id };
    bankAccountId = st.bank_account_id;
  } else if (monthKey && /^\d{4}-\d{2}$/.test(monthKey)) {
    const [y, m] = monthKey.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    period = { from: `${monthKey}-01`, to: `${monthKey}-${String(last).padStart(2, '0')}` };
    conds.push('bt.transaction_date >= ? AND bt.transaction_date <= ?'); args.push(period.from, period.to);
  } else {
    return { ok: false, error: 'period_required' };
  }
  if (bankAccountId) { conds.push('bt.bank_account_id=?'); args.push(bankAccountId); }

  const lines = db.prepare(`
    SELECT bt.*, ba.name AS bank_account_name, ba.account_type AS bank_account_type,
           ca.account_number, ca.name_fr AS coa_name_fr, ca.name_en AS coa_name_en, ca.type AS coa_type, ca.itc_pct
    FROM bank_transactions bt
    JOIN bank_accounts ba ON ba.id = bt.bank_account_id
    LEFT JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
    WHERE ${conds.join(' AND ')}
    ORDER BY bt.bank_account_id, bt.transaction_date, bt.id`).all(...args);

  const coaById = new Map(db.prepare(`SELECT id, account_number, name_fr, name_en, type, itc_pct FROM chart_of_accounts`).all().map(a => [a.id, a]));
  const billsByTx = db.prepare(`SELECT * FROM supplier_bills WHERE bank_transaction_id=?`);
  const chequesByTx = db.prepare(`SELECT * FROM cheques WHERE bank_transaction_id=? AND status='cleared'`);
  const cents = (v) => Math.round((Number(v) || 0) * 100);

  const accounts = new Map();
  const bucket = (accId, name, type) => {
    if (!accounts.has(accId)) accounts.set(accId, { id: accId, name, type, expenses: new Map(), inflows: new Map(), transfers: { count: 0, cents: 0 }, uncategorized: [], lineCount: 0 });
    return accounts.get(accId);
  };
  const add = (map, coa, amountCents, tpsCents, tvqCents, memo) => {
    const key = coa ? coa.account_number : '';
    if (!map.has(key)) map.set(key, { account_number: key, name_fr: coa?.name_fr || '', name_en: coa?.name_en || '', itc_pct: coa?.itc_pct ?? 100, count: 0, gross_cents: 0, tps_cents: 0, tvq_cents: 0, net_cents: 0, items: [] });
    const r = map.get(key);
    r.count += 1; r.gross_cents += amountCents; r.tps_cents += tpsCents; r.tvq_cents += tvqCents; r.net_cents += amountCents - tpsCents - tvqCents;
    r.items.push(memo);
  };

  for (const l of lines) {
    const acc = bucket(l.bank_account_id, l.bank_account_name, l.bank_account_type);
    acc.lineCount += 1;
    const amt = cents(l.amount);
    const out = amt < 0;
    const memo = { date: l.transaction_date, description: l.description, cents: Math.abs(amt) };
    if (l.is_transfer) { acc.transfers.count += 1; acc.transfers.cents += Math.abs(amt); continue; }
    if (!l.coa_account_id && !l.matched_entity_type) { acc.uncategorized.push(memo); continue; }

    if (l.matched_entity_type === 'supplier_bill') {
      const bills = billsByTx.all(l.id);
      if (bills.length) {
        for (const b of bills) add(acc.expenses, coaById.get(b.coa_account_id), cents(b.amount), cents(b.tps_paid), cents(b.tvq_paid), { ...memo, description: `${b.supplier_name}${b.invoice_number ? ' ' + b.invoice_number : ''}`, cents: cents(b.amount) });
        continue;
      }
    }
    if (l.matched_entity_type === 'cheque') {
      const chs = chequesByTx.all(l.id);
      if (chs.length) {
        for (const c of chs) {
          const coa = c.kind === 'account' ? coaById.get(c.coa_account_id) : coaById.get(l.coa_account_id);
          const m = { ...memo, description: `${l.description} (#${c.cheque_number || '-'} ${c.party_name || ''})`.trim(), cents: c.amount_cents };
          if (c.direction === 'issued' && c.kind === 'supplier_bills') {
            // Shown like a bill paid by a bank line: under each bill's own expense account, with its tax.
            const paid = _jsonList(c.bill_ids).map(id => db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id)).filter(Boolean);
            if (paid.length) {
              for (const b of paid) add(acc.expenses, coaById.get(b.coa_account_id), cents(b.amount), cents(b.tps_paid), cents(b.tvq_paid), { ...m, description: `${b.supplier_name}${b.invoice_number ? ' ' + b.invoice_number : ''} (#${c.cheque_number || '-'})`, cents: cents(b.amount) });
              continue;
            }
          }
          const taxed = c.kind === 'account' && (c.direction === 'issued' || _bankLineCarriesTax(1, coa?.type));
          if (c.direction === 'issued') add(acc.expenses, coa, c.amount_cents, taxed ? c.tps_cents : 0, taxed ? c.tvq_cents : 0, m);
          else add(acc.inflows, coa, c.amount_cents, taxed ? c.tps_cents : 0, taxed ? c.tvq_cents : 0, m);
        }
        continue;
      }
    }
    const coa = coaById.get(l.coa_account_id);
    if (out) add(acc.expenses, coa, Math.abs(amt), cents(l.tps_paid), cents(l.tvq_paid), memo);
    else add(acc.inflows, coa, amt, cents(l.tps_paid), cents(l.tvq_paid), memo);
  }

  const finish = (map) => {
    const rows = [...map.values()].sort((a, b) => a.account_number.localeCompare(b.account_number));
    const totals = rows.reduce((t, r) => ({ count: t.count + r.count, gross_cents: t.gross_cents + r.gross_cents, tps_cents: t.tps_cents + r.tps_cents, tvq_cents: t.tvq_cents + r.tvq_cents, net_cents: t.net_cents + r.net_cents }),
      { count: 0, gross_cents: 0, tps_cents: 0, tvq_cents: 0, net_cents: 0 });
    return { rows, totals };
  };
  return {
    ok: true, period,
    accounts: [...accounts.values()].map(a => ({ id: a.id, name: a.name, type: a.type, lineCount: a.lineCount,
      expenses: finish(a.expenses), inflows: finish(a.inflows), transfers: a.transfers, uncategorized: a.uncategorized })),
  };
}

// Accounts whose balance is already driven by documents elsewhere in the app.
// A customer payment recorded in Facturation posts Dr cash / Cr 1100 already, so
// posting the matching bank line again would credit receivables twice and
// double the cash. Those lines are categorized for reconciliation only.
const GL_CONTROL_ACCOUNTS = ['1100'];

// Post the journal entry a categorized bank line implies (bridge phase 2).
// Money in  -> Dr bank account, Cr the chosen account.
// Money out -> Dr the chosen account, Cr bank account.
// Idempotent: re-categorizing reverses the previous entry before posting a new
// one, so changing your mind never leaves a stale entry behind.
// Which statement lines carry GST/QST of their own. Money going out pays tax
// that can be claimed. Money coming in usually does not: a customer's payment
// settles an invoice whose tax was recorded when it was raised. The exception is
// a refund of a purchase, money in against an expense, which gives back tax that
// was claimed and so comes off the claim. One rule for the categorize step, the
// ledger posting and the tax return, so the three cannot disagree.
const REFUND_ACCOUNT_TYPES = ['expense', 'cogs'];
// A deposit put straight to a revenue account is a sale with no invoice behind it
// (a licensee's payment, an online sale): the tax inside it is tax collected.
const SALES_ACCOUNT_TYPES = ['revenue'];
function _bankLineCarriesTax(amount, accountType) {
  return Number(amount) < 0 || REFUND_ACCOUNT_TYPES.includes(accountType)
    || (Number(amount) > 0 && SALES_ACCOUNT_TYPES.includes(accountType));
}
function _bankLineIsSale(amount, accountType) {
  return Number(amount) > 0 && SALES_ACCOUNT_TYPES.includes(accountType);
}

function _postBankTransactionEntry(db, txId) {
  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx || !tx.coa_account_id) return null;

  const target = db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(tx.coa_account_id);
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(tx.bank_account_id);
  if (!target || !account?.coa_account_id) return null;
  if (GL_CONTROL_ACCOUNTS.includes(target.account_number)) return null;
  // A line where a cheque cleared: the cheque posted when it was written or
  // recorded, so the line only proves it went through the bank.
  if (tx.matched_entity_type === 'cheque') return null;

  // A transfer between the operator's own accounts is one movement of money on two
  // statements. Paying the credit card off the chequing account posts Dr 2210 /
  // Cr 1010 from the chequing side; posting the card side as well would record it
  // twice. The row stays categorized so it still reconciles - the money did move.
  if (tx.is_transfer) return null;

  const bankCoa = db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(account.coa_account_id);
  if (!bankCoa || bankCoa.id === target.id) return null;

  const cents = Math.round(Math.abs(Number(tx.amount) || 0) * 100);
  if (!cents) return null;

  const inflow = Number(tx.amount) > 0;

  // When the tax portion was captured, split it out to the input tax credit
  // accounts so the expense is recorded net and the GST/QST becomes claimable.
  // Falls back to a single-line split when the accounts are absent.
  // A sale's tax is collected (owed: 2100/2110); any other line's is paid (claimable: 1400/1410).
  const sale = _bankLineIsSale(tx.amount, target.type);
  const gstAcc = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(sale ? '2100' : '1400');
  const qstAcc = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(sale ? '2110' : '1410');
  let tpsCents = Math.round((Number(tx.tps_paid) || 0) * 100);
  let tvqCents = Math.round((Number(tx.tvq_paid) || 0) * 100);
  // Money coming in is usually a customer paying, and the sales tax on that was
  // recorded when the invoice was raised: splitting it again would count it
  // twice. A refund of a purchase is different: it comes in against an expense,
  // and the tax claimed on the purchase has to come back out of the claim.
  if (!_bankLineCarriesTax(tx.amount, target.type)) { tpsCents = 0; tvqCents = 0; }
  if (!gstAcc) tpsCents = 0;
  if (!qstAcc) tvqCents = 0;
  // Tax can never exceed the transaction itself.
  // Only part of the tax on some purchases can be claimed: meals and
  // entertainment are restricted to 50%. The rest is not a credit, it is part of
  // what the meal cost, so it stays in the expense - which happens by itself,
  // because netCents is whatever is left after the claimable tax comes out.
  // Knowing to halve it by hand is exactly what a new owner does not know, so the
  // rate lives on the account and choosing the account is the only decision.
  const claimPct = sale || target.itc_pct == null ? 100 : Number(target.itc_pct);
  if (claimPct !== 100) {
    tpsCents = Math.round((tpsCents * claimPct) / 100);
    tvqCents = Math.round((tvqCents * claimPct) / 100);
  }

  if (tpsCents + tvqCents >= cents) { tpsCents = 0; tvqCents = 0; }
  const netCents = cents - tpsCents - tvqCents;

  const taxLines = [];
  if (tpsCents) taxLines.push({ acc: gstAcc.id, cents: tpsCents, memo: 'TPS (CTI)' });
  if (tvqCents) taxLines.push({ acc: qstAcc.id, cents: tvqCents, memo: 'TVQ (RTI)' });

  const lines = inflow
    ? [{ account_id: bankCoa.id, debit_cents: cents, credit_cents: 0, memo: tx.description },
       { account_id: target.id,  debit_cents: 0, credit_cents: netCents, memo: tx.description },
       ...taxLines.map(t => ({ account_id: t.acc, debit_cents: 0, credit_cents: t.cents, memo: t.memo }))]
    : [{ account_id: target.id,  debit_cents: netCents, credit_cents: 0, memo: tx.description },
       ...taxLines.map(t => ({ account_id: t.acc, debit_cents: t.cents, credit_cents: 0, memo: t.memo })),
       { account_id: bankCoa.id, debit_cents: 0, credit_cents: cents, memo: tx.description }];

  const { entryId } = glDraftEntry({
    entry_date: tx.transaction_date,
    description: tx.description,
    source_type: 'bank_tx',
    source_id: String(txId),
    lines,
  }, db);
  glPostEntry(entryId, db);
  db.prepare(`UPDATE bank_transactions SET journal_entry_id=? WHERE id=?`).run(entryId, txId);
  return entryId;
}

// Reverse whatever a bank line previously posted, so re-categorizing or
// unmatching cannot leave the ledger holding the old classification.
function _reverseBankTransactionEntry(db, txId) {
  const tx = db.prepare(`SELECT journal_entry_id FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx?.journal_entry_id) return false;
  const entry = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(tx.journal_entry_id);
  if (!entry) {
    db.prepare(`UPDATE bank_transactions SET journal_entry_id=NULL WHERE id=?`).run(txId);
    return false;
  }
  // Reverse FIRST, clear the pointer only once it succeeded. Clearing first and
  // swallowing a failed reversal left the entry posted with nothing pointing at
  // it - an orphan that double-counts in the ledger forever, silently. A failure
  // here must roll the whole re-categorization back rather than be hidden.
  if (entry.status === 'draft') glDeleteDraft(entry.id, db);
  else if (entry.status === 'posted') glReverseEntry(entry.id, 'Recategorisation bancaire', db);
  db.prepare(`UPDATE bank_transactions SET journal_entry_id=NULL WHERE id=?`).run(txId);
  return true;
}

// Whether a statement line moving money between two of the operator's own
// accounts is the side that records it (see src/utils/transferRule.mjs).
function _transferDecision(db, txId, coaAccountId) {
  const tx = db.prepare(`SELECT bank_account_id, amount FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx) return null;
  const accounts = db.prepare(`SELECT id, coa_account_id, account_type FROM bank_accounts`).all();
  const lineAccount = accounts.find(a => a.id === tx.bank_account_id);
  return transferRule({ lineAccount, targetCoaId: coaAccountId, amount: tx.amount, accounts });
}

function bankTransactionCategorize(txId, coaAccountId, notes, tax, _db) {
  const db = _db || getDb();
  _assertLineNotReconciled(db, txId);
  // A deposit put to receivables when exactly one invoice cheque in the register
  // is that amount: it is that cheque clearing. Linking books the same nothing
  // (the invoice payment already did) and takes the cheque off the outstanding list.
  {
    const line = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
    const target = db.prepare(`SELECT account_number FROM chart_of_accounts WHERE id=?`).get(coaAccountId);
    if (line && Number(line.amount) > 0 && target && GL_CONTROL_ACCOUNTS.includes(target.account_number)) {
      const cents = Math.round(Number(line.amount) * 100);
      const hits = db.prepare(`SELECT id FROM cheques WHERE status='outstanding' AND direction=? AND kind='invoice_payment'
          AND amount_cents=? AND cheque_date<=? AND (bank_account_id=? OR bank_account_id IS NULL)`)
        .all(CHEQUE_RECEIVED, cents, line.transaction_date, line.bank_account_id);
      if (hits.length === 1 && chequeLink(txId, [hits[0].id], db).ok) return true;
    }
  }
  const tpsPaid = Number(tax?.tpsPaid) || 0;
  const tvqPaid = Number(tax?.tvqPaid) || 0;
  // A transfer carries no tax and no expense: it is the same money seen twice.
  // Between two accounts the operator holds here, which side records it is not
  // left to the checkbox: ticking it on both sides recorded nothing, unticking
  // it on both recorded it twice.
  const decided = _transferDecision(db, txId, coaAccountId);
  const isTransfer = decided ? (decided.transfer ? 1 : 0) : (tax?.isTransfer ? 1 : 0);
  // Tax typed while another account was chosen stays in the form when the
  // account changes; on a line that carries none it is dropped, not kept on the
  // line where the return would read it.
  const line = db.prepare(`SELECT amount FROM bank_transactions WHERE id=?`).get(txId);
  const target = db.prepare(`SELECT type FROM chart_of_accounts WHERE id=?`).get(coaAccountId);
  const keepTax = !isTransfer && _bankLineCarriesTax(line?.amount, target?.type);
  db.transaction(() => {
    _reverseBankTransactionEntry(db, txId);
    db.prepare(
      `UPDATE bank_transactions SET match_status='manual', coa_account_id=?, notes=?, tps_paid=?, tvq_paid=?, is_transfer=? WHERE id=?`
    ).run(coaAccountId, notes || null,
          keepTax ? (tpsPaid || null) : null,
          keepTax ? (tvqPaid || null) : null,
          isTransfer, txId);
    _postBankTransactionEntry(db, txId);
  })();

  // Learn pattern: increment or insert
  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
  if (tx) {
    const norm = _normDescription(tx.description);
    db.prepare(
      `INSERT INTO bank_match_learned (description_pattern, coa_account_id, match_count, last_used_at)
       VALUES (?, ?, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(description_pattern, coa_account_id) DO UPDATE SET match_count=match_count+1, last_used_at=CURRENT_TIMESTAMP`
    ).run(norm, coaAccountId);
  }
  return true;
}

// Lines categorized before the rule was applied: a card payment marked as a
// transfer on the bank side (recorded nowhere) or recorded on the card side
// (recorded twice once the bank side is). Each is re-categorized with the side
// the rule gives, which reverses and re-posts its entry. Run once at start,
// after the daily backup; finds nothing on later launches.
function bankRepairTransferFlags(_db) {
  const db = _db || getDb();
  const fixed = [];
  const rows = db.prepare(
    `SELECT id, coa_account_id, notes, tps_paid, tvq_paid, is_transfer FROM bank_transactions
      WHERE coa_account_id IS NOT NULL AND match_status='manual'`
  ).all();
  for (const r of rows) {
    const d = _transferDecision(db, r.id, r.coa_account_id);
    if (!d || (d.transfer ? 1 : 0) === (r.is_transfer ? 1 : 0)) continue;
    try {
      bankTransactionCategorize(r.id, r.coa_account_id, r.notes, { tpsPaid: r.tps_paid, tvqPaid: r.tvq_paid, isTransfer: d.transfer }, db);
      fixed.push({ id: r.id, kind: d.kind, transfer: d.transfer });
    } catch (e) { /* a closed period keeps the line as it was */ }
  }
  return { fixed };
}

// Statuses that are considered cleared and included in the reconciled balance.
// 'suggested' is intentionally excluded - it is a pending auto-match that the
// user has not confirmed, so it must not silently close with a statement.
const RECONCILABLE_STATUSES = ['matched', 'manual'];

function bankReconcilePreview(bankAccountId, asOfDate, _db) {
  const db = _db || getDb();
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(bankAccountId);
  if (!account) throw new Error('ERR_BANK_ACCOUNT_NOT_FOUND');

  // The statement being reconciled: the one ending on the date asked about, or,
  // with no date, the oldest still open (the one to close next), else the
  // newest. Always taking the newest compared an older, reopened month against
  // the next month's closing balance, and it could never close.
  const lastStmt = (asOfDate && db.prepare(
    `SELECT * FROM bank_statements WHERE bank_account_id=? AND period_end=? ORDER BY COALESCE(reconciled,0) ASC, id DESC LIMIT 1`
  ).get(bankAccountId, asOfDate))
    || (!asOfDate && db.prepare(
      `SELECT * FROM bank_statements WHERE bank_account_id=? AND COALESCE(reconciled,0)=0 ORDER BY period_end ASC LIMIT 1`
    ).get(bankAccountId))
    || db.prepare(
      `SELECT * FROM bank_statements WHERE bank_account_id=? ORDER BY period_end DESC LIMIT 1`
    ).get(bankAccountId);
  // Lines are counted to the end of that statement, not to today.
  const countTo = asOfDate || (lastStmt ? lastStmt.period_end : null) || new Date().toISOString().slice(0, 10);

  const statementBalance = lastStmt ? lastStmt.ending_balance : account.opening_balance;

  const reconPlaceholders = RECONCILABLE_STATUSES.map(() => '?').join(',');
  const sumRow = db.prepare(
    `SELECT COALESCE(SUM(amount),0) AS total FROM bank_transactions
     WHERE bank_account_id=? AND (reconciled=1 OR match_status IN (${reconPlaceholders}))
     AND transaction_date <= ?`
  ).get(bankAccountId, ...RECONCILABLE_STATUSES, countTo);
  // To the cent: adding floats left 179.17999999999995 in the figure the screen
  // and the variance are judged on.
  const biqBalance = parseFloat((account.opening_balance + (sumRow ? sumRow.total : 0)).toFixed(2));

  // unreconciledCount: anything NOT in RECONCILABLE_STATUSES and not yet reconciled,
  // including 'suggested' (pending auto-match) and 'unmatched'.
  const notReconPlaceholders = RECONCILABLE_STATUSES.map(() => '?').join(',');
  const unreconciledCount = db.prepare(
    `SELECT COUNT(*) AS cnt FROM bank_transactions
     WHERE bank_account_id=? AND reconciled=0 AND match_status NOT IN (${notReconPlaceholders})`
  ).get(bankAccountId, ...RECONCILABLE_STATUSES).cnt;

  // A card statement says what you owe, as a positive number, while the books
  // hold it as a negative balance. The screen and the entry field speak the
  // statement's language; what is stored stays signed.
  const owedView = account.account_type === 'credit_card' || account.account_type === 'line_of_credit';
  // A statement imported before this was tracked carries no source. Zero with no
  // source is indistinguishable from nobody having set it, so it counts as unset:
  // better to ask again than to compare against a figure nobody supplied.
  const src = lastStmt ? (lastStmt.ending_balance_source || null) : null;
  const balanceUnset = !!lastStmt && (src === 'none' || (!src && Number(lastStmt.ending_balance) === 0));
  const firstLine = db.prepare(
    `SELECT MIN(transaction_date) AS d FROM bank_transactions WHERE bank_account_id=?`
  ).get(bankAccountId)?.d || null;
  // The first statement's file says what the account opened on. A typed
  // opening balance that disagrees is the likeliest cause of a variance, and
  // one nobody can see: every line looks right. Only while that first statement
  // is still open; once it closed, the opening was right.
  const firstStmt = db.prepare(
    `SELECT id, file_opening_cents, reconciled FROM bank_statements WHERE bank_account_id=? ORDER BY period_start ASC, id ASC LIMIT 1`
  ).get(bankAccountId);
  const fileOpening = firstStmt && firstStmt.file_opening_cents != null && !firstStmt.reconciled
    ? firstStmt.file_opening_cents / 100 : null;
  const openingMismatch = fileOpening != null && Math.round((Number(account.opening_balance) || 0) * 100) !== firstStmt.file_opening_cents;
  return {
    fileOpening,
    openingMismatch,
    statementBalance,
    biqBalance,
    ecart: parseFloat((statementBalance - biqBalance).toFixed(2)) || 0,
    unreconciledCount,
    accountType: account.account_type,
    owedView,
    balanceSource: lastStmt ? (lastStmt.ending_balance_source || 'unknown') : null,
    balanceUnset,
    statementId: lastStmt ? lastStmt.id : null,
    // An opening date after the first imported line means the opening balance
    // does not cover the period being reconciled.
    openingDateAfterFirstLine: !!(firstLine && account.opening_date && account.opening_date > firstLine),
    openingDate: account.opening_date || null,
    firstLineDate: firstLine,
  };
}

// Where every account stands on reconciliation, so nothing waits unnoticed
// behind a dropdown: what was last closed, what is open, what is in the way.
// The statement periods that have ended since an account's last statement and
// were never imported. Each account keeps its own cycle: a card closing on the
// 5th runs the 6th to the 5th, a bank statement ending on the last day of the
// month runs month to month. Up to twelve, oldest first.
function _periodsDue(lastEnd, today) {
  if (!lastEnd || !/^\d{4}-\d{2}-\d{2}$/.test(lastEnd)) return [];
  const [y0, m0, d0] = lastEnd.split('-').map(Number);
  const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();       // m is 1-12
  const endOfMonth = d0 === monthEnd(y0, m0);
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const nextDay = (s) => new Date(Date.parse(s + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  const out = [];
  let prevEnd = lastEnd;
  for (let k = 1; k <= 12; k++) {
    const total = (m0 - 1) + k;
    const y = y0 + Math.floor(total / 12), m = (total % 12) + 1;
    const end = iso(y, m, endOfMonth ? monthEnd(y, m) : Math.min(d0, monthEnd(y, m)));
    if (end >= today) break;
    out.push({ periodStart: nextDay(prevEnd), periodEnd: end });
    prevEnd = end;
  }
  return out;
}

function bankReconciliationStatus(_db, today) {
  const db = _db || getDb();
  const asOf = today || new Date().toISOString().slice(0, 10);
  const accounts = db.prepare(
    `SELECT * FROM bank_accounts WHERE COALESCE(is_archived, 0) = 0 ORDER BY name`
  ).all();
  return accounts.map((acc) => {
    const lastClosed = db.prepare(
      `SELECT period_end FROM bank_statements WHERE bank_account_id=? AND reconciled=1 ORDER BY period_end DESC LIMIT 1`
    ).get(acc.id)?.period_end || null;
    const open = db.prepare(
      `SELECT * FROM bank_statements WHERE bank_account_id=? AND COALESCE(reconciled,0)=0 ORDER BY period_end ASC`
    ).all(acc.id);
    const next = open[0] || null;
    const uncategorized = db.prepare(
      `SELECT COUNT(*) AS n FROM bank_transactions
       WHERE bank_account_id=? AND coa_account_id IS NULL
         AND COALESCE(match_status,'unmatched') <> 'matched' AND COALESCE(is_transfer,0) = 0`
    ).get(acc.id).n;
    let ecart = null, balanceSource = null, notCounted = 0, balanceUnset = false;
    if (next) {
      const p = bankReconcilePreview(acc.id, next.period_end, db);
      ecart = p.ecart;
      balanceSource = next.ending_balance_source || 'unknown';
      notCounted = p.unreconciledCount;
      balanceUnset = p.balanceUnset;
    }
    // Everything standing between this statement and a close, named.
    const blockers = [];
    if (next) {
      if (balanceUnset) blockers.push('balance_not_set');
      if (notCounted > 0) blockers.push('lines_not_counted');
      if (ecart != null && Math.abs(ecart) > 0.02) blockers.push('variance');
    }
    // What is waiting to be imported: periods ended since the newest statement.
    const lastStatementEnd = db.prepare(
      `SELECT MAX(period_end) AS d FROM bank_statements WHERE bank_account_id=?`
    ).get(acc.id)?.d || null;
    const due = _periodsDue(lastStatementEnd, asOf);
    // Every statement this account holds, oldest first, so the Accounts tab can
    // show what has been imported without a trip to Transactions.
    const statements = db.prepare(
      `SELECT id, period_start AS start, period_end AS end, COALESCE(reconciled,0) AS reconciled
         FROM bank_statements WHERE bank_account_id=? ORDER BY period_start, id`
    ).all(acc.id).map(r => ({ ...r, reconciled: !!r.reconciled }));
    // One word for where the account stands, most pressing first.
    const state = !lastStatementEnd ? 'no_statements'
      : next ? (blockers.length ? 'in_progress' : 'ready')
      : due.length ? 'to_import'
      : 'up_to_date';
    return {
      accountId: acc.id, name: acc.name, accountType: acc.account_type,
      owedView: acc.account_type === 'credit_card' || acc.account_type === 'line_of_credit',
      state, due, lastStatementEnd, statements,
      lastReconciledEnd: lastClosed,
      openCount: open.length,
      next: next ? { id: next.id, periodStart: next.period_start, periodEnd: next.period_end, endingBalance: next.ending_balance } : null,
      ecart, balanceSource, balanceUnset, notCounted, uncategorized,
      canClose: !!next && blockers.length === 0,
      blockers,
    };
  });
}

function bankReconcileClose(bankAccountId, statementId, _db) {
  const db = _db || getDb();
  const stmt = db.prepare(`SELECT * FROM bank_statements WHERE id=? AND bank_account_id=?`).get(statementId, bankAccountId);
  if (!stmt) throw new Error('ERR_STATEMENT_NOT_FOUND');
  if (stmt.reconciled) throw new Error('ERR_STATEMENT_ALREADY_RECONCILED');

  const preview = bankReconcilePreview(bankAccountId, stmt.period_end, db);
  if (Math.abs(preview.ecart) > 0.02) {
    // Return a code + the value; the renderer formats and translates it.
    return { success: false, ecart: preview.ecart, errorCode: 'ERR_RECONCILE_VARIANCE' };
  }

  const placeholders = RECONCILABLE_STATUSES.map(() => '?').join(',');
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`UPDATE bank_statements SET reconciled=1, reconciled_at=? WHERE id=?`).run(now, statementId);
    db.prepare(
      `UPDATE bank_transactions SET reconciled=1
       WHERE bank_account_id=? AND transaction_date<=? AND match_status IN (${placeholders})`
    ).run(bankAccountId, stmt.period_end, ...RECONCILABLE_STATUSES);
  })();

  return { success: true, ecart: 0 };
}

function bankReconcileReopen(bankAccountId, statementId, reason) {
  const db = getDb();
  db.prepare(`UPDATE bank_statements SET reconciled=0, reconciled_at=NULL WHERE id=? AND bank_account_id=?`).run(statementId, bankAccountId);
  db.prepare(
    `UPDATE bank_transactions SET reconciled=0
     WHERE bank_account_id=? AND bank_statement_id=?`
  ).run(bankAccountId, statementId);
  db.prepare(
    `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason)
     VALUES (?, 'bank', 'reopen_reconciliation', 'bank_statement', ?, ?)`
  ).run(getDeviceId(), String(statementId), reason || null);
  return true;
}

function bankLearnedRulesList() {
  return getDb().prepare(`
    SELECT bml.*, ca.account_number, ca.name_fr AS coa_name_fr, ca.name_en AS coa_name_en
    FROM bank_match_learned bml
    LEFT JOIN chart_of_accounts ca ON ca.id = bml.coa_account_id
    ORDER BY bml.match_count DESC
  `).all();
}

function bankLearnedRuleDelete(id) {
  getDb().prepare(`DELETE FROM bank_match_learned WHERE id=?`).run(id);
  return true;
}

// Delete an imported statement and the transactions it created, so a bad import
// (wrong date range, wrong account) can be redone. The file hash goes with it,
// which is what allows the same file to be re-imported afterwards.
//
// Refuses when the statement is reconciled, or when any of its transactions has
// been reconciled or matched to a real entity - deleting those would silently
// detach an invoice or bill from its payment.
// The closing balance a statement is judged against, corrected after the fact.
// A CSV does not carry one, and re-importing the file was the only way to set
// it. A reconciled statement is locked: reopen the reconciliation first.
function bankStatementUpdate(statementId, { ending_balance }, _db) {
  const db = _db || getDb();
  const stmt = db.prepare(`SELECT * FROM bank_statements WHERE id=?`).get(statementId);
  if (!stmt) throw new Error('ERR_STATEMENT_NOT_FOUND');
  if (stmt.reconciled) throw new Error('ERR_STATEMENT_RECONCILED_LOCKED');
  const value = Number(ending_balance);
  if (!Number.isFinite(value)) throw new Error('ERR_STATEMENT_BALANCE_INVALID');
  return db.transaction(() => {
    db.prepare(`UPDATE bank_statements SET ending_balance=?, ending_balance_source='user' WHERE id=?`).run(value, statementId);
    db.prepare(
      `INSERT INTO audit_log (device_id, module, action, record_type, record_id, old_value, new_value, reason)
       VALUES (?, 'bank', 'set_statement_balance', 'bank_statement', ?, ?, ?, ?)`
    ).run(_getDeviceUuid(db), String(statementId), String(stmt.ending_balance), String(value),
          `period ${stmt.period_start}..${stmt.period_end}`);
    return db.prepare(`SELECT * FROM bank_statements WHERE id=?`).get(statementId);
  })();
}

function bankStatementDelete(statementId, _db) {
  const db = _db || getDb();
  const stmt = db.prepare(`SELECT * FROM bank_statements WHERE id=?`).get(statementId);
  if (!stmt) throw new Error('ERR_STATEMENT_NOT_FOUND');
  if (stmt.reconciled) throw new Error('ERR_STATEMENT_RECONCILED_LOCKED');

  const locked = db.prepare(
    `SELECT COUNT(*) AS n FROM bank_transactions
     WHERE bank_statement_id=? AND (reconciled=1 OR matched_entity_id IS NOT NULL)`
  ).get(statementId).n;
  if (locked > 0) throw new Error('ERR_STATEMENT_HAS_MATCHED_TX');

  return db.transaction(() => {
    // A categorized line posted an entry, and a line that paid a bill marked
    // the bill paid. Deleting the lines alone left both behind: expenses in the
    // ledger with no statement under them, bills paid by nothing. Each line is
    // undone the way unmatching it would, then removed.
    let reversed = 0;
    for (const { id } of db.prepare(`SELECT id FROM bank_transactions WHERE bank_statement_id=?`).all(statementId)) {
      if (_reverseBankTransactionEntry(db, id)) reversed++;
      db.prepare(
        `UPDATE supplier_bills SET paid=0, payment_date=NULL, payment_method=NULL, bank_transaction_id=NULL WHERE bank_transaction_id=?`
      ).run(id);
    }
    const removed = db.prepare(`DELETE FROM bank_transactions WHERE bank_statement_id=?`).run(statementId).changes;
    db.prepare(`DELETE FROM bank_statements WHERE id=?`).run(statementId);
    db.prepare(
      `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason)
       VALUES (?, 'bank', 'delete_statement', 'bank_statement', ?, ?)`
    ).run(_getDeviceUuid(db), String(statementId), `period ${stmt.period_start}..${stmt.period_end}, ${removed} tx, ${reversed} entries reversed`);
    return { ok: true, removedTransactions: removed, reversedEntries: reversed };
  })();
}


// Post a bank account's opening balance to the ledger. The balance lived only on
// bank_accounts, where reconciliation used it, so the ledger and balance sheet
// started from zero and cash was understated by the whole opening figure.
//
// Uses source_type 'bank_opening' rather than 'opening_balance': glPostEntry
// enforces a single opening_balance entry per location, which would block a
// second account (savings, credit card) from ever posting its own.
function bankAccountPostOpeningBalance(bankAccountId, _db) {
  const db = _db || getDb();
  const account = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(bankAccountId);
  if (!account) throw new Error('ERR_BANK_ACCOUNT_NOT_FOUND');

  const sourceId = `bank:${bankAccountId}`;
  const existing = glFindEntryBySource('bank_opening', sourceId, db);
  if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };

  const cents = Math.round((Number(account.opening_balance) || 0) * 100);
  if (!cents) return { ok: false, error: 'ERR_NO_OPENING_BALANCE' };

  const bankCoa = db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(account.coa_account_id);
  const equity  = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number='3400'`).get();
  if (!bankCoa || !equity) return { ok: false, error: 'ERR_MISSING_COA' };

  // A positive balance is an asset the business already held; a negative one
  // (a credit card already owing) flips both sides.
  const positive = cents > 0;
  const abs = Math.abs(cents);
  const memo = `Solde d'ouverture - ${account.name}`;
  const lines = positive
    ? [{ account_id: bankCoa.id, debit_cents: abs, credit_cents: 0, memo },
       { account_id: equity.id,  debit_cents: 0, credit_cents: abs, memo }]
    : [{ account_id: equity.id,  debit_cents: abs, credit_cents: 0, memo },
       { account_id: bankCoa.id, debit_cents: 0, credit_cents: abs, memo }];

  const { entryId } = glDraftEntry({
    entry_date: account.opening_date || new Date().toISOString().slice(0, 10),
    description: memo,
    source_type: 'bank_opening',
    source_id: sourceId,
    lines,
  }, db);
  glPostEntry(entryId, db);
  return { ok: true, entryId };
}

// Post ledger entries for bank lines that were categorized before posting
// existed (or while it was unavailable). Categorizing has posted since v1.42.0,
// but nothing ever backfilled rows classified before that, so they sat with a
// category and no entry - invisible to the ledger with no indication why.
// An orphan is a posted bank_tx entry that no bank transaction points at any
// more - the result of the reversal bug above. It double-counts until reversed.
function bankFindOrphanEntries(_db) {
  const db = _db || getDb();
  return db.prepare(
    `SELECT je.* FROM journal_entries je
     WHERE je.source_type='bank_tx' AND je.status='posted'
       AND NOT EXISTS (SELECT 1 FROM bank_transactions bt WHERE bt.journal_entry_id = je.id)`
  ).all();
}

function bankPostMissingEntries(bankAccountId, _db) {
  const db = _db || getDb();
  const rows = db.prepare(
    `SELECT bt.id FROM bank_transactions bt
     JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
     WHERE bt.bank_account_id = ? AND bt.journal_entry_id IS NULL
       AND bt.coa_account_id IS NOT NULL
       AND bt.match_status IN (${RECONCILABLE_STATUSES.map(() => '?').join(',')})`
  ).all(bankAccountId, ...RECONCILABLE_STATUSES);

  let posted = 0, skipped = 0, orphansReversed = 0, redated = 0;
  db.transaction(() => {
    // Reversals created before the date fix carry the date they were run rather
    // than the date they correct, so an as-of-August view showed the original
    // without its mirror. Pull them back into the period they belong to, as long
    // as that period is still open.
    const misdated = db.prepare(
      `SELECT rev.id, rev.entry_date AS rev_date, orig.entry_date AS orig_date, orig.period_id
       FROM journal_entries rev
       JOIN journal_entries orig ON orig.id = rev.reverses_entry_id
       WHERE rev.reverses_entry_id IS NOT NULL AND rev.entry_date <> orig.entry_date`
    ).all();
    for (const m of misdated) {
      const per = db.prepare(`SELECT status FROM accounting_periods WHERE id=?`).get(m.period_id);
      if (per && per.status === 'closed') continue;
      db.prepare(`UPDATE journal_entries SET entry_date=?, period_id=? WHERE id=?`)
        .run(m.orig_date, m.period_id, m.id);
      db.prepare(
        `INSERT INTO audit_log (device_id, module, action, record_type, record_id, old_value, new_value, reason)
         VALUES (?, 'GL', 'redate_reversal', 'journal_entry', ?, ?, ?, ?)`
      ).run(getDeviceId(), String(m.id), m.rev_date, m.orig_date, 'Reversal re-dated to the period it corrects');
      redated++;
    }

    // Clear orphaned double-counts before adding anything new.
    for (const o of bankFindOrphanEntries(db)) {
      glReverseEntry(o.id, 'Ecriture orpheline - correction', db);
      orphansReversed++;
    }
    for (const r of rows) {
      // Control accounts return null by design - their entry comes from the
      // invoice or payment document, not from the bank line.
      const id = _postBankTransactionEntry(db, r.id);
      if (id) posted++; else skipped++;
    }
  })();
  return { ok: true, posted, skipped, orphansReversed, redated, examined: rows.length };
}


// Bank subledger balances for the control-account check: what each bank account
// says it holds, independent of the ledger. Comparing this against the GL
// balance for the same account is what catches a missing opening balance, a
// duplicated entry, or a reversal filed in the wrong period - all of which
// leave the ledger internally balanced while disagreeing with the bank.
// Lines that still need someone to decide what they were. A line matched to an
// invoice or a payment is handled even with no account on it, and a transfer is
// handled by definition, so neither counts. Archived accounts are out of view.
// What the getting-started checklist needs to tick itself off: has this business
// added a bank account, brought in a statement, categorized anything, posted
// anything, registered for GST/QST. Each count is guarded on its own, so an older
// database missing one table still answers the rest.
function firstRunFacts(_db) {
  const db = _db || getDb();
  const count = (sql) => { try { return db.prepare(sql).get()?.n || 0; } catch (_) { return 0; } };
  return {
    bankAccounts:    count(`SELECT COUNT(*) AS n FROM bank_accounts WHERE COALESCE(is_archived, 0) = 0`),
    statements:      count(`SELECT COUNT(*) AS n FROM bank_statements`),
    categorized:     count(`SELECT COUNT(*) AS n FROM bank_transactions WHERE coa_account_id IS NOT NULL`),
    postedEntries:   count(`SELECT COUNT(*) AS n FROM journal_entries WHERE status = 'posted'`),
    taxRegistration: count(`SELECT COUNT(*) AS n FROM tax_registration`) > 0,
  };
}

function bankNeedsCategorizingCount(_db) {
  const db = _db || getDb();
  const row = db.prepare(
    `SELECT COUNT(*) AS n
     FROM bank_transactions bt
     JOIN bank_accounts ba ON ba.id = bt.bank_account_id
     WHERE bt.coa_account_id IS NULL
       AND COALESCE(bt.match_status, 'unmatched') <> 'matched'
       AND COALESCE(bt.is_transfer, 0) = 0
       AND COALESCE(ba.is_archived, 0) = 0`
  ).get();
  return row?.n || 0;
}

function bankSubledgerBalances(asOfDate, _db) {
  const db = _db || getDb();
  const cutoff = asOfDate || new Date().toISOString().slice(0, 10);
  return db.prepare(
    `SELECT ba.id, ba.name, ba.coa_account_id, ca.account_number,
            ba.opening_balance
              + COALESCE((SELECT SUM(bt.amount) FROM bank_transactions bt
                          WHERE bt.bank_account_id = ba.id AND bt.transaction_date <= ?), 0)
              AS balance
     FROM bank_accounts ba
     JOIN chart_of_accounts ca ON ca.id = ba.coa_account_id
     WHERE COALESCE(ba.is_archived, 0) = 0`
  ).all(cutoff).map(r => ({
    bankAccountId: r.id,
    name: r.name,
    accountNumber: r.account_number,
    coaAccountId: r.coa_account_id,
    cents: Math.round((Number(r.balance) || 0) * 100),
  }));
}

function bankStatementsList(bankAccountId, _db) {
  const db = _db || getDb();
  return db.prepare(
    `SELECT s.*, (SELECT COUNT(*) FROM bank_transactions t WHERE t.bank_statement_id = s.id) AS line_count
     FROM bank_statements s WHERE s.bank_account_id=? ORDER BY s.period_end DESC`
  ).all(bankAccountId);
}

// ── CTI/RTI INPUT TAX CREDITS ─────────────────────────────────────────────────

// Federal and Quebec sales tax rates used by the register sales split below.
const REGISTER_TPS_RATE = GST_RATE;
const REGISTER_TVQ_RATE = QST_RATE;

// One day of the daily close, split into sales before tax and the tax in them.
// The rules are in src/utils/daySales.mjs, the one calculation the Daily tab,
// the P&L, the year-end package and this return all read, so they agree: every
// shift's registers, POS sales less discounts and refunds with the POS's own
// taxes, or counted money with its tax backed out.
function _dayRegisterSales(dayData) {
  const s = salesForDay(dayData);
  return { net: s.net / 100, tps: s.gst / 100, tvq: s.qst / 100 };
}

function _monthsInRange(periodStart, periodEnd) {
  const months = [];
  const [sy, sm] = periodStart.split('-').map(Number);
  const [ey, em] = periodEnd.split('-').map(Number);
  let y = sy, m = sm;
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return months;
}

// Ledger entries whose 2100/2110 lines are tax collected on a sale: invoices, credit
// notes, and sales received by cheque (the cheque posts the tax; the bank line that
// later clears it posts nothing, so it is never counted twice).
const SALES_TAX_SOURCES_SQL = `(${TAX_SALE_SOURCES.map((s) => `'${s}'`).join(',')})`;
const PURCHASE_TAX_SOURCES_SQL = `(${TAX_PURCHASE_SOURCES.map((s) => `'${s}'`).join(',')})`;

const _dayBefore = (day) => new Date(new Date(`${day}T12:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
const _toCents = (v) => Math.round((Number(v) || 0) * 100);

// The four sales tax accounts and the one a filed return is closed to, by role.
// The postings find 2100, 2110, 1400 and 1410 by number and the daily close
// finds the first two by key: both are read, so nothing posted is missed.
function _taxAccountIds(db) {
  const out = {};
  for (const [role, def] of Object.entries(TAX_ACCOUNTS)) {
    const ids = new Set();
    try {
      const byNumber = db.prepare(`SELECT id FROM chart_of_accounts WHERE account_number=?`).get(def.number);
      // The closing account is found by its key only: its number may be one the owner already used.
      if (byNumber && role !== 'netPayable') ids.add(byNumber.id);
    } catch (_) { /* pre-ledger schema */ }
    if (def.key) {
      try {
        const byKey = db.prepare(`SELECT id FROM chart_of_accounts WHERE system_key=?`).get(def.key);
        if (byKey) ids.add(byKey.id);
      } catch (_) { /* a chart from before the keys */ }
    }
    out[role] = [...ids];
  }
  return out;
}

// What moved on the sales tax accounts between two days, by the kind of entry
// that moved it (a reversal is judged by the entry it reverses):
//   { gst: { [bucket]: cents }, qst: { ... } }
// Tax collected buckets are credits less debits; credit buckets (purchases) are
// debits less credits, so every figure reads as it does on the return.
// Buckets: closes, invoices, bankSales, badDebtOff, badDebtBack, supplierBills,
// bankPurchases, filing, and `other` = { collected: { [source]: cents }, credits: { ... } }.
function _taxLedgerMovement(db, accountIds, from, to) {
  const blank = () => ({
    closes: 0, invoices: 0, bankSales: 0, badDebtOff: 0, badDebtBack: 0,
    supplierBills: 0, bankPurchases: 0, filingPayable: 0, filingCredits: 0, other: { collected: {}, credits: {} },
  });
  const out = { gst: blank(), qst: blank() };
  const roles = [['gstPayable', 'gst', true], ['qstPayable', 'qst', true], ['gstItc', 'gst', false], ['qstItr', 'qst', false]];
  for (const [role, tax, payable] of roles) {
    const ids = accountIds[role] || [];
    if (!ids.length) continue;
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT COALESCE(orig.source_type, je.source_type) AS source,
                CASE WHEN EXISTS (SELECT 1 FROM journal_lines rl JOIN chart_of_accounts rc ON rc.id = rl.account_id
                                  WHERE rl.entry_id = je.id AND rc.type = 'revenue') THEN 1 ELSE 0 END AS sale,
                SUM(jl.credit_cents - jl.debit_cents) AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         WHERE jl.account_id IN (${ids.map(() => '?').join(',')})
           AND je.entry_date >= ? AND je.entry_date <= ?
         GROUP BY 1, 2`
      ).all(...ids, from, to);
    } catch (_) { /* pre-ledger schema */ }
    const b = out[tax];
    for (const r of rows) {
      const source = r.source || 'manual';
      const net = r.net || 0;
      if (source === TAX_FILING_SOURCE) { if (payable) b.filingPayable += net; else b.filingCredits += -net; continue; }
      if (payable) {
        if (source === TAX_CLOSE_SOURCE) b.closes += net;
        else if (TAX_SALE_SOURCES.includes(source)) b.invoices += net;
        else if (source === TAX_BANK_SOURCE && r.sale) b.bankSales += net;
        else if (source === 'bad_debt') b.badDebtOff += -net;
        else if (source === 'bad_debt_recovery') b.badDebtBack += net;
        else b.other.collected[source] = (b.other.collected[source] || 0) + net;
      } else {
        if (TAX_PURCHASE_SOURCES.includes(source)) b.supplierBills += -net;
        else if (source === TAX_BANK_SOURCE) b.bankPurchases += -net;
        else b.other.credits[source] = (b.other.credits[source] || 0) + -net;
      }
    }
  }
  return out;
}

// Sales before tax in the ledger between two days, in cents: the revenue lines
// of the daily closes, and of the bank deposits booked as a sale with tax.
function _taxLedgerSales(db, accountIds, from, to) {
  const out = { closes: 0, bankSales: 0, bankSaleCount: 0, bankPurchaseCount: 0 };
  const payable = [...(accountIds.gstPayable || []), ...(accountIds.qstPayable || [])];
  const credits = [...(accountIds.gstItc || []), ...(accountIds.qstItr || [])];
  const marks = (ids) => ids.map(() => '?').join(',');
  try {
    out.closes = db.prepare(
      `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
       LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
       JOIN chart_of_accounts ca ON ca.id = jl.account_id
       WHERE ca.type = 'revenue' AND je.entry_date >= ? AND je.entry_date <= ?
         AND COALESCE(orig.source_type, je.source_type) = ?`
    ).get(from, to, TAX_CLOSE_SOURCE).net || 0;
    if (payable.length) {
      const row = db.prepare(
        `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) AS net,
                COUNT(DISTINCT CASE WHEN je.status='posted' AND je.reverses_entry_id IS NULL THEN je.id END) AS n
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         JOIN chart_of_accounts ca ON ca.id = jl.account_id
         WHERE ca.type = 'revenue' AND je.entry_date >= ? AND je.entry_date <= ?
           AND COALESCE(orig.source_type, je.source_type) = ?
           AND EXISTS (SELECT 1 FROM journal_lines tl WHERE tl.entry_id = je.id AND tl.account_id IN (${marks(payable)}))`
      ).get(from, to, TAX_BANK_SOURCE, ...payable);
      out.bankSales = row.net || 0;
      out.bankSaleCount = row.n || 0;
    }
    if (credits.length) {
      out.bankPurchaseCount = db.prepare(
        `SELECT COUNT(DISTINCT je.id) AS n
         FROM journal_entries je
         WHERE je.status = 'posted' AND je.reverses_entry_id IS NULL AND je.source_type = ?
           AND je.entry_date >= ? AND je.entry_date <= ?
           AND EXISTS (SELECT 1 FROM journal_lines tl WHERE tl.entry_id = je.id AND tl.account_id IN (${marks(credits)}))`
      ).get(TAX_BANK_SOURCE, from, to, ...credits).n || 0;
    }
  } catch (_) { /* pre-ledger schema */ }
  return out;
}

// The daily closes as the Daily tab holds them, between two days: sales before
// tax and the tax in them. A revenue typed over a whole month replaces its days.
function _registerFromBooks(db, liveData, from, to) {
  const out = { rev: 0, tps: 0, tvq: 0 };
  for (const month of _monthsInRange(from, to)) {
    const [my, mm] = month.split('-');
    const daysInMonth = new Date(parseInt(my), parseInt(mm), 0).getDate();
    const first = `${month}-01`, last = `${month}-${String(daysInMonth).padStart(2, '0')}`;
    const plData = _kvJson(db, `dicann-pl-${month}`, {}) || {};
    if (plData._revenueOverride != null && from <= first && to >= last) {
      // A revenue typed over the month is a figure before tax (the P&L line).
      out.rev += plData._revenueOverride;
      out.tps += plData._revenueOverride * REGISTER_TPS_RATE;
      out.tvq += plData._revenueOverride * REGISTER_TVQ_RATE;
      continue;
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const key = `${month}-${String(d).padStart(2, '0')}`;
      if (key < from || key > to) continue;
      const day = _dayRegisterSales(liveData[key]);
      out.rev += day.net; out.tps += day.tps; out.tvq += day.tvq;
    }
  }
  return out;
}

// Taxes typed on the bills of the monthly P&L, between two days. These bills
// are not in the ledger. A bill with no full date is taken as the first of its month.
function _plBillsTax(db, from, to) {
  const out = { tps: 0, tvq: 0, ids: [] };
  for (const month of _monthsInRange(from, to)) {
    const plData = _kvJson(db, `dicann-pl-${month}`, {}) || {};
    for (const key of Object.keys(plData)) {
      if (!key.endsWith('_bills') || !Array.isArray(plData[key])) continue;
      for (const bill of plData[key]) {
        if (!bill) continue;
        const day = _isDay(bill.date) && String(bill.date).startsWith(month) ? bill.date : `${month}-01`;
        if (day < from || day > to) continue;
        const tps = parseFloat(bill.tps_paid) || 0;
        const tvq = parseFloat(bill.tvq_paid) || 0;
        const bizPct = parseFloat(bill.business_use_pct);
        const pct = (Number.isFinite(bizPct) ? bizPct : 100) / 100;
        if (tps > 0 || tvq > 0) {
          out.tps += tps * pct;
          out.tvq += tvq * pct;
          out.ids.push(`${month}/${key}/${bill.id}`);
        }
      }
    }
  }
  return out;
}

// Tax on categorized bank lines as the Bank screen holds it, between two days.
function _bankLinesTax(db, from, to) {
  const out = { tpsCti: 0, tvqCti: 0, purchaseCount: 0, tpsSales: 0, tvqSales: 0, sales: 0, saleCount: 0 };
  try {
    const row = db.prepare(
      // Signed like the ledger posting: a purchase adds to the claim, a refund
      // takes its tax back off. Lines that carry no tax by _bankLineCarriesTax
      // (a customer payment, a transfer) are left out whatever they hold.
      `SELECT COALESCE(SUM(CASE WHEN bt.amount < 0 THEN 1 ELSE -1 END * bt.tps_paid * COALESCE(ca.itc_pct, 100) / 100.0), 0) AS tps,
              COALESCE(SUM(CASE WHEN bt.amount < 0 THEN 1 ELSE -1 END * bt.tvq_paid * COALESCE(ca.itc_pct, 100) / 100.0), 0) AS tvq,
              COUNT(*) AS n
       FROM bank_transactions bt
       JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
       WHERE bt.transaction_date >= ? AND bt.transaction_date <= ?
         AND bt.coa_account_id IS NOT NULL
         AND COALESCE(bt.is_transfer, 0) = 0
         AND (bt.amount < 0 OR ca.type IN (${REFUND_ACCOUNT_TYPES.map(() => '?').join(',')}))
         AND (COALESCE(bt.tps_paid,0) <> 0 OR COALESCE(bt.tvq_paid,0) <> 0)`
    ).get(from, to, ...REFUND_ACCOUNT_TYPES);
    out.tpsCti = row?.tps || 0;
    out.tvqCti = row?.tvq || 0;
    out.purchaseCount = row?.n || 0;
  } catch (_) { /* pre-v35 schema - no tax columns yet */ }
  // Deposits booked straight to a revenue account (sales with no invoice). The
  // line's tax columns hold the tax inside the deposit.
  try {
    const row = db.prepare(
      `SELECT COALESCE(SUM(bt.tps_paid), 0) AS tps, COALESCE(SUM(bt.tvq_paid), 0) AS tvq,
              COALESCE(SUM(bt.amount - COALESCE(bt.tps_paid,0) - COALESCE(bt.tvq_paid,0)), 0) AS net,
              COUNT(*) AS n
       FROM bank_transactions bt JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
       WHERE bt.transaction_date >= ? AND bt.transaction_date <= ? AND bt.amount > 0
         AND COALESCE(bt.is_transfer, 0) = 0 AND (bt.matched_entity_type IS NULL OR bt.matched_entity_type = '')
         AND (COALESCE(bt.tps_paid,0) <> 0 OR COALESCE(bt.tvq_paid,0) <> 0)
         AND ca.type IN (${SALES_ACCOUNT_TYPES.map(() => '?').join(',')})`
    ).get(from, to, ...SALES_ACCOUNT_TYPES);
    out.tpsSales = row?.tps || 0;
    out.tvqSales = row?.tvq || 0;
    out.sales = row?.net || 0;
    out.saleCount = row?.n || 0;
  } catch (_) { /* pre-v35 schema */ }
  return out;
}

// Days between two dates that hold sales in the Daily tab and no posted close in the ledger.
function _closesNotPosted(db, liveData, from, to) {
  let posted = new Set();
  try {
    posted = new Set(db.prepare(
      `SELECT source_id FROM journal_entries WHERE source_type=? AND status='posted' AND entry_date >= ? AND entry_date <= ?`
    ).all(TAX_CLOSE_SOURCE, from, to).map((r) => r.source_id));
  } catch (_) { /* pre-ledger schema */ }
  return Object.keys(liveData || {}).filter((k) => _isDay(k) && k >= from && k <= to && !posted.has(k) && salesForDay(liveData[k]).source).length;
}

// The return against the ledger, line by line, for the screen: what each source
// puts on the return and what the ledger holds for it, in cents. A row whose two
// sides differ is a difference to explain before filing.
function _taxTieOut({ onReturn, ledger, plBills, carried, balances }) {
  const rows = [];
  const row = (key, side, gstReturn, qstReturn, gstLedger, qstLedger, source = null) => {
    if (!gstReturn && !qstReturn && !gstLedger && !qstLedger) return;
    rows.push({ key, side, source, gstReturn, qstReturn, gstLedger, qstLedger });
  };
  const R = onReturn, L = ledger;
  row('closes', 'collected', R.gst.closes, R.qst.closes, L.gst.closes, L.qst.closes);
  row('invoices', 'collected', R.gst.invoices, R.qst.invoices, L.gst.invoices, L.qst.invoices);
  row('bankSales', 'collected', R.gst.bankSales, R.qst.bankSales, L.gst.bankSales, L.qst.bankSales);
  row('badDebtBack', 'collected', R.gst.badDebtBack, R.qst.badDebtBack, L.gst.badDebtBack, L.qst.badDebtBack);
  for (const source of new Set([...Object.keys(L.gst.other.collected), ...Object.keys(L.qst.other.collected)])) {
    row('other', 'collected', 0, 0, L.gst.other.collected[source] || 0, L.qst.other.collected[source] || 0, source);
  }
  row('carried', 'collected', carried.gstCollected, carried.qstCollected, 0, 0);
  row('supplierBills', 'credits', R.gst.supplierBills, R.qst.supplierBills, L.gst.supplierBills, L.qst.supplierBills);
  row('bankPurchases', 'credits', R.gst.bankPurchases, R.qst.bankPurchases, L.gst.bankPurchases, L.qst.bankPurchases);
  row('plBills', 'credits', plBills.gst, plBills.qst, 0, 0);
  row('badDebtOff', 'credits', R.gst.badDebtOff, R.qst.badDebtOff, L.gst.badDebtOff, L.qst.badDebtOff);
  for (const source of new Set([...Object.keys(L.gst.other.credits), ...Object.keys(L.qst.other.credits)])) {
    row('other', 'credits', 0, 0, L.gst.other.credits[source] || 0, L.qst.other.credits[source] || 0, source);
  }
  row('carried', 'credits', carried.gstCredits, carried.qstCredits, 0, 0);
  const net = (field) => rows.reduce((s, r) => s + (r.side === 'collected' ? r[field] : -r[field]), 0);
  const out = {
    rows,
    gstReturn: net('gstReturn'), qstReturn: net('qstReturn'),
    gstLedger: net('gstLedger'), qstLedger: net('qstLedger'),
    // What the entries that closed filed returns took off these accounts in the period.
    // (a debit to the payable accounts, a credit to the receivable ones: net tax, positive when owed)
    gstClosed: L.gst.filingCredits - L.gst.filingPayable, qstClosed: L.qst.filingCredits - L.qst.filingPayable,
    balances,
  };
  out.gstDifference = out.gstReturn - out.gstLedger;
  out.qstDifference = out.qstReturn - out.qstLedger;
  return out;
}

// What the sales tax accounts hold at the end of a day, in cents: 2100, 2110 and
// the closing account as credits, 1400 and 1410 as debits.
function _taxBalances(db, accountIds, asOf) {
  const out = {};
  for (const role of Object.keys(TAX_ACCOUNTS)) {
    const ids = accountIds[role] || [];
    out[role] = 0;
    if (!ids.length) continue;
    try {
      const net = db.prepare(
        `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) AS net
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         WHERE jl.account_id IN (${ids.map(() => '?').join(',')}) AND je.entry_date <= ?`
      ).get(...ids, asOf).net || 0;
      out[role] = (role === 'gstItc' || role === 'qstItr') ? -net : net;
    } catch (_) { /* pre-ledger schema */ }
  }
  return out;
}

// The GST/QST return of a period.
//
// From the day the daily closes are posted to the ledger (the start date chosen
// in General ledger, Daily closes), the return reads the ledger only: the tax of
// a closed day is the tax its entry booked, and a bank line counts for what it
// posted. Before that day it reads the books as the screens hold them, the
// method used until then; a period that holds the start date does both, each
// for its own days. `basis` says which.
//
//   log         false computes without writing the calculation log (a look, not a filing)
//   own         true leaves out everything about other periods (changes found on
//               returns already filed, and the comparison with the ledger)
//   adjustFrom  the filed periods whose changes this return carries, by id; when
//               not given, those the app carries on its own (see carriesByDefault)
function taxPeriodCompute(periodStartIn, periodEndIn, _db, { log = true, own = false, adjustFrom = null, liveData: liveIn = null } = {}) {
  const db = _db || getDb();
  // The screen sends months ("2026-09"); every date filter below needs days.
  const { start: periodStart, end: periodEnd } = periodBounds(periodStartIn, periodEndIn);
  const months = _monthsInRange(periodStart, periodEnd);
  const liveData = liveIn || _kvJson(db, LIVE_DATA_KEY, {}) || {};

  // Which days are read from the books and which from the ledger.
  const ledgerStart = ledgerSalesStartGet(db);
  let books = { from: periodStart, to: periodEnd };
  let led = null;
  if (ledgerStart && ledgerStart <= periodEnd) {
    led = { from: ledgerStart > periodStart ? ledgerStart : periodStart, to: periodEnd };
    books = ledgerStart > periodStart ? { from: periodStart, to: _dayBefore(ledgerStart) } : null;
  }
  const basis = !led ? TAX_BASIS.BOOKS : (!books ? TAX_BASIS.LEDGER : TAX_BASIS.MIXED);

  const accountIds = _taxAccountIds(db);
  const noMove = _taxLedgerMovement(db, {}, periodStart, periodEnd);
  const moveLed = led ? _taxLedgerMovement(db, accountIds, led.from, led.to) : noMove;
  const salesLed = led ? _taxLedgerSales(db, accountIds, led.from, led.to) : { closes: 0, bankSales: 0, bankSaleCount: 0, bankPurchaseCount: 0 };

  // Daily closes: the books for their days, the ledger for its days.
  const regBooks = books ? _registerFromBooks(db, liveData, books.from, books.to) : { rev: 0, tps: 0, tvq: 0 };
  const plRevenue = regBooks.rev + salesLed.closes / 100;
  const tpsCollectedFromRegister = regBooks.tps + moveLed.gst.closes / 100;
  const tvqCollectedFromRegister = regBooks.tvq + moveLed.qst.closes / 100;

  // CTI/RTI typed on the bills of the monthly P&L. They are not in the ledger,
  // so they are on the return for the days read from the books only.
  const plBooks = books ? _plBillsTax(db, books.from, books.to) : { tps: 0, tvq: 0, ids: [] };
  const billIds = plBooks.ids;
  const tpsCtiFromBills = plBooks.tps;
  const tvqRtiFromBills = plBooks.tvq;

  // Categorized bank lines. Expenses recorded this way never appear as monthly
  // P&L bills, so the two sources are additive - the same expense must be
  // entered in one place only.
  const bankBooks = books ? _bankLinesTax(db, books.from, books.to)
    : { tpsCti: 0, tvqCti: 0, purchaseCount: 0, tpsSales: 0, tvqSales: 0, sales: 0, saleCount: 0 };
  const tpsCtiFromBank = bankBooks.tpsCti + moveLed.gst.bankPurchases / 100;
  const tvqCtiFromBank = bankBooks.tvqCti + moveLed.qst.bankPurchases / 100;
  const bankTxCount = bankBooks.purchaseCount + salesLed.bankPurchaseCount;
  const tpsCollectedFromBank = bankBooks.tpsSales + moveLed.gst.bankSales / 100;
  const tvqCollectedFromBank = bankBooks.tvqSales + moveLed.qst.bankSales / 100;
  const salesFromBank = bankBooks.sales + salesLed.bankSales / 100;
  const bankSaleCount = bankBooks.saleCount + salesLed.bankSaleCount;

  // Tax collected on invoices. The figures above come from daily register sales,
  // which is the whole story for a restaurant and none of it for a business that
  // invoices its customers - that business reported zero tax collected and filed
  // for a refund it was not owed. Scoped to invoice and credit note entries so the
  // input tax credits that also debit 2100/2110 are not counted twice; they are
  // already reported separately below. A reversal is judged by the entry it
  // reverses, so a cancelled invoice takes its tax back out.
  const _salesSourced = (accountNumber) => {
    try {
      const row = db.prepare(
        `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) / 100.0 AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         JOIN chart_of_accounts ca ON ca.id = jl.account_id
         WHERE ca.account_number = ?
           AND je.entry_date >= ? AND je.entry_date <= ?
           AND COALESCE(orig.source_type, je.source_type) IN ${SALES_TAX_SOURCES_SQL}`
      ).get(accountNumber, periodStart, periodEnd);
      return row?.amt || 0;
    } catch (_) { return 0; }
  };
  const _salesRevenue = () => {
    try {
      const row = db.prepare(
        `SELECT COALESCE(SUM(jl.credit_cents - jl.debit_cents), 0) / 100.0 AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         JOIN chart_of_accounts ca ON ca.id = jl.account_id
         WHERE ca.type = 'revenue'
           AND je.entry_date >= ? AND je.entry_date <= ?
           AND (COALESCE(orig.source_type, je.source_type) IN ('invoice','credit_note')
                OR (COALESCE(orig.source_type, je.source_type) = 'cheque'
                    AND EXISTS (SELECT 1 FROM journal_lines tl JOIN chart_of_accounts tc ON tc.id = tl.account_id
                                WHERE tl.entry_id = je.id AND tc.account_number IN ('2100','2110'))))`
      ).get(periodStart, periodEnd);
      return row?.amt || 0;
    } catch (_) { return 0; }
  };
  const tpsCollectedFromInvoices = _salesSourced(TAX_ACCOUNTS.gstPayable.number);
  const tvqCollectedFromInvoices = _salesSourced(TAX_ACCOUNTS.qstPayable.number);
  const invoicedRevenue = _salesRevenue();

  const tpsCollected = tpsCollectedFromRegister + tpsCollectedFromInvoices + tpsCollectedFromBank;
  const tvqCollected = tvqCollectedFromRegister + tvqCollectedFromInvoices + tvqCollectedFromBank;

  // Box 101: taxable supplies, before tax, from both channels.
  const supplies = plRevenue + invoicedRevenue + salesFromBank;

  // Bills recorded in the Bills screen post their recoverable tax to 1400 / 1410
  // the moment they are saved, so the ledger is the source for them: posted
  // debits net of reversals, dated in the period, from supplier_bill entries
  // only. A reversed bill nets to zero. A statement line linked to a bill carries
  // no tax of its own (it settles the payable), so the bank total above and this
  // one never count the same purchase twice.
  let tpsCtiFromSupplierBills = 0, tvqRtiFromSupplierBills = 0, supplierBillCount = 0;
  try {
    const row = db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN ca.account_number='1400' THEN jl.debit_cents - jl.credit_cents END), 0) / 100.0 AS tps,
         COALESCE(SUM(CASE WHEN ca.account_number='1410' THEN jl.debit_cents - jl.credit_cents END), 0) / 100.0 AS tvq,
         COUNT(DISTINCT CASE WHEN je.status='posted' AND je.reverses_entry_id IS NULL THEN je.source_id END) AS n
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
       LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
       JOIN chart_of_accounts ca ON ca.id = jl.account_id
       WHERE ca.account_number IN ('1400','1410')
         AND COALESCE(orig.source_type, je.source_type) IN ${PURCHASE_TAX_SOURCES_SQL}
         AND je.entry_date >= ? AND je.entry_date <= ?`
    ).get(periodStart, periodEnd);
    tpsCtiFromSupplierBills = row?.tps || 0;
    tvqRtiFromSupplierBills = row?.tvq || 0;
    supplierBillCount = row?.n || 0;
  } catch (_) { /* pre-ledger schema */ }

  // Bad debts: a write-off takes the tax on the unpaid balance back (added to the
  // credits side of the return, GST line 107 / QST line 207); a recovery puts it
  // back (GST line 104 / QST line 204). Read from the ledger by source, so a
  // reversed write-off nets to nothing.
  const _badDebtTax = (accountNumber, sourceType) => {
    try {
      const row = db.prepare(
        `SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) / 100.0 AS amt
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed')
         LEFT JOIN journal_entries orig ON orig.id = je.reverses_entry_id
         JOIN chart_of_accounts ca ON ca.id = jl.account_id
         WHERE ca.account_number = ?
           AND je.entry_date >= ? AND je.entry_date <= ?
           AND COALESCE(orig.source_type, je.source_type) = ?`
      ).get(accountNumber, periodStart, periodEnd, sourceType);
      return row?.amt || 0;
    } catch (_) { return 0; }
  };
  const tpsBadDebtWrittenOff = _badDebtTax('2100', 'bad_debt');
  const tvqBadDebtWrittenOff = _badDebtTax('2110', 'bad_debt');
  const tpsBadDebtRecovered = -_badDebtTax('2100', 'bad_debt_recovery');
  const tvqBadDebtRecovered = -_badDebtTax('2110', 'bad_debt_recovery');

  const tpsCti = tpsCtiFromBills + tpsCtiFromBank + tpsCtiFromSupplierBills;
  const tvqRti = tvqRtiFromBills + tvqCtiFromBank + tvqRtiFromSupplierBills;

  const netTpsOwed = tpsCollected - tpsCti - tpsBadDebtWrittenOff + tpsBadDebtRecovered;
  const netTvqOwed = tvqCollected - tvqRti - tvqBadDebtWrittenOff + tvqBadDebtRecovered;

  // Check for suspense blockers
  const suspenseCount = db.prepare(
    `SELECT COUNT(*) AS cnt FROM bank_transactions
     WHERE coa_account_id IS NOT NULL AND tax_claimable = 0
       AND match_status IN ('manual','suggested') AND reconciled = 0`
  ).get().cnt;

  // Log calculation
  const now = new Date().toISOString();
  if (log) {
    const logStmt = db.prepare(
      `INSERT INTO tax_calc_log (tax_period_id, calculation_type, formula_version, input_snapshot, result, calculated_at)
       VALUES (NULL, ?, ?, ?, ?, ?)`
    );
    db.transaction(() => {
      logStmt.run('tps_collected', TAX_FORMULA, JSON.stringify({ months, basis }), tpsCollected, now);
      logStmt.run('tvq_collected', TAX_FORMULA, JSON.stringify({ months, basis }), tvqCollected, now);
      logStmt.run('cti', TAX_FORMULA, JSON.stringify({ months, basis, billIds, supplierBillCount, bankTxCount }), tpsCti, now);
      logStmt.run('rti', TAX_FORMULA, JSON.stringify({ months, basis, billIds, supplierBillCount, bankTxCount }), tvqRti, now);
    })();
  }

  const result = {
    periodStart, periodEnd,
    // Where the figures come from: the books, the ledger, or each for its days.
    basis, ledgerStart, formula: TAX_FORMULA,
    tpsCollected, tvqCollected, tpsCti, tvqRti,
    netTpsOwed, netTvqOwed, supplies,
    // Each half of the filing figure stays visible so it can be traced back.
    tpsCollectedFromRegister, tvqCollectedFromRegister,
    tpsCollectedFromInvoices, tvqCollectedFromInvoices,
    tpsCollectedFromBank, tvqCollectedFromBank, salesFromBank, bankSaleCount,
    // The daily close and bank deposits coded as sales both report tax in this
    // period: if the deposits are those same sales, the tax is counted twice.
    doubleCountRisk: doubleCountRisk({ tpsCollectedFromRegister, tvqCollectedFromRegister, tpsCollectedFromBank, tvqCollectedFromBank }),
    plRevenue, invoicedRevenue,
    // Broken out so the filing figure is auditable back to its two sources.
    tpsCtiFromBills, tvqRtiFromBills, tpsCtiFromBank, tvqCtiFromBank, bankTxCount,
    tpsCtiFromSupplierBills, tvqRtiFromSupplierBills, supplierBillCount,
    tpsBadDebtWrittenOff, tvqBadDebtWrittenOff, tpsBadDebtRecovered, tvqBadDebtRecovered,
    suspenseCount,
    billCount: billIds.length + supplierBillCount,
    months,
    blockers: suspenseCount > 0
      ? [{ type: 'suspense', count: suspenseCount }]
      : [],
    adjustments: [],
    notInLedger: [],
    tieOut: null,
  };
  if (own) return result;

  // What the books hold for the days read from the ledger and the ledger does
  // not: it is not on this return, and the owner is told what and how much.
  if (led) {
    const regLed = _registerFromBooks(db, liveData, led.from, led.to);
    const gst = _toCents(regLed.tps) - moveLed.gst.closes, qst = _toCents(regLed.tvq) - moveLed.qst.closes;
    if (gst || qst) {
      result.notInLedger.push({ type: 'closes', gstCents: gst, qstCents: qst, days: _closesNotPosted(db, liveData, led.from, led.to) });
    }
    const plLed = _plBillsTax(db, led.from, led.to);
    if (plLed.ids.length) {
      result.notInLedger.push({ type: 'plBills', gstCents: _toCents(plLed.tps), qstCents: _toCents(plLed.tvq), count: plLed.ids.length });
    }
    const bankLed = _bankLinesTax(db, led.from, led.to);
    const sGst = _toCents(bankLed.tpsSales) - moveLed.gst.bankSales, sQst = _toCents(bankLed.tvqSales) - moveLed.qst.bankSales;
    if (sGst || sQst) result.notInLedger.push({ type: 'bankSales', gstCents: sGst, qstCents: sQst });
    const pGst = _toCents(bankLed.tpsCti) - moveLed.gst.bankPurchases, pQst = _toCents(bankLed.tvqCti) - moveLed.qst.bankPurchases;
    if (pGst || pQst) result.notInLedger.push({ type: 'bankPurchases', gstCents: pGst, qstCents: pQst });
  }

  // Changes found on returns already filed. The filed figures stay as they are:
  // the difference goes on a later return, named.
  try {
    const rows = db.prepare(`SELECT * FROM tax_periods ORDER BY period_end ASC, id ASC`).all();
    const chosen = Array.isArray(adjustFrom) ? adjustFrom.map(String) : null;
    for (const row of rows) {
      if (row.status !== 'filed') continue;
      let nowOwn;
      try { nowOwn = taxPeriodCompute(row.period_start, row.period_end, db, { log: false, own: true, liveData }); } catch (_) { continue; }
      const figures = outstandingOf(row, ownFigures(nowOwn), rows);
      if (isZeroFigures({ ...figures, accounts: null })) continue;
      // Carried on its own only when the two calculations are the same one.
      const byDefault = carriesByDefault(row) && nowOwn.basis === row.basis;
      result.adjustments.push({
        periodId: row.id, periodStart: row.period_start, periodEnd: row.period_end,
        figures, byDefault, included: chosen ? chosen.includes(String(row.id)) : byDefault,
      });
    }
  } catch (_) { /* a tax_periods table from before the columns this reads */ }

  // The return against the ledger.
  const moveAll = _taxLedgerMovement(db, accountIds, periodStart, periodEnd);
  const onReturn = { gst: {}, qst: {} };
  const put = (tax, key, dollars) => { onReturn[tax][key] = _toCents(dollars); };
  put('gst', 'closes', tpsCollectedFromRegister); put('qst', 'closes', tvqCollectedFromRegister);
  put('gst', 'invoices', tpsCollectedFromInvoices); put('qst', 'invoices', tvqCollectedFromInvoices);
  put('gst', 'bankSales', tpsCollectedFromBank); put('qst', 'bankSales', tvqCollectedFromBank);
  put('gst', 'badDebtBack', tpsBadDebtRecovered); put('qst', 'badDebtBack', tvqBadDebtRecovered);
  put('gst', 'supplierBills', tpsCtiFromSupplierBills); put('qst', 'supplierBills', tvqRtiFromSupplierBills);
  put('gst', 'bankPurchases', tpsCtiFromBank); put('qst', 'bankPurchases', tvqCtiFromBank);
  put('gst', 'badDebtOff', tpsBadDebtWrittenOff); put('qst', 'badDebtOff', tvqBadDebtWrittenOff);
  result.tieOut = _taxTieOut({
    onReturn, ledger: moveAll,
    plBills: { gst: _toCents(tpsCtiFromBills), qst: _toCents(tvqRtiFromBills) },
    carried: sumFigures(result.adjustments.filter((a) => a.included).map((a) => ({ ...a.figures, accounts: null }))),
    balances: _taxBalances(db, accountIds, periodEnd),
  });
  return result;
}

// A refusal is returned, never thrown: the screen shows it in the operator's language.
const _taxRefusal = (code, extra = {}) => ({ ok: false, code, ...extra });

function _filedPeriodOverlapping(db, periodStart, periodEnd, exceptId = null) {
  const filed = db.prepare(`SELECT id, period_start, period_end FROM tax_periods WHERE status='filed'`).all();
  return filed.find(p => p.id !== exceptId && periodsOverlap(p.period_start, p.period_end, periodStart, periodEnd)) || null;
}

const _wholeCents = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);

// Saves the figures of a period. The figures of the return come from the screen
// that computed them; where they came from (books or ledger), the period's own
// figures in cents and what it carries from filed returns are worked out again
// here, so the entry that later closes the period never rests on what a screen sent.
//   adjustFrom                               filed periods whose changes this return carries
//   instalmentGstCents, instalmentQstCents   lines 110 and 210
//   rebateGstCents, rebateQstCents           lines 111 and 211
function taxPeriodSave(data, _db) {
  const db = _db || getDb();
  const {
    id, periodType = 'quarterly', periodStart, periodEnd,
    tpsCollected = 0, tvqCollected = 0, tpsCti = 0, tvqRti = 0,
    netTpsOwed = 0, netTvqOwed = 0, notes = null, supplies = 0,
    adjustFrom = null,
    instalmentGstCents = 0, instalmentQstCents = 0, rebateGstCents = 0, rebateQstCents = 0,
  } = data || {};

  const update = (rowId, start, end) => {
    let basis = null, own = null, carried = [];
    try {
      const c = taxPeriodCompute(start, end, db, { log: false, adjustFrom });
      basis = c.basis;
      own = ownFigures(c);
      carried = c.adjustments.filter((a) => a.included)
        .map((a) => ({ periodId: a.periodId, periodStart: a.periodStart, periodEnd: a.periodEnd, figures: a.figures }));
    } catch (_) { /* a period in a form no longer computed keeps the figures it was given */ }
    db.prepare(
      `UPDATE tax_periods SET tps_collected=?, tvq_collected=?, tps_cti=?, tvq_rti=?,
       net_tps_owed=?, net_tvq_owed=?, notes=?, supplies=?,
       basis=?, formula=?, own_json=?, adjust_json=?,
       instalment_gst_cents=?, instalment_qst_cents=?, rebate_gst_cents=?, rebate_qst_cents=? WHERE id=?`
    ).run(tpsCollected, tvqCollected, tpsCti, tvqRti, netTpsOwed, netTvqOwed, notes, supplies,
      basis, TAX_FORMULA, own ? JSON.stringify(own) : null, JSON.stringify(carried),
      _wholeCents(instalmentGstCents), _wholeCents(instalmentQstCents), _wholeCents(rebateGstCents), _wholeCents(rebateQstCents), rowId);
    return { ok: true, ...db.prepare(`SELECT * FROM tax_periods WHERE id=?`).get(rowId) };
  };

  if (id) {
    const row = db.prepare(`SELECT id, status, period_start, period_end FROM tax_periods WHERE id=?`).get(id);
    if (!row) return _taxRefusal('not_found');
    // A filed period keeps the figures it was filed with.
    if (row.status === 'filed') return _taxRefusal('period_filed', { periodStart: row.period_start, periodEnd: row.period_end });
    return update(id, row.period_start, row.period_end);
  }

  try { periodBounds(periodStart, periodEnd); } catch (_) { return _taxRefusal('bad_period'); }

  // Months already reported on a filed return are not saved a second time.
  const filed = _filedPeriodOverlapping(db, periodStart, periodEnd);
  if (filed) return _taxRefusal('overlaps_filed', { periodStart: filed.period_start, periodEnd: filed.period_end });

  // Computing the same open period again replaces its figures: one period, one row.
  const open = db.prepare(
    `SELECT id FROM tax_periods WHERE status <> 'filed' AND period_start=? AND period_end=? ORDER BY id DESC LIMIT 1`
  ).get(periodStart, periodEnd);
  if (open) {
    db.prepare(`UPDATE tax_periods SET period_type=? WHERE id=?`).run(periodType, open.id);
    return update(open.id, periodStart, periodEnd);
  }

  return db.transaction(() => {
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO tax_periods (period_type, period_start, period_end, status) VALUES (?, ?, ?, 'open')`
    ).run(periodType, periodStart, periodEnd);
    return update(lastInsertRowid, periodStart, periodEnd);
  })();
}

// The accounts of a filing entry, by role. A missing one is reported, never guessed.
function _filingAccounts(db) {
  let ids = _taxAccountIds(db);
  if (!ids.netPayable.length) {
    // A chart restored from a backup older than the account has none: put it back.
    try { ensureTaxAccounts(db); ids = _taxAccountIds(db); } catch (_) {}
  }
  const out = {}, missing = [];
  for (const role of Object.keys(TAX_ACCOUNTS)) {
    const row = ids[role].length ? db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(ids[role][0]) : null;
    if (row && !row.is_archived) out[role] = row; else missing.push(TAX_ACCOUNTS[role].number);
  }
  return { accounts: out, missing };
}

// Posts the entry that moves what a return reported off 2100, 2110, 1400 and
// 1410 to "Net sales tax payable". Returns the entry id, or null when the
// figures are not in the ledger or come to nothing. Throws ERR_* on a refusal.
function _postFilingEntry(db, { sourceId, date, accounts, description }) {
  const lines = filingEntryLines(accounts);
  if (!lines.length) return null;
  const existing = glFindEntryBySource(TAX_FILING_SOURCE, sourceId, db);
  if (existing) return existing.id;
  const { accounts: found } = _filingAccounts(db);
  const needed = lines.filter((l) => !found[l.key]).map((l) => TAX_ACCOUNTS[l.key].number);
  if (needed.length) throw new Error(`ERR_TAX_ACCOUNT_MISSING: ${[...new Set(needed)].join(', ')}`);
  const { entryId } = glDraftEntry({
    entry_date: date, description, source_type: TAX_FILING_SOURCE, source_id: String(sourceId),
    lines: lines.map((l) => ({
      account_id: found[l.key].id, debit_cents: l.cents > 0 ? l.cents : 0, credit_cents: l.cents < 0 ? -l.cents : 0,
    })),
  }, db);
  glPostEntry(entryId, db);
  return entryId;
}

const _filingRefusal = (err, extra) => {
  const msg = String(err?.message ?? err);
  if (msg.startsWith('ERR_PERIOD_CLOSED')) return _taxRefusal('month_closed', extra);
  if (msg.startsWith('ERR_TAX_ACCOUNT_MISSING')) return _taxRefusal('account_missing', { ...extra, detail: msg.split(': ')[1] || '' });
  return _taxRefusal('not_posted', { ...extra, detail: msg });
};

// Filing freezes the period: the row keeps its figures (two triggers refuse a
// change to them) and a snapshot records both what was filed and what the
// books said that day, so a later difference can be explained. A period read
// from the ledger is also closed there: one entry dated the last day of the
// period moves what the return reported from the four sales tax accounts to
// "Net sales tax payable", where the payment to Revenu Quebec is then matched.
// A refusal of that entry refuses the filing: nothing is half done.
function taxPeriodMarkFiled(id, confirmationNumber, paidAmount, _db, { lang = 'fr' } = {}) {
  const db = _db || getDb();
  const row = db.prepare(`SELECT * FROM tax_periods WHERE id=?`).get(id);
  if (!row) return _taxRefusal('not_found');
  if (row.status === 'filed') return _taxRefusal('already_filed', { periodStart: row.period_start, periodEnd: row.period_end });
  const other = _filedPeriodOverlapping(db, row.period_start, row.period_end, row.id);
  if (other) return _taxRefusal('overlaps_filed', { periodStart: other.period_start, periodEnd: other.period_end });

  const now = new Date().toISOString();
  let booksAtFiling = null;
  try { booksAtFiling = savedFiguresFrom(taxPeriodCompute(row.period_start, row.period_end, db, { log: false, own: true })); } catch (_) { /* a period saved in a form no longer computed */ }
  const snapshot = JSON.stringify({
    filedAt: now,
    filed: {
      tpsCollected: row.tps_collected, tvqCollected: row.tvq_collected,
      tpsCti: row.tps_cti, tvqRti: row.tvq_rti,
      netTpsOwed: row.net_tps_owed, netTvqOwed: row.net_tvq_owed, supplies: row.supplies,
    },
    booksAtFiling,
  });

  // What the entry closes: the period's own figures in the ledger, and those of
  // the changes it carries from filed returns that were read from the ledger too.
  let closing = null;
  if (row.basis === TAX_BASIS.LEDGER) {
    const own = ownOfRow(row);
    if (own.accounts) {
      closing = { ...own.accounts };
      for (const a of carriedOf(row)) {
        if (!a.figures || !a.figures.accounts) continue;
        for (const k of Object.keys(closing)) closing[k] += Math.round(Number(a.figures.accounts[k]) || 0);
      }
    }
  }
  let end = row.period_end;
  try { end = periodBounds(row.period_start, row.period_end).end; } catch (_) {}
  const extra = { periodStart: row.period_start, periodEnd: row.period_end, date: end };

  try {
    db.transaction(() => {
      const entryId = closing ? _postFilingEntry(db, {
        sourceId: String(id), date: end, accounts: closing,
        description: lang === 'en'
          ? `GST/QST return ${row.period_start} to ${row.period_end}`
          : `Déclaration TPS/TVQ ${row.period_start} au ${row.period_end}`,
      }) : null;
      db.prepare(
        `UPDATE tax_periods SET status='filed', filed_at=?, confirmation_number=?, paid_at=?, snapshot_json=?, journal_entry_id=? WHERE id=?`
      ).run(now, confirmationNumber || null, paidAmount != null ? now : null, snapshot, entryId, id);
      db.prepare(
        `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason)
         VALUES (?, 'tax', 'period_filed', 'tax_period', ?, ?)`
      ).run(_getDeviceUuid(db), String(id), confirmationNumber || null);
    })();
  } catch (err) {
    return _filingRefusal(err, extra);
  }
  return { ok: true, ...db.prepare(`SELECT * FROM tax_periods WHERE id=?`).get(id) };
}

// The owner reported what is left of a filed return another way (an amended
// return): it is no longer offered on the next one. The filed figures are not
// touched. What sits in the ledger for it is moved to "Net sales tax payable".
function taxPeriodSettleDifference(id, note, _db, { lang = 'fr' } = {}) {
  const db = _db || getDb();
  const row = db.prepare(`SELECT * FROM tax_periods WHERE id=?`).get(id);
  if (!row) return _taxRefusal('not_found');
  if (row.status !== 'filed') return _taxRefusal('not_filed');
  let nowOwn;
  try { nowOwn = taxPeriodCompute(row.period_start, row.period_end, db, { log: false, own: true }); } catch (_) { return _taxRefusal('not_computed'); }
  const rows = db.prepare(`SELECT * FROM tax_periods`).all();
  const figures = outstandingOf(row, ownFigures(nowOwn), rows);
  if (isZeroFigures({ ...figures, accounts: null })) return _taxRefusal('nothing_left');
  const settled = settledOf(row);
  const at = new Date().toISOString();
  const extra = { periodStart: row.period_start, periodEnd: row.period_end, date: at.slice(0, 10) };
  try {
    db.transaction(() => {
      if (figures.accounts && nowOwn.basis === row.basis) {
        _postFilingEntry(db, {
          sourceId: `${id}:amended:${settled.length + 1}`, date: _localDayKey(new Date()), accounts: figures.accounts,
          description: lang === 'en'
            ? `Amended GST/QST return ${row.period_start} to ${row.period_end}`
            : `Déclaration TPS/TVQ modifiée ${row.period_start} au ${row.period_end}`,
        });
      }
      settled.push({ at, note: note ? String(note).slice(0, 500) : null, figures });
      db.prepare(`UPDATE tax_periods SET settled_json=? WHERE id=?`).run(JSON.stringify(settled), id);
      db.prepare(
        `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason)
         VALUES (?, 'tax', 'difference_settled', 'tax_period', ?, ?)`
      ).run(_getDeviceUuid(db), String(id), note ? String(note).slice(0, 500) : null);
    })();
  } catch (err) {
    return _filingRefusal(err, extra);
  }
  return { ok: true, ...db.prepare(`SELECT * FROM tax_periods WHERE id=?`).get(id) };
}

// Each period comes with how far today's books are from the figures it holds
// (`changed`, null when nothing moved): an open period then needs computing
// again before it is filed, and a filed one has a difference that goes on a
// later return. `carries` says whether the app will put it there on its own.
function taxPeriodList(_db) {
  const db = _db || getDb();
  const rows = db.prepare(`SELECT * FROM tax_periods ORDER BY period_end DESC`).all();
  const liveData = _kvJson(db, LIVE_DATA_KEY, {}) || {};
  const nowOf = new Map();
  for (const row of rows) {
    try { nowOf.set(row.id, taxPeriodCompute(row.period_start, row.period_end, db, { log: false, own: true, liveData })); } catch (_) { /* not computable: say nothing */ }
  }
  const left = new Map();
  for (const row of rows) {
    if (row.status !== 'filed' || !nowOf.has(row.id)) continue;
    left.set(String(row.id), outstandingOf(row, ownFigures(nowOf.get(row.id)), rows));
  }
  // Figures read from the books are not whole cents: a cent either way is rounding.
  const asChange = (gstCents, qstCents, tolerance = 0) => (
    Math.abs(gstCents) <= tolerance && Math.abs(qstCents) <= tolerance ? null : { gst: gstCents / 100, qst: qstCents / 100 }
  );
  return rows.map(row => {
    const now = nowOf.get(row.id);
    if (!now) return { ...row, changed: null };
    if (row.status === 'filed') {
      const net = figuresNet(left.get(String(row.id)));
      return { ...row, changed: asChange(net.gst, net.qst), carries: carriesByDefault(row) && now.basis === row.basis };
    }
    // An open period: its own figures today, plus what is left today of the
    // filed returns it carries, against the net it was saved with.
    const own = ownFigures(now);
    let gst = own.gstCollected - own.gstCredits, qst = own.qstCollected - own.qstCredits;
    for (const a of carriedOf(row)) {
      const net = figuresNet(left.get(String(a.periodId)));
      gst += net.gst; qst += net.qst;
    }
    return { ...row, changed: asChange(gst - _toCents(row.net_tps_owed), qst - _toCents(row.net_tvq_owed), now.basis === TAX_BASIS.LEDGER ? 0 : 1) };
  });
}

// How many days back from a bank deposit its sales may have been rung in: cash
// is deposited a few days later, a card settlement a day or two later.
const DEPOSIT_LOOKBACK_DAYS = 7;

// Whether the daily close already reports sales (and their tax) in the days a
// bank deposit would come from. The bank screen asks before a deposit is coded
// as a sale with tax, which would put the same tax on the return a second time.
function registerSalesNear(dateStr, _db) {
  const db = _db || getDb();
  const out = { days: 0, from: null, to: null, gst: 0, qst: 0 };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return out;
  let liveData = {};
  try {
    const r = db.prepare(`SELECT value FROM kv_store WHERE key='dicann-v7'`).get();
    if (r?.value) liveData = JSON.parse(r.value);
  } catch (_) { return out; }
  const end = new Date(`${dateStr}T12:00:00Z`);
  let gst = 0, qst = 0;
  for (let back = DEPOSIT_LOOKBACK_DAYS; back >= 0; back--) {
    const key = new Date(end.getTime() - back * 86400000).toISOString().slice(0, 10);
    const s = salesForDay(liveData[key]);
    if (!s.source || (s.gst === 0 && s.qst === 0)) continue;
    out.days++;
    if (!out.from) out.from = key;
    out.to = key;
    gst += s.gst; qst += s.qst;
  }
  out.gst = gst / 100; out.qst = qst / 100;
  return out;
}

// ── The daily close in the ledger ────────────────────────────────────────────
// A closed day is posted as one balanced entry (source_type 'daily_close',
// source_id the day). The rules of the entry are in src/utils/closePosting.mjs.
// Nothing here throws at the screen: a refusal comes back as { ok:false, error }.

// The day from which closes are posted. Unset: not started yet. A company whose
// very first day is being closed starts there on its own (dailyClosePost); one
// that already has days decides when (General ledger, Daily closes), so past
// sales that reached the ledger another way are not counted twice.
const LEDGER_SALES_START_KEY = 'balanceiq-ledger-sales-start';
const CLOSED_DAYS_KEY = 'balanceiq-closed-days';
const CASHIER_ROSTER_KEY = 'dicann-roster';
const LIVE_DATA_KEY = 'dicann-v7';
const _isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
// Today on this computer's clock, as a day key.
const _localDayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function _kvJson(db, key, fallback) {
  try {
    const r = db.prepare(`SELECT value FROM kv_store WHERE key=?`).get(key);
    return r?.value ? JSON.parse(r.value) : fallback;
  } catch (_) { return fallback; }
}

function ledgerSalesStartGet(_db) {
  const v = _kvJson(_db || getDb(), LEDGER_SALES_START_KEY, null);
  return _isDay(v) ? v : null;
}

// date: 'YYYY-MM-DD' to start (or move the start), null to stop posting closes.
// Stopping posts nothing new; entries already in the ledger stay.
function ledgerSalesStartSet(date, _db) {
  const db = _db || getDb();
  if (date == null || date === '') {
    db.prepare(`DELETE FROM kv_store WHERE key=?`).run(LEDGER_SALES_START_KEY);
    return { ok: true, start: null };
  }
  if (!_isDay(date)) return { ok: false, error: 'invalid_date' };
  db.prepare(`INSERT INTO kv_store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
    .run(LEDGER_SALES_START_KEY, JSON.stringify(date));
  return { ok: true, start: date };
}

// The accounts of a close entry, by key. An account the chart no longer has
// (or an archived one) is reported, never replaced by a guess.
function _closeAccounts(db) {
  const keys = Object.keys(CLOSE_ACCOUNTS);
  const rows = () => keys.map((key) => db.prepare(`SELECT * FROM chart_of_accounts WHERE system_key=?`).get(key));
  let found = rows();
  // A chart restored from a backup older than the keys has none: put them back.
  if (found.some((r) => !r)) {
    try { ensureCloseAccounts(db); found = rows(); } catch (_) {}
  }
  const out = {};
  keys.forEach((key, i) => { if (found[i] && !found[i].is_archived) out[key] = found[i]; });
  return out;
}

function _dateInClosedPeriod(db, dateKey) {
  try {
    return !!db.prepare(
      `SELECT 1 FROM accounting_periods WHERE status='closed' AND start_date <= ? AND end_date >= ? LIMIT 1`
    ).get(dateKey, dateKey);
  } catch (_) { return false; }
}

// What the entry of a day is built from, read from the books themselves: the
// day as stored, the store's drawer-check mode, the drops to the safe and the
// float each shift opened with (the one the close screen used).
function _closeInputs(db, dateKey, liveData) {
  const day = (liveData || _kvJson(db, LIVE_DATA_KEY, {}))[dateKey] || null;
  let advanced = false;
  try { advanced = !!closePolicyGet(null, db).tender_mode_enabled; } catch (_) {}
  // Drops to the safe, by the name they were made under. The close screen gives
  // a register the drops made under its cashier's name; the entry does the same,
  // so the variance booked is the one the screen showed.
  const dropsBy = {};
  let dropsTotal = 0;
  const cashierName = {};
  if (advanced) {
    try {
      for (const d of db.prepare(`SELECT amount_cents, dropped_by FROM safe_drop_events WHERE date_key=?`).all(dateKey)) {
        dropsBy[d.dropped_by] = (dropsBy[d.dropped_by] || 0) + (d.amount_cents || 0);
        dropsTotal += d.amount_cents || 0;
      }
    } catch (_) {}
    for (const r of _kvJson(db, CASHIER_ROSTER_KEY, []) || []) {
      if (r && r.id != null && r.name) cashierName[r.id] = r.name;
    }
  }
  const dropCentsFor = ({ cash }) => {
    const name = cash && cash.cashierId != null ? cashierName[cash.cashierId] : null;
    return name ? (dropsBy[name] || 0) : 0;
  };
  const carried = {};
  try {
    for (const s of db.prepare(`SELECT shift_key, carry_forward_float_cents FROM close_sessions WHERE date_key=? ORDER BY created_at ASC`).all(dateKey)) {
      if (s.shift_key) carried[s.shift_key] = s.carry_forward_float_cents || 0;
    }
  } catch (_) {}
  const floatCentsFor = ({ shiftKey, cash }) => {
    // The float the close screen used, kept on the register when the shift was
    // closed (it can be one the operator typed over the carried amount).
    const kept = Number(cash?.opening_float_cents);
    if (cash?.opening_float_cents != null && Number.isFinite(kept) && kept > 0) return Math.round(kept);
    const fromShiftBefore = shiftKey ? (carried[shiftBefore(shiftKey)] || 0) : 0;
    if (fromShiftBefore > 0) return fromShiftBefore;
    const typed = Number(cash?.float);
    return Number.isFinite(typed) ? Math.round(typed * 100) : 0;
  };
  return { day, advanced, dropsTotal, dropCentsFor, floatCentsFor };
}

// True when no other day of the books has sales: the day is the company's first.
// A day typed in before days that already exist does not count as a first day.
function _noOtherSales(db, dateKey, liveData) {
  const data = liveData || _kvJson(db, LIVE_DATA_KEY, {});
  return !Object.keys(data || {}).some((k) => _isDay(k) && k !== dateKey && salesForDay(data[k]).source);
}

// What a day would post, and where it stands against the ledger:
//   state  'nothing'  no figures and no entry
//          'to_post'  figures, no entry yet
//          'posted'   the entry says what the day says
//          'changed'  the day was changed since its entry was posted
// `blocked` is 'taxes_blank' when a register has POS sales and a tax field left
// blank: the day is not posted until the taxes are typed. `dropsUnassigned` is
// the drops to the safe that no register's cashier made: they are in no entry.
function dailyClosePreview(dateKey, _db, { lang = 'fr', liveData = null } = {}) {
  const db = _db || getDb();
  if (!_isDay(dateKey)) return { ok: false, error: 'invalid_date' };
  const { day, advanced, dropsTotal, dropCentsFor, floatCentsFor } = _closeInputs(db, dateKey, liveData);
  const figures = closeFigures(day, { advanced, dropCentsFor, floatCentsFor });
  const accounts = _closeAccounts(db);
  const missing = [];
  const lines = closeEntryLines(figures).map((l) => {
    const acc = accounts[l.key];
    if (!acc && !missing.includes(l.key)) missing.push(l.key);
    const memo = l.memo ? (CLOSE_MEMOS[l.memo]?.[lang === 'en' ? 'en' : 'fr'] || null) : null;
    return {
      key: l.key, account_id: acc?.id ?? null, account_number: acc?.account_number ?? CLOSE_ACCOUNTS[l.key].number,
      name_fr: acc?.name_fr ?? null, name_en: acc?.name_en ?? null,
      debit_cents: l.cents > 0 ? l.cents : 0, credit_cents: l.cents < 0 ? -l.cents : 0, memo,
    };
  });
  const existing = glFindEntryBySource(CLOSE_SOURCE, dateKey, db);
  let state = lines.length ? 'to_post' : 'nothing';
  if (existing) {
    const inLedger = netByAccount(
      db.prepare(`SELECT account_id, debit_cents, credit_cents FROM journal_lines WHERE entry_id=?`).all(existing.id),
      (l) => l.account_id, (l) => l.debit_cents - l.credit_cents);
    const wanted = netByAccount(lines, (l) => l.account_id, (l) => l.debit_cents - l.credit_cents);
    state = existing.status === 'posted' && missing.length === 0 && sameNet(inLedger, wanted) ? 'posted' : 'changed';
  }
  return {
    ok: true, date: dateKey, state, figures, lines,
    entryId: existing?.id ?? null, entryNumber: existing?.entry_number ?? null,
    missing: missing.map((k) => CLOSE_ACCOUNTS[k].number),
    periodClosed: _dateInClosedPeriod(db, dateKey),
    blocked: figures.taxBlank ? 'taxes_blank' : null,
    dropsUnassigned: advanced ? Math.max(0, dropsTotal - figures.drops) : 0,
  };
}

// Post a day, or bring its entry up to date. Posting twice posts once; a day
// that changed has its entry reversed and a new one posted, so the Journal
// keeps the original, its reversal and the new entry.
//   force  post even before the start date (the month-by-month catch-up)
function dailyClosePost(dateKey, _db, { lang = 'fr', force = false, reason = null, liveData = null } = {}) {
  const db = _db || getDb();
  if (!_isDay(dateKey)) return { ok: false, error: 'invalid_date' };
  const p = dailyClosePreview(dateKey, db, { lang, liveData });
  if (!p.entryId && !force) {
    let start = ledgerSalesStartGet(db);
    if (!start && p.state === 'to_post' && _noOtherSales(db, dateKey, liveData)) {
      start = ledgerSalesStartSet(dateKey, db).start;
    }
    if (!start || dateKey < start) return { ok: true, date: dateKey, skipped: 'not_started' };
  }
  if (p.state === 'nothing') return { ok: true, date: dateKey, skipped: 'nothing' };
  if (p.state === 'posted') return { ok: true, date: dateKey, unchanged: true, entryNumber: p.entryNumber };
  if (p.blocked) return { ok: false, date: dateKey, error: 'ERR_CLOSE_TAXES_BLANK' };
  if (p.periodClosed) return { ok: false, date: dateKey, error: 'ERR_PERIOD_CLOSED_POST' };
  if (p.missing.length) {
    return { ok: false, date: dateKey, error: 'ERR_CLOSE_ACCOUNT_MISSING', detail: `ERR_CLOSE_ACCOUNT_MISSING: ${p.missing.join(', ')}` };
  }
  try {
    return db.transaction(() => {
      let replaced = null;
      if (p.entryId) {
        const old = db.prepare(`SELECT * FROM journal_entries WHERE id=?`).get(p.entryId);
        if (old.status === 'draft') glDeleteDraft(old.id, db);
        else { glReverseEntry(old.id, reason || (lang === 'en' ? 'Day changed' : 'Journée modifiée'), db); replaced = old.entry_number; }
      }
      if (!p.lines.length) return { ok: true, date: dateKey, reversed: true, replaced };
      const { entryId, entryNumber } = glDraftEntry({
        entry_date: dateKey, description: closeDescription(dateKey, lang), source_type: CLOSE_SOURCE, source_id: dateKey,
        lines: p.lines.map((l) => ({ account_id: l.account_id, debit_cents: l.debit_cents, credit_cents: l.credit_cents, memo: l.memo })),
      }, db);
      glPostEntry(entryId, db);
      return { ok: true, date: dateKey, entryId, entryNumber, replaced };
    })();
  } catch (err) {
    return { ok: false, date: dateKey, error: String(err?.message ?? err) };
  }
}

// Take a day back out of the ledger (the day is reopened). Nothing posted: fine.
function dailyCloseUnpost(dateKey, reason, _db) {
  const db = _db || getDb();
  if (!_isDay(dateKey)) return { ok: false, error: 'invalid_date' };
  const existing = glFindEntryBySource(CLOSE_SOURCE, dateKey, db);
  if (!existing) return { ok: true, date: dateKey, reversed: false };
  try {
    if (existing.status === 'draft') { glDeleteDraft(existing.id, db); return { ok: true, date: dateKey, reversed: false }; }
    const { reversalNumber } = glReverseEntry(existing.id, reason || null, db);
    return { ok: true, date: dateKey, reversed: true, entryNumber: existing.entry_number, reversalNumber };
  } catch (err) {
    return { ok: false, date: dateKey, error: String(err?.message ?? err) };
  }
}

// Where one day stands, for the Daily tab.
function dailyCloseStatus(dateKey, _db) {
  const db = _db || getDb();
  if (!_isDay(dateKey)) return { ok: false, error: 'invalid_date' };
  const start = ledgerSalesStartGet(db);
  const p = dailyClosePreview(dateKey, db);
  return {
    ok: true, date: dateKey, start, on: !!start && dateKey >= start,
    state: p.state, entryNumber: p.entryNumber, periodClosed: p.periodClosed, blocked: p.blocked,
  };
}

// Bank deposits of a period already booked as sales: with the closes posted
// too, the same sales would be in the ledger twice.
function _bankDepositsBookedAsSales(db, from, to) {
  try {
    return db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(bt.amount), 0) AS total
       FROM bank_transactions bt JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
       WHERE bt.transaction_date >= ? AND bt.transaction_date <= ? AND bt.amount > 0
         AND COALESCE(bt.is_transfer, 0) = 0 AND (bt.matched_entity_type IS NULL OR bt.matched_entity_type = '')
         AND ca.type IN (${SALES_ACCOUNT_TYPES.map(() => '?').join(',')})`
    ).get(from, to, ...SALES_ACCOUNT_TYPES) || { n: 0, total: 0 };
  } catch (_) { return { n: 0, total: 0 }; }
}

// A month of days against the ledger, for the catch-up screen: every day up to
// yesterday that has figures, with what it would post and where it stands.
function dailyCloseMonth(month, _db, { today = null } = {}) {
  const db = _db || getDb();
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return { ok: false, error: 'invalid_month' };
  const { start: from, end: to } = periodBounds(month, month);
  const liveData = _kvJson(db, LIVE_DATA_KEY, {});
  const locked = _kvJson(db, CLOSED_DAYS_KEY, {}) || {};
  const todayKey = _isDay(today) ? today : _localDayKey(new Date());
  const days = [];
  const totals = { gross: 0, returns: 0, gst: 0, qst: 0, cards: 0, cash: 0, deliveries: 0, overShort: 0 };
  const counts = { to_post: 0, posted: 0, changed: 0, notClosed: 0, periodClosed: 0, uncounted: 0, taxesBlank: 0, dropsUnassigned: 0 };
  for (const key of Object.keys(liveData || {}).filter((k) => _isDay(k) && k >= from && k <= to && k < todayKey).sort()) {
    const p = dailyClosePreview(key, db, { liveData });
    if (p.state === 'nothing') continue;
    const f = p.figures;
    const row = {
      date: key, state: p.state, entryNumber: p.entryNumber, closed: !!locked[key], periodClosed: p.periodClosed,
      blocked: p.state === 'posted' ? null : p.blocked, dropsUnassigned: p.dropsUnassigned,
      uncounted: f.uncounted, gross: f.gross, returns: f.discounts + f.refunds, gst: f.gst, qst: f.qst,
      cards: f.cards, cash: f.cash, deliveries: f.deliveries, overShort: f.overShort,
    };
    days.push(row);
    counts[p.state] += 1;
    if (!row.closed) counts.notClosed += 1;
    if (row.periodClosed && p.state !== 'posted') counts.periodClosed += 1;
    if (row.uncounted) counts.uncounted += 1;
    if (row.blocked) counts.taxesBlank += 1;
    if (row.dropsUnassigned) counts.dropsUnassigned += 1;
    for (const k of Object.keys(totals)) totals[k] += row[k];
  }
  const bank = _bankDepositsBookedAsSales(db, from, to);
  return {
    ok: true, month, start: ledgerSalesStartGet(db), days, totals, counts,
    bankSalesCount: bank.n || 0, bankSalesTotal: bank.total || 0,
    missing: Object.keys(CLOSE_ACCOUNTS).filter((k) => !_closeAccounts(db)[k]).map((k) => CLOSE_ACCOUNTS[k].number),
  };
}

// Post every day of the month that is not in step with the ledger. Asked for by
// the owner after the preview above; never run on its own.
function dailyClosePostMonth(month, _db, { lang = 'fr', today = null } = {}) {
  const db = _db || getDb();
  const m = dailyCloseMonth(month, db, { today });
  if (!m.ok) return m;
  const liveData = _kvJson(db, LIVE_DATA_KEY, {});
  const out = { ok: true, month, posted: 0, updated: 0, unchanged: 0, blocked: 0, refused: [] };
  for (const d of m.days) {
    if (d.state === 'posted') { out.unchanged += 1; continue; }
    // Shown in the preview as a day to complete first: left as it is, not a refusal.
    if (d.blocked) { out.blocked += 1; continue; }
    const r = dailyClosePost(d.date, db, { lang, force: true, liveData });
    if (r.ok === false) out.refused.push({ date: d.date, error: r.error });
    else if (r.replaced || r.reversed) out.updated += 1;
    else if (r.entryNumber) out.posted += 1;
  }
  if (out.refused.length) { out.ok = false; out.error = out.refused[0].error; out.detail = `${out.refused[0].date}: ${out.refused[0].error}`; }
  return out;
}

// The accounts a deposit of the day's takings is matched to, and the closes of
// the days before it that are in the ledger. For the Bank screen.
function dailyCloseDepositHint(dateStr, _db) {
  const db = _db || getDb();
  const out = { days: 0, from: null, to: null, accounts: [] };
  if (!_isDay(dateStr)) return out;
  const end = new Date(`${dateStr}T12:00:00Z`);
  const from = new Date(end.getTime() - DEPOSIT_LOOKBACK_DAYS * 86400000).toISOString().slice(0, 10);
  try {
    const rows = db.prepare(
      `SELECT source_id FROM journal_entries
       WHERE source_type=? AND status='posted' AND entry_date >= ? AND entry_date <= ? ORDER BY entry_date ASC`
    ).all(CLOSE_SOURCE, from, dateStr);
    out.days = rows.length;
    if (rows.length) { out.from = rows[0].source_id; out.to = rows[rows.length - 1].source_id; }
  } catch (_) { return out; }
  if (out.days > 0) {
    const accounts = _closeAccounts(db);
    out.accounts = CLOSE_CLEARING_KEYS.filter((k) => accounts[k]).map((k) => ({
      key: k, id: accounts[k].id, account_number: accounts[k].account_number, name_fr: accounts[k].name_fr, name_en: accounts[k].name_en,
    }));
  }
  return out;
}

function taxSuspenseList(opts = {}) {
  const { dateFrom, dateTo } = opts;
  let where = `coa_account_id IS NOT NULL AND tax_claimable = 0 AND match_status IN ('manual','suggested')`;
  const params = [];
  if (dateFrom) { where += ` AND transaction_date >= ?`; params.push(dateFrom); }
  if (dateTo)   { where += ` AND transaction_date <= ?`; params.push(dateTo); }
  return getDb().prepare(
    `SELECT bt.*, ca.account_number, ca.name_fr AS coa_name_fr, ca.name_en AS coa_name_en
     FROM bank_transactions bt
     LEFT JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
     WHERE ${where}
     ORDER BY bt.transaction_date DESC`
  ).all(...params);
}

function taxSuspenseClassifyAsCashExpense(bankTxId, coaAccountId, reason) {
  const db = getDb();
  db.prepare(
    `UPDATE bank_transactions SET tax_claimable = 0, coa_account_id = ?, notes = ? WHERE id=?`
  ).run(coaAccountId, reason || null, bankTxId);
  db.prepare(
    `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason)
     VALUES (?, 'tax', 'classify_cash_expense', 'bank_transaction', ?, ?)`
  ).run(getDeviceId(), String(bankTxId), reason || null);
  return true;
}

function taxSuspenseReverseCategorization(bankTxId) {
  const db = getDb();
  db.prepare(
    `UPDATE bank_transactions SET coa_account_id = NULL, match_status = 'unmatched', tax_claimable = 0 WHERE id=?`
  ).run(bankTxId);
  return true;
}

function taxProfileList() {
  return getDb().prepare(`SELECT * FROM supplier_tax_profiles ORDER BY supplier_name`).all();
}

function taxProfileUpsert(data) {
  const db = getDb();
  const { id, supplierName, tpsRate = 0.05, tvqRate = 0.09975, appliesTps = 1, appliesTvq = 1, notes = null, provinceTaxProfileId = null } = data;
  if (id) {
    db.prepare(
      `UPDATE supplier_tax_profiles SET supplier_name=?, tps_rate=?, tvq_rate=?, applies_tps=?, applies_tvq=?, notes=?, province_tax_profile_id=? WHERE id=?`
    ).run(supplierName, tpsRate, tvqRate, appliesTps ? 1 : 0, appliesTvq ? 1 : 0, notes, provinceTaxProfileId, id);
    return db.prepare(`SELECT * FROM supplier_tax_profiles WHERE id=?`).get(id);
  }
  const { lastInsertRowid } = db.prepare(
    `INSERT OR REPLACE INTO supplier_tax_profiles (supplier_name, tps_rate, tvq_rate, applies_tps, applies_tvq, notes, province_tax_profile_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(supplierName, tpsRate, tvqRate, appliesTps ? 1 : 0, appliesTvq ? 1 : 0, notes, provinceTaxProfileId);
  return db.prepare(`SELECT * FROM supplier_tax_profiles WHERE id=?`).get(lastInsertRowid);
}

function taxProfileDelete(id) {
  getDb().prepare(`DELETE FROM supplier_tax_profiles WHERE id=?`).run(id);
  return true;
}

function vaultComplianceCheck(_db = null) {
  const db = _db ?? getDb();
  return db.prepare(`
    SELECT id, supplier_name, amount, bill_date, tps_paid, tvq_paid, invoice_number, month_key
    FROM supplier_bills
    WHERE (COALESCE(tps_paid, 0) + COALESCE(tvq_paid, 0)) > 0
      AND COALESCE(amount, 0) > 100
      AND (vault_document_id IS NULL OR vault_document_id = 0)
    ORDER BY bill_date DESC, id DESC
  `).all();
}

function taxRegistrationGet(locationId = null) {
  const db = getDb();
  if (locationId != null) {
    return db.prepare('SELECT * FROM tax_registration WHERE location_id=? LIMIT 1').get(locationId) ?? null;
  }
  return db.prepare('SELECT * FROM tax_registration WHERE location_id IS NULL LIMIT 1').get() ?? null;
}

function taxRegistrationSave(data) {
  const db = getDb();
  const {
    locationId = null,
    provinceCode = 'QC',
    businessNumber = null,
    neq = null,
    tpsRegisteredAt = null,
    tvqRegisteredAt = null,
    fiscalYearEndMonth = 12,
    fiscalYearEndDay = 31,
    filingFrequency = 'quarterly',
    firstFilingPeriod = null,
    craContact = null,
    rqContact = null,
  } = data;

  const existing = taxRegistrationGet(locationId);
  const now = new Date().toISOString();

  if (existing) {
    db.prepare(`
      UPDATE tax_registration SET
        province_code=?, business_number=?, neq=?,
        tps_registered_at=?, tvq_registered_at=?,
        fiscal_year_end_month=?, fiscal_year_end_day=?,
        filing_frequency=?, first_filing_period=?,
        cra_contact=?, rq_contact=?, updated_at=?
      WHERE id=?
    `).run(
      provinceCode, businessNumber, neq,
      tpsRegisteredAt, tvqRegisteredAt,
      fiscalYearEndMonth, fiscalYearEndDay,
      filingFrequency, firstFilingPeriod,
      craContact, rqContact, now,
      existing.id,
    );
    return db.prepare('SELECT * FROM tax_registration WHERE id=?').get(existing.id);
  }

  const { lastInsertRowid } = db.prepare(`
    INSERT INTO tax_registration (
      location_id, province_code, business_number, neq,
      tps_registered_at, tvq_registered_at,
      fiscal_year_end_month, fiscal_year_end_day,
      filing_frequency, first_filing_period,
      cra_contact, rq_contact
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    locationId, provinceCode, businessNumber, neq,
    tpsRegisteredAt, tvqRegisteredAt,
    fiscalYearEndMonth, fiscalYearEndDay,
    filingFrequency, firstFilingPeriod,
    craContact, rqContact,
  );
  return db.prepare('SELECT * FROM tax_registration WHERE id=?').get(lastInsertRowid);
}

// ── Network Compliance Score (Sprint 8A) ──────────────────────────────────────

function networkScoreSave(data, _db = null) {
  const db = _db ?? getDb();
  const {
    locationId,
    period,
    closeOnTime = 0,
    depositReconciled = 0,
    royaltyDataComplete = 0,
    documentsComplete = 0,
    noAnomalies = 0,
    monthEndReady = 0,
    totalScore = 0,
  } = data;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO network_compliance_score
      (location_id, period, close_on_time, deposit_reconciled,
       royalty_data_complete, documents_complete, no_anomalies,
       month_end_ready, total_score, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(location_id, period) DO UPDATE SET
      close_on_time=excluded.close_on_time,
      deposit_reconciled=excluded.deposit_reconciled,
      royalty_data_complete=excluded.royalty_data_complete,
      documents_complete=excluded.documents_complete,
      no_anomalies=excluded.no_anomalies,
      month_end_ready=excluded.month_end_ready,
      total_score=excluded.total_score,
      computed_at=excluded.computed_at
  `).run(locationId, period, closeOnTime, depositReconciled,
         royaltyDataComplete, documentsComplete, noAnomalies,
         monthEndReady, totalScore, now);
  return db.prepare('SELECT * FROM network_compliance_score WHERE location_id=? AND period=?').get(locationId, period);
}

function networkScoreGet(locationId, period, _db = null) {
  const db = _db ?? getDb();
  return db.prepare('SELECT * FROM network_compliance_score WHERE location_id=? AND period=?').get(locationId, period) ?? null;
}

function networkScoreList(period, _db = null) {
  const db = _db ?? getDb();
  return db.prepare('SELECT * FROM network_compliance_score WHERE period=? ORDER BY total_score DESC').all(period);
}

// ── Royalty Exception Queue (Sprint 8B) ──────────────────────────────────────

function royaltyExceptionSave(data, _db = null) {
  const db = _db ?? getDb();
  const {
    locationId,
    exceptionType,
    period,
    severity = 'warning',
    descriptionFr = '',
    descriptionEn = '',
    amountAtRisk = null,
    daysOverdue = null,
    invoiceRef = null,
  } = data;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO royalty_exceptions
      (location_id, exception_type, period, severity,
       description_fr, description_en, amount_at_risk,
       days_overdue, invoice_ref, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(location_id, period, exception_type) DO UPDATE SET
      severity=excluded.severity,
      description_fr=excluded.description_fr,
      description_en=excluded.description_en,
      amount_at_risk=excluded.amount_at_risk,
      days_overdue=excluded.days_overdue,
      invoice_ref=excluded.invoice_ref,
      created_at=excluded.created_at,
      acknowledged_at=NULL,
      acknowledged_by=NULL,
      resolved_at=NULL
  `).run(locationId, exceptionType, period, severity,
         descriptionFr, descriptionEn, amountAtRisk,
         daysOverdue, invoiceRef, now);
  return db.prepare('SELECT * FROM royalty_exceptions WHERE location_id=? AND period=? AND exception_type=?')
    .get(locationId, period, exceptionType);
}

function royaltyExceptionList({ period, includeResolved = false } = {}, _db = null) {
  const db = _db ?? getDb();
  const severityOrder = "CASE severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END";
  if (period) {
    const where = includeResolved ? 'WHERE period=?' : 'WHERE period=? AND resolved_at IS NULL';
    return db.prepare(`SELECT * FROM royalty_exceptions ${where} ORDER BY ${severityOrder}, created_at DESC`).all(period);
  }
  const where = includeResolved ? '' : 'WHERE resolved_at IS NULL';
  return db.prepare(`SELECT * FROM royalty_exceptions ${where} ORDER BY ${severityOrder}, created_at DESC`).all();
}

function royaltyExceptionAcknowledge(id, acknowledgedBy = 'franchisor', _db = null) {
  const db = _db ?? getDb();
  const now = new Date().toISOString();
  db.prepare('UPDATE royalty_exceptions SET acknowledged_at=?, acknowledged_by=? WHERE id=?').run(now, acknowledgedBy, id);
  return db.prepare('SELECT * FROM royalty_exceptions WHERE id=?').get(id);
}

function royaltyExceptionResolve(id, _db = null) {
  const db = _db ?? getDb();
  const now = new Date().toISOString();
  db.prepare('UPDATE royalty_exceptions SET resolved_at=? WHERE id=?').run(now, id);
  return db.prepare('SELECT * FROM royalty_exceptions WHERE id=?').get(id);
}

// ── Franchise Onboarding Packets (Sprint 8E) ─────────────────────────────────

function onboardingPacketSave(data, _db = null) {
  const db = _db ?? getDb();
  const now = new Date().toISOString();
  const {
    id = null,
    franchisorOrgId = '',
    packetName,
    setupChecklistJson = null,
    requiredDocsListJson = null,
    openingChartTemplateId = null,
    royaltyProfileTemplateId = null,
    closeChecklistTemplateId = null,
    reportingCadence = 'monthly',
  } = data;
  if (id) {
    db.prepare(`
      UPDATE franchise_onboarding_packets SET
        packet_name=?, setup_checklist_json=?, required_docs_list_json=?,
        opening_chart_template_id=?, royalty_profile_template_id=?,
        close_checklist_template_id=?, reporting_cadence=?, updated_at=?
      WHERE id=?
    `).run(packetName, setupChecklistJson, requiredDocsListJson,
           openingChartTemplateId, royaltyProfileTemplateId,
           closeChecklistTemplateId, reportingCadence, now, id);
    return db.prepare('SELECT * FROM franchise_onboarding_packets WHERE id=?').get(id);
  }
  const info = db.prepare(`
    INSERT INTO franchise_onboarding_packets
      (franchisor_org_id, packet_name, setup_checklist_json, required_docs_list_json,
       opening_chart_template_id, royalty_profile_template_id,
       close_checklist_template_id, reporting_cadence, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(franchisorOrgId, packetName, setupChecklistJson, requiredDocsListJson,
         openingChartTemplateId, royaltyProfileTemplateId,
         closeChecklistTemplateId, reportingCadence, now, now);
  return db.prepare('SELECT * FROM franchise_onboarding_packets WHERE id=?').get(info.lastInsertRowid);
}

function onboardingPacketList(_db = null) {
  const db = _db ?? getDb();
  return db.prepare('SELECT * FROM franchise_onboarding_packets ORDER BY created_at DESC').all();
}

function onboardingPacketGet(id, _db = null) {
  const db = _db ?? getDb();
  return db.prepare('SELECT * FROM franchise_onboarding_packets WHERE id=?').get(id) ?? null;
}

function onboardingPacketDelete(id, _db = null) {
  const db = _db ?? getDb();
  db.prepare('DELETE FROM franchise_location_onboarding WHERE packet_id=?').run(id);
  db.prepare('DELETE FROM franchise_onboarding_packets WHERE id=?').run(id);
}

function onboardingPacketApply(packetId, locationId, royaltyRate = null, adRate = null, _db = null) {
  const db = _db ?? getDb();
  const packet = db.prepare('SELECT * FROM franchise_onboarding_packets WHERE id=?').get(packetId);
  if (!packet) throw new Error(`Packet ${packetId} not found`);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO franchise_location_onboarding
      (location_id, packet_id, checklist_json, royalty_rate, ad_rate, reporting_cadence, applied_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(location_id) DO UPDATE SET
      packet_id=excluded.packet_id,
      checklist_json=excluded.checklist_json,
      royalty_rate=excluded.royalty_rate,
      ad_rate=excluded.ad_rate,
      reporting_cadence=excluded.reporting_cadence,
      applied_at=excluded.applied_at
  `).run(locationId, packetId, packet.setup_checklist_json,
         royaltyRate, adRate, packet.reporting_cadence, now);
  return db.prepare('SELECT * FROM franchise_location_onboarding WHERE location_id=?').get(locationId);
}

function locationOnboardingGet(locationId, _db = null) {
  const db = _db ?? getDb();
  return db.prepare('SELECT * FROM franchise_location_onboarding WHERE location_id=?').get(locationId) ?? null;
}

// ── Supplier Bills (Relational AP) ────────────────────────────────────────────

function supplierBillList({ monthKey = null, paid = null, supplierName = null } = {}, _db) {
  const db = _db || getDb();
  const conds = [];
  const params = [];
  if (monthKey) { conds.push('sb.month_key=?'); params.push(monthKey); }
  if (paid !== null) { conds.push('sb.paid=?'); params.push(paid ? 1 : 0); }
  if (supplierName !== null) { conds.push('sb.supplier_name=?'); params.push(supplierName); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  // The statement line that paid it comes back with the bill, so the screen can
  // say which account it was paid from rather than only that it was paid.
  return db.prepare(`
    SELECT sb.*,
           bt.transaction_date AS paid_tx_date,
           bt.description      AS paid_tx_description,
           COALESCE(ba.name, bp.name)                 AS paid_account_name,
           COALESCE(ba.account_type, bp.account_type) AS paid_account_type
    FROM supplier_bills sb
    LEFT JOIN bank_transactions bt ON bt.id = sb.bank_transaction_id
    LEFT JOIN bank_accounts     ba ON ba.id = bt.bank_account_id
    LEFT JOIN bank_accounts     bp ON bp.id = sb.paid_from_bank_account_id
    ${where}
    ORDER BY sb.bill_date DESC, sb.id DESC`).all(...params);
}

function supplierBillCreate(data, _db) {
  const db = _db || getDb();
  const {
    month_key, supplier_name, category = null, amount, bill_date = null, note = '',
    bill_id = null, amount_before_tax = null, tps_paid = 0, tvq_paid = 0,
    coa_account_id = null, business_use_pct = 100.0, invoice_number = null,
    due_date = null, quantity = null, unit_cost = null,
  } = data;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO supplier_bills (month_key, supplier_name, category, amount, bill_date, note, bill_id,
       amount_before_tax, tps_paid, tvq_paid, coa_account_id, business_use_pct, invoice_number, due_date,
       quantity, unit_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(month_key, supplier_name, category, amount, bill_date, note, bill_id || null,
        amount_before_tax, tps_paid, tvq_paid, coa_account_id, business_use_pct, invoice_number, due_date,
        quantity, unit_cost);
  return db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(lastInsertRowid);
}

function supplierBillUpdate(id, data, _db) {
  const db = _db || getDb();
  const allowed = ['supplier_name','category','amount','bill_date','note','amount_before_tax',
    'tps_paid','tvq_paid','coa_account_id','business_use_pct','invoice_number','due_date','journal_entry_id',
    'quantity','unit_cost','vault_document_id'];
  const sets = [];
  const params = [];
  for (const k of allowed) {
    if (data[k] !== undefined) { sets.push(`${k}=?`); params.push(data[k]); }
  }
  if (!sets.length) throw new Error('Aucun champ a mettre a jour');
  params.push(id);
  db.prepare(`UPDATE supplier_bills SET ${sets.join(',')} WHERE id=?`).run(...params);
  return db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
}

function supplierBillMarkPaid(id, { payment_date, payment_method = null, bank_transaction_id = null } = {}, _db) {
  const db = _db || getDb();
  db.prepare(
    `UPDATE supplier_bills SET paid=1, payment_date=?, payment_method=?, bank_transaction_id=? WHERE id=?`
  ).run(payment_date || new Date().toISOString().slice(0, 10), payment_method, bank_transaction_id, id);
  return db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
}

// What stands in the way of un-paying or deleting a bill that was paid another
// way than by hand: a live (not void) cheque that paid it, or a statement line
// that also paid other bills. Returns an error object, or null when clear.
function _billPaymentBlocker(db, bill) {
  const cheque = db.prepare(`SELECT id, status, bill_ids FROM cheques WHERE status<>'void' AND bill_ids LIKE ?`)
    .all(`%${Number(bill.id)}%`)
    .find(c => _jsonList(c.bill_ids).map(Number).includes(Number(bill.id)));
  if (cheque) return { ok: false, error: cheque.status === 'cleared' ? 'cheque_cleared' : 'paid_by_cheque', chequeId: cheque.id };
  if (bill.bank_transaction_id) {
    const others = db.prepare(`SELECT COUNT(*) AS n FROM supplier_bills WHERE bank_transaction_id=? AND id<>?`)
      .get(bill.bank_transaction_id, bill.id).n;
    if (others) return { ok: false, error: 'shared_payment', bankTransactionId: bill.bank_transaction_id };
  }
  return null;
}

// Puts the statement line that paid a bill back to unmatched and unwinds the
// payment entry it posted, so no line keeps pointing at the bill.
function _releaseBillBankLine(db, bill) {
  if (!bill.bank_transaction_id) return;
  const tx = db.prepare(`SELECT matched_entity_type FROM bank_transactions WHERE id=?`).get(bill.bank_transaction_id);
  if (!tx || tx.matched_entity_type !== 'supplier_bill') return;
  _reverseBankTransactionEntry(db, bill.bank_transaction_id);
  db.prepare(
    `UPDATE bank_transactions SET match_status='unmatched', matched_entity_type=NULL, matched_entity_id=NULL, coa_account_id=NULL WHERE id=?`
  ).run(bill.bank_transaction_id);
}

function supplierBillMarkUnpaid(id, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
  if (!bill) return null;
  const blocker = _billPaymentBlocker(db, bill);
  if (blocker) return blocker;
  try {
    db.transaction(() => {
      _releaseBillBankLine(db, bill);
      db.prepare(`UPDATE supplier_bills SET paid=0, payment_date=NULL, payment_method=NULL, bank_transaction_id=NULL, paid_from_bank_account_id=NULL WHERE id=?`).run(id);
    })();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  return db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
}

// ── SUPPLIER BILLS TO THE LEDGER ─────────────────────────────────────────────
// supplier_bills has carried a journal_entry_id column since it was created and
// nothing ever wrote to it. A bill recorded here moved no money in the books: the
// expense was missing, accounts payable never rose, and the control-account check
// on 2010 reported the whole balance as a variance. This is CLAUDE.md rule 3
// applied to the buying side - a document that changes what you owe has to reach
// the ledger the moment it is recorded.
//
//   Recording:  Dr expense (net)  Dr 1400/1410 (claimable tax)  Cr 2010 (total)
//   Paying:     Dr 2010 (total)                                 Cr 1010 (total)
//
// The claim rate on the expense account applies here exactly as it does on a bank
// line, so a restaurant bill claims half its tax and the other half stays in the
// expense - the two routes into the books cannot disagree.
function supplierBillPost(billId, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(billId);
  if (!bill) return { ok: false, error: 'bill_not_found' };

  const existing = glFindEntryBySource('supplier_bill', String(billId), db);
  if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };

  const findNum = (num) => db.prepare(
    `SELECT * FROM chart_of_accounts WHERE account_number=?`
  ).get(num);
  const ap = findNum('2010');
  const target = bill.coa_account_id
    ? db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(bill.coa_account_id)
    : null;
  if (!ap || !target) return { ok: false, error: 'missing_coa_accounts' };

  const totalCents = Math.round((Number(bill.amount) || 0) * 100);
  if (!totalCents) return { ok: false, error: 'zero_amount' };

  // Tax is claimed only on the business share of the bill; 0% means no claim.
  const bizRaw = parseFloat(bill.business_use_pct);
  const bizPct = Number.isFinite(bizRaw) ? Math.min(100, Math.max(0, bizRaw)) : 100;
  const claimPct = (target.itc_pct == null ? 100 : Number(target.itc_pct)) * bizPct / 100;
  const scale = (v) => Math.round(((Number(v) || 0) * 100 * claimPct) / 100);
  let tpsCents = scale(bill.tps_paid);
  let tvqCents = scale(bill.tvq_paid);
  // Tax paid on a purchase is a credit to claim back: GST/QST receivable (1400 /
  // 1410), the same accounts a categorized bank line uses. Posting it to 2100 /
  // 2110 - the tax you collected and owe - shrank the payable instead, so the two
  // routes into the books disagreed about where recoverable tax lives.
  const gst = findNum('1400');
  const qst = findNum('1410');
  if (!gst) tpsCents = 0;
  if (!qst) tvqCents = 0;
  if (tpsCents + tvqCents >= totalCents) { tpsCents = 0; tvqCents = 0; }
  const netCents = totalCents - tpsCents - tvqCents;

  const lines = [{ account_id: target.id, debit_cents: netCents, credit_cents: 0, memo: bill.supplier_name }];
  if (tpsCents) lines.push({ account_id: gst.id, debit_cents: tpsCents, credit_cents: 0, memo: 'TPS (CTI)' });
  if (tvqCents) lines.push({ account_id: qst.id, debit_cents: tvqCents, credit_cents: 0, memo: 'TVQ (RTI)' });
  lines.push({ account_id: ap.id, debit_cents: 0, credit_cents: totalCents, memo: bill.supplier_name });

  const { entryId } = glDraftEntry({
    entry_date: bill.bill_date || new Date().toISOString().slice(0, 10),
    description: `Facture fournisseur - ${bill.supplier_name}`,
    source_type: 'supplier_bill',
    source_id: String(billId),
    lines,
  }, db);
  glPostEntry(entryId, db);
  db.prepare(`UPDATE supplier_bills SET journal_entry_id=? WHERE id=?`).run(entryId, billId);
  return { ok: true, entryId };
}

// Bills recorded on v1.69.0 to v1.70.0 posted their recoverable GST/QST to 2100 /
// 2110, the tax collected and owed, instead of 1400 / 1410. Each such bill entry
// is reversed and posted again to the right accounts - the correction stays on
// the record rather than the old lines being rewritten. Only the bill entry is
// touched: a payment entry carries no tax, so it is left exactly as it was. Once
// repaired no bill entry uses those accounts, so running it again finds nothing.
function supplierBillRepairTaxAccounts(_db) {
  const db = _db || getDb();
  const affected = db.prepare(`
    SELECT DISTINCT je.source_id AS bill_id
    FROM journal_entries je
    JOIN journal_lines jl ON jl.entry_id = je.id
    JOIN chart_of_accounts ca ON ca.id = jl.account_id
    WHERE je.source_type = 'supplier_bill' AND je.status = 'posted'
      AND ca.account_number IN ('2100','2110')`).all();
  let reposted = 0, failed = 0;
  for (const { bill_id } of affected) {
    try {
      db.transaction(() => {
        const entry = glFindEntryBySource('supplier_bill', String(bill_id), db);
        if (!entry) return;
        glReverseEntry(entry.id, 'Taxes a recuperer reportees en 1400/1410', db);
        db.prepare(`UPDATE supplier_bills SET journal_entry_id=NULL WHERE id=?`).run(bill_id);
        const res = supplierBillPost(bill_id, db);
        if (!res.ok) throw new Error(res.error);
      })();
      reposted++;
    } catch (_) {
      // A closed period refuses the reversal; that bill stays as it was and the
      // rest still get repaired.
      failed++;
    }
  }
  return { found: affected.length, reposted, failed };
}

// Reversing before re-posting, never the other way round: clearing the pointer
// first and swallowing a failed reversal leaves the entry posted with nothing
// pointing at it, double-counting in the ledger forever.
function supplierBillUnpost(billId, reason, _db) {
  const db = _db || getDb();
  for (const type of ['supplier_bill', 'supplier_bill_payment']) {
    const entry = glFindEntryBySource(type, String(billId), db);
    if (!entry) continue;
    if (entry.status === 'draft') glDeleteDraft(entry.id, db);
    else glReverseEntry(entry.id, reason || 'Facture fournisseur annulée', db);
  }
  db.prepare(`UPDATE supplier_bills SET journal_entry_id=NULL WHERE id=?`).run(billId);
  return { ok: true };
}

// Marking a bill paid by hand, with no statement line behind it. The payment
// settles the payable against the account it was really paid from - the
// chequing account or the card - never a fixed cash account, which understated
// the card and overstated cash. Row and entry are one transaction. A bill
// already settled by a statement line is refused: that link is undone in Bank.
function supplierBillSettle(id, { payment_date, bank_account_id = null, payment_method = null } = {}, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
  if (!bill) return { ok: false, error: 'bill_not_found' };
  if (bill.paid) return { ok: false, error: 'bill_already_paid' };
  let bankCoaNumber = '1010';
  let method = payment_method;
  if (bank_account_id) {
    const acct = db.prepare(
      `SELECT ba.*, ca.account_number FROM bank_accounts ba JOIN chart_of_accounts ca ON ca.id = ba.coa_account_id WHERE ba.id=?`
    ).get(bank_account_id);
    if (!acct) return { ok: false, error: 'account_not_found' };
    bankCoaNumber = acct.account_number;
    method = method || (acct.account_type === 'credit_card' ? 'card' : 'bank');
  }
  const date = payment_date || new Date().toISOString().slice(0, 10);
  try {
    return db.transaction(() => {
      supplierBillMarkPaid(id, { payment_date: date, payment_method: method || 'manual' }, db);
      db.prepare(`UPDATE supplier_bills SET paid_from_bank_account_id=? WHERE id=?`).run(bank_account_id || null, id);
      const posted = supplierBillPostPayment(id, { paymentDate: date, bankCoaNumber }, db);
      if (!posted.ok) throw new Error(posted.error);
      return { ok: true, ...db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id), posted };
    })();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// Undoing a hand-marked payment reverses its entry and reopens the bill, as one
// act. A payment that came from a statement line is not undone here.
function supplierBillUnsettle(id, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
  if (!bill) return { ok: false, error: 'bill_not_found' };
  if (!bill.paid) return { ok: true, ...bill };
  if (bill.bank_transaction_id) return { ok: false, error: 'bill_linked' };
  try {
    return db.transaction(() => {
      const pay = glFindEntryBySource('supplier_bill_payment', String(id), db);
      if (pay) {
        if (pay.status === 'draft') glDeleteDraft(pay.id, db);
        else glReverseEntry(pay.id, 'Paiement fournisseur annule', db);
      }
      // A refusal (paid by a cheque, a shared line) must undo the reversal above.
      const res = supplierBillMarkUnpaid(id, db);
      if (res && res.ok === false) throw new Error(res.error);
      return { ok: true, ...res };
    })();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// Recording a bill is one act: the row and its ledger entry both exist or
// neither does. A bill dated in a closed period is refused before anything is
// written, instead of being saved with no entry behind it, which is what a
// throw halfway through used to leave.
function supplierBillRecord(data, _db) {
  const db = _db || getDb();
  const date = data.bill_date || new Date().toISOString().slice(0, 10);
  const period = _ensurePeriod(db, date);
  if (period && period.status === 'closed') return { ok: false, error: 'period_closed', periodEnd: period.end_date };
  try {
    return db.transaction(() => {
      const bill = supplierBillCreate(data, db);
      const posted = supplierBillPost(bill.id, db);
      if (!posted.ok) throw new Error(posted.error);
      return { ok: true, ...bill, posted };
    })();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// A correction is one act too: the old figures reversed, the row updated, the
// new figures posted, or nothing at all. Only a change to the money fields
// touches the ledger; a note or an invoice number does not. A bill already
// settled by a statement line keeps its money fields: the line was matched to
// that amount, and changing it here would leave the payment pointing at a bill
// that no longer says what was paid.
const SUPPLIER_BILL_MONEY_FIELDS = ['amount', 'tps_paid', 'tvq_paid', 'coa_account_id', 'bill_date', 'business_use_pct'];
function supplierBillCorrect(id, data, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
  if (!bill) return { ok: false, error: 'bill_not_found' };
  const moneyChanged = SUPPLIER_BILL_MONEY_FIELDS.some(
    k => data[k] !== undefined && String(data[k]) !== String(bill[k] == null ? '' : bill[k])
  );
  if (moneyChanged && bill.paid && bill.bank_transaction_id) return { ok: false, error: 'bill_linked' };
  if (moneyChanged) {
    const period = _ensurePeriod(db, data.bill_date || bill.bill_date || new Date().toISOString().slice(0, 10));
    if (period && period.status === 'closed') return { ok: false, error: 'period_closed', periodEnd: period.end_date };
  }
  try {
    return db.transaction(() => {
      const updated = supplierBillUpdate(id, data, db);
      if (!moneyChanged) return { ok: true, ...updated };
      supplierBillUnpost(id, 'Facture fournisseur corrigee', db);
      const posted = supplierBillPost(id, db);
      if (!posted.ok) throw new Error(posted.error);
      return { ok: true, ...updated, posted };
    })();
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// The bill's own document - the PDF or the photo it was read from - is what an
// auditor asks for, so it is filed in the Vault under the bill. Setting the
// pointer is not a financial change and must not touch the ledger.
function supplierBillSetDocument(id, docId, _db) {
  const db = _db || getDb();
  db.prepare(`UPDATE supplier_bills SET vault_document_id=? WHERE id=?`).run(docId || null, id);
  return db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
}

// A bill entered by mistake - wrong company, duplicate, supplier that was never
// ours - has to be removable. The ledger comes first: a posted bill is reversed,
// never quietly dropped, so the books still show that it was recorded and undone.
// Payment rows go with it, because nothing may point at a bill that is gone.
function supplierBillDelete(id, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
  if (!bill) return { ok: false, error: 'bill_not_found' };
  const blocker = _billPaymentBlocker(db, bill);
  if (blocker) return blocker;
  try {
    return db.transaction(() => {
      _releaseBillBankLine(db, bill);
      supplierBillUnpost(id, 'Facture fournisseur supprimee', db);
      // Its filed documents go with it; the caller removes the files themselves.
      const documents = db.prepare(
        `SELECT file_path FROM source_documents WHERE entity_type='supplier_bill' AND entity_id=?`
      ).all(id).map(r => r.file_path);
      db.prepare(`DELETE FROM source_documents WHERE entity_type='supplier_bill' AND entity_id=?`).run(id);
      db.prepare(`DELETE FROM supplier_payments WHERE supplier_bill_id=?`).run(id);
      db.prepare(`DELETE FROM supplier_bills WHERE id=?`).run(id);
      return { ok: true, deleted: true, documents };
    })();
  } catch (e) {
    // A closed period refuses the reversal; the bill stays exactly as it was.
    return { ok: false, error: String(e.message || e) };
  }
}

// Paying settles the payable against cash. Kept separate from the bill entry so
// each carries its own date - a bill raised in August and paid in September
// belongs in both periods, in the right one each time.
function supplierBillPostPayment(billId, { paymentDate, bankCoaNumber = '1010' } = {}, _db) {
  const db = _db || getDb();
  const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(billId);
  if (!bill) return { ok: false, error: 'bill_not_found' };

  const existing = glFindEntryBySource('supplier_bill_payment', String(billId), db);
  if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };

  const findNum = (num) => db.prepare(
    `SELECT * FROM chart_of_accounts WHERE account_number=?`
  ).get(num);
  const ap = findNum('2010');
  const cash = findNum(bankCoaNumber);
  if (!ap || !cash) return { ok: false, error: 'missing_coa_accounts' };

  const totalCents = Math.round((Number(bill.amount) || 0) * 100);
  if (!totalCents) return { ok: false, error: 'zero_amount' };

  const { entryId } = glDraftEntry({
    entry_date: paymentDate || bill.payment_date || new Date().toISOString().slice(0, 10),
    description: `Paiement fournisseur - ${bill.supplier_name}`,
    source_type: 'supplier_bill_payment',
    source_id: String(billId),
    lines: [
      { account_id: ap.id,   debit_cents: totalCents, credit_cents: 0, memo: bill.supplier_name },
      { account_id: cash.id, debit_cents: 0, credit_cents: totalCents, memo: bill.supplier_name },
    ],
  }, db);
  glPostEntry(entryId, db);
  return { ok: true, entryId };
}

// ── A BILL AND THE STATEMENT LINE THAT PAID IT ───────────────────────────────
// Proof that what was recorded was actually paid, and the guard against counting
// an expense twice. The bill books the expense and raises the payable; the line
// that pays it only settles that payable: Dr 2010 / Cr the bank or card account.
// Categorizing the same line to an expense account instead would book the
// expense a second time, which is the mistake this link exists to prevent.
//
// The line keeps posting through the ordinary bank path, so re-categorizing, the
// orphan sweep and reconciliation all keep working unchanged. The only things
// added are the two pointers that let each side name the other.
function supplierBillPayByBankTransaction(txId, billIds, _db) {
  const db = _db || getDb();
  const ids = [...new Set((Array.isArray(billIds) ? billIds : [billIds]).map(Number).filter(Boolean))];
  if (!ids.length) return { ok: false, error: 'no_bills' };

  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx) return { ok: false, error: 'transaction_not_found' };
  if (Number(tx.amount) >= 0) return { ok: false, error: 'not_money_out' };

  const bills = [];
  for (const id of ids) {
    const bill = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
    if (!bill) return { ok: false, error: 'bill_not_found' };
    if (bill.paid) return { ok: false, error: 'bill_already_paid' };
    bills.push(bill);
  }
  // A line already matched to a cheque, an invoice or another bill's payment is
  // not free to settle this bill as well: it would be counted as two payments.
  if (tx.matched_entity_type) {
    const sharedWithBill = db.prepare(`SELECT 1 FROM supplier_bills WHERE bank_transaction_id=?`).get(txId);
    if (tx.matched_entity_type !== 'supplier_bill' || sharedWithBill) return { ok: false, error: 'already_matched' };
  }

  const ap = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number='2010'`).get();
  if (!ap) return { ok: false, error: 'missing_coa_accounts' };

  // Each bill is settled in full or not at all: no part of one is paid here. So
  // the bills chosen have to add up to the line exactly - which is what lets one
  // payment cover three bills from the same supplier.
  const billCents = bills.reduce((n, b) => n + Math.round((Number(b.amount) || 0) * 100), 0);
  const txCents = Math.round(Math.abs(Number(tx.amount) || 0) * 100);
  if (billCents !== txCents) return { ok: false, error: 'amount_mismatch' };

  db.transaction(() => {
    _reverseBankTransactionEntry(db, txId);
    // matched_entity_id names one bill, for the row that shows what this line is.
    // Which bills it actually settled is recorded on the bills themselves, so a
    // payment covering several of them loses nothing.
    db.prepare(
      `UPDATE bank_transactions
          SET match_status='matched', matched_entity_type='supplier_bill', matched_entity_id=?,
              coa_account_id=?, tps_paid=NULL, tvq_paid=NULL, is_transfer=0
        WHERE id=?`
    ).run(ids[0], ap.id, txId);
    // The payment carries no tax of its own: the tax was claimed on each bill.
    _postBankTransactionEntry(db, txId);
    for (const id of ids) {
      db.prepare(
        `UPDATE supplier_bills SET paid=1, payment_date=?, payment_method='bank', bank_transaction_id=? WHERE id=?`
      ).run(tx.transaction_date, txId, id);
    }
  })();
  return { ok: true, billIds: ids, txId };
}

// The other order: the card statement was imported and categorized weeks ago,
// and the bill turns up later - or never turns up at all and is entered from
// memory. These are the lines that could be this bill's payment, so the Bills
// screen can offer to attach one instead of leaving the expense on the books
// twice. A line already linked to another bill is not offered, and the amount
// must match to the cent: a bill is paid in full here or not at all.
function bankLinesForBillAmount(amount, _db) {
  const db = _db || getDb();
  const cents = Math.round((Number(amount) || 0) * 100);
  if (!cents) return [];
  return db.prepare(`
    SELECT bt.id, bt.transaction_date, bt.description, bt.amount, bt.match_status, bt.reconciled,
           ba.name AS account_name, ba.account_type,
           ca.account_number AS current_account_number,
           ca.name_fr        AS current_name_fr,
           ca.name_en        AS current_name_en
    FROM bank_transactions bt
    JOIN bank_accounts ba ON ba.id = bt.bank_account_id
    LEFT JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
    WHERE bt.amount < 0
      AND CAST(ROUND(ABS(bt.amount) * 100) AS INTEGER) = ?
      AND (bt.matched_entity_type IS NULL OR bt.matched_entity_type <> 'supplier_bill')
    ORDER BY bt.transaction_date DESC, bt.id DESC
    LIMIT 20`).all(cents);
}

// Every unpaid bill that already has its payment on an imported statement. The
// two warnings above only speak at the moment a bill is saved or a line is
// categorized; a bill entered in September whose card line arrives with
// October's statement slips between them and sits on the Bills screen as
// "unpaid" while the line books the expense a second time. This is asked each
// time the Bills screen loads, so the match is shown until it is dealt with.
// The line has to fall on or after the bill date and within a few months of it
// (net-60 terms), so last month's payment of a recurring bill for the same
// amount, often debited a day before the next bill is issued, is not offered.
// A payment made ahead of its bill is still found when the bill is saved.
const BILL_PAYMENT_WINDOW = { daysAfter: 90 };
function supplierBillPaymentCandidates(_db) {
  const db = _db || getDb();
  const bills = db.prepare(
    `SELECT id, amount, bill_date FROM supplier_bills WHERE COALESCE(paid, 0) = 0`
  ).all();
  const out = {};
  if (!bills.length) return out;
  const lines = db.prepare(`
    SELECT bt.id, bt.transaction_date, bt.description, bt.amount, bt.match_status, bt.reconciled,
           CAST(ROUND(ABS(bt.amount) * 100) AS INTEGER) AS cents,
           ba.name AS account_name, ba.account_type,
           ca.account_number AS current_account_number,
           ca.name_fr        AS current_name_fr,
           ca.name_en        AS current_name_en
    FROM bank_transactions bt
    JOIN bank_accounts ba ON ba.id = bt.bank_account_id
    LEFT JOIN chart_of_accounts ca ON ca.id = bt.coa_account_id
    WHERE bt.amount < 0
      AND COALESCE(bt.is_transfer, 0) = 0
      AND (bt.matched_entity_type IS NULL OR bt.matched_entity_type <> 'supplier_bill')
    ORDER BY bt.transaction_date ASC, bt.id ASC`).all();
  const DAY = 86400000;
  for (const b of bills) {
    const cents = Math.round((Number(b.amount) || 0) * 100);
    if (!cents) continue;
    const at = b.bill_date ? Date.parse(b.bill_date + 'T12:00:00Z') : NaN;
    const hits = lines.filter(l => {
      if (l.cents !== cents) return false;
      if (Number.isNaN(at)) return true;
      const t = Date.parse(l.transaction_date + 'T12:00:00Z');
      return t >= at && t <= at + BILL_PAYMENT_WINDOW.daysAfter * DAY;
    });
    if (hits.length) out[b.id] = hits.map(({ cents: _c, ...l }) => l);
  }
  return out;
}
// ── Cheques ────────────────────────────────────────────────────────────────
// A cheque is recorded when it is written or received, and clears days or weeks
// later. Written: it posts the day it is written (the expense, or the supplier
// bills it pays) and is outstanding until a statement line shows it went
// through; that line is then linked to it and posts nothing. Received for
// invoices: the invoice payment already posted it, the register only remembers
// the cheque so the deposit can be matched. Received for anything else: it
// posts when recorded, like a written one.
const CHEQUE_KINDS = ['account', 'supplier_bills', 'invoice_payment'];
const _jsonList = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch (_) { return []; } };

function _chequeEntryLines(db, ch) {
  const bank = db.prepare(`SELECT * FROM bank_accounts WHERE id=?`).get(ch.bank_account_id);
  const bankCoa = bank?.coa_account_id ? db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(bank.coa_account_id) : null;
  if (!bankCoa) return { error: 'no_bank_account' };
  const issued = ch.direction === CHEQUE_ISSUED;
  const amount = ch.amount_cents;
  let target;
  if (ch.kind === 'supplier_bills') target = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number='2010'`).get();
  else target = db.prepare(`SELECT * FROM chart_of_accounts WHERE id=?`).get(ch.coa_account_id);
  if (!target) return { error: 'no_account' };
  if (target.id === bankCoa.id) return { error: 'same_account' };
  // Tax rides only where a bank line would carry it: a purchase paid by cheque,
  // a refund of one received by cheque, or a sale received by cheque and booked
  // straight to a revenue account (tax collected: 2100/2110, like a deposit line).
  let tps = 0, tvq = 0, gstId = null, qstId = null;
  const sale = !issued && ch.kind === 'account' && _bankLineIsSale(1, target.type);
  const taxable = ch.kind === 'account' && (issued || sale || ['expense', 'cogs'].includes(target.type));
  if (taxable) {
    const gst = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(sale ? '2100' : '1400');
    const qst = db.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(sale ? '2110' : '1410');
    const pct = sale || target.itc_pct == null ? 100 : Number(target.itc_pct);
    tps = gst ? Math.round((ch.tps_cents || 0) * pct / 100) : 0;
    tvq = qst ? Math.round((ch.tvq_cents || 0) * pct / 100) : 0;
    if (tps + tvq >= amount) { tps = 0; tvq = 0; }
    gstId = gst?.id; qstId = qst?.id;
  }
  const memo = `Chèque ${ch.cheque_number || ''} ${ch.party_name || ''}`.replace(/\s+/g, ' ').trim();
  const side = (acc, cents, debit) => ({ account_id: acc, debit_cents: debit ? cents : 0, credit_cents: debit ? 0 : cents, memo });
  const lines = [side(target.id, amount - tps - tvq, issued)];
  if (tps) lines.push(side(gstId, tps, issued));
  if (tvq) lines.push(side(qstId, tvq, issued));
  lines.push(side(bankCoa.id, amount, !issued));
  return { lines, memo };
}

function chequeList({ bankAccountId = null, direction = null, status = null } = {}, _db) {
  const db = _db || getDb();
  const where = []; const args = [];
  if (bankAccountId) { where.push('c.bank_account_id=?'); args.push(bankAccountId); }
  if (direction) { where.push('c.direction=?'); args.push(direction); }
  if (status) { where.push('c.status=?'); args.push(status); }
  return db.prepare(`
    SELECT c.*, ba.name AS bank_account_name, ca.account_number, ca.name_fr AS account_name_fr, ca.name_en AS account_name_en,
           bt.transaction_date AS cleared_on, bt.description AS cleared_description
    FROM cheques c
    LEFT JOIN bank_accounts ba ON ba.id = c.bank_account_id
    LEFT JOIN chart_of_accounts ca ON ca.id = c.coa_account_id
    LEFT JOIN bank_transactions bt ON bt.id = c.bank_transaction_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY c.cheque_date DESC, c.id DESC`).all(...args);
}

// Records a cheque. data: { direction, chequeNumber, chequeDate, partyName, amountCents,
// bankAccountId, kind, coaAccountId, tpsCents, tvqCents, billIds, invoiceRefs, paymentIds, memo }
function chequeRecord(data, _db) {
  const db = _db || getDb();
  const direction = data?.direction;
  if (![CHEQUE_ISSUED, CHEQUE_RECEIVED].includes(direction)) return { ok: false, error: 'invalid_direction' };
  const kind = CHEQUE_KINDS.includes(data.kind) ? data.kind : 'account';
  if (kind === 'supplier_bills' && direction !== CHEQUE_ISSUED) return { ok: false, error: 'invalid_kind' };
  if (kind === 'invoice_payment' && direction !== CHEQUE_RECEIVED) return { ok: false, error: 'invalid_kind' };
  const amount = Math.round(Number(data.amountCents) || 0);
  if (amount <= 0) return { ok: false, error: 'invalid_amount' };
  if (!data.chequeDate) return { ok: false, error: 'invalid_date' };
  const number = normalizeChequeNumber(data.chequeNumber);
  const bankAccountId = data.bankAccountId ? Number(data.bankAccountId) : null;
  if (kind !== 'invoice_payment' && !bankAccountId) return { ok: false, error: 'no_bank_account' };
  if (number && bankAccountId) {
    const dup = db.prepare(`SELECT id FROM cheques WHERE bank_account_id=? AND direction=? AND cheque_number=? AND status<>'void'`)
      .get(bankAccountId, direction, number);
    if (dup && direction === CHEQUE_ISSUED) return { ok: false, error: 'duplicate_number', chequeId: dup.id };
  }
  const billIds = kind === 'supplier_bills' ? [...new Set((data.billIds || []).map(Number).filter(Boolean))] : [];
  if (kind === 'supplier_bills') {
    if (!billIds.length) return { ok: false, error: 'no_bills' };
    let sum = 0;
    for (const id of billIds) {
      const b = db.prepare(`SELECT * FROM supplier_bills WHERE id=?`).get(id);
      if (!b) return { ok: false, error: 'bill_not_found' };
      if (b.paid) return { ok: false, error: 'bill_already_paid' };
      sum += Math.round((Number(b.amount) || 0) * 100);
    }
    if (sum !== amount) return { ok: false, error: 'amount_mismatch' };
  }
  const row = {
    direction, cheque_number: number, cheque_date: data.chequeDate, party_name: (data.partyName || '').trim() || null,
    amount_cents: amount, bank_account_id: bankAccountId, coa_account_id: data.coaAccountId ? Number(data.coaAccountId) : null,
    tps_cents: Math.max(0, Math.round(Number(data.tpsCents) || 0)), tvq_cents: Math.max(0, Math.round(Number(data.tvqCents) || 0)),
    kind, bill_ids: billIds.length ? JSON.stringify(billIds) : null,
    invoice_refs: (data.invoiceRefs || []).length ? JSON.stringify(data.invoiceRefs) : null,
    payment_ids: (data.paymentIds || []).length ? JSON.stringify(data.paymentIds) : null,
    memo: (data.memo || '').trim() || null,
  };
  if (kind === 'account' && !row.coa_account_id) return { ok: false, error: 'no_account' };
  let built = null;
  if (kind !== 'invoice_payment') {
    built = _chequeEntryLines(db, row);
    if (built.error) return { ok: false, error: built.error };
  }
  let result;
  try {
    result = db.transaction(() => {
      const id = db.prepare(`INSERT INTO cheques (direction, cheque_number, cheque_date, party_name, amount_cents, bank_account_id,
          coa_account_id, tps_cents, tvq_cents, kind, bill_ids, invoice_refs, payment_ids, memo)
        VALUES (@direction, @cheque_number, @cheque_date, @party_name, @amount_cents, @bank_account_id,
          @coa_account_id, @tps_cents, @tvq_cents, @kind, @bill_ids, @invoice_refs, @payment_ids, @memo)`).run(row).lastInsertRowid;
      let entryId = null;
      if (built) {
        entryId = glDraftEntry({ entry_date: row.cheque_date, description: built.memo, source_type: 'cheque', source_id: String(id), lines: built.lines }, db).entryId;
        glPostEntry(entryId, db);
        db.prepare(`UPDATE cheques SET journal_entry_id=? WHERE id=?`).run(entryId, id);
      }
      for (const b of billIds) {
        db.prepare(`UPDATE supplier_bills SET paid=1, payment_date=?, payment_method='cheque' WHERE id=?`).run(row.cheque_date, b);
      }
      return { id, entryId };
    })();
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
  // The statement may already be in: a cheque recorded after its month was imported.
  let matchedTxId = null;
  if (bankAccountId) {
    const auto = chequeAutoMatch(bankAccountId, db);
    matchedTxId = auto.links.find(l => l.chequeIds.includes(result.id))?.txId || null;
  }
  return { ok: true, id: result.id, entryId: result.entryId, matchedTxId };
}

// Voids a cheque that never went through: its entry is reversed and the bills
// it paid are owed again. A cheque that cleared is unlinked from its line first.
function chequeVoid(id, reason, _db) {
  const db = _db || getDb();
  const ch = db.prepare(`SELECT * FROM cheques WHERE id=?`).get(id);
  if (!ch) return { ok: false, error: 'not_found' };
  if (ch.status === 'void') return { ok: true, alreadyVoid: true };
  if (ch.status === 'cleared') return { ok: false, error: 'cheque_cleared' };
  try {
    db.transaction(() => {
      if (ch.journal_entry_id) {
        const e = db.prepare(`SELECT status, reversed_by_entry_id FROM journal_entries WHERE id=?`).get(ch.journal_entry_id);
        if (e && e.status === 'posted' && !e.reversed_by_entry_id) glReverseEntry(ch.journal_entry_id, reason || 'Chèque annulé', db);
      }
      for (const b of _jsonList(ch.bill_ids)) {
        db.prepare(`UPDATE supplier_bills SET paid=0, payment_date=NULL, payment_method=NULL WHERE id=? AND payment_method='cheque'`).run(b);
      }
      db.prepare(`UPDATE cheques SET status='void', void_reason=?, voided_at=CURRENT_TIMESTAMP WHERE id=?`).run(reason || null, id);
    })();
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  return { ok: true };
}

// An invoice payment by cheque was voided. The register entry loses that payment:
// voided when it was the only one, reduced when the cheque paid several
// invoices. A cheque that already cleared is left as it is and reported, because
// its deposit line now proves money the books no longer show: unlink that line.
function chequeRemoveInvoicePayment(paymentId, amountCents, _db) {
  const db = _db || getDb();
  const id = String(paymentId || '');
  if (!id) return { ok: false, error: 'invalid_payment' };
  const rows = db.prepare(`SELECT * FROM cheques WHERE kind='invoice_payment' AND status<>'void' AND payment_ids LIKE ?`).all(`%"${id.replace(/["%_]/g, '')}"%`);
  const ch = rows.find(r => _jsonList(r.payment_ids).map(String).includes(id));
  if (!ch) return { ok: true, nothing: true };
  if (ch.status === 'cleared') return { ok: false, error: 'cheque_cleared', chequeId: ch.id, bankTransactionId: ch.bank_transaction_id };
  const rest = _jsonList(ch.payment_ids).map(String).filter(x => x !== id);
  const cut = Math.round(Number(amountCents) || 0);
  if (!rest.length || cut >= ch.amount_cents) {
    db.prepare(`UPDATE cheques SET status='void', void_reason='payment voided', voided_at=CURRENT_TIMESTAMP WHERE id=?`).run(ch.id);
    return { ok: true, voided: ch.id };
  }
  db.prepare(`UPDATE cheques SET payment_ids=?, amount_cents=? WHERE id=?`).run(JSON.stringify(rest), ch.amount_cents - cut, ch.id);
  return { ok: true, reduced: ch.id };
}

// Links one statement line to the cheque(s) that cleared on it: one cheque for a
// cheque written, one or several for a deposit. The line's own entry, if it was
// categorized before the cheque was recorded, is reversed: the cheque is what
// books the money, so the line must not book it again.
function chequeLink(txId, chequeIds, _db) {
  const db = _db || getDb();
  const ids = [...new Set((Array.isArray(chequeIds) ? chequeIds : [chequeIds]).map(Number).filter(Boolean))];
  if (!ids.length) return { ok: false, error: 'no_cheques' };
  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx) return { ok: false, error: 'transaction_not_found' };
  if (tx.matched_entity_type && tx.matched_entity_type !== 'cheque') return { ok: false, error: 'already_matched' };
  const direction = Number(tx.amount) < 0 ? CHEQUE_ISSUED : CHEQUE_RECEIVED;
  const cheques = ids.map(id => db.prepare(`SELECT * FROM cheques WHERE id=?`).get(id));
  if (cheques.some(c => !c)) return { ok: false, error: 'cheque_not_found' };
  if (cheques.some(c => c.status !== 'outstanding')) return { ok: false, error: 'cheque_not_outstanding' };
  if (cheques.some(c => c.direction !== direction)) return { ok: false, error: 'wrong_direction' };
  if (cheques.some(c => c.bank_account_id && c.bank_account_id !== tx.bank_account_id)) return { ok: false, error: 'wrong_account' };
  const sum = cheques.reduce((n, c) => n + c.amount_cents, 0);
  if (sum !== Math.round(Math.abs(Number(tx.amount) || 0) * 100)) return { ok: false, error: 'amount_mismatch' };
  // The line keeps an account so it counts as categorized: the receivable for
  // deposits of invoice cheques, otherwise what the (first) cheque was for.
  const ar = db.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='1100'`).get();
  const ap = db.prepare(`SELECT id FROM chart_of_accounts WHERE account_number='2010'`).get();
  const first = cheques[0];
  const coa = first.kind === 'invoice_payment' ? ar?.id : first.kind === 'supplier_bills' ? ap?.id : first.coa_account_id;
  try {
    db.transaction(() => {
      _reverseBankTransactionEntry(db, txId);
      db.prepare(`UPDATE bank_transactions SET match_status='matched', matched_entity_type='cheque', matched_entity_id=?,
          coa_account_id=?, tps_paid=NULL, tvq_paid=NULL, is_transfer=0, journal_entry_id=NULL WHERE id=?`).run(first.id, coa || null, txId);
      for (const c of cheques) {
        db.prepare(`UPDATE cheques SET status='cleared', bank_transaction_id=?, cleared_date=?, bank_account_id=COALESCE(bank_account_id, ?) WHERE id=?`)
          .run(txId, tx.transaction_date, tx.bank_account_id, c.id);
      }
    })();
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  return { ok: true, txId, chequeIds: ids };
}

// Outstanding cheques a statement line could be: the right direction, the same
// account (or none yet), the cheque number from the description first, then the
// same amount, then the closest date.
function chequeCandidatesForTx(txId, _db) {
  const db = _db || getDb();
  const tx = db.prepare(`SELECT * FROM bank_transactions WHERE id=?`).get(txId);
  if (!tx) return { number: null, cheques: [] };
  const direction = Number(tx.amount) < 0 ? CHEQUE_ISSUED : CHEQUE_RECEIVED;
  const number = chequeNumberFromDescription(tx.description);
  const cents = Math.round(Math.abs(Number(tx.amount) || 0) * 100);
  const rows = db.prepare(`SELECT * FROM cheques WHERE status='outstanding' AND direction=? AND (bank_account_id=? OR bank_account_id IS NULL)`)
    .all(direction, tx.bank_account_id);
  const day = (d) => Date.parse(`${d}T12:00:00Z`) || 0;
  const scored = rows.map(c => ({
    ...c,
    sameNumber: !!number && c.cheque_number === number,
    sameAmount: c.amount_cents === cents,
    gapDays: Math.abs(day(tx.transaction_date) - day(c.cheque_date)) / 86400000,
  })).filter(c => c.cheque_date <= tx.transaction_date || c.sameNumber);
  scored.sort((a, b) => (b.sameNumber - a.sameNumber) || (b.sameAmount - a.sameAmount) || (a.gapDays - b.gapDays));
  return { number, cents, direction, cheques: scored.slice(0, 30) };
}

// Links every unlinked, unreconciled line on the account whose description names a
// cheque number matching exactly one outstanding cheque of the same amount. Run
// after a statement import and after a cheque is recorded.
function chequeAutoMatch(bankAccountId, _db) {
  const db = _db || getDb();
  const links = [];
  const lines = db.prepare(`SELECT id, description, amount FROM bank_transactions
     WHERE bank_account_id=? AND COALESCE(reconciled,0)=0 AND (matched_entity_type IS NULL OR matched_entity_type='')`).all(bankAccountId);
  for (const l of lines) {
    const number = chequeNumberFromDescription(l.description);
    if (!number) continue;
    const direction = Number(l.amount) < 0 ? CHEQUE_ISSUED : CHEQUE_RECEIVED;
    const cents = Math.round(Math.abs(Number(l.amount) || 0) * 100);
    const hits = db.prepare(`SELECT id FROM cheques WHERE status='outstanding' AND direction=? AND cheque_number=? AND amount_cents=?
        AND (bank_account_id=? OR bank_account_id IS NULL)`).all(direction, number, cents, bankAccountId);
    if (hits.length !== 1) continue;
    const r = chequeLink(l.id, [hits[0].id], db);
    if (r.ok) links.push({ txId: l.id, chequeIds: [hits[0].id] });
  }
  return { linked: links.length, links };
}

// Cheques written or received but not yet through the bank, up to a date: what
// separates the books from the statement for that account.
function chequeOutstandingSummary(bankAccountId, asOf, _db) {
  const db = _db || getDb();
  const rows = db.prepare(`SELECT direction, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS cents FROM cheques
     WHERE status='outstanding' AND (? IS NULL OR bank_account_id=?) AND cheque_date <= ? GROUP BY direction`)
    .all(bankAccountId || null, bankAccountId || null, asOf || '9999-12-31');
  const by = Object.fromEntries(rows.map(r => [r.direction, { count: r.n, cents: r.cents }]));
  return {
    issued: by[CHEQUE_ISSUED] || { count: 0, cents: 0 },
    received: by[CHEQUE_RECEIVED] || { count: 0, cents: 0 },
  };
}

// What the subledger says is owed, for the control-account check on 2010. Built
// from the bills themselves rather than from the ledger, so it is an independent
// second opinion - which is the only kind worth comparing against.
function supplierBillSubledger(asOfDate, _db) {
  const db = _db || getDb();
  const row = db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS owed
     FROM supplier_bills
     WHERE COALESCE(paid, 0) = 0
       AND (bill_date IS NULL OR bill_date <= ?)`
  ).get(asOfDate);
  return Math.round((row?.owed || 0) * 100);
}

function supplierPaymentsList(billId) {
  return getDb().prepare(`SELECT * FROM supplier_payments WHERE supplier_bill_id=? ORDER BY payment_date ASC`).all(billId);
}

function supplierPaymentCreate(data) {
  const db = getDb();
  const { supplier_bill_id, amount, payment_date, payment_method = null, reference = null, notes = null } = data;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO supplier_payments (supplier_bill_id, amount, payment_date, payment_method, reference, notes)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(supplier_bill_id, amount, payment_date, payment_method, reference, notes);
  return db.prepare(`SELECT * FROM supplier_payments WHERE id=?`).get(lastInsertRowid);
}

// ── Assets & CCA ─────────────────────────────────────────────────────────────

function assetList({ includeArchived = false } = {}, _db) {
  const db = _db || getDb();
  // Both tables have an is_archived column: name the assets one, or the query is refused.
  const where = includeArchived ? '' : 'WHERE a.is_archived=0';
  return db.prepare(`SELECT a.*, c.account_number, c.name_fr AS coa_name_fr, c.name_en AS coa_name_en FROM assets a
    LEFT JOIN chart_of_accounts c ON c.id=a.coa_account_id ${where} ORDER BY a.acquisition_date ASC`).all();
}

// Bill inbox: messages pulled down from the cloud and kept here until the owner
// turns one into a bill or dismisses it. Ids are the cloud message ids.
function inboxRow(r) {
  if (!r) return null;
  let files = [];
  try { files = JSON.parse(r.files); } catch (_) { files = []; }
  return { ...r, files: Array.isArray(files) ? files : [] };
}
const INBOX_COLUMNS = 'id, received_at, from_address, subject, note, files, skipped, status, bill_id, handled_at';

function inboxItemAdd(item, _db) {
  const db = _db || getDb();
  const it = item || {};
  if (!it.id || !it.received_at) return { ok: false, added: false };
  const r = db.prepare(`INSERT OR IGNORE INTO inbox_items (id, received_at, from_address, subject, note, files, skipped)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    String(it.id), String(it.received_at), String(it.from || ''), String(it.subject || ''), String(it.note || ''),
    JSON.stringify(Array.isArray(it.files) ? it.files : []), Math.max(0, Math.round(Number(it.skipped) || 0)));
  return { ok: true, added: r.changes > 0 };
}

function inboxItemsList({ status = 'waiting', limit = 50 } = {}, _db) {
  const db = _db || getDb();
  const n = Math.max(1, Math.min(500, Math.round(Number(limit) || 50)));
  return db.prepare(`SELECT ${INBOX_COLUMNS} FROM inbox_items WHERE status = ? ORDER BY received_at ASC, id ASC LIMIT ?`)
    .all(status, n).map(inboxRow);
}

function inboxItemGet(id, _db) {
  const db = _db || getDb();
  return inboxRow(db.prepare(`SELECT ${INBOX_COLUMNS} FROM inbox_items WHERE id = ?`).get(String(id)));
}

function inboxItemMark(id, status, { billId = null } = {}, _db) {
  const db = _db || getDb();
  if (!['waiting', 'filed', 'dismissed'].includes(status)) return { ok: false };
  const r = status === 'waiting'
    ? db.prepare(`UPDATE inbox_items SET status = 'waiting', handled_at = NULL, bill_id = NULL WHERE id = ?`).run(String(id))
    : db.prepare(`UPDATE inbox_items SET status = ?, handled_at = datetime('now'), bill_id = ? WHERE id = ?`)
      .run(status, billId === null || billId === undefined ? null : Number(billId), String(id));
  return { ok: r.changes > 0 };
}

function inboxWaitingCount(_db) {
  const db = _db || getDb();
  return db.prepare(`SELECT COUNT(*) AS n FROM inbox_items WHERE status = 'waiting'`).get().n;
}

function assetCreate(data) {
  const db = getDb();
  const { name, coa_account_id, cca_class, acquisition_date, acquisition_cost, personal_use_pct = 0, disposal_date = null, disposal_proceeds = null, notes = null } = data;
  const book = _assetBookFields(data);
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO assets (name, coa_account_id, cca_class, acquisition_date, acquisition_cost, personal_use_pct, disposal_date, disposal_proceeds, notes,
                         book_method, book_life_months, accumulated_account_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(name, coa_account_id, cca_class, acquisition_date, acquisition_cost, personal_use_pct, disposal_date, disposal_proceeds, notes,
    book.book_method ?? null, book.book_life_months ?? null, book.accumulated_account_id ?? null);
  return db.prepare(`SELECT * FROM assets WHERE id=?`).get(lastInsertRowid);
}

// How an asset is depreciated in the books, as typed: a method this app knows
// or none, a life of whole months, an account. Only the fields given are returned.
function _assetBookFields(data) {
  const out = {};
  if (data.book_method !== undefined) out.book_method = BOOK_METHODS.includes(data.book_method) ? data.book_method : null;
  if (data.book_life_months !== undefined) {
    const n = Math.round(Number(data.book_life_months));
    out.book_life_months = n >= 1 && n <= 1200 ? n : null;
  }
  if (data.accumulated_account_id !== undefined) out.accumulated_account_id = Number(data.accumulated_account_id) || null;
  return out;
}

function assetUpdate(id, data) {
  const db = getDb();
  const allowed = ['name','coa_account_id','cca_class','acquisition_date','acquisition_cost','personal_use_pct','disposal_date','disposal_proceeds','notes'];
  const sets = [];
  const params = [];
  for (const k of allowed) {
    if (data[k] !== undefined) { sets.push(`${k}=?`); params.push(data[k]); }
  }
  for (const [k, v] of Object.entries(_assetBookFields(data))) { sets.push(`${k}=?`); params.push(v); }
  if (!sets.length) throw new Error('Aucun champ a mettre a jour');
  params.push(id);
  db.prepare(`UPDATE assets SET ${sets.join(',')} WHERE id=?`).run(...params);
  return db.prepare(`SELECT * FROM assets WHERE id=?`).get(id);
}

function assetDelete(id) {
  getDb().prepare(`UPDATE assets SET is_archived=1 WHERE id=?`).run(id);
  return true;
}

// ── Book depreciation ─────────────────────────────────────────────────────────
// The depreciation of a period for every asset that has a method, a life and an
// account, and the entry that records it: the expense, and each accumulated
// depreciation account. The entry is written as a draft adjusting entry and
// waits in the Journal; the owner posts it there. One period, one entry: a
// second one for dates already covered is refused, so a year is never counted
// twice. The rules of the calculation are in src/utils/depreciation.mjs.
function _depreciationExpenseAccount(db) {
  return db.prepare(`SELECT id, account_number, name_fr, name_en FROM chart_of_accounts WHERE system_key=? AND COALESCE(is_archived, 0) = 0`).get(DEPRECIATION_EXPENSE.key)
    || db.prepare(`SELECT id, account_number, name_fr, name_en FROM chart_of_accounts WHERE account_number=? AND type='expense' AND COALESCE(is_archived, 0) = 0`).get(DEPRECIATION_EXPENSE.number)
    || null;
}

// Entries already made for dates that touch these: a draft or a posted entry
// counts, one that was reversed does not (nor the reversal).
function _depreciationEntriesOver(db, start, end) {
  return db.prepare(
    `SELECT id, entry_number, status, source_id FROM journal_entries
      WHERE source_type=? AND status IN ('draft','posted') AND reverses_entry_id IS NULL AND reversed_by_entry_id IS NULL`
  ).all(DEPRECIATION_SOURCE).filter((e) => {
    const p = periodOfKey(e.source_id);
    return p && p.start <= end && p.end >= start;
  });
}

function depreciationPreview({ start, end } = {}, _db) {
  const db = _db || getDb();
  const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!isDate(start) || !isDate(end) || end < start) return { ok: false, error: 'invalid_dates' };
  const { rows, totalCents } = depreciationFor(assetList({}, db), { start, end });
  const names = new Map(db.prepare(`SELECT id, account_number, name_fr, name_en FROM chart_of_accounts`).all().map((a) => [a.id, a]));
  const existing = _depreciationEntriesOver(db, start, end)[0] || null;
  return {
    ok: true, start, end, totalCents,
    rows: rows.map((r) => ({ ...r, accumulated_account: r.accumulated_account_id ? (names.get(r.accumulated_account_id) || null) : null })),
    expenseAccount: _depreciationExpenseAccount(db),
    existing: existing ? { entryNumber: existing.entry_number, status: existing.status, ...periodOfKey(existing.source_id) } : null,
    notSet: rows.filter((r) => r.skipped).length,
  };
}

function depreciationDraft({ start, end } = {}, _db) {
  const db = _db || getDb();
  const preview = depreciationPreview({ start, end }, db);
  if (!preview.ok) return preview;
  if (preview.existing) return { ok: false, error: 'already_prepared', existing: preview.existing };
  if (!preview.expenseAccount) return { ok: false, error: 'account_missing' };
  const lines = depreciationEntryLines(preview.rows, preview.expenseAccount.id);
  if (!lines.length) return { ok: false, error: 'nothing' };
  const usable = new Set(db.prepare(`SELECT id FROM chart_of_accounts WHERE COALESCE(is_archived, 0) = 0`).all().map((a) => a.id));
  if (lines.some((l) => !usable.has(l.account_id))) return { ok: false, error: 'account_missing' };
  try {
    const { entryId, entryNumber } = glDraftEntry({
      entry_date: end, description: `Amortissement du ${start} au ${end}`,
      source_type: DEPRECIATION_SOURCE, source_id: periodKey(start, end), lines, entry_kind: ADJUSTING_KIND,
    }, db);
    return { ok: true, entryId, entryNumber, totalCents: preview.totalCents };
  } catch (err) {
    if (String(err && err.message).includes('ERR_PERIOD_CLOSED_POST')) return { ok: false, error: 'month_closed' };
    throw err;
  }
}

function ccaClassesList() {
  return getDb().prepare(`SELECT * FROM cca_class_rates ORDER BY class ASC`).all();
}

function _ccaCompute(asset, ccaClass, fiscalYear) {
  const acqYear = new Date(asset.acquisition_date).getFullYear();
  const businessPct = (100 - (asset.personal_use_pct || 0)) / 100;

  // Compute UCC at start of fiscalYear by replaying all prior years
  let ucc = asset.acquisition_cost;
  for (let y = acqYear; y < fiscalYear; y++) {
    const isFirstYear = (y === acqYear);
    const additionsThisYear = isFirstYear ? asset.acquisition_cost : 0;
    const claim = _ccaClaimForYear(ccaClass, ucc, additionsThisYear, isFirstYear, asset.disposal_date ? new Date(asset.disposal_date).getFullYear() : null, y, asset.acquisition_date);
    ucc = ucc - claim;
    if (ucc < 0) ucc = 0;
  }

  // If already disposed before this fiscal year, no claim
  if (asset.disposal_date && new Date(asset.disposal_date).getFullYear() < fiscalYear) {
    return null;
  }

  const isFirstYear = (acqYear === fiscalYear);
  const additions = isFirstYear ? asset.acquisition_cost : 0;
  const disposalYear = asset.disposal_date ? new Date(asset.disposal_date).getFullYear() : null;
  const rawClaim = _ccaClaimForYear(ccaClass, ucc, additions, isFirstYear, disposalYear, fiscalYear, asset.acquisition_date);
  const claim = rawClaim * businessPct;
  return {
    asset_id: asset.id,
    fiscal_year: fiscalYear,
    ucc_opening: isFirstYear ? 0 : ucc,
    additions,
    disposals: disposalYear === fiscalYear ? (asset.disposal_proceeds || 0) : 0,
    cca_claimed: Math.round(claim * 100) / 100,
    ucc_closing: Math.round((ucc - claim) * 100) / 100,
    formula_version: 'v1.0-2026',
  };
}

function _ccaClaimForYear(ccaClass, uccOpening, additions, isFirstYear, disposalYear, fiscalYear, acquisitionDate) {
  if (ccaClass.method === 'full_year') {
    return isFirstYear ? additions : 0;
  }
  if (ccaClass.method === 'straight_line') {
    // Straight-line: divide cost by term (default 5 years for leasehold if no term given)
    const term = 5;
    return additions ? additions / term : uccOpening / Math.max(1, term - (fiscalYear - new Date(acquisitionDate).getFullYear()));
  }
  // Declining balance
  const rate = ccaClass.rate || 0;
  const uccForCalc = uccOpening + (isFirstYear ? additions * 0.5 : 0); // half-year rule applies to net additions in first year
  return uccForCalc * rate;
}

function ccaComputeForAsset(assetId, fiscalYear) {
  const db = getDb();
  const asset = db.prepare(`SELECT * FROM assets WHERE id=?`).get(assetId);
  if (!asset) throw new Error('Immobilisation introuvable');
  const ccaClass = db.prepare(`SELECT * FROM cca_class_rates WHERE class=?`).get(asset.cca_class);
  if (!ccaClass) throw new Error(`Classe DPA ${asset.cca_class} introuvable`);
  return _ccaCompute(asset, ccaClass, fiscalYear);
}

function ccaScheduleForYear(fiscalYear) {
  const db = getDb();
  const assets = db.prepare(`SELECT * FROM assets WHERE is_archived=0 AND strftime('%Y', acquisition_date) <= ?`).all(String(fiscalYear));
  const classes = {};
  db.prepare(`SELECT * FROM cca_class_rates`).all().forEach(c => { classes[c.class] = c; });
  return assets.map(asset => {
    const ccaClass = classes[asset.cca_class];
    if (!ccaClass) return null;
    return _ccaCompute(asset, ccaClass, fiscalYear);
  }).filter(Boolean);
}

// ── Fiscal year ──────────────────────────────────────────────────────────────
// The year end lives on the tax registration (one per company). December 31
// until somebody says otherwise.

function fiscalYearEndGet(_db) {
  const db = _db || getDb();
  let row = null;
  try {
    row = db.prepare(`SELECT fiscal_year_end_month AS month, fiscal_year_end_day AS day FROM tax_registration ORDER BY id LIMIT 1`).get();
  } catch (_) { row = null; }
  return { month: row?.month || 12, day: row?.day || 31, set: !!row };
}

function fiscalYearEndSet({ month, day }, _db) {
  const db = _db || getDb();
  const m = Number(month), d = Number(day);
  const last = new Date(Date.UTC(2025, m, 0)).getUTCDate();   // a year that is not a leap year
  if (!(m >= 1 && m <= 12) || !(d >= 1 && d <= last)) throw new Error('ERR_FISCAL_YEAR_END_INVALID');
  const row = db.prepare(`SELECT id FROM tax_registration ORDER BY id LIMIT 1`).get();
  if (row) db.prepare(`UPDATE tax_registration SET fiscal_year_end_month=?, fiscal_year_end_day=? WHERE id=?`).run(m, d, row.id);
  else db.prepare(`INSERT INTO tax_registration (fiscal_year_end_month, fiscal_year_end_day) VALUES (?, ?)`).run(m, d);
  db.prepare(
    `INSERT INTO audit_log (device_id, module, action, record_type, record_id, new_value) VALUES (?, 'GL', 'set_fiscal_year_end', 'company', '1', ?)`
  ).run(_getDeviceUuid(db), `${m}-${d}`);
  return fiscalYearEndGet(db);
}

const _iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const _endIn = (year, month, day) => _iso(year, month, Math.min(day, new Date(Date.UTC(year, month, 0)).getUTCDate()));
const _nextDay = (iso) => new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);

/** The fiscal year a date falls in: { start, end }, both inclusive. */
function fiscalYearBounds(date, fye) {
  const { month, day } = fye || { month: 12, day: 31 };
  const y = Number(String(date).slice(0, 4));
  let end = _endIn(y, month, day);
  if (String(date) > end) end = _endIn(y + 1, month, day);
  const start = _nextDay(_endIn(Number(end.slice(0, 4)) - 1, month, day));
  return { start, end };
}

// ── The package for the accountant ───────────────────────────────────────────
// Everything an accountant needs to close a year, read from the ledger for the
// dates given: each account with what it held before, what moved and what it
// holds at the end; every ledger line; what is owed to suppliers; the bank
// accounts; the GST/QST periods; the fixed assets; what was reopened. Nothing
// is worked out here beyond sums: the reports and their checks are built from
// this by src/utils/accountantPackage.mjs, so the tests run the same code.
function accountantPackageData({ start, end } = {}, _db) {
  const db = _db || getDb();
  const isDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (!isDate(start) || !isDate(end) || end < start) return { ok: false, error: 'invalid_dates' };

  const accounts = db.prepare(
    `SELECT coa.id, coa.account_number, coa.name_fr, coa.name_en, coa.type, coa.is_contra, coa.is_archived, coa.system_key, coa.gifi_code,
            COALESCE(SUM(CASE WHEN je.entry_date <  ? THEN jl.debit_cents - jl.credit_cents END), 0) AS opening_cents,
            COALESCE(SUM(CASE WHEN je.entry_date >= ? THEN jl.debit_cents END), 0) AS debit_cents,
            COALESCE(SUM(CASE WHEN je.entry_date >= ? THEN jl.credit_cents END), 0) AS credit_cents
       FROM chart_of_accounts coa
       LEFT JOIN journal_lines jl ON jl.account_id = coa.id
        AND jl.entry_id IN (SELECT id FROM journal_entries WHERE status IN ('posted','reversed') AND entry_date <= ?)
       LEFT JOIN journal_entries je ON je.id = jl.entry_id
      GROUP BY coa.id
      ORDER BY coa.account_number ASC`
  ).all(start, start, start, end);

  const lines = db.prepare(
    `SELECT je.entry_number, je.entry_date, je.description, je.source_type, je.source_id, je.status, je.entry_kind,
            rev.entry_number AS reverses_entry_number,
            jl.line_number, jl.debit_cents, jl.credit_cents, jl.memo,
            coa.account_number, coa.name_fr AS account_name_fr, coa.name_en AS account_name_en
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       LEFT JOIN journal_entries rev ON rev.id = je.reverses_entry_id
      WHERE je.status IN ('posted','reversed') AND je.entry_date >= ? AND je.entry_date <= ?
      ORDER BY je.entry_date ASC, je.id ASC, jl.line_number ASC`
  ).all(start, end);

  const safe = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };

  // Supplier bills dated in or before the period and not paid by its last day.
  const payables = safe(() => db.prepare(
    `SELECT supplier_name, invoice_number, bill_date, due_date, amount
       FROM supplier_bills
      WHERE (bill_date IS NULL OR bill_date <= ?)
        AND (COALESCE(paid, 0) = 0 OR (payment_date IS NOT NULL AND payment_date > ?))
      ORDER BY supplier_name COLLATE NOCASE, bill_date`
  ).all(end, end).map((b) => ({
    supplier: b.supplier_name, number: b.invoice_number || '', date: b.bill_date || null, due: b.due_date || null,
    amount_cents: Math.round((Number(b.amount) || 0) * 100),
  })), []);

  const bank = safe(() => db.prepare(
    `SELECT ba.id, ba.name, ba.account_type, coa.account_number
       FROM bank_accounts ba LEFT JOIN chart_of_accounts coa ON coa.id = ba.coa_account_id
      WHERE COALESCE(ba.is_archived, 0) = 0 ORDER BY ba.name`
  ).all().map((a) => {
    const last = db.prepare(
      `SELECT period_end, ending_balance FROM bank_statements
        WHERE bank_account_id=? AND reconciled=1 AND period_end <= ? ORDER BY period_end DESC LIMIT 1`
    ).get(a.id, end);
    const count = (where) => db.prepare(
      `SELECT COUNT(*) AS n FROM bank_transactions WHERE bank_account_id=? AND transaction_date <= ? AND ${where}`
    ).get(a.id, end).n;
    return {
      name: a.name, type: a.account_type, account_number: a.account_number || '',
      reconciled_to: last?.period_end || null,
      statement_cents: last && last.ending_balance != null ? Math.round(Number(last.ending_balance) * 100) : null,
      lines_not_reconciled: count('COALESCE(reconciled, 0) = 0'), lines_not_coded: count('coa_account_id IS NULL'),
    };
  }), []);

  const firstMonth = start.slice(0, 7), lastMonth = end.slice(0, 7);
  const taxPeriods = safe(() => db.prepare(`SELECT * FROM tax_periods ORDER BY period_start`).all()
    .filter((p) => String(p.period_start).slice(0, 7) <= lastMonth && String(p.period_end).slice(0, 7) >= firstMonth)
    .map((p) => ({
      start: p.period_start, end: p.period_end, status: p.status, filed_at: p.filed_at || null,
      confirmation: p.confirmation_number || '', basis: p.basis || null, in_ledger: !!p.journal_entry_id,
      boxes: returnBoxes(p),
    })), []);

  const assets = safe(() => assetList({ includeArchived: true }, db).map((a) => ({
    name: a.name, account_number: a.account_number || '', cca_class: a.cca_class == null ? '' : String(a.cca_class),
    acquired: a.acquisition_date || null, cost_cents: Math.round((Number(a.acquisition_cost) || 0) * 100),
    personal_use_pct: Number(a.personal_use_pct) || 0,
    disposed: a.disposal_date || null, proceeds_cents: a.disposal_proceeds == null ? null : Math.round(Number(a.disposal_proceeds) * 100),
  })), []);

  const reopened = {
    periods: safe(() => db.prepare(
      `SELECT start_date, end_date, status, reopened_at, reopen_reason FROM accounting_periods
        WHERE reopened_at IS NOT NULL AND start_date <= ? AND end_date >= ? ORDER BY start_date`
    ).all(end, start), []),
    years: safe(() => db.prepare(
      `SELECT fy_start, fy_end, status, reopened_at, reopen_reason FROM fiscal_year_closes WHERE reopened_at IS NOT NULL ORDER BY fy_end`
    ).all().filter((y) => y.fy_start <= end && y.fy_end >= start), []),
    // A day reopened after its close reached the ledger (the reversal keeps the
    // reason), and a day reopened in the close screen before that.
    days: [
      ...db.prepare(
        `SELECT orig.source_id AS date_key, COALESCE(orig.reversed_at, rev.created_at) AS reopened_at, NULL AS reopened_by, rev.reversal_reason AS reopen_reason
           FROM journal_entries rev JOIN journal_entries orig ON orig.id = rev.reverses_entry_id
          WHERE orig.source_type = ? AND orig.entry_date >= ? AND orig.entry_date <= ?`
      ).all(CLOSE_SOURCE, start, end),
      ...safe(() => db.prepare(
        `SELECT date_key, reopened_at, reopened_by, reopen_reason FROM close_sessions
          WHERE reopened_at IS NOT NULL AND date_key >= ? AND date_key <= ?`
      ).all(start, end), []),
    ].sort((a, b) => String(a.date_key).localeCompare(String(b.date_key)) || String(a.reopened_at).localeCompare(String(b.reopened_at))),
  };

  return {
    ok: true, start, end,
    // The day the daily closes began to reach the ledger: till sales before it
    // are not in these figures.
    closesInLedgerFrom: safe(() => ledgerSalesStartGet(db), null),
    // Entries still in draft are not in any figure here: the reader is told how many.
    drafts: db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE status='draft' AND entry_date >= ? AND entry_date <= ?`).get(start, end).n,
    accounts, lines, payables, bank, taxPeriods, assets, reopened,
  };
}

// The accountant's adjusting entries, read from their file by
// src/utils/accountantPackage.mjs (readAdjustingEntries), written as drafts.
// Nothing is posted: each one waits in the Journal for the owner to open and
// post it. All of them are written or none: one unknown account, one entry out
// of balance or one date in a closed month refuses the whole file, and says which.
function adjustingEntriesDraft(entries, _db) {
  const db = _db || getDb();
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return { ok: false, error: 'empty', problems: [] };
  const account = db.prepare(`SELECT id, is_archived FROM chart_of_accounts WHERE account_number=?`);
  const problems = [];
  const ready = [];
  for (const e of list) {
    const ref = String(e.ref ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(e.date || ''))) { problems.push({ ref, error: 'bad_date' }); continue; }
    const lines = [];
    let debit = 0, credit = 0, bad = false;
    for (const l of e.lines || []) {
      const acct = account.get(String(l.account_number || ''));
      const d = Math.round(Number(l.debit_cents) || 0), c = Math.round(Number(l.credit_cents) || 0);
      if (!acct || acct.is_archived) { problems.push({ ref, error: 'unknown_account', account: String(l.account_number || '') }); bad = true; continue; }
      if (d < 0 || c < 0 || (d > 0) === (c > 0)) { problems.push({ ref, error: 'bad_amount', account: String(l.account_number || '') }); bad = true; continue; }
      debit += d; credit += c;
      lines.push({ account_id: acct.id, debit_cents: d, credit_cents: c, memo: l.memo || null });
    }
    if (bad) continue;
    if (lines.length < 2 || debit !== credit) { problems.push({ ref, error: 'unbalanced', differenceCents: debit - credit }); continue; }
    ready.push({ ref, entry_date: e.date, description: e.description || null, lines });
  }
  if (problems.length) return { ok: false, error: 'refused', problems };
  try {
    const created = db.transaction(() => ready.map((e) => ({
      ref: e.ref,
      ...glDraftEntry({ entry_date: e.entry_date, description: e.description, source_type: 'manual', lines: e.lines, entry_kind: ADJUSTING_KIND }, db),
    })))();
    return { ok: true, created: created.map((c) => ({ ref: c.ref, entryNumber: c.entryNumber })) };
  } catch (err) {
    if (String(err && err.message).includes('ERR_PERIOD_CLOSED_POST')) return { ok: false, error: 'month_closed', problems: [] };
    throw err;
  }
}

function _netIncomeBetween(db, start, end) {
  return db.prepare(
    `SELECT COALESCE(SUM(jl.credit_cents) - SUM(jl.debit_cents), 0) AS n
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date >= ? AND je.entry_date <= ?
       JOIN chart_of_accounts coa ON coa.id = jl.account_id AND coa.type IN ('revenue','cogs','expense')`
  ).get(start, end).n;
}

// What stands between a year and its close, named.
function _yearBlockers(db, fy) {
  const out = [];
  const drafts = db.prepare(`SELECT COUNT(*) AS n FROM journal_entries WHERE status='draft' AND entry_date BETWEEN ? AND ?`).get(fy.start, fy.end).n;
  if (drafts) out.push({ code: 'drafts', count: drafts });
  const open = db.prepare(
    `SELECT a.name, s.period_end FROM bank_statements s JOIN bank_accounts a ON a.id = s.bank_account_id
      WHERE COALESCE(s.reconciled,0)=0 AND s.period_end >= ? AND s.period_start <= ? ORDER BY s.period_end`
  ).all(fy.start, fy.end);
  if (open.length) out.push({ code: 'statements_open', items: open.map(o => `${o.name} ${o.period_end}`) });
  const uncategorized = db.prepare(
    `SELECT COUNT(*) AS n FROM bank_transactions WHERE coa_account_id IS NULL AND transaction_date BETWEEN ? AND ?`
  ).get(fy.start, fy.end).n;
  if (uncategorized) out.push({ code: 'lines_uncategorized', count: uncategorized });
  return out;
}

/** Every fiscal year that has entries, up to the one in progress, newest first. */
function fiscalYearList(_db, today) {
  const db = _db || getDb();
  const fye = fiscalYearEndGet(db);
  const asOf = today || new Date().toISOString().slice(0, 10);
  const first = db.prepare(`SELECT MIN(entry_date) AS d FROM journal_entries WHERE status IN ('posted','reversed')`).get().d;
  const current = fiscalYearBounds(asOf, fye);
  const years = [];
  let fy = fiscalYearBounds(first || asOf, fye);
  for (let guard = 0; guard < 50; guard++) {
    const rec = db.prepare(`SELECT * FROM fiscal_year_closes WHERE fy_end=?`).get(fy.end);
    years.push({
      start: fy.start, end: fy.end,
      ended: fy.end < asOf,
      status: rec?.status === 'closed' ? 'closed' : 'open',
      netIncomeCents: _netIncomeBetween(db, fy.start, fy.end),
      closedAt: rec?.status === 'closed' ? rec.closed_at : null,
      blockers: _yearBlockers(db, fy),
    });
    if (fy.end >= current.end) break;
    fy = fiscalYearBounds(_nextDay(fy.end), fye);
  }
  return { fiscalYearEnd: fye, years: years.reverse() };
}

/**
 * Close a fiscal year: every month in it is locked, so nothing can be posted,
 * reversed or re-categorized into it, and the profit it ended on is recorded.
 * Its profit becomes retained earnings on the balance sheet by itself (see
 * buildBalanceSheet). Refused while anything named by _yearBlockers remains,
 * unless the operator says to close anyway.
 */
function fiscalYearClose(fyEnd, { force = false, today = null } = {}, _db) {
  const db = _db || getDb();
  const fye = fiscalYearEndGet(db);
  const fy = fiscalYearBounds(fyEnd, fye);
  if (fy.end !== fyEnd) throw new Error('ERR_NOT_A_FISCAL_YEAR_END');
  if (fy.end >= (today || new Date().toISOString().slice(0, 10)) && !force) throw new Error('ERR_FISCAL_YEAR_NOT_ENDED');
  const blockers = _yearBlockers(db, fy);
  if (blockers.some(b => b.code === 'drafts')) return { ok: false, blockers };
  if (blockers.length && !force) return { ok: false, blockers };
  const now = new Date().toISOString();
  const netIncomeCents = _netIncomeBetween(db, fy.start, fy.end);
  db.transaction(() => {
    // Every month of the year, created if nothing was ever posted in it.
    for (let d = fy.start; d <= fy.end; ) {
      const p = _ensurePeriod(db, d);
      db.prepare(`UPDATE accounting_periods SET status='closed', closed_at=?, closed_by_device_uuid=? WHERE id=?`).run(now, _getDeviceUuid(db), p.id);
      const [y, m] = d.split('-').map(Number);
      d = _iso(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1);
    }
    db.prepare(
      `INSERT INTO fiscal_year_closes (fy_start, fy_end, status, net_income_cents, closed_at) VALUES (?, ?, 'closed', ?, ?)
       ON CONFLICT(fy_end) DO UPDATE SET status='closed', net_income_cents=excluded.net_income_cents, closed_at=excluded.closed_at, reopened_at=NULL, reopen_reason=NULL`
    ).run(fy.start, fy.end, netIncomeCents, now);
    db.prepare(
      `INSERT INTO audit_log (device_id, module, action, record_type, record_id, new_value) VALUES (?, 'GL', 'close_fiscal_year', 'fiscal_year', ?, ?)`
    ).run(_getDeviceUuid(db), fy.end, String(netIncomeCents));
  })();
  return { ok: true, start: fy.start, end: fy.end, netIncomeCents, forced: !!(force && blockers.length) };
}

function fiscalYearReopen(fyEnd, reason, _db) {
  const db = _db || getDb();
  if (!reason || !String(reason).trim()) throw new Error('ERR_REOPEN_REASON_REQUIRED');
  const rec = db.prepare(`SELECT * FROM fiscal_year_closes WHERE fy_end=? AND status='closed'`).get(fyEnd);
  if (!rec) throw new Error('ERR_FISCAL_YEAR_NOT_CLOSED');
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `UPDATE accounting_periods SET status='reopened', reopened_at=?, reopened_by_device_uuid=?, reopen_reason=?
        WHERE status='closed' AND start_date >= ? AND end_date <= ?`
    ).run(now, _getDeviceUuid(db), String(reason).trim(), rec.fy_start, rec.fy_end);
    db.prepare(`UPDATE fiscal_year_closes SET status='reopened', reopened_at=?, reopen_reason=? WHERE id=?`).run(now, String(reason).trim(), rec.id);
    db.prepare(
      `INSERT INTO audit_log (device_id, module, action, record_type, record_id, reason) VALUES (?, 'GL', 'reopen_fiscal_year', 'fiscal_year', ?, ?)`
    ).run(_getDeviceUuid(db), fyEnd, String(reason).trim());
  })();
  return { ok: true };
}

// ── Opening balances from the bookkeeper ─────────────────────────────────────
// When BalanceIQ becomes the books of record, its balance sheet at the
// changeover date has to equal the bookkeeper's. The operator types his figures
// per account; one entry, dated that day, moves each account the difference,
// and what that leaves goes to retained earnings. Opening balance equity, the
// account that held the starting position while both ran side by side, is
// cleared into retained earnings at the same time.

const OPENING_RE = '3100';
const OPENING_BALANCE_EQUITY = '3400';

function _accountBalancesAt(db, asOf) {
  return db.prepare(
    `SELECT coa.id, coa.account_number, coa.name_fr, coa.name_en, coa.type,
            COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.debit_cents - jl.credit_cents END), 0) AS dr_cents
       FROM chart_of_accounts coa
       LEFT JOIN journal_lines jl ON jl.account_id = coa.id
       LEFT JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date <= ?
      WHERE coa.type IN ('asset','liability','equity') AND COALESCE(coa.is_archived,0) = 0
      GROUP BY coa.id ORDER BY coa.account_number`
  ).all(asOf);
}

/**
 * targets: { accountNumber: amount } in the account's natural sign (an asset's
 * debit balance, a liability's or equity's credit balance), as a balance sheet
 * prints it. Accounts left out keep their balance; opening balance equity goes
 * to zero unless given.
 */
function openingBalancesPreview(asOf, targets = {}, _db) {
  const db = _db || getDb();
  const natural = (type, drCents) => (type === 'asset' ? drCents : -drCents);
  const rows = _accountBalancesAt(db, asOf).map(r => {
    const have = natural(r.type, r.dr_cents);
    const given = Object.prototype.hasOwnProperty.call(targets, r.account_number) && targets[r.account_number] !== '' && targets[r.account_number] != null;
    let want = given ? Math.round(Number(targets[r.account_number]) * 100) : have;
    if (r.account_number === OPENING_BALANCE_EQUITY && !given) want = 0;
    if (r.account_number === OPENING_RE) want = have;   // what is left goes here
    return {
      accountNumber: r.account_number, nameFr: r.name_fr, nameEn: r.name_en, type: r.type,
      haveCents: have, wantCents: want,
      // The adjustment in debit terms: positive debits the account.
      adjustDrCents: r.type === 'asset' ? want - have : -(want - have),
      control: r.account_number === '1100' || r.account_number === '2010',
    };
  });
  const plugDrCents = -rows.reduce((s, r) => s + r.adjustDrCents, 0);
  const re = rows.find(r => r.accountNumber === OPENING_RE);
  if (re) re.adjustDrCents = plugDrCents;
  // Retained earnings after the adjustment: the account plus every profit the
  // ledger holds up to that day (this year's included, the year being closed).
  const profitToDate = db.prepare(
    `SELECT COALESCE(SUM(jl.credit_cents) - SUM(jl.debit_cents), 0) AS n FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date <= ?
       JOIN chart_of_accounts coa ON coa.id = jl.account_id AND coa.type IN ('revenue','cogs','expense')`
  ).get(asOf).n;
  const reHave = (re ? re.haveCents : 0) + profitToDate;
  return {
    asOf,
    rows: rows.filter(r => r.haveCents !== 0 || r.wantCents !== 0 || r.adjustDrCents !== 0 || r.accountNumber === OPENING_RE),
    retainedEarningsBeforeCents: reHave,
    retainedEarningsAfterCents: reHave - plugDrCents,
    changes: rows.filter(r => r.adjustDrCents !== 0).length,
  };
}

function openingBalancesPost(asOf, targets = {}, _db) {
  const db = _db || getDb();
  const preview = openingBalancesPreview(asOf, targets, db);
  const coaId = (n) => db.prepare('SELECT id FROM chart_of_accounts WHERE account_number=?').get(n)?.id;
  if (!coaId(OPENING_RE)) throw new Error('ERR_MISSING_COA');
  const lines = preview.rows.filter(r => r.adjustDrCents !== 0).map(r => ({
    account_id: coaId(r.accountNumber),
    debit_cents: r.adjustDrCents > 0 ? r.adjustDrCents : 0,
    credit_cents: r.adjustDrCents < 0 ? -r.adjustDrCents : 0,
    memo: r.accountNumber === OPENING_RE ? 'Bénéfices non répartis (ajustement)' : 'Solde selon les états financiers',
  }));
  if (!lines.length) return { ok: true, nothingToDo: true, preview };
  const { entryId } = glDraftEntry({
    entry_date: asOf,
    description: `Soldes d'ouverture selon les états financiers au ${asOf}`,
    source_type: 'opening_adjustment',
    source_id: `opening:${asOf}:${Date.now()}`,
    lines,
  }, db);
  glPostEntry(entryId, db);
  db.prepare(
    `INSERT INTO audit_log (device_id, module, action, record_type, record_id, new_value) VALUES (?, 'GL', 'post_opening_balances', 'journal_entry', ?, ?)`
  ).run(_getDeviceUuid(db), String(entryId), `${asOf}: ${lines.length} lines`);
  return { ok: true, entryId, preview: openingBalancesPreview(asOf, {}, db) };
}

// ── Balance Sheet ─────────────────────────────────────────────────────────────

const BS_CURRENT_ASSET_MAX   = '1499';
const BS_LONGT_ASSET_MIN     = '1500';
const BS_CURRENT_LIAB_MAX    = '2399';
const BS_CURRENT_LIAB_MIN    = '2000';
const BS_LONGT_LIAB_MIN      = '2400';
const BS_LONGT_LIAB_MAX      = '2499';
const BS_EQUITY_MIN          = '3000';
const BS_EQUITY_MAX          = '3999';

function buildBalanceSheet(asOfDate, { locationId = null, _db } = {}) {
  const db = _db || getDb();
  const params = [asOfDate];
  const locCond = locationId != null ? '(je.location_id IS ? OR je.location_id=?)' : '1=1';
  if (locationId != null) params.push(locationId, locationId);

  const rows = db.prepare(
    `SELECT coa.id AS account_id, coa.account_number, coa.name_fr, coa.name_en, coa.type, coa.is_contra,
            SUM(jl.debit_cents) AS total_debit_cents, SUM(jl.credit_cents) AS total_credit_cents
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date <= ?
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE ${locCond}
     GROUP BY jl.account_id
     ORDER BY coa.account_number ASC`
  ).all(...params).map(r => ({
    ...r,
    balance_cents: r.total_debit_cents - r.total_credit_cents,
  }));

  const currentAssets  = [];
  const longTermAssets = [];
  const currentLiab    = [];
  const longTermLiab   = [];
  const equityAccounts = [];
  let revenueCents = 0;
  let expenseCents = 0;

  for (const r of rows) {
    const num = r.account_number;
    if (r.type === 'asset') {
      if (num >= BS_CURRENT_ASSET_MAX) {
        longTermAssets.push(r);
      } else {
        currentAssets.push(r);
      }
    } else if (r.type === 'liability') {
      if (num >= BS_LONGT_LIAB_MIN && num <= BS_LONGT_LIAB_MAX) {
        longTermLiab.push(r);
      } else {
        currentLiab.push(r);
      }
    } else if (r.type === 'equity') {
      equityAccounts.push(r);
    } else if (r.type === 'revenue') {
      revenueCents += r.balance_cents;
    } else if (r.type === 'expense' || r.type === 'cogs') {
      expenseCents += r.balance_cents;
    }
  }

  const toAmount = cents => Math.round(cents) / 100;

  const sumBalances = arr => arr.reduce((s, r) => s + r.balance_cents, 0);

  const totalCurrentAssetsCents  = sumBalances(currentAssets);
  const totalLongTermAssetsCents = sumBalances(longTermAssets);
  const totalAssetsCents         = totalCurrentAssetsCents + totalLongTermAssetsCents;

  const totalCurrentLiabCents  = -sumBalances(currentLiab);
  const totalLongTermLiabCents = -sumBalances(longTermLiab);
  const totalLiabCents         = totalCurrentLiabCents + totalLongTermLiabCents;

  const totalEquityCents = -sumBalances(equityAccounts);
  // net_income: revenue is CR (negative balance_cents), expenses are DR (positive balance_cents)
  // net income = -revenueCents - expenseCents ... wait
  // revenue balance_cents < 0 (credit balances), expense balance_cents > 0 (debit balances)
  // net_income = revenue - expenses = (-revenueCents) - expenseCents
  const netIncomeCents   = (-revenueCents) - expenseCents;
  const totalCapitauxCents = totalEquityCents + netIncomeCents;
  // Profit since the fiscal year began, apart from earlier years' profit, which
  // is retained earnings. Worked out, not posted: a closing entry would zero
  // the revenue and expense accounts on the last day and every report reading
  // them would have to learn to skip it.
  const fy = fiscalYearBounds(asOfDate, fiscalYearEndGet(db));
  const earlierCents = (() => {
    const r = db.prepare(
      `SELECT COALESCE(SUM(jl.credit_cents) - SUM(jl.debit_cents), 0) AS n
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id AND je.status IN ('posted','reversed') AND je.entry_date < ?
         JOIN chart_of_accounts coa ON coa.id = jl.account_id AND coa.type IN ('revenue','cogs','expense')`
    ).get(fy.start);
    return r ? r.n : 0;
  })();
  const currentYearCents = netIncomeCents - earlierCents;

  const trialBalanceCheck = rows.reduce((s, r) => s + r.balance_cents, 0);
  const isBalanced = trialBalanceCheck === 0;

  const blockers = getBalanceSheetBlockers(asOfDate, db);

  return {
    asOfDate,
    isBalanced,
    trialBalanceDiff: trialBalanceCheck,
    status: (isBalanced && blockers.length === 0) ? 'final' : 'draft',
    blockers,
    sections: {
      currentAssets:  { accounts: currentAssets.map(r => ({ account_number: r.account_number, name_fr: r.name_fr, name_en: r.name_en, is_contra: r.is_contra, balance: toAmount(r.balance_cents) })), total: toAmount(totalCurrentAssetsCents) },
      longTermAssets: { accounts: longTermAssets.map(r => ({ account_number: r.account_number, name_fr: r.name_fr, name_en: r.name_en, is_contra: r.is_contra, balance: toAmount(r.balance_cents) })), total: toAmount(totalLongTermAssetsCents) },
      totalAssets: toAmount(totalAssetsCents),
      currentLiab:   { accounts: currentLiab.map(r => ({ account_number: r.account_number, name_fr: r.name_fr, name_en: r.name_en, balance: toAmount(-r.balance_cents) })), total: toAmount(totalCurrentLiabCents) },
      longTermLiab:  { accounts: longTermLiab.map(r => ({ account_number: r.account_number, name_fr: r.name_fr, name_en: r.name_en, balance: toAmount(-r.balance_cents) })), total: toAmount(totalLongTermLiabCents) },
      totalLiabilities: toAmount(totalLiabCents),
      equity:        { accounts: equityAccounts.map(r => ({ account_number: r.account_number, name_fr: r.name_fr, name_en: r.name_en, balance: toAmount(-r.balance_cents) })), netIncome: toAmount(currentYearCents), retainedEarlier: toAmount(earlierCents), fiscalYearStart: fy.start, total: toAmount(totalCapitauxCents) },
      totalLiabAndEquity: toAmount(totalLiabCents + totalCapitauxCents),
    },
  };
}

function getBalanceSheetBlockers(asOfDate, _db) {
  const db = _db || getDb();
  const blockers = [];

  // 1. Draft journal entries in or before the period
  const draftCount = db.prepare(
    `SELECT COUNT(*) AS cnt FROM journal_entries WHERE status='draft' AND entry_date <= ?`
  ).get(asOfDate);
  if (draftCount.cnt > 0) {
    blockers.push({ type: 'draft_entries', count: draftCount.cnt, label_fr: `${draftCount.cnt} ecriture(s) en brouillon`, label_en: `${draftCount.cnt} draft journal entr${draftCount.cnt === 1 ? 'y' : 'ies'}` });
  }

  // 2. No opening balance entry posted
  const ob = db.prepare(`SELECT id FROM journal_entries WHERE source_type IN ('opening_balance','bank_opening') AND status='posted'`).get();
  if (!ob) {
    blockers.push({ type: 'no_opening_balance', label_fr: 'Solde d\'ouverture non comptabilise', label_en: 'Opening balance not posted' });
  }

  // 3. Bank accounts with unreconciled statements in the period
  try {
    const unreconciled = db.prepare(
      `SELECT COUNT(*) AS cnt FROM bank_statements WHERE reconciled=0 AND period_end <= ?`
    ).get(asOfDate);
    if (unreconciled.cnt > 0) {
      blockers.push({ type: 'unreconciled_statements', count: unreconciled.cnt, label_fr: `${unreconciled.cnt} releve(s) bancaire(s) non rapproche(s)`, label_en: `${unreconciled.cnt} unreconciled bank statement${unreconciled.cnt === 1 ? '' : 's'}` });
    }
  } catch (_) {}

  // 4. Unpaid supplier bills (AP subledger check - informational)
  try {
    const unpaidAp = db.prepare(`SELECT COUNT(*) AS cnt FROM supplier_bills WHERE paid=0 AND due_date IS NOT NULL AND due_date <= ?`).get(asOfDate);
    if (unpaidAp.cnt > 0) {
      blockers.push({ type: 'overdue_ap', count: unpaidAp.cnt, label_fr: `${unpaidAp.cnt} facture(s) fournisseur en souffrance`, label_en: `${unpaidAp.cnt} overdue supplier bill${unpaidAp.cnt === 1 ? '' : 's'}`, blocking: false });
    }
  } catch (_) {}

  return blockers;
}

function balanceSheetSnapshotSave(data) {
  const db = getDb();
  const { snapshot_date, fiscal_year = null, status = 'draft', sections, total_assets_cents = null, total_liabilities_cents = null, total_equity_cents = null } = data;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO balance_sheet_snapshots (snapshot_date, fiscal_year, status, data, total_assets_cents, total_liabilities_cents, total_equity_cents)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(snapshot_date, fiscal_year, status, JSON.stringify(sections || data), total_assets_cents, total_liabilities_cents, total_equity_cents);
  return db.prepare(`SELECT * FROM balance_sheet_snapshots WHERE id=?`).get(lastInsertRowid);
}

function balanceSheetSnapshotList() {
  return getDb().prepare(`SELECT id, snapshot_date, fiscal_year, status, total_assets_cents, total_liabilities_cents, total_equity_cents, created_at FROM balance_sheet_snapshots ORDER BY snapshot_date DESC`).all();
}

function balanceSheetSnapshotGet(id) {
  const row = getDb().prepare(`SELECT * FROM balance_sheet_snapshots WHERE id=?`).get(id);
  if (row && row.data) { try { row.sections = JSON.parse(row.data); } catch (_) {} }
  return row;
}

// ── Source Document Vault ─────────────────────────────────────────────────────

function vaultAttach({ entity_type, entity_id, file_name, file_path, mime_type, size_bytes, sha256, ocr_text }) {
  const db = getDb();
  const existing = db.prepare(`SELECT id FROM source_documents WHERE sha256=? AND entity_type=? AND entity_id=?`).get(sha256, entity_type, entity_id);
  if (existing) return existing;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO source_documents (entity_type, entity_id, file_name, file_path, mime_type, size_bytes, sha256, ocr_text)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(entity_type, entity_id, file_name, file_path, mime_type || null, size_bytes || null, sha256, ocr_text || null);
  return db.prepare(`SELECT * FROM source_documents WHERE id=?`).get(lastInsertRowid);
}

function vaultList(entity_type, entity_id) {
  return getDb().prepare(`SELECT * FROM source_documents WHERE entity_type=? AND entity_id=? ORDER BY created_at DESC`).all(entity_type, entity_id);
}

function vaultListAll({ entity_type, year, month, limit = 200, offset = 0 } = {}) {
  const db = getDb();
  const conds = [];
  const vals = [];
  if (entity_type) { conds.push(`entity_type=?`); vals.push(entity_type); }
  if (year)  { conds.push(`strftime('%Y', created_at)=?`); vals.push(String(year)); }
  if (month) { conds.push(`strftime('%m', created_at)=?`); vals.push(String(month).padStart(2,'0')); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM source_documents ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...vals, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) as c FROM source_documents ${where}`).get(...vals).c;
  return { rows, total };
}

function vaultSearch(query) {
  if (!query || !query.trim()) return [];
  const db = getDb();
  const ftsIds = db.prepare(`SELECT rowid FROM document_search WHERE document_search MATCH ? LIMIT 50`).all(query.trim() + '*');
  if (!ftsIds.length) return [];
  const ids = ftsIds.map(r => r.rowid);
  return db.prepare(`SELECT * FROM source_documents WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`).all(...ids);
}

function vaultDelete(id) {
  const db = getDb();
  const doc = db.prepare(`SELECT * FROM source_documents WHERE id=?`).get(id);
  if (!doc) return { ok: false, error: 'Not found' };
  db.prepare(`DELETE FROM source_documents WHERE id=?`).run(id);
  return { ok: true, file_path: doc.file_path };
}

function vaultGetOrphans() {
  return getDb().prepare(`SELECT * FROM source_documents WHERE entity_id IS NULL OR entity_id = 0 ORDER BY created_at DESC`).all();
}

function vaultReassign(id, entity_type, entity_id) {
  getDb().prepare(`UPDATE source_documents SET entity_type=?, entity_id=? WHERE id=?`).run(entity_type, entity_id, id);
  return getDb().prepare(`SELECT * FROM source_documents WHERE id=?`).get(id);
}

function vaultGetStats() {
  const db = getDb();
  const stats = db.prepare(`SELECT COUNT(*) as count, COALESCE(SUM(size_bytes),0) as total_bytes FROM source_documents`).get();
  const byType = db.prepare(`SELECT entity_type, COUNT(*) as count FROM source_documents GROUP BY entity_type`).all();
  return { ...stats, by_type: byType };
}

// ── Recurring Rules ───────────────────────────────────────────────────────────

function recurringRuleList({ active_only = false } = {}) {
  const where = active_only ? `WHERE is_active=1` : '';
  return getDb().prepare(`SELECT * FROM recurring_rules ${where} ORDER BY next_run_at ASC`).all().map(r => {
    try { r.template = JSON.parse(r.template_json); } catch (_) {}
    return r;
  });
}

function recurringRuleCreate(data) {
  const db = getDb();
  const { rule_type, name, frequency, start_date, end_date, day_of_month, day_of_week, template, auto_approve, next_run_at } = data;
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO recurring_rules (rule_type, name, frequency, start_date, end_date, day_of_month, day_of_week, template_json, auto_approve, next_run_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(rule_type, name, frequency, start_date, end_date || null, day_of_month || null, day_of_week || null,
        JSON.stringify(template || {}), auto_approve ? 1 : 0, next_run_at);
  return db.prepare(`SELECT * FROM recurring_rules WHERE id=?`).get(lastInsertRowid);
}

function recurringRuleUpdate(id, data) {
  const db = getDb();
  const fields = [];
  const vals = [];
  const allowed = ['name', 'frequency', 'start_date', 'end_date', 'day_of_month', 'day_of_week', 'auto_approve', 'next_run_at', 'is_active'];
  for (const k of allowed) {
    if (data[k] !== undefined) { fields.push(`${k}=?`); vals.push(data[k]); }
  }
  if (data.template !== undefined) { fields.push(`template_json=?`); vals.push(JSON.stringify(data.template)); }
  if (!fields.length) return db.prepare(`SELECT * FROM recurring_rules WHERE id=?`).get(id);
  db.prepare(`UPDATE recurring_rules SET ${fields.join(',')} WHERE id=?`).run(...vals, id);
  return db.prepare(`SELECT * FROM recurring_rules WHERE id=?`).get(id);
}

function recurringRuleDeactivate(id) {
  getDb().prepare(`UPDATE recurring_rules SET is_active=0 WHERE id=?`).run(id);
  return { ok: true };
}

function recurringPendingList() {
  const db = getDb();
  const rows = db.prepare(
    `SELECT rg.*, rr.name as rule_name, rr.rule_type, rr.template_json
     FROM recurring_generated rg
     JOIN recurring_rules rr ON rr.id = rg.rule_id
     WHERE rg.status='pending'
     ORDER BY rg.scheduled_for ASC`
  ).all();
  return rows.map(r => {
    try { r.template = JSON.parse(r.template_snapshot || r.template_json); } catch (_) {}
    return r;
  });
}

function recurringApprove(generatedId) {
  const db = getDb();
  db.prepare(`UPDATE recurring_generated SET status='approved', approved_at=datetime('now','localtime') WHERE id=?`).run(generatedId);
  return db.prepare(`SELECT * FROM recurring_generated WHERE id=?`).get(generatedId);
}

function recurringSkip(generatedId) {
  getDb().prepare(`UPDATE recurring_generated SET status='skipped' WHERE id=?`).run(generatedId);
  return { ok: true };
}

function recurringHistoryList(ruleId) {
  return getDb().prepare(
    `SELECT * FROM recurring_generated WHERE rule_id=? ORDER BY scheduled_for DESC LIMIT 50`
  ).all(ruleId);
}

function _computeNextRun(frequency, from, day_of_month, day_of_week) {
  // Dates are plain calendar days: work in UTC throughout so a local time zone
  // never shifts them, and clamp the day to the length of the target month.
  const base = new Date(String(from).slice(0, 10) + 'T00:00:00Z');
  const y = base.getUTCFullYear(), m = base.getUTCMonth(), day = base.getUTCDate();
  const addMonths = (n) => {
    const total = m + n;
    const ty = y + Math.floor(total / 12);
    const tm = ((total % 12) + 12) % 12;
    const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    const want = Number(day_of_month) > 0 ? Number(day_of_month) : day;
    return new Date(Date.UTC(ty, tm, Math.min(want, last)));
  };
  let d;
  switch (frequency) {
    case 'daily':     d = new Date(base.getTime() + 86400000); break;
    case 'weekly':    d = new Date(base.getTime() + 7 * 86400000); break;
    case 'biweekly':  d = new Date(base.getTime() + 14 * 86400000); break;
    case 'monthly':   d = addMonths(1); break;
    case 'quarterly': d = addMonths(3); break;
    case 'annual': {
      const last = new Date(Date.UTC(y + 1, m + 1, 0)).getUTCDate();
      d = new Date(Date.UTC(y + 1, m, Math.min(day, last)));
      break;
    }
    default:          d = addMonths(1);
  }
  return d.toISOString().slice(0, 10);
}

function recurringCheckDue(today) {
  const db = getDb();
  const todayStr = today || new Date().toISOString().slice(0, 10);
  const due = db.prepare(`SELECT * FROM recurring_rules WHERE is_active=1 AND next_run_at <= ?`).all(todayStr);
  const fired = [];
  for (const rule of due) {
    if (rule.end_date && todayStr > rule.end_date) {
      db.prepare(`UPDATE recurring_rules SET is_active=0 WHERE id=?`).run(rule.id);
      continue;
    }
    try { rule.template = JSON.parse(rule.template_json); } catch (_) {}
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO recurring_generated (rule_id, scheduled_for, status, template_snapshot)
       VALUES (?,?,?,?)`
    ).run(rule.id, rule.next_run_at, rule.auto_approve ? 'approved' : 'pending', rule.template_json);
    const nextRun = _computeNextRun(rule.frequency, rule.next_run_at, rule.day_of_month, rule.day_of_week);
    db.prepare(`UPDATE recurring_rules SET last_run_at=?, next_run_at=? WHERE id=?`).run(rule.next_run_at, nextRun, rule.id);
    fired.push({ rule_id: rule.id, generated_id: lastInsertRowid, scheduled_for: rule.next_run_at, auto_approved: !!rule.auto_approve });
  }
  return fired;
}

function recurringPendingCount() {
  return getDb().prepare(`SELECT COUNT(*) as c FROM recurring_generated WHERE status='pending'`).get().c;
}

// ── Reminder Ladder ────────────────────────────────────────────────────────────

function _seedDefaultLadderIfEmpty(db) {
  const count = db.prepare(`SELECT COUNT(*) as n FROM reminder_ladder`).get().n;
  if (count > 0) return;
  const ladderId = db.prepare(
    `INSERT INTO reminder_ladder (name, is_default, is_active) VALUES ('Défaut', 1, 1)`
  ).run().lastInsertRowid;
  const steps = [
    { days: 3,  sfr: 'Rappel amical - Facture {numero}',       sen: 'Friendly reminder - Invoice {numero}',
      bfr: 'Bonjour {client_name},\n\nNous vous rappelons que la facture {numero} d\'un montant de {amount_due} est due depuis {days_overdue} jour(s).\n\nMerci de votre règlement rapide.\n\n{company_name}',
      ben: 'Hello {client_name},\n\nThis is a friendly reminder that invoice {numero} for {amount_due} has been due for {days_overdue} day(s).\n\nThank you for your prompt payment.\n\n{company_name}' },
    { days: 7,  sfr: 'Rappel ferme - Facture {numero}',        sen: 'Payment reminder - Invoice {numero}',
      bfr: 'Bonjour {client_name},\n\nNous n\'avons pas encore reçu le paiement de la facture {numero} ({amount_due}), maintenant en retard de {days_overdue} jour(s).\n\nVeuillez procéder au paiement dès que possible.\n\n{company_name}',
      ben: 'Hello {client_name},\n\nWe have not yet received payment for invoice {numero} ({amount_due}), now {days_overdue} day(s) overdue.\n\nPlease arrange payment at your earliest convenience.\n\n{company_name}' },
    { days: 14, sfr: 'Compte en retard - Facture {numero}',    sen: 'Past due - Invoice {numero}',
      bfr: 'Bonjour {client_name},\n\nLa facture {numero} ({amount_due}) est maintenant en retard de {days_overdue} jours. Des intérêts peuvent s\'appliquer conformément à nos conditions.\n\nCommuniquez avec nous pour régulariser la situation.\n\n{company_name}',
      ben: 'Hello {client_name},\n\nInvoice {numero} ({amount_due}) is now {days_overdue} days past due. Interest charges may apply per our terms.\n\nPlease contact us to resolve this matter.\n\n{company_name}' },
    { days: 30, sfr: 'Dernier avis - Facture {numero}',        sen: 'Final notice - Invoice {numero}',
      bfr: 'Bonjour {client_name},\n\nCeci est un dernier avis concernant la facture {numero} ({amount_due}), maintenant en retard de {days_overdue} jours.\n\nSans règlement sous 7 jours, nous devrons transmettre ce dossier à notre service de recouvrement.\n\n{company_name}',
      ben: 'Hello {client_name},\n\nThis is a final notice regarding invoice {numero} ({amount_due}), now {days_overdue} days past due.\n\nIf payment is not received within 7 days, we will refer this matter to collections.\n\n{company_name}' },
    { days: 60, sfr: 'Mise en demeure - Facture {numero}',     sen: 'Collection notice - Invoice {numero}',
      bfr: 'Bonjour {client_name},\n\nMalgré nos rappels précédents, la facture {numero} ({amount_due}) demeure impayée depuis {days_overdue} jours.\n\nCe dossier sera remis à notre service juridique si aucun règlement n\'est effectué d\'ici 5 jours ouvrables.\n\n{company_name}',
      ben: 'Hello {client_name},\n\nDespite previous notices, invoice {numero} ({amount_due}) remains unpaid for {days_overdue} days.\n\nThis matter will be referred to our legal department if payment is not received within 5 business days.\n\n{company_name}' },
  ];
  const ins = db.prepare(
    `INSERT INTO reminder_steps (ladder_id, days_after_due, subject_fr, subject_en, body_fr, body_en, attach_pdf, include_payment_link)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1)`
  );
  for (const s of steps) ins.run(ladderId, s.days, s.sfr, s.sen, s.bfr, s.ben);
}

function reminderLadderList() {
  const db = getDb();
  _seedDefaultLadderIfEmpty(db);
  const ladders = db.prepare(`SELECT * FROM reminder_ladder ORDER BY is_default DESC, name`).all();
  for (const l of ladders) {
    l.steps = db.prepare(`SELECT * FROM reminder_steps WHERE ladder_id=? ORDER BY days_after_due`).all(l.id);
  }
  return ladders;
}

function reminderLadderCreate({ name, isDefault = 0, appliesToClientId = null }) {
  const db = getDb();
  if (isDefault) db.prepare(`UPDATE reminder_ladder SET is_default=0`).run();
  const id = db.prepare(
    `INSERT INTO reminder_ladder (name, is_default, applies_to_client_id, is_active) VALUES (?,?,?,1)`
  ).run(name, isDefault ? 1 : 0, appliesToClientId || null).lastInsertRowid;
  return db.prepare(`SELECT * FROM reminder_ladder WHERE id=?`).get(id);
}

function reminderLadderUpdate(id, { name, isDefault, isActive, appliesToClientId }) {
  const db = getDb();
  if (isDefault) db.prepare(`UPDATE reminder_ladder SET is_default=0`).run();
  const sets = [];
  const vals = [];
  if (name !== undefined) { sets.push('name=?'); vals.push(name); }
  if (isDefault !== undefined) { sets.push('is_default=?'); vals.push(isDefault ? 1 : 0); }
  if (isActive !== undefined) { sets.push('is_active=?'); vals.push(isActive ? 1 : 0); }
  if (appliesToClientId !== undefined) { sets.push('applies_to_client_id=?'); vals.push(appliesToClientId || null); }
  if (sets.length === 0) return;
  vals.push(id);
  db.prepare(`UPDATE reminder_ladder SET ${sets.join(',')} WHERE id=?`).run(...vals);
  return db.prepare(`SELECT * FROM reminder_ladder WHERE id=?`).get(id);
}

function reminderLadderDelete(id) {
  const db = getDb();
  db.prepare(`DELETE FROM reminder_steps WHERE ladder_id=?`).run(id);
  db.prepare(`DELETE FROM reminder_ladder WHERE id=?`).run(id);
  return { ok: true };
}

function reminderStepList(ladderId) {
  return getDb().prepare(`SELECT * FROM reminder_steps WHERE ladder_id=? ORDER BY days_after_due`).all(ladderId);
}

function reminderStepCreate({ ladderId, daysAfterDue, subjectFr, subjectEn, bodyFr, bodyEn, attachPdf = 1, includePaymentLink = 1 }) {
  const db = getDb();
  const id = db.prepare(
    `INSERT INTO reminder_steps (ladder_id, days_after_due, subject_fr, subject_en, body_fr, body_en, attach_pdf, include_payment_link)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(ladderId, daysAfterDue, subjectFr || null, subjectEn || null, bodyFr || null, bodyEn || null, attachPdf ? 1 : 0, includePaymentLink ? 1 : 0).lastInsertRowid;
  return db.prepare(`SELECT * FROM reminder_steps WHERE id=?`).get(id);
}

function reminderStepUpdate(id, { daysAfterDue, subjectFr, subjectEn, bodyFr, bodyEn, attachPdf, includePaymentLink }) {
  const db = getDb();
  const sets = [];
  const vals = [];
  if (daysAfterDue !== undefined) { sets.push('days_after_due=?'); vals.push(daysAfterDue); }
  if (subjectFr !== undefined) { sets.push('subject_fr=?'); vals.push(subjectFr); }
  if (subjectEn !== undefined) { sets.push('subject_en=?'); vals.push(subjectEn); }
  if (bodyFr !== undefined) { sets.push('body_fr=?'); vals.push(bodyFr); }
  if (bodyEn !== undefined) { sets.push('body_en=?'); vals.push(bodyEn); }
  if (attachPdf !== undefined) { sets.push('attach_pdf=?'); vals.push(attachPdf ? 1 : 0); }
  if (includePaymentLink !== undefined) { sets.push('include_payment_link=?'); vals.push(includePaymentLink ? 1 : 0); }
  if (sets.length === 0) return;
  vals.push(id);
  db.prepare(`UPDATE reminder_steps SET ${sets.join(',')} WHERE id=?`).run(...vals);
  return db.prepare(`SELECT * FROM reminder_steps WHERE id=?`).get(id);
}

function reminderStepDelete(id) {
  getDb().prepare(`DELETE FROM reminder_steps WHERE id=?`).run(id);
  return { ok: true };
}

function reminderLogList({ invoiceId, limit = 100 } = {}) {
  const db = getDb();
  if (invoiceId) {
    return db.prepare(
      `SELECT rl.*, rs.days_after_due, rs.subject_fr FROM reminder_log rl
       LEFT JOIN reminder_steps rs ON rs.id=rl.step_id
       WHERE rl.invoice_id=? ORDER BY rl.sent_at DESC LIMIT ?`
    ).all(String(invoiceId), limit);
  }
  return db.prepare(
    `SELECT rl.*, rs.days_after_due, rs.subject_fr FROM reminder_log rl
     LEFT JOIN reminder_steps rs ON rs.id=rl.step_id
     ORDER BY rl.sent_at DESC LIMIT ?`
  ).all(limit);
}

function reminderLogCreate({ invoiceId, stepId, sentTo, status }) {
  const db = getDb();
  const id = db.prepare(
    `INSERT INTO reminder_log (invoice_id, step_id, sent_to, status) VALUES (?,?,?,?)`
  ).run(String(invoiceId), stepId, sentTo || null, status || 'sent').lastInsertRowid;
  return db.prepare(`SELECT * FROM reminder_log WHERE id=?`).get(id);
}

// Returns {invoiceId, clientId, step} for invoices that need a reminder today.
// factures is the JSON array from kv_store (passed from renderer context via IPC).
function reminderCheckDue(factures, lang = 'fr') {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const defaultLadder = db.prepare(`SELECT * FROM reminder_ladder WHERE is_default=1 AND is_active=1`).get();
  if (!defaultLadder) return [];
  const steps = db.prepare(`SELECT * FROM reminder_steps WHERE ladder_id=? ORDER BY days_after_due`).all(defaultLadder.id);
  if (!steps.length) return [];

  const result = [];
  for (const fac of (factures || [])) {
    if (!fac.dateEcheance || !fac.clientId) continue;
    const statut = fac.statut || '';
    if (statut === 'Payée' || statut === 'Annulée' || statut === 'Void' || statut === WRITTEN_OFF || statut === 'Créditée') continue;
    // Check if there's an outstanding balance
    const totalPaid = (fac.paiements || []).reduce((s, p) => s + (parseFloat(p.montant) || 0), 0);
    // Simple check: if any payments exist and total >= rough total, skip
    if (fac.statut === 'Payée') continue;
    const dueDate = new Date(fac.dateEcheance + 'T12:00:00');
    const todayDate = new Date(today + 'T12:00:00');
    const daysOverdue = Math.floor((todayDate - dueDate) / 86400000);
    if (daysOverdue <= 0) continue;

    // Find the applicable step (the one that just became due, not already sent)
    for (const step of steps) {
      if (daysOverdue < step.days_after_due) continue;
      // Check not already sent for this step
      const alreadySent = db.prepare(
        `SELECT id FROM reminder_log WHERE invoice_id=? AND step_id=? AND status='sent'`
      ).get(String(fac.id), step.id);
      if (alreadySent) continue;
      result.push({ invoiceId: fac.id, clientId: fac.clientId, step, daysOverdue });
      break; // Only one step per invoice per run
    }
  }
  return result;
}

// ── Deposit Schedules ──────────────────────────────────────────────────────────

function depositScheduleList(commandeId) {
  return getDb().prepare(
    `SELECT * FROM deposit_schedules WHERE commande_id=? ORDER BY sort_order, id`
  ).all(String(commandeId));
}

function depositScheduleCreate({ commandeId, label, percentage, fixedAmount, triggerType, triggerDate, sortOrder = 0 }) {
  const db = getDb();
  const id = db.prepare(
    `INSERT INTO deposit_schedules (commande_id, label, percentage, fixed_amount, trigger_type, trigger_date, sort_order, status)
     VALUES (?,?,?,?,?,?,?,'pending')`
  ).run(String(commandeId), label, percentage || null, fixedAmount || null, triggerType, triggerDate || null, sortOrder).lastInsertRowid;
  return db.prepare(`SELECT * FROM deposit_schedules WHERE id=?`).get(id);
}

function depositScheduleUpdate(id, { label, percentage, fixedAmount, triggerType, triggerDate, status, sortOrder }) {
  const db = getDb();
  const sets = [];
  const vals = [];
  if (label !== undefined) { sets.push('label=?'); vals.push(label); }
  if (percentage !== undefined) { sets.push('percentage=?'); vals.push(percentage || null); }
  if (fixedAmount !== undefined) { sets.push('fixed_amount=?'); vals.push(fixedAmount || null); }
  if (triggerType !== undefined) { sets.push('trigger_type=?'); vals.push(triggerType); }
  if (triggerDate !== undefined) { sets.push('trigger_date=?'); vals.push(triggerDate || null); }
  if (status !== undefined) { sets.push('status=?'); vals.push(status); }
  if (sortOrder !== undefined) { sets.push('sort_order=?'); vals.push(sortOrder); }
  if (sets.length === 0) return;
  vals.push(id);
  db.prepare(`UPDATE deposit_schedules SET ${sets.join(',')} WHERE id=?`).run(...vals);
  return db.prepare(`SELECT * FROM deposit_schedules WHERE id=?`).get(id);
}

function depositScheduleDelete(id) {
  getDb().prepare(`DELETE FROM deposit_schedules WHERE id=?`).run(id);
  return { ok: true };
}

function depositScheduleMarkGenerated(id, factureId) {
  getDb().prepare(
    `UPDATE deposit_schedules SET status='generated', generated_invoice_id=? WHERE id=?`
  ).run(String(factureId), id);
  return { ok: true };
}

// ── Document Number Registry ───────────────────────────────────────────────────

function docNumRegister(documentType, documentNumber, entityId) {
  try {
    getDb().prepare(
      `INSERT OR IGNORE INTO document_number_registry (document_type, document_number, entity_id)
       VALUES (?,?,?)`
    ).run(documentType, documentNumber, String(entityId));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function docNumCheckConflicts(documentType, numbersList) {
  const db = getDb();
  const conflicts = [];
  for (const num of numbersList) {
    const row = db.prepare(
      `SELECT entity_id FROM document_number_registry WHERE document_type=? AND document_number=?`
    ).get(documentType, num);
    if (row) conflicts.push({ number: num, existingEntityId: row.entity_id });
  }
  return conflicts;
}

function docNumList(documentType) {
  return getDb().prepare(
    `SELECT document_number, entity_id, created_at FROM document_number_registry WHERE document_type=? ORDER BY id DESC LIMIT 500`
  ).all(documentType);
}

// ── Payment Plans ─────────────────────────────────────────────────────────────

function paymentPlanCreate({ parent_invoice_id, total_installments, cadence, start_date, use_pad = 0, notes }) {
  const db = getDb();
  const id = db.prepare(
    `INSERT OR REPLACE INTO payment_plans (parent_invoice_id, total_installments, cadence, start_date, use_pad, notes)
     VALUES (?,?,?,?,?,?)`
  ).run(String(parent_invoice_id), total_installments, cadence, start_date, use_pad ? 1 : 0, notes || null).lastInsertRowid;
  return db.prepare(`SELECT * FROM payment_plans WHERE id=?`).get(id);
}

function paymentPlanGet(parentInvoiceId) {
  return getDb().prepare(`SELECT * FROM payment_plans WHERE parent_invoice_id=?`).get(String(parentInvoiceId));
}

function paymentPlanUpdate(parentInvoiceId, { status, notes }) {
  const db = getDb();
  const sets = [];
  const vals = [];
  if (status !== undefined) { sets.push('status=?'); vals.push(status); }
  if (notes !== undefined) { sets.push('notes=?'); vals.push(notes || null); }
  if (sets.length === 0) return paymentPlanGet(parentInvoiceId);
  vals.push(String(parentInvoiceId));
  db.prepare(`UPDATE payment_plans SET ${sets.join(',')} WHERE parent_invoice_id=?`).run(...vals);
  return paymentPlanGet(parentInvoiceId);
}

function paymentPlanCancel(parentInvoiceId) {
  return paymentPlanUpdate(parentInvoiceId, { status: 'cancelled' });
}

function inventoryDeductUpsert({ invoice_id, invoice_numero, product_id, quantity, revenue, sale_date }) {
  const id = `${invoice_id}_${product_id}`;
  getDb().prepare(
    `INSERT OR REPLACE INTO invoice_inventory_deductions (id, invoice_id, invoice_numero, product_id, quantity, revenue, sale_date)
     VALUES (?,?,?,?,?,?,?)`
  ).run(String(id), String(invoice_id), invoice_numero || null, String(product_id), quantity, revenue || 0, sale_date);
}
function inventoryDeductDeleteByInvoice(invoiceId) {
  getDb().prepare(`DELETE FROM invoice_inventory_deductions WHERE invoice_id=?`).run(String(invoiceId));
}
function inventoryDeductListByProduct(productId) {
  return getDb().prepare(`SELECT * FROM invoice_inventory_deductions WHERE product_id=? ORDER BY sale_date DESC`).all(String(productId));
}
function inventoryDeductSummaryByDate(date) {
  return getDb().prepare(`SELECT product_id, SUM(quantity) as total_quantity, SUM(revenue) as total_revenue FROM invoice_inventory_deductions WHERE sale_date=? GROUP BY product_id`).all(date);
}

// ── Cloud Sync Queue (durable offline queue) ────────────────────────────────

function syncQueuePush(key, value) {
  const db = getDb();
  // Deduplicate by key - only keep the latest value per key
  db.prepare(`DELETE FROM sync_queue WHERE key=?`).run(key);
  db.prepare(`INSERT INTO sync_queue (key, value) VALUES (?, ?)`).run(key, typeof value === 'string' ? value : JSON.stringify(value));
}

function syncQueuePeek(limit = 50) {
  return getDb().prepare(`SELECT * FROM sync_queue ORDER BY id ASC LIMIT ?`).all(limit);
}

function syncQueueDelete(id) {
  getDb().prepare(`DELETE FROM sync_queue WHERE id=?`).run(id);
}

function syncQueueIncrementAttempts(id) {
  getDb().prepare(`UPDATE sync_queue SET attempts=attempts+1 WHERE id=?`).run(id);
}

function syncQueueLength() {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM sync_queue`).get().n;
}

// ── Backup / Restore helpers ─────────────────────────────────────────────────

// Tables written once and never changed or removed. A restore adds the backup's
// rows to them and removes nothing: the history of what happened, restores
// included, outlives any restore.
const APPEND_ONLY_TABLES = ['audit_log', 'daily_snapshots'];
// Keys that belong to this machine, not to the books: a restore leaves them as
// they are. Credentials were never in the backup in the first place.
const MACHINE_KV_KEYS = ['balanceiq-device-id'];

function _backupTableNames(db) {
  const virtualNames = new Set(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL%'`)
      .all().map(r => r.name)
  );
  return db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND (sql NOT LIKE 'CREATE VIRTUAL%')`
  ).all().map(r => r.name).filter(name => {
    // Exclude FTS shadow tables (named as <virtual_table>_<suffix>)
    for (const vt of virtualNames) {
      if (name.startsWith(vt + '_')) return false;
    }
    return true;
  });
}

// The database's own structure, so a backup made before an update can be
// rebuilt as it was and carried forward by the migrations (see _upgradeBackup).
function _schemaForBackup(db) {
  const virtualNames = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL%'`)
    .all().map(r => r.name);
  const isShadow = (name) => virtualNames.some(vt => name.startsWith(vt + '_'));
  const order = { table: 0, index: 1, trigger: 2, view: 3 };
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'`)
    .all()
    .filter(r => !isShadow(r.name) && !(r.type !== 'table' && isShadow(r.tbl_name)))
    .sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9))
    .map(r => ({ type: r.type, name: r.name, sql: r.sql }));
}

function getAllTablesForBackup(_db) {
  const db = _db || getDb();
  const schemaVersion = db.pragma('user_version', { simple: true });
  const sqlite = {};
  for (const t of _backupTableNames(db)) {
    sqlite[t] = db.prepare(`SELECT * FROM "${t}"`).all();
  }
  // A backup is a file that travels: credentials never go in it. The API
  // configuration loses its secret fields and credential-only keys are left out.
  if (sqlite.kv_store) {
    sqlite.kv_store = sqlite.kv_store
      .filter(row => !SECRET_KV_KEYS.includes(row.key))
      .map(row => (row.key === 'dicann-api-config' ? { ...row, value: stripApiConfigSecrets(row.value) } : row));
  }
  return { schemaVersion, schema: _schemaForBackup(db), sqlite };
}

// Guard triggers refuse what a restore has to do: an entry's lines arrive one at
// a time, so the balance check fired on the first line of every posted entry,
// and posted lines and the audit log refuse to be replaced. They are lifted for
// the restore only, inside its transaction, and put back exactly as they were;
// what they protect is then checked once, on the finished result.
function _liftGuardTriggers(db) {
  const guards = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql LIKE '%RAISE(%'`).all();
  for (const g of guards) db.exec(`DROP TRIGGER IF EXISTS "${g.name}"`);
  return () => { for (const g of guards) db.exec(g.sql); };
}

function _unbalancedPostedEntries(db) {
  return db.prepare(
    `SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id
      WHERE je.status = 'posted' GROUP BY je.id HAVING SUM(jl.debit_cents) <> SUM(jl.credit_cents)`
  ).all().length;
}

// Writes the backup's rows into db, replacing what each table holds. Run inside
// a transaction with foreign keys off; the caller checks the result.
function _replaceRows(db, sqlite) {
  const existing = new Set(_backupTableNames(db));
  for (const [table, rawRows] of Object.entries(sqlite || {})) {
    if (!existing.has(table)) {
      const err = new Error('backup_table_unknown');
      err.table = table;
      throw err;
    }
    let rows = Array.isArray(rawRows) ? rawRows : [];
    if (table === 'kv_store') {
      // Credentials and this machine's own keys stay; everything else is the backup's.
      const keep = [...SECRET_KV_KEYS, ...MACHINE_KV_KEYS];
      let current = {};
      try { current = JSON.parse(db.prepare(`SELECT value FROM kv_store WHERE key='dicann-api-config'`).get()?.value || '{}'); } catch (_) { current = {}; }
      rows = rows.filter(r => !keep.includes(r.key)).map(r =>
        r.key === 'dicann-api-config' ? { ...r, value: JSON.stringify(mergeApiConfigSecrets(r.value, current)) } : r);
      db.prepare(`DELETE FROM kv_store WHERE key NOT IN (${keep.map(() => '?').join(',')})`).run(...keep);
    } else if (!APPEND_ONLY_TABLES.includes(table)) {
      db.prepare(`DELETE FROM "${table}"`).run();
    }
    const verb = APPEND_ONLY_TABLES.includes(table) ? 'INSERT OR IGNORE' : 'INSERT';
    const stmts = new Map();
    // Only columns the table really has: a backup file is outside input, and a
    // column name is written into the statement.
    const known = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(c => c.name));
    for (const row of rows) {
      const cols = Object.keys(row);
      const bad = cols.find(c => !known.has(c));
      if (bad !== undefined) {
        const err = new Error('backup_column_unknown');
        err.table = table;
        throw err;
      }
      const key = cols.join('\u0001');
      if (!stmts.has(key)) {
        stmts.set(key, db.prepare(
          `${verb} INTO "${table}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`));
      }
      stmts.get(key).run(...cols.map(c => row[c]));
    }
  }
}

// A backup made by an older version: rebuild its database as it was, from the
// structure it carries, and let the migrations bring it to today's version.
// Backups written before they carried their structure cannot be rebuilt.
function _upgradeBackup(data, currentVersion) {
  if (!Array.isArray(data.schema) || !data.schema.length) {
    const err = new Error('schema_version_mismatch');
    err.backupVersion = data.schemaVersion;
    err.currentVersion = currentVersion;
    throw err;
  }
  const tmp = new Database(':memory:');
  try {
    for (const obj of data.schema) tmp.exec(obj.sql);
    tmp.pragma(`user_version = ${Number(data.schemaVersion) || 0}`);
    const restoreGuards = _liftGuardTriggers(tmp);
    tmp.transaction(() => { _replaceRows(tmp, data.sqlite); restoreGuards(); })();
    runMigrations(tmp);
    if (tmp.pragma('user_version', { simple: true }) !== currentVersion) {
      const err = new Error('schema_version_mismatch');
      err.backupVersion = data.schemaVersion;
      err.currentVersion = currentVersion;
      throw err;
    }
    // Only the rows come forward; anything the migrations seeded counts as data.
    const sqlite = {};
    for (const t of _backupTableNames(tmp)) sqlite[t] = tmp.prepare(`SELECT * FROM "${t}"`).all();
    return { ...data, schemaVersion: currentVersion, sqlite };
  } finally {
    tmp.close();
  }
}

// Whether a backup can be restored here, and how: 'same' version, 'upgrade'
// (older, and it carries its structure, so the migrations bring it forward),
// 'direct' (older and without its structure, but every migration since then is
// marked restoreSafe: its rows fit today's tables as they are), 'newer' (written
// by a later version of the app) or 'too_old'.
function backupRestoreVerdict(data, _db) {
  const db = _db || getDb();
  const currentVersion = db.pragma('user_version', { simple: true });
  const backupVersion = Number(data?.schemaVersion);
  if (!Number.isFinite(backupVersion)) return 'too_old';
  if (backupVersion === currentVersion) return 'same';
  if (backupVersion > currentVersion) return 'newer';
  if (Array.isArray(data.schema) && data.schema.length) return 'upgrade';
  const since = MIGRATIONS.filter(m => m.version > backupVersion && m.version <= currentVersion);
  return since.length && since.every(m => m.restoreSafe === true) ? 'direct' : 'too_old';
}

/**
 * Restore a backup made by getAllTablesForBackup into db. Every table in the
 * backup is replaced by the backup's rows - a restore, not a merge - except the
 * append-only history (audit log, daily snapshots), which keeps what it has and
 * gains the backup's rows. Credentials and this machine's id stay. All or
 * nothing: the result must balance (every posted entry) and hold no orphan
 * before it commits.
 *
 * A backup from an older version is carried forward by the migrations when it
 * records its structure; one from a newer version is refused.
 */
function restoreAllTablesFromBackup(data, _expectedSchemaVersion, _db) {
  const db = _db || getDb();
  const currentVersion = db.pragma('user_version', { simple: true });
  const backupVersion = Number(data?.schemaVersion);
  if (!data || typeof data.sqlite !== 'object' || !Number.isFinite(backupVersion)) throw new Error('backup_invalid');
  if (backupVersion > currentVersion) {
    const err = new Error('schema_version_newer');
    err.backupVersion = backupVersion;
    err.currentVersion = currentVersion;
    throw err;
  }
  const verdict = backupRestoreVerdict(data, db);
  const payload = verdict === 'upgrade' ? _upgradeBackup(data, currentVersion) : data;
  if (verdict === 'too_old') {
    const err = new Error('schema_version_mismatch');
    err.backupVersion = backupVersion;
    err.currentVersion = currentVersion;
    throw err;
  }

  // A backup lists tables in no particular order, so children can arrive before
  // their parents. Enforcement is suspended around the restore - the pragma is a
  // no-op inside a transaction, so it is set outside - and the result is checked
  // before it commits.
  const wasOn = db.pragma('foreign_keys', { simple: true }) === 1;
  if (wasOn) db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      const restoreGuards = _liftGuardTriggers(db);
      _replaceRows(db, payload.sqlite);
      // The documents table is rebuilt from the restored lists when the backup did not carry it,
      // so rows from before the restore cannot outlive it.
      if (!Object.prototype.hasOwnProperty.call(payload.sqlite || {}, 'documents') && _backupTableNames(db).includes('documents')) {
        importDocumentsFromKv(db, { force: true });
      }
      restoreGuards();
      const unbalanced = _unbalancedPostedEntries(db);
      if (unbalanced) {
        const err = new Error('unbalanced_entries');
        err.entries = unbalanced;
        throw err;
      }
      const violations = db.pragma('foreign_key_check');
      if (violations.length) {
        const err = new Error('foreign_key_violations');
        err.violations = violations.length;
        throw err;
      }
    })();
  } finally {
    if (wasOn) db.pragma('foreign_keys = ON');
  }
  return { ok: true, upgradedFrom: backupVersion < currentVersion ? backupVersion : null };
}

// "Test restore": a backup is rebuilt in a scratch database that has today's
// structure, through the same restore as the real one (so it must balance and
// hold no orphan), and what it holds is counted. The live books are only read.
function backupRestoreCheck(data, _db) {
  const db = _db || getDb();
  const scratch = new Database(':memory:');
  try {
    for (const obj of _schemaForBackup(db)) scratch.exec(obj.sql);
    scratch.pragma(`user_version = ${db.pragma('user_version', { simple: true })}`);
    const res = restoreAllTablesFromBackup(data, undefined, scratch);
    const names = _backupTableNames(scratch);
    let rows = 0;
    for (const t of names) rows += scratch.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n;
    const has = (t) => names.includes(t);
    const ledger = has('journal_entries') && has('journal_lines')
      ? scratch.prepare(
        `SELECT COUNT(DISTINCT je.id) AS entries, COALESCE(SUM(jl.debit_cents), 0) AS debit, COALESCE(SUM(jl.credit_cents), 0) AS credit
           FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id WHERE je.status IN ('posted', 'reversed')`).get()
      : { entries: 0, debit: 0, credit: 0 };
    return {
      ok: true, tables: names.length, rows,
      entries: ledger.entries, debitCents: ledger.debit, creditCents: ledger.credit, balanced: ledger.debit === ledger.credit,
      documents: has('source_documents') ? scratch.prepare(`SELECT COUNT(*) AS n FROM source_documents`).get().n : 0,
      upgradedFrom: res.upgradedFrom, createdAt: data?.createdAt || null, company: data?.company?.name || null,
    };
  } finally {
    scratch.close();
  }
}

// The history of the cloud backups sent from this computer. Never a key, a
// recovery code or a link: only when, how large and how it ended.
const CLOUD_BACKUP_LOG_KEEP = 200;
function cloudBackupLogAdd(entry, _db) {
  const db = _db || getDb();
  const e = entry || {};
  const text = (v, max) => (v == null ? null : String(v).slice(0, max));
  const whole = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO cloud_backup_log (started_at, finished_at, status, reason, error, backup_id, size_bytes, sha256, content_sha256, files_sent, files_failed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    text(e.startedAt, 40) || new Date().toISOString(), text(e.finishedAt, 40),
    ['ok', 'partial', 'failed'].includes(e.status) ? e.status : 'failed',
    text(e.reason, 20), text(e.error, 60), text(e.backupId, 64), whole(e.sizeBytes), text(e.sha256, 64), text(e.contentSha256, 64),
    whole(e.filesSent) || 0, whole(e.filesFailed) || 0);
  db.prepare(`DELETE FROM cloud_backup_log WHERE id <= ?`).run(Number(lastInsertRowid) - CLOUD_BACKUP_LOG_KEEP);
  return { ok: true, id: Number(lastInsertRowid) };
}

function cloudBackupLogList(limit, _db) {
  const db = _db || getDb();
  const n = Math.min(Math.max(Number(limit) || 20, 1), CLOUD_BACKUP_LOG_KEEP);
  return db.prepare(
    `SELECT id, started_at, finished_at, status, reason, error, size_bytes, files_sent, files_failed
       FROM cloud_backup_log ORDER BY id DESC LIMIT ?`).all(n);
}

// The last backup this computer sent that reached the cloud.
function cloudBackupLastGood(_db) {
  const db = _db || getDb();
  const r = db.prepare(
    `SELECT finished_at, content_sha256 FROM cloud_backup_log WHERE status IN ('ok', 'partial') ORDER BY id DESC LIMIT 1`).get();
  return r ? { finishedAt: r.finished_at, contentSha256: r.content_sha256 } : null;
}

// The documents of the vault: what a cloud backup sends once each.
function vaultDocumentsForBackup(_db) {
  const db = _db || getDb();
  return db.prepare(
    `SELECT sha256, MAX(size_bytes) AS size, MIN(file_path) AS relPath FROM source_documents
      WHERE sha256 IS NOT NULL AND file_path IS NOT NULL GROUP BY sha256`).all();
}

// A copy of the whole database file, consistent even while the app is open
// (VACUUM INTO writes a fresh, compacted file from one read transaction).
function backupDatabaseFile(destPath, _db) {
  const db = _db || getDb();
  if (fs.existsSync(destPath)) throw new Error('backup_file_exists');
  db.prepare('VACUUM INTO ?').run(destPath);
  return destPath;
}

// ── Close Assurance ──────────────────────────────────────────────────────────

const CLOSE_POLICY_DEFAULTS = {
  name: 'default',
  blind_close_mode: 'off',
  variance_per_register_cents: 100,
  variance_store_cents: 200,
  variance_register_rule: 'require_reason',
  missing_required_checklist_rule: 'inform',
  missing_pos_evidence_rule: 'inform',
  missing_delivery_reconciliation_rule: 'inform',
  manager_signoff_required: 0,
  approver_identity_method: 'typed_name',
  denomination_mode: 'total_only',
  shift_mode_enabled: 0,
  shift_signoff_required: 0,
  tender_mode_enabled: 0,
};

function closePolicyGet(locationId, _db) {
  const db = _db || getDb();
  const row = locationId != null
    ? db.prepare('SELECT * FROM close_policies WHERE location_id = ? LIMIT 1').get(locationId)
    : db.prepare('SELECT * FROM close_policies WHERE location_id IS NULL LIMIT 1').get();
  return { ...CLOSE_POLICY_DEFAULTS, location_id: locationId ?? null, ...(row || {}) };
}

function closePolicySave(policy, _db) {
  const db = _db || getDb();
  const existing = policy.id
    ? db.prepare('SELECT id FROM close_policies WHERE id = ?').get(policy.id)
    : (policy.location_id != null
        ? db.prepare('SELECT id FROM close_policies WHERE location_id = ?').get(policy.location_id)
        : db.prepare('SELECT id FROM close_policies WHERE location_id IS NULL').get());

  const now = new Date().toISOString();
  let savedId;
  if (existing) {
    db.prepare(`UPDATE close_policies SET
      name=@name, blind_close_mode=@blind_close_mode,
      variance_per_register_cents=@variance_per_register_cents,
      variance_store_cents=@variance_store_cents,
      variance_register_rule=@variance_register_rule,
      missing_required_checklist_rule=@missing_required_checklist_rule,
      missing_pos_evidence_rule=@missing_pos_evidence_rule,
      missing_delivery_reconciliation_rule=@missing_delivery_reconciliation_rule,
      manager_signoff_required=@manager_signoff_required,
      approver_identity_method=@approver_identity_method,
      denomination_mode=@denomination_mode,
      shift_mode_enabled=@shift_mode_enabled,
      shift_signoff_required=@shift_signoff_required,
      tender_mode_enabled=@tender_mode_enabled,
      updated_at=@updated_at
      WHERE id=@id`).run({ ...CLOSE_POLICY_DEFAULTS, ...policy, id: existing.id, updated_at: now });
    savedId = existing.id;
  } else {
    const { lastInsertRowid } = db.prepare(`INSERT INTO close_policies
      (location_id, name, blind_close_mode, variance_per_register_cents, variance_store_cents,
       variance_register_rule,
       missing_required_checklist_rule, missing_pos_evidence_rule, missing_delivery_reconciliation_rule,
       manager_signoff_required, approver_identity_method, denomination_mode,
       shift_mode_enabled, shift_signoff_required, tender_mode_enabled, created_at, updated_at)
      VALUES
      (@location_id, @name, @blind_close_mode, @variance_per_register_cents, @variance_store_cents,
       @variance_register_rule,
       @missing_required_checklist_rule, @missing_pos_evidence_rule, @missing_delivery_reconciliation_rule,
       @manager_signoff_required, @approver_identity_method, @denomination_mode,
       @shift_mode_enabled, @shift_signoff_required, @tender_mode_enabled, @created_at, @updated_at)`).run({
      ...CLOSE_POLICY_DEFAULTS, ...policy,
      location_id: policy.location_id ?? null,
      created_at: now, updated_at: now,
    });
    savedId = lastInsertRowid;
  }

  db.prepare(`INSERT INTO audit_log
    (device_id, user_name, module, action, record_type, record_id, metadata)
    VALUES ('local', 'local', 'close_assurance', 'close_policy_saved', 'close_policies', ?, ?)`
  ).run(String(savedId), JSON.stringify({ location_id: policy.location_id ?? null }));

  return db.prepare('SELECT * FROM close_policies WHERE id = ?').get(savedId);
}

function closeSessionGet(id, _db) {
  const db = _db || getDb();
  const session = db.prepare('SELECT * FROM close_sessions WHERE id = ?').get(id);
  if (!session) return null;
  const closures = db.prepare('SELECT * FROM register_closures WHERE close_session_id = ?').all(id);
  return { ...session, register_closures: closures };
}

function closeSessionList({ dateFrom, dateTo, status, limit = 50 } = {}, _db) {
  const db = _db || getDb();
  let sql = 'SELECT * FROM close_sessions WHERE 1=1';
  const params = [];
  if (dateFrom) { sql += ' AND date_key >= ?'; params.push(dateFrom); }
  if (dateTo)   { sql += ' AND date_key <= ?'; params.push(dateTo); }
  if (status)   { sql += ' AND status = ?';    params.push(status); }
  sql += ` ORDER BY date_key DESC, id DESC LIMIT ${parseInt(limit, 10)}`;
  return db.prepare(sql).all(...params);
}

function closeSessionCreateOrLoad({ date_key, shift_key = null, policy_id = null, prepared_by = null } = {}, _db) {
  const db = _db || getDb();
  // Load an existing draft OR a reopened session (reopened → submitted is the re-close path)
  const existing = shift_key
    ? db.prepare("SELECT * FROM close_sessions WHERE date_key = ? AND shift_key = ? AND status IN ('draft','reopened') ORDER BY id DESC LIMIT 1").get(date_key, shift_key)
    : db.prepare("SELECT * FROM close_sessions WHERE date_key = ? AND shift_key IS NULL AND status IN ('draft','reopened') ORDER BY id DESC LIMIT 1").get(date_key);
  if (existing) return existing;

  const now = new Date().toISOString();
  const { lastInsertRowid } = db.prepare(`INSERT INTO close_sessions
    (date_key, shift_key, status, policy_id, prepared_by, created_at, updated_at)
    VALUES (?, ?, 'draft', ?, ?, ?, ?)`
  ).run(date_key, shift_key, policy_id ?? null, prepared_by ?? null, now, now);
  return db.prepare('SELECT * FROM close_sessions WHERE id = ?').get(lastInsertRowid);
}

function closeOverrideRecord({ session_id, warning_code, reason, actor_name, actor_role, approval_method } = {}, _db) {
  const { enforceRole } = require('../services/identityCore.js');
  if (!enforceRole(actor_role, 'manager')) throw new Error('insufficient_role');
  const db = _db || getDb();
  const now = new Date().toISOString();
  const fullReason = warning_code ? `[${warning_code}] ${reason || ''}` : (reason || '');
  const { lastInsertRowid } = db.prepare(`INSERT INTO close_approvals
    (close_session_id, stage, actor_name, actor_role, approval_method, reason, created_at)
    VALUES (?, 'override', ?, ?, ?, ?, ?)`
  ).run(session_id, actor_name, actor_role ?? null, approval_method ?? null, fullReason, now);
  return db.prepare('SELECT * FROM close_approvals WHERE id = ?').get(lastInsertRowid);
}

function closeSessionTransition({ id, to, actor_name, actor_role, approval_method, reason } = {}, _db) {
  const db = _db || getDb();
  const session = db.prepare('SELECT * FROM close_sessions WHERE id = ?').get(id);
  if (!session) throw new Error('session_not_found');
  const { validateTransition } = require('../services/closeStateMachine.js');
  const err = validateTransition(session.status, to);
  if (err) throw new Error(err);
  if (to === 'reopened') {
    if (!reason?.trim()) throw new Error('reopen_reason_required');
    const { enforceRole } = require('../services/identityCore.js');
    if (!enforceRole(actor_role, 'manager')) throw new Error('reopen_insufficient_role');
  }
  const now = new Date().toISOString();
  const updates = { status: to, updated_at: now };
  if (to === 'submitted') updates.submitted_at = now;
  if (to === 'approved')  { updates.approved_by = actor_name; updates.approved_at = now; }
  if (to === 'reopened')  { updates.reopened_by = actor_name; updates.reopened_at = now; updates.reopen_reason = reason; }
  const setClauses = Object.keys(updates).map(k => `${k} = @${k}`).join(', ');
  // Reopening a day takes its entry back out of the ledger in the same step. If
  // the ledger refuses (the month is closed), the day stays closed: a reopened
  // day whose sales were still in the books could be changed unseen.
  return db.transaction(() => {
    db.prepare(`UPDATE close_sessions SET ${setClauses} WHERE id = @id`).run({ ...updates, id });
    if (actor_name) {
      db.prepare(`INSERT INTO close_approvals
        (close_session_id, stage, actor_name, actor_role, approval_method, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(id, to, actor_name, actor_role ?? null, approval_method ?? null, reason ?? null, now);
    }
    if (to === 'reopened' && session.date_key) {
      const res = dailyCloseUnpost(session.date_key, reason, db);
      if (res.ok === false) throw new Error(res.error);
    }
    return db.prepare('SELECT * FROM close_sessions WHERE id = ?').get(id);
  })();
}

function closeApprovalCreate({ close_session_id, stage, actor_name, actor_role, approval_method, reason } = {}, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  const { lastInsertRowid } = db.prepare(`INSERT INTO close_approvals
    (close_session_id, stage, actor_name, actor_role, approval_method, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(close_session_id, stage, actor_name, actor_role ?? null, approval_method ?? null, reason ?? null, now);
  return db.prepare('SELECT * FROM close_approvals WHERE id = ?').get(lastInsertRowid);
}

function closeApprovalList(sessionId, _db) {
  const db = _db || getDb();
  return db.prepare('SELECT * FROM close_approvals WHERE close_session_id = ? ORDER BY id ASC').all(sessionId);
}

function closeExceptionList(sessionId, _db) {
  const db = _db || getDb();
  return db.prepare('SELECT * FROM close_exceptions WHERE close_session_id = ? ORDER BY id ASC').all(sessionId);
}

function closeSessionsByDate(date_key, _db) {
  const db = _db || getDb();
  return db.prepare('SELECT * FROM close_sessions WHERE date_key = ? ORDER BY created_at ASC').all(date_key);
}

function closeStoreCarryForward({ id, carry_forward_float_cents, is_final_shift = 0 } = {}, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  db.prepare(
    'UPDATE close_sessions SET carry_forward_float_cents=?, is_final_shift=?, updated_at=? WHERE id=?'
  ).run(carry_forward_float_cents, is_final_shift ? 1 : 0, now, id);
  return db.prepare('SELECT * FROM close_sessions WHERE id = ?').get(id);
}

function closeGetPrecedingCarryForward(date_key, preceding_shift_key, _db) {
  if (!preceding_shift_key) return null;
  const db = _db || getDb();
  const row = db.prepare(
    'SELECT carry_forward_float_cents FROM close_sessions WHERE date_key=? AND shift_key=? ORDER BY created_at DESC LIMIT 1'
  ).get(date_key, preceding_shift_key);
  return row?.carry_forward_float_cents ?? null;
}

function closeDaySummary(date_key, _db) {
  const db = _db || getDb();
  const sessions = db.prepare('SELECT * FROM close_sessions WHERE date_key=? ORDER BY created_at ASC').all(date_key);
  let totalVarianceCents = 0;
  for (const s of sessions) {
    const row = db.prepare('SELECT SUM(variance_cents) as total FROM register_closures WHERE close_session_id=?').get(s.id);
    totalVarianceCents += row?.total ?? 0;
  }
  return { sessions, totalVarianceCents };
}

/**
 * Evaluates a close session against the active policy and returns structured results.
 * Input: { session, closures, policy, checklistItems }
 *   session      - close_sessions row (or null for a live in-progress close)
 *   closures     - array of { variance_cents } (register_closures rows or derived objects)
 *   policy       - close_policies row (uses CLOSE_POLICY_DEFAULTS if null)
 *   checklistItems - array of { required: bool, completed: bool }
 *   posDataPresent - bool: whether POS scan was imported for the day
 * Returns: { blockers: [...], warnings: [...], info: [...] }
 *   Each item: { code, message_fr, message_en, severity, payload }
 */
function evaluateCloseAssurance({
  closures = [],
  policy = null,
  checklistItems = [],
  posDataPresent = true,
} = {}) {
  const p = { ...CLOSE_POLICY_DEFAULTS, ...(policy || {}) };
  const blockers = [];
  const warnings = [];
  const info = [];

  const push = (list, code, message_fr, message_en, payload = null) => {
    list.push({ code, message_fr, message_en, severity: list === blockers ? 'blocker' : list === warnings ? 'warning' : 'info', payload });
  };

  // -- Variance per register --
  let storeVarianceCents = 0;
  for (const closure of closures) {
    const absVariance = Math.abs(closure.variance_cents ?? 0);
    storeVarianceCents += (closure.variance_cents ?? 0);
    if (absVariance > p.variance_per_register_cents) {
      const dollarAmt = (absVariance / 100).toFixed(2);
      if (p.missing_required_checklist_rule === 'block') {
        // The variance threshold itself doesn't use checklist rule; use dedicated logic below
      }
      // Determine severity based on rule (we use variance threshold, not checklist rule here)
      // The variance rule is always "inform" level by default at the register level
      // unless the store-wide threshold is crossed - per spec the per-register level
      // produces info/warning/blocker based on whether it exceeds the threshold.
      // For per-register: produce a warning (not a blocker) if variance_per_register_cents exceeded
      push(warnings, 'VAR_REGISTER_EXCEEDED',
        `Caisse: écart de $${dollarAmt} dépasse le seuil de $${(p.variance_per_register_cents/100).toFixed(2)}`,
        `Register: variance $${dollarAmt} exceeds threshold $${(p.variance_per_register_cents/100).toFixed(2)}`,
        { variance_cents: closure.variance_cents, threshold_cents: p.variance_per_register_cents }
      );
    }
  }

  // -- Store-wide variance --
  const absStore = Math.abs(storeVarianceCents);
  if (closures.length > 0 && absStore > p.variance_store_cents) {
    const dollarAmt = (absStore / 100).toFixed(2);
    push(blockers, 'VAR_STORE_EXCEEDED',
      `Écart total magasin de $${dollarAmt} dépasse le seuil de $${(p.variance_store_cents/100).toFixed(2)}`,
      `Store-wide variance $${dollarAmt} exceeds threshold $${(p.variance_store_cents/100).toFixed(2)}`,
      { store_variance_cents: storeVarianceCents, threshold_cents: p.variance_store_cents }
    );
  }

  // -- Missing required checklist items --
  const missingRequired = checklistItems.filter(i => i.required && !i.completed);
  if (missingRequired.length > 0) {
    const rule = p.missing_required_checklist_rule;
    const fr = `${missingRequired.length} article${missingRequired.length > 1 ? 's' : ''} obligatoire${missingRequired.length > 1 ? 's' : ''} de la checklist non complété${missingRequired.length > 1 ? 's' : ''}`;
    const en = `${missingRequired.length} required checklist item${missingRequired.length > 1 ? 's' : ''} not completed`;
    if (rule === 'block')          push(blockers, 'CHECKLIST_MISSING', fr, en, { count: missingRequired.length });
    else if (rule === 'require_reason') push(warnings, 'CHECKLIST_MISSING', fr, en, { count: missingRequired.length });
    else                           push(info, 'CHECKLIST_MISSING', fr, en, { count: missingRequired.length });
  }

  // -- Missing POS evidence --
  if (!posDataPresent) {
    const rule = p.missing_pos_evidence_rule;
    const fr = 'Aucune donnée POS importée pour cette journée';
    const en = 'No POS data imported for this day';
    if (rule === 'block')          push(blockers, 'POS_MISSING', fr, en, null);
    else if (rule === 'require_reason') push(warnings, 'POS_MISSING', fr, en, null);
    else                           push(info, 'POS_MISSING', fr, en, null);
  }

  return { blockers, warnings, info };
}

function closeVarianceReveal(closureId, actor, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO audit_log
    (device_id, user_name, module, action, record_type, record_id, metadata)
    VALUES ('local', ?, 'close_assurance', 'close_variance_revealed', 'register_closures', ?, ?)`
  ).run(actor ?? 'local', String(closureId ?? 0), JSON.stringify({ revealed_at: now }));
  return true;
}

function closeExceptionAcknowledge(id, actor, reason, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE close_exceptions SET acknowledged_by = ?, acknowledged_at = ?, resolution_reason = ? WHERE id = ?`
  ).run(actor, now, reason ?? null, id);

  const ex = db.prepare('SELECT close_session_id FROM close_exceptions WHERE id = ?').get(id);
  if (ex) {
    db.prepare(`INSERT INTO audit_log
      (device_id, user_name, module, action, record_type, record_id, metadata)
      VALUES ('local', ?, 'close_assurance', 'close_exception_acknowledged', 'close_exceptions', ?, ?)`
    ).run(actor, String(id), JSON.stringify({ session_id: ex.close_session_id, reason }));
  }
  return true;
}

const VARIANCE_REASON_CODES = [
  'counting_error', 'wrong_float', 'safe_drop_not_entered', 'deposit_not_entered',
  'pos_mismatch', 'delivery_mismatch', 'refund_void_issue', 'cash_paid_out', 'unknown',
];

function registerClosureSave({ date_key, shift_key = null, register_key = 'default', variance_cents = 0, variance_reason_code = null, variance_reason_text = null } = {}, _db) {
  const db = _db || getDb();
  const dk = date_key || new Date().toISOString().slice(0, 10);
  const session = closeSessionCreateOrLoad({ date_key: dk, shift_key }, db);
  const existing = db.prepare(`SELECT id FROM register_closures WHERE close_session_id=? AND register_key=?`).get(session.id, register_key);
  if (existing) {
    db.prepare(`UPDATE register_closures SET variance_cents=?, variance_reason_code=?, variance_reason_text=? WHERE id=?`)
      .run(variance_cents, variance_reason_code, variance_reason_text, existing.id);
    return { id: existing.id, session_id: session.id };
  }
  const r = db.prepare(`INSERT INTO register_closures (close_session_id, register_key, variance_cents, variance_reason_code, variance_reason_text) VALUES (?,?,?,?,?)`)
    .run(session.id, register_key, variance_cents, variance_reason_code, variance_reason_text);
  return { id: Number(r.lastInsertRowid), session_id: session.id };
}

// denominations: array of { denomination_code, unit_value_cents, quantity, total_value_cents }
function denominationSave(closureId, denominations, _db) {
  const db = _db || getDb();
  db.prepare(`DELETE FROM register_count_denominations WHERE register_closure_id = ?`).run(closureId);
  const ins = db.prepare(`
    INSERT INTO register_count_denominations (register_closure_id, denomination_code, unit_value_cents, quantity, total_value_cents)
    VALUES (?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const d of denominations) {
      ins.run(closureId, d.denomination_code, d.unit_value_cents, d.quantity ?? 0, d.total_value_cents ?? 0);
    }
  })();
  return true;
}

function safeDropSave({ date_key, shift_key = null, register_closure_id = null, amount_cents, bag_reference = null, dropped_by, witnessed_by = null, notes = null } = {}, _db) {
  if (!amount_cents || amount_cents <= 0) throw new Error('amount_cents must be a positive integer');
  if (!dropped_by?.trim()) throw new Error('dropped_by is required');
  const db = _db || getDb();
  const now = new Date().toISOString();
  const r = db.prepare(`
    INSERT INTO safe_drop_events (date_key, shift_key, register_closure_id, amount_cents, bag_reference, dropped_by, witnessed_by, event_timestamp, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(date_key, shift_key, register_closure_id, amount_cents, bag_reference, dropped_by.trim(), witnessed_by?.trim() || null, now, notes?.trim() || null);
  return { id: Number(r.lastInsertRowid), event_timestamp: now };
}

function safeDropList(date_key, _db) {
  const db = _db || getDb();
  return db.prepare(`SELECT * FROM safe_drop_events WHERE date_key = ? ORDER BY event_timestamp ASC`).all(date_key);
}

function safeDropDelete(id, _db) {
  if (!id) throw new Error('id is required');
  const db = _db || getDb();
  db.prepare(`DELETE FROM safe_drop_events WHERE id = ?`).run(id);
}

function depositVerificationCreate({ date_key, expected_amount_cents, close_session_id = null } = {}, _db) {
  if (!date_key) throw new Error('date_key is required');
  if (!expected_amount_cents || expected_amount_cents <= 0) throw new Error('expected_amount_cents must be positive');
  const db = _db || getDb();
  const now = new Date().toISOString();
  const r = db.prepare(`
    INSERT INTO deposit_verifications (close_session_id, date_key, expected_amount_cents, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(close_session_id, date_key, expected_amount_cents, now, now);
  return { id: Number(r.lastInsertRowid) };
}

function depositVerificationListPending(before_date, _db) {
  if (!before_date) throw new Error('before_date is required');
  const db = _db || getDb();
  return db.prepare(`
    SELECT * FROM deposit_verifications WHERE matched = 0 AND date_key < ? ORDER BY date_key DESC
  `).all(before_date);
}

function depositVerificationMarkVerified({ id, verified_amount_cents, verified_by, notes } = {}, _db) {
  if (!id) throw new Error('id is required');
  if (!verified_amount_cents || verified_amount_cents <= 0) throw new Error('verified_amount_cents must be positive');
  const db = _db || getDb();
  const now = new Date().toISOString();
  const row = db.prepare(`SELECT expected_amount_cents FROM deposit_verifications WHERE id = ?`).get(id);
  if (!row) throw new Error('deposit_verification not found');
  const matched = Math.abs(verified_amount_cents - row.expected_amount_cents) <= 1 ? 1 : 0;
  db.prepare(`
    UPDATE deposit_verifications
    SET verified_amount_cents=?, verified_date=?, verified_by=?, notes=?, matched=?, updated_at=?
    WHERE id=?
  `).run(verified_amount_cents, now.slice(0, 10), verified_by?.trim() || null, notes?.trim() || null, matched, now, id);
  return { id, matched, verified_date: now.slice(0, 10) };
}

// ── Local users (4A) ─────────────────────────────────────────────────────────

function localUserList(_db) {
  const db = _db || getDb();
  return db.prepare(`SELECT id, name, role, active, created_at FROM local_users WHERE active=1 ORDER BY name`).all();
}

function localUserListWithHashes(_db) {
  const db = _db || getDb();
  return db.prepare(`SELECT id, name, role, pin_hash, pin_salt, active FROM local_users WHERE active=1`).all();
}

function localUserCreate({ name, role = 'cashier', pin_hash = null, pin_salt = null }, _db) {
  const db = _db || getDb();
  if (!name?.trim()) throw new Error('name_required');
  if (!['cashier', 'manager', 'owner'].includes(role)) throw new Error('invalid_role');
  const now = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO local_users (name, role, pin_hash, pin_salt, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, ?, ?)
  `).run(name.trim(), role, pin_hash, pin_salt, now, now);
  return { id: result.lastInsertRowid };
}

function localUserDeactivate(id, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE local_users SET active=0, updated_at=? WHERE id=?`).run(now, id);
}

function localUserSetPin({ id, pin_hash, pin_salt }, _db) {
  const db = _db || getDb();
  const now = new Date().toISOString();
  db.prepare(`UPDATE local_users SET pin_hash=?, pin_salt=?, updated_at=? WHERE id=?`).run(pin_hash, pin_salt, now, id);
}

// ── Sprint 6A: Compliance aggregation queries ───────────────────────────────

function complianceGetKPIs({ dateFrom, dateTo } = {}, _db) {
  const db = _db || getDb();
  const from = dateFrom || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const to   = dateTo   || new Date().toISOString().slice(0, 10);

  // 1. Average time to close (minutes): submitted_at - created_at
  const sessions = db.prepare(
    `SELECT submitted_at, created_at FROM close_sessions
     WHERE date_key >= ? AND date_key <= ? AND submitted_at IS NOT NULL`
  ).all(from, to);
  let avgTimeToCloseMinutes = null;
  if (sessions.length > 0) {
    const totalMs = sessions.reduce((s, r) => s + Math.max(0, new Date(r.submitted_at) - new Date(r.created_at)), 0);
    avgTimeToCloseMinutes = Math.round(totalMs / sessions.length / 60000);
  }

  // 2. Variance by cashier
  const varianceByCashier = db.prepare(
    `SELECT rc.cashier_name,
            COUNT(*) as total,
            SUM(CASE WHEN ABS(rc.variance_cents) > 0 THEN 1 ELSE 0 END) as with_variance
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
       AND rc.cashier_name IS NOT NULL AND rc.cashier_name != ''
     GROUP BY rc.cashier_name ORDER BY with_variance DESC, total DESC`
  ).all(from, to);

  // 3. Variance by register
  const varianceByRegister = db.prepare(
    `SELECT rc.register_key,
            COUNT(*) as total,
            SUM(CASE WHEN ABS(rc.variance_cents) > 0 THEN 1 ELSE 0 END) as with_variance
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
     GROUP BY rc.register_key ORDER BY with_variance DESC`
  ).all(from, to);

  // 4. Override count (distinct sessions with any override approval)
  const overrideCount = db.prepare(
    `SELECT COUNT(DISTINCT ca.close_session_id) as cnt
     FROM close_approvals ca
     JOIN close_sessions cs ON ca.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ? AND ca.stage = 'override'`
  ).get(from, to)?.cnt ?? 0;

  // 5. Reopen count
  const reopenCount = db.prepare(
    `SELECT COUNT(DISTINCT ca.close_session_id) as cnt
     FROM close_approvals ca
     JOIN close_sessions cs ON ca.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ? AND ca.stage = 'reopened'`
  ).get(from, to)?.cnt ?? 0;

  // 6. Checklist compliance % (required + active templates only)
  const ckRow = db.prepare(
    `SELECT COUNT(*) as total,
            SUM(CASE WHEN ce.completed = 1 THEN 1 ELSE 0 END) as completed
     FROM checklist_entries ce
     JOIN checklist_templates ct ON ce.template_id = ct.id
     WHERE ce.date >= ? AND ce.date <= ? AND ct.required = 1 AND ct.active = 1`
  ).get(from, to);
  const checklistCompliancePct = ckRow?.total > 0 ? Math.round((ckRow.completed / ckRow.total) * 100) : null;

  // 7. Evidence completeness % (finalized sessions with >= 1 register closure)
  const evRow = db.prepare(
    `SELECT COUNT(*) as total_finalized,
            SUM(CASE WHEN rc_count.cnt > 0 THEN 1 ELSE 0 END) as with_evidence
     FROM close_sessions cs
     LEFT JOIN (SELECT close_session_id, COUNT(*) as cnt FROM register_closures GROUP BY close_session_id) rc_count
               ON rc_count.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ? AND cs.status = 'finalized'`
  ).get(from, to);
  const evidenceCompletenessPct = evRow?.total_finalized > 0 ? Math.round((evRow.with_evidence / evRow.total_finalized) * 100) : null;

  // 8. Deposit verification lag (days avg for matched verifications)
  const lagRow = db.prepare(
    `SELECT AVG(JULIANDAY(verified_date) - JULIANDAY(date_key)) as avg_lag
     FROM deposit_verifications
     WHERE date_key >= ? AND date_key <= ? AND matched = 1 AND verified_date IS NOT NULL`
  ).get(from, to);
  const depositVerifLagDays = lagRow?.avg_lag != null ? Math.round(lagRow.avg_lag * 10) / 10 : null;

  // 9. Raw counts for scorecard rate computation
  const closureCountRow = db.prepare(
    `SELECT COUNT(*) as total,
            SUM(CASE WHEN ABS(rc.variance_cents) > 0 THEN 1 ELSE 0 END) as with_variance
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?`
  ).get(from, to);
  const totalClosures = closureCountRow?.total ?? 0;
  const closuresWithVariance = closureCountRow?.with_variance ?? 0;

  const safeDropRow = db.prepare(
    `SELECT COUNT(*) as drops FROM safe_drop_events WHERE date_key >= ? AND date_key <= ?`
  ).get(from, to);
  const safeDropCount = safeDropRow?.drops ?? 0;

  const matchedDepositRow = db.prepare(
    `SELECT COUNT(*) as matched FROM deposit_verifications WHERE date_key >= ? AND date_key <= ? AND matched = 1`
  ).get(from, to);
  const depositMatchedCount = matchedDepositRow?.matched ?? 0;

  const onTimeRow = db.prepare(
    `SELECT COUNT(*) as cnt FROM close_sessions
     WHERE date_key >= ? AND date_key <= ? AND submitted_at IS NOT NULL
       AND (JULIANDAY(submitted_at) - JULIANDAY(created_at)) * 1440 < 120`
  ).get(from, to);
  const onTimeCount = onTimeRow?.cnt ?? 0;

  return {
    dateFrom: from, dateTo: to,
    sessionCount: sessions.length,
    avgTimeToCloseMinutes,
    varianceByCashier,
    varianceByRegister,
    overrideCount,
    reopenCount,
    checklistCompliancePct,
    evidenceCompletenessPct,
    depositVerifLagDays,
    totalClosures,
    closuresWithVariance,
    safeDropCount,
    depositMatchedCount,
    onTimeCount,
  };
}

function closeExceptionPatterns({ dateFrom, dateTo } = {}, _db) {
  const db = _db || getDb();
  const from = dateFrom || new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  const to   = dateTo   || new Date().toISOString().slice(0, 10);

  // Per-cashier variance summary using $5 threshold
  const cashierSummary = db.prepare(
    `SELECT rc.cashier_name,
            COUNT(*) as total_closures,
            SUM(CASE WHEN ABS(rc.variance_cents) > 500 THEN 1 ELSE 0 END) as variance_closures
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
       AND rc.cashier_name IS NOT NULL AND rc.cashier_name != ''
     GROUP BY rc.cashier_name`
  ).all(from, to);

  // Per-register variance summary using $5 threshold
  const registerSummary = db.prepare(
    `SELECT rc.register_key,
            COUNT(*) as total_closures,
            SUM(CASE WHEN ABS(rc.variance_cents) > 500 THEN 1 ELSE 0 END) as variance_closures
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
       AND rc.register_key IS NOT NULL AND rc.register_key != ''
     GROUP BY rc.register_key`
  ).all(from, to);

  // Per-day-of-week variance summary (SQLite strftime %w: 0=Sunday)
  const dowSummary = db.prepare(
    `SELECT CAST(STRFTIME('%w', cs.date_key) AS INTEGER) as dow,
            COUNT(*) as total_closures,
            SUM(CASE WHEN ABS(rc.variance_cents) > 500 THEN 1 ELSE 0 END) as variance_closures
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
     GROUP BY dow`
  ).all(from, to);

  // Session counts for reopen pattern
  const sessionCountRow = db.prepare(
    `SELECT COUNT(DISTINCT cs.id) as sessionCount,
            COUNT(DISTINCT ca.close_session_id) as reopenCount
     FROM close_sessions cs
     LEFT JOIN close_approvals ca ON ca.close_session_id = cs.id AND ca.stage = 'reopened'
     WHERE cs.date_key >= ? AND cs.date_key <= ?`
  ).get(from, to);
  const sessionCounts = {
    sessionCount: sessionCountRow?.sessionCount ?? 0,
    reopenCount:  sessionCountRow?.reopenCount  ?? 0,
  };

  // Approval lags in minutes (submit_at -> finalize approval created_at)
  const lagRows = db.prepare(
    `SELECT (JULIANDAY(ca.created_at) - JULIANDAY(cs.submitted_at)) * 1440 as lag_minutes
     FROM close_approvals ca
     JOIN close_sessions cs ON ca.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
       AND ca.stage = 'approved' AND cs.submitted_at IS NOT NULL`
  ).all(from, to);
  const approvalLags = lagRows.map(r => Math.max(0, Math.round(r.lag_minutes)));

  return { cashierSummary, registerSummary, dowSummary, sessionCounts, approvalLags };
}

function complianceGetLists({ dateFrom, dateTo } = {}, _db) {
  const db = _db || getDb();
  const from = dateFrom || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const to   = dateTo   || new Date().toISOString().slice(0, 10);
  const oneDayAgo = new Date(Date.now() - 86400000).toISOString();

  const unapproved = db.prepare(
    `SELECT * FROM close_sessions
     WHERE date_key >= ? AND date_key <= ? AND status = 'submitted'
       AND submitted_at IS NOT NULL AND submitted_at < ?
     ORDER BY submitted_at ASC LIMIT 50`
  ).all(from, to, oneDayAgo);

  const withWarnings = db.prepare(
    `SELECT * FROM close_sessions
     WHERE date_key >= ? AND date_key <= ? AND warning_count > 0
     ORDER BY date_key DESC, id DESC LIMIT 50`
  ).all(from, to);

  const reopened = db.prepare(
    `SELECT DISTINCT cs.* FROM close_sessions cs
     JOIN close_approvals ca ON ca.close_session_id = cs.id AND ca.stage = 'reopened'
     WHERE cs.date_key >= ? AND cs.date_key <= ?
     ORDER BY cs.date_key DESC LIMIT 50`
  ).all(from, to);

  const topVarianceCashiers = db.prepare(
    `SELECT rc.cashier_name,
            COUNT(*) as total_closures,
            SUM(CASE WHEN ABS(rc.variance_cents) > 0 THEN 1 ELSE 0 END) as variance_count,
            CAST(AVG(ABS(rc.variance_cents)) AS INTEGER) as avg_abs_variance_cents
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
       AND rc.cashier_name IS NOT NULL AND rc.cashier_name != ''
     GROUP BY rc.cashier_name HAVING variance_count > 0
     ORDER BY variance_count DESC, avg_abs_variance_cents DESC LIMIT 10`
  ).all(from, to);

  const topVarianceRegisters = db.prepare(
    `SELECT rc.register_key,
            COUNT(*) as total_closures,
            SUM(CASE WHEN ABS(rc.variance_cents) > 0 THEN 1 ELSE 0 END) as variance_count,
            CAST(AVG(ABS(rc.variance_cents)) AS INTEGER) as avg_abs_variance_cents
     FROM register_closures rc
     JOIN close_sessions cs ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ?
     GROUP BY rc.register_key HAVING variance_count > 0
     ORDER BY variance_count DESC LIMIT 10`
  ).all(from, to);

  const missingEvidence = db.prepare(
    `SELECT cs.* FROM close_sessions cs
     LEFT JOIN register_closures rc ON rc.close_session_id = cs.id
     WHERE cs.date_key >= ? AND cs.date_key <= ? AND cs.status = 'finalized' AND rc.id IS NULL
     ORDER BY cs.date_key DESC LIMIT 50`
  ).all(from, to);

  const missingDepositVerif = db.prepare(
    `SELECT sde.date_key, SUM(sde.amount_cents) as total_drop_cents
     FROM safe_drop_events sde
     LEFT JOIN deposit_verifications dv ON dv.date_key = sde.date_key AND dv.matched = 1
     WHERE sde.date_key >= ? AND sde.date_key <= ? AND dv.id IS NULL
     GROUP BY sde.date_key ORDER BY sde.date_key DESC LIMIT 50`
  ).all(from, to);

  return { unapproved, withWarnings, reopened, topVarianceCashiers, topVarianceRegisters, missingEvidence, missingDepositVerif };
}

// ── API CONFIG SECRETS ────────────────────────────────────────────────────────
// These fields in dicann-api-config are live credentials. They are needed on this
// machine to send mail and charge cards, and nowhere else. The config object was
// pushed to Supabase on every save and written verbatim into every daily backup,
// which put a working Stripe secret key into any copy of either. One list, used
// by both boundaries (CLAUDE.md rule 5).
const { SECRET_CONFIG_FIELDS, SECRET_KV_KEYS } = require('../services/secretFields.mjs');
const { suggestAccountNumber } = require('../utils/coaKeywords.mjs');

// Everything except the credentials. Accepts an object or a JSON string and
// returns the same shape, so it can sit directly on either boundary.
function stripApiConfigSecrets(config) {
  const wasString = typeof config === 'string';
  let obj;
  try { obj = wasString ? JSON.parse(config) : config; } catch { return config; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return config;
  const out = { ...obj };
  for (const f of SECRET_CONFIG_FIELDS) delete out[f];
  return wasString ? JSON.stringify(out) : out;
}

// Restoring a backup must not wipe working credentials. The backup no longer
// carries them, so a plain overwrite would silently log the operator out of
// Stripe and Resend; anything the incoming config does carry still wins.
function mergeApiConfigSecrets(incoming, current) {
  // Accepts an object or a JSON string; a string used to be spread character
  // by character into the result.
  let inc = stripApiConfigSecrets(incoming) || {};
  if (typeof inc === 'string') { try { inc = JSON.parse(inc) || {}; } catch (_) { inc = {}; } }
  if (typeof inc !== 'object' || Array.isArray(inc)) inc = {};
  const cur = (current && typeof current === 'object') ? current : {};
  const out = { ...inc };
  for (const f of SECRET_CONFIG_FIELDS) {
    if (inc[f] === undefined && cur[f] !== undefined) out[f] = cur[f];
  }
  return out;
}

module.exports = {
  inboxItemAdd, inboxItemsList, inboxItemGet, inboxItemMark, inboxWaitingCount,
  MIGRATIONS, // the list in migrations.js, exposed so a test can prove the app runs that same list
  setDataDir, getDataDir, latestSchemaVersion, preMigrationSnapshot, enableForeignKeys,
  incomeStatement, fiscalYearEndGet, fiscalYearEndSet, fiscalYearBounds, fiscalYearList, fiscalYearClose, fiscalYearReopen, openingBalancesPreview, openingBalancesPost, coaSetItcPct, coaRename, bankNeedsCategorizingCount, firstRunFacts,
  supplierBillPost, supplierBillUnpost, supplierBillPostPayment, supplierBillSubledger,
  supplierBillRepairTaxAccounts,
  SECRET_CONFIG_FIELDS, stripApiConfigSecrets, mergeApiConfigSecrets,
  storageGet, storageSet, storageGetAll, storageGetByPrefix,
  DOCUMENT_KINDS, withTransaction, documentsListReconciled, documentsList, documentsSaveChanges, documentsReplaceAll, booksCheck,
  getAllTablesForBackup, restoreAllTablesFromBackup, backupDatabaseFile, backupRestoreVerdict,
  backupRestoreCheck, cloudBackupLogAdd, cloudBackupLogList, cloudBackupLastGood, vaultDocumentsForBackup,
  syncQueuePush, syncQueuePeek, syncQueueDelete, syncQueueIncrementAttempts, syncQueueLength,
  auditInsert, auditQuery, getDeviceId,
  snapshotSave, snapshotGetByDate, snapshotGetLatest, snapshotListDates,
  forecastClearAll,
  demoPurgeSqlite, demoCompanyStatus,
  forecastProductsGetAll, forecastProductUpsert,
  forecastSalesGetForDate, forecastSalesGetForProduct, forecastSalesGetRange, forecastSalesUpsert, forecastSalesDeleteForDate,
  forecastImportsGetAll, forecastImportLog, forecastImportDelete, forecastImportMarkReplaced,
  forecastWeatherGetRange, forecastWeatherUpsert,
  forecastCsvMappingsGetAll, forecastCsvMappingSave,
  learnedPatternsGetAll, learnedPatternUpsert,
  predAccuracyGetAll, predAccuracyGetForProduct, predAccuracyUpsert,
  insightsGetAll, insightsGetUnreadCount, insightUpsert, insightMarkRead, insightMarkAllRead,
  checklistTemplatesGetAll, checklistTemplateUpsert, checklistTemplateDelete,
  checklistEntriesGetForDate, checklistEntriesGetRange, checklistEntryUpsert,
  ingredientsGetAll, ingredientUpsert, ingredientDelete,
  ingredientAliasesGetForIngredient, ingredientAliasUpsert, ingredientAliasDelete, ingredientAliasFindMatch,
  priceHistoryGetForIngredient, priceHistoryGetLastPrice, priceHistorySave,
  recipesGetAll, recipeUpsert, recipeDelete,
  recipeIngredientsGet, recipeIngredientsSetAll,
  invoiceLineItemsSave, invoiceLineItemsGetForInvoice, invoiceLineItemsGetRecent,
  wasteGetRange, wasteSave, wasteDelete,
  tipPoolConfigGet, tipPoolConfigSave,
  tipPoolSessionGet, tipPoolSessionGetRange, tipPoolSessionSave,
  ecoItemsGetAll, ecoItemUpsert, ecoItemDelete,
  ecoConfigGet, ecoConfigSave,
  ecoRatesGetForYear, ecoRateUpsert,
  ecoUsageGetForYear, ecoUsageUpsert, ecoUsageDelete,
  posScanTemplatesGetAll, posScanTemplateSave, posScanTemplateDelete, posScanTemplateMarkUploaded,
  posScanHistorySave, posScanHistoryGetRecent, posScanHistoryGetForDate,
  upgradePromptGetDismissedAt, upgradePromptDismiss,
  onboardingGetAll, onboardingMarkDone, onboardingReset,
  plInvoiceHistoryRecord, plInvoiceHistoryGetLast, plInvoiceHistoryGetRecent,
  searchIngredients, searchForecastProducts, searchHistoryGet, searchHistorySave,
  searchWasteEntries,
  coaList, coaCreate, coaUpdate, coaArchive, coaUnarchive, coaImportCSV, coaExportCSV, coaMappingSuggestions,
  glDraftEntry, glUpdateDraft, glPostEntry, glReverseEntry, glCorrectEntry, glDeleteDraft,
  glGetEntry, glListEntries, glGetAccountHistory, glFindEntryBySource, invoicePostedTotals, glExportLines,
  trialBalance, accountantPackageData, adjustingEntriesDraft, coaSetGifi, coaSuggestGifi, depreciationPreview, depreciationDraft,
  periodList, periodOpen, periodClose, periodReopen,
  glAuditLogList,
  bankAccountsList, bankAccountCreate, bankAccountUpdate, bankAccountArchive,
  bankStatementImport, bankStatementPdfCheck, bankResyncOpeningEntries, bankRepairTransferFlags, _periodsDue, bankStatementsList, bankStatementDelete, bankStatementUpdate,
  parseBankCSV: _parseBankCSV, parseBankCsvFile, normalizeStatementDate, COA_TYPES,
  bankAccountPostOpeningBalance, bankPostMissingEntries, bankFindOrphanEntries, bankSubledgerBalances,
  bankTransactionsList, bankTransactionUnmatch, bankTransactionCategorize,
  bankLinesForBillAmount,
  bankReconcilePreview, bankReconcileClose, bankReconciliationStatus, bankReconcileReopen,
  bankLearnedRulesList, bankLearnedRuleDelete,
  taxPeriodCompute, taxPeriodSave, taxPeriodMarkFiled, taxPeriodSettleDifference, taxPeriodList, registerSalesNear,
  ledgerSalesStartGet, ledgerSalesStartSet, dailyClosePreview, dailyClosePost, dailyCloseUnpost, dailyCloseStatus,
  dailyCloseMonth, dailyClosePostMonth, dailyCloseDepositHint,
  invoiceBadDebtWriteOff, invoiceBadDebtRecover,
  chequeList, chequeRecord, chequeVoid, chequeLink, chequeRemoveInvoicePayment, bankMonthlySummary, chequeCandidatesForTx, chequeAutoMatch, chequeOutstandingSummary,
  taxSuspenseList, taxSuspenseClassifyAsCashExpense, taxSuspenseReverseCategorization,
  taxProfileList, taxProfileUpsert, taxProfileDelete,
  taxRegistrationGet, taxRegistrationSave,
  vaultComplianceCheck,
  networkScoreSave, networkScoreGet, networkScoreList,
  royaltyExceptionSave, royaltyExceptionList, royaltyExceptionAcknowledge, royaltyExceptionResolve,
  onboardingPacketSave, onboardingPacketList, onboardingPacketGet, onboardingPacketDelete,
  onboardingPacketApply, locationOnboardingGet,
  supplierBillList, supplierBillCreate, supplierBillUpdate, supplierBillMarkPaid, supplierBillMarkUnpaid, supplierBillDelete,
  supplierBillPayByBankTransaction, supplierBillPaymentCandidates, supplierBillSetDocument, supplierBillRecord, supplierBillCorrect,
  supplierBillSettle, supplierBillUnsettle,
  supplierPaymentsList, supplierPaymentCreate,
  assetList, assetCreate, assetUpdate, assetDelete,
  ccaClassesList, ccaComputeForAsset, ccaScheduleForYear,
  buildBalanceSheet, getBalanceSheetBlockers,
  balanceSheetSnapshotSave, balanceSheetSnapshotList, balanceSheetSnapshotGet,
  vaultAttach, vaultList, vaultListAll, vaultSearch, vaultDelete, vaultGetOrphans, vaultReassign, vaultGetStats,
  recurringRuleList, recurringRuleCreate, recurringRuleUpdate, recurringRuleDeactivate,
  recurringPendingList, recurringApprove, recurringSkip, recurringHistoryList,
  recurringCheckDue, recurringPendingCount, _computeNextRun,
  reminderLadderList, reminderLadderCreate, reminderLadderUpdate, reminderLadderDelete,
  reminderStepList, reminderStepCreate, reminderStepUpdate, reminderStepDelete,
  reminderLogList, reminderLogCreate, reminderCheckDue,
  depositScheduleList, depositScheduleCreate, depositScheduleUpdate, depositScheduleDelete, depositScheduleMarkGenerated,
  docNumRegister, docNumCheckConflicts, docNumList,
  paymentPlanCreate, paymentPlanGet, paymentPlanUpdate, paymentPlanCancel,
  inventoryDeductUpsert, inventoryDeductDeleteByInvoice, inventoryDeductListByProduct, inventoryDeductSummaryByDate,
  closePolicyGet, closePolicySave,
  closeSessionGet, closeSessionList, closeSessionCreateOrLoad,
  closeSessionTransition, closeApprovalCreate, closeApprovalList,
  closeOverrideRecord,
  closeVarianceReveal,
  closeExceptionList, closeExceptionAcknowledge,
  closeSessionsByDate, closeStoreCarryForward, closeGetPrecedingCarryForward, closeDaySummary,
  evaluateCloseAssurance,
  complianceGetKPIs, complianceGetLists, closeExceptionPatterns,
  registerClosureSave,
  denominationSave,
  safeDropSave,
  safeDropList,
  safeDropDelete,
  depositVerificationCreate,
  depositVerificationListPending,
  depositVerificationMarkVerified,
  localUserList,
  localUserListWithHashes,
  localUserCreate,
  localUserDeactivate,
  localUserSetPin,
};
