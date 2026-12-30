// BalanceIQ - Schema Migrations.
// No Electron dependency - safe to import in Node tests and in the main process.
//
// This is the only list. database.js runs it (its own runMigrations adds the
// log lines and the backup taken before an upgrade) and the tests build their
// databases from it, so a test can never pass on a schema no customer has.
// There used to be a second copy in database.js; the two had drifted apart
// (account names without accents, empty reminder texts in the test copy).
// The text kept here is the one customers' databases received.
//
// Rules: never edit a migration that has shipped, never renumber, and add a new
// table or column as a new migration at the end.

// The accounts a daily close posts to: the key goes on the standard accounts and
// the four new ones are added. Migration 55 runs it; database.js runs it again
// when a key is missing, because a backup from before migration 55 restored row
// by row brings back a chart with no keys. Adds only what is absent, so it can
// run any number of times. Never change what it writes: it is a shipped migration.
function ensureCloseAccounts(database) {
  const keyed = (key) => database.prepare(`SELECT id FROM chart_of_accounts WHERE system_key=?`).get(key);
  const numbered = (n) => database.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);

  // Accounts of the standard chart: the key goes on the account that holds the
  // number, when it is of the kind the standard account is. A number the owner
  // gave to another kind of account gets no key, and a close that needs it is
  // refused with a message rather than posted to the wrong place.
  const standard = [
    ['sales', '4000', 'revenue'], ['sales_returns', '4100', 'revenue'], ['gst_payable', '2100', 'liability'],
    ['qst_payable', '2110', 'liability'], ['undeposited', '1050', 'asset'],
  ];
  for (const [key, number, type] of standard) {
    if (keyed(key)) continue;
    const row = numbered(number);
    if (row && !row.system_key && row.type === type) {
      database.prepare(`UPDATE chart_of_accounts SET system_key=? WHERE id=?`).run(key, row.id);
    }
  }

  // New accounts. This text is the one customers' databases received: it is
  // kept here, and src/utils/closePosting.mjs (CLOSE_ACCOUNTS) must agree with it.
  const added = [
    ['card_clearing',       '1060', 'Cartes à recevoir de la banque',      'Card receipts in transit',      'asset'],
    ['delivery_receivable', '1070', 'Plateformes de livraison à recevoir', 'Delivery platforms receivable', 'asset'],
    ['till_to_classify',    '1080', 'Mouvements de caisse à classer',      'Till movements to classify',    'asset'],
    ['cash_over_short',     '6440', 'Écarts de caisse',                    'Cash over and short',           'expense'],
  ];
  for (const [key, preferred, fr, en, type] of added) {
    if (keyed(key)) continue;
    // A number the owner already uses for something else is left alone: the
    // account takes the next free one.
    let number = preferred;
    while (numbered(number)) number = String(Number(number) + 1);
    database.prepare(
      `INSERT INTO chart_of_accounts
         (account_number, name_fr, name_en, type, is_contra, is_simplified, tax_hint, is_system, system_key)
       VALUES (?, ?, ?, ?, 0, 0, NULL, 1, ?)`
    ).run(number, fr, en, type, key);
  }
}

// The account a filed GST/QST return is closed to. Migration 57 runs it;
// database.js runs it again when the key is missing (a chart restored from an
// older backup). Adds only what is absent. Never change what it writes: it is a
// shipped migration, and src/utils/taxPeriod.mjs (TAX_ACCOUNTS) must agree with it.
function ensureTaxAccounts(database) {
  const keyed = (key) => database.prepare(`SELECT id FROM chart_of_accounts WHERE system_key=?`).get(key);
  const numbered = (n) => database.prepare(`SELECT * FROM chart_of_accounts WHERE account_number=?`).get(n);
  const added = [
    ['sales_tax_payable', '2150', 'Taxes de vente nettes à payer', 'Net sales tax payable', 'liability'],
  ];
  for (const [key, preferred, fr, en, type] of added) {
    if (keyed(key)) continue;
    let number = preferred;
    while (numbered(number)) number = String(Number(number) + 1);
    database.prepare(
      `INSERT INTO chart_of_accounts
         (account_number, name_fr, name_en, type, is_contra, is_simplified, tax_hint, is_system, system_key)
       VALUES (?, ?, ?, ?, 0, 0, NULL, 1, ?)`
    ).run(number, fr, en, type, key);
  }
}

// The GIFI code (CRA guide RC4088) each account of the standard chart starts
// with: account number, the French name it was seeded under, the code. Migration
// 58 writes a code only where the account still carries that name and has no
// code; "Suggest codes" in the chart of accounts (database.js coaSuggestGifi)
// offers the same list for accounts that were renamed. Three accounts have none
// on purpose: owner drawings (3200) and owner contributions (3300), which CRA
// has no item for in a corporation and an accountant must place, and the
// inventory change (5100), which the GIFI reports as opening and closing stock.
// Not reviewed by an accountant (src/utils/gifi.mjs GIFI_MAPPING_REVIEWED).
// Never change a line: it is a shipped migration. A better code is a new migration.
const GIFI_STANDARD = [
  ['1010', 'Encaisse (banque opération)', '1002'], ['1020', 'Encaisse (banque épargne)', '1002'], ['1030', 'Petite caisse', '1001'],
  ['1050', 'Encaisse - depots en transit', '1001'], ['1060', 'Cartes à recevoir de la banque', '1060'],
  ['1070', 'Plateformes de livraison à recevoir', '1060'], ['1080', 'Mouvements de caisse à classer', '1480'],
  ['1100', 'Comptes clients', '1060'], ['1110', 'Provision pour créances douteuses', '1061'],
  ['1200', 'Stock de marchandises', '1121'], ['1210', 'Stock de nourriture et boissons', '1120'], ['1300', "Frais payés d'avance", '1484'],
  ['1400', 'TPS à recevoir (CTI)', '1066'], ['1410', 'TVQ à recevoir (RTI)', '1066'],
  ['1500', 'Équipement de cuisine', '1740'], ['1510', 'Amortissement cumulé - équipement', '1741'],
  ['1520', 'Améliorations locatives', '1918'], ['1530', 'Amortissement cumulé - améliorations', '1919'],
  ['1540', 'Mobilier et agencements', '1787'], ['1550', 'Amortissement cumulé - mobilier', '1788'],
  ['1560', 'Véhicules', '1742'], ['1570', 'Amortissement cumulé - véhicules', '1743'],
  ['1580', 'Matériel informatique', '1774'], ['1590', 'Amortissement cumulé - informatique', '1775'],
  ['2010', 'Comptes fournisseurs', '2621'], ['2100', 'TPS à payer', '2680'], ['2110', 'TVQ à payer', '2680'],
  ['2120', 'Retenues à la source (salaires)', '2627'], ['2130', 'Cotisations employeur à payer', '2620'],
  ['2150', 'Taxes de vente nettes à payer', '2680'], ['2200', 'Marge de crédit', '2600'], ['2210', 'Carte de crédit', '2707'],
  ['2300', 'Emprunts à court terme', '2700'], ['2400', 'Emprunts à long terme', '3140'], ['2500', 'Dépôts de clients (acomptes)', '2961'],
  ['3000', 'Capital-actions', '3500'], ['3100', 'Bénéfices non répartis', '3600'], ['3400', "Solde d'ouverture (capitaux)", '3600'],
  ['4000', 'Ventes - repas', '8000'], ['4010', 'Ventes - boissons', '8000'], ['4020', 'Ventes - livraisons (brut)', '8000'],
  ['4030', 'Ventes - alcool', '8000'], ['4040', 'Autres revenus', '8230'], ['4100', 'Remises et remboursements', '8000'],
  ['5000', 'Achats - nourriture', '8320'], ['5010', 'Achats - boissons non alcoolisées', '8320'], ['5020', 'Achats - alcool', '8320'],
  ['5030', 'Emballages et fournitures', '8320'], ['5040', 'Commissions - livraisons', '8450'],
  ['6000', 'Salaires et avantages (production)', '9060'], ['6010', 'Salaires et avantages (administration)', '9060'],
  ['6020', 'CNESST', '8622'], ['6030', 'Avantages sociaux', '8620'], ['6100', 'Loyer', '8911'], ['6110', 'Hydro-Québec', '9221'],
  ['6120', 'Gaz naturel', '9224'], ['6130', 'Télécommunications', '9225'], ['6140', 'Internet', '9152'],
  ['6200', 'Entretien et réparations - équipement', '8964'], ['6210', 'Entretien et réparations - bâtiment', '8961'],
  ['6220', 'Nettoyage et buanderie', '9134'], ['6300', 'Publicité et marketing', '8521'], ['6310', 'Cartes-cadeaux et promotions', '8524'],
  ['6400', 'Frais bancaires', '8715'], ['6410', 'Frais de cartes de crédit (merchant)', '8716'], ['6420', 'Intérêts payés', '8710'],
  ['6430', 'Mauvaises créances', '8590'], ['6440', 'Écarts de caisse', '9271'], ['6500', 'Assurances', '8690'],
  ['6510', 'Permis et licences', '8760'], ['6520', 'Honoraires professionnels', '8860'], ['6530', 'Frais informatiques et logiciels', '9150'],
  ['6600', 'Fournitures de bureau', '8811'], ['6610', "Fournitures d'exploitation", '9130'], ['6700', 'Amortissement', '8670'],
  ['6800', 'Déplacements (transport, hébergement)', '9200'], ['6810', 'Repas et représentation (50%)', '8523'],
  ['6820', 'Cadeaux et dons', '8522'], ['6830', 'Formation et congrès', '8876'], ['6900', 'Divers', '9270'],
];

const MIGRATIONS = [
  {
    version: 1,
    description: 'Baseline schema - all tables through v1.23.0 (POS scan module)',
    up: (_db) => {
      // All tables already exist via CREATE TABLE IF NOT EXISTS in getDb().
      // This entry just stamps the version on new and existing databases.
    },
  },
  {
    version: 2,
    description: 'Upgrade prompt dismissals table (Item 2 - outcome-based prompts)',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS upgrade_prompt_dismissals (
        prompt_key TEXT NOT NULL PRIMARY KEY,
        dismissed_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
      )`).run();
    },
  },
  {
    version: 3,
    description: 'Onboarding checklist progress table (Item 5)',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS onboarding_progress (
        item_key TEXT PRIMARY KEY,
        completed INTEGER DEFAULT 0,
        completed_at TEXT
      )`).run();
    },
  },
  {
    version: 4,
    description: 'P&L supplier invoice history for vendor price intelligence (Item 6)',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS pl_invoice_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_key TEXT NOT NULL,
        supplier_name TEXT NOT NULL,
        amount REAL NOT NULL,
        bill_date TEXT DEFAULT '',
        note TEXT DEFAULT '',
        month_key TEXT NOT NULL,
        bill_id TEXT NOT NULL UNIQUE,
        recorded_at TEXT DEFAULT (datetime('now','localtime'))
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_pl_inv_hist_key
        ON pl_invoice_history(supplier_key, recorded_at DESC)`).run();
    },
  },
  {
    version: 5,
    description: 'Global search - FTS5 indexes for ingredients + forecast_products + search_history table',
    up: (database) => {
      // FTS5 virtual tables (shadow indexes - real data stays in source tables)
      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS fts_ingredients USING fts5(
        name_fr, name_en, category,
        content='ingredients', content_rowid='id'
      )`).run();
      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS fts_forecast_products USING fts5(
        name, category,
        content='forecast_products', content_rowid='id'
      )`).run();

      // Populate FTS5 from existing rows (one-time, ignore if empty)
      try { database.prepare(`INSERT INTO fts_ingredients(rowid, name_fr, name_en, category)
        SELECT id, name_fr, COALESCE(name_en,''), COALESCE(category,'') FROM ingredients`).run(); } catch(_) {}
      try { database.prepare(`INSERT INTO fts_forecast_products(rowid, name, category)
        SELECT id, name, COALESCE(category,'') FROM forecast_products`).run(); } catch(_) {}

      // Sync triggers - ingredients
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_insert AFTER INSERT ON ingredients BEGIN
        INSERT INTO fts_ingredients(rowid, name_fr, name_en, category)
        VALUES (new.id, new.name_fr, COALESCE(new.name_en,''), COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_update AFTER UPDATE ON ingredients BEGIN
        UPDATE fts_ingredients SET name_fr=new.name_fr, name_en=COALESCE(new.name_en,''), category=COALESCE(new.category,'')
        WHERE rowid=old.id;
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_delete AFTER DELETE ON ingredients BEGIN
        DELETE FROM fts_ingredients WHERE rowid=old.id;
      END`).run();

      // Sync triggers - forecast_products
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_insert AFTER INSERT ON forecast_products BEGIN
        INSERT INTO fts_forecast_products(rowid, name, category) VALUES (new.id, new.name, COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_update AFTER UPDATE ON forecast_products BEGIN
        UPDATE fts_forecast_products SET name=new.name, category=COALESCE(new.category,'') WHERE rowid=old.id;
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_delete AFTER DELETE ON forecast_products BEGIN
        DELETE FROM fts_forecast_products WHERE rowid=old.id;
      END`).run();

      // Search history (last 20 queries with their result destination)
      database.prepare(`CREATE TABLE IF NOT EXISTS search_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query TEXT NOT NULL,
        result_type TEXT,
        result_id TEXT,
        searched_at TEXT DEFAULT (datetime('now','localtime'))
      )`).run();
    },
  },
  {
    version: 6,
    description: 'Rebuild FTS5 tables with unicode61 tokenizer for accent-insensitive French search (été→ete, caïsse→caisse)',
    up: (database) => {
      // Drop old tables and triggers created without the unicode61 tokenizer
      database.prepare(`DROP TRIGGER IF EXISTS fts_ing_insert`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_ing_update`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_ing_delete`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_insert`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_update`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_delete`).run();
      database.prepare(`DROP TABLE IF EXISTS fts_ingredients`).run();
      database.prepare(`DROP TABLE IF EXISTS fts_forecast_products`).run();

      // Recreate with unicode61 - remove_diacritics=1 is the default, so
      // "ete" matches "été", "caisse" matches "caïsse", etc.
      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS fts_ingredients USING fts5(
        name_fr, name_en, category,
        content='ingredients', content_rowid='id',
        tokenize='unicode61'
      )`).run();
      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS fts_forecast_products USING fts5(
        name, category,
        content='forecast_products', content_rowid='id',
        tokenize='unicode61'
      )`).run();

      // Repopulate from existing data
      try { database.prepare(`INSERT INTO fts_ingredients(rowid, name_fr, name_en, category)
        SELECT id, name_fr, COALESCE(name_en,''), COALESCE(category,'') FROM ingredients`).run(); } catch(_) {}
      try { database.prepare(`INSERT INTO fts_forecast_products(rowid, name, category)
        SELECT id, name, COALESCE(category,'') FROM forecast_products`).run(); } catch(_) {}

      // Recreate sync triggers - ingredients
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_insert AFTER INSERT ON ingredients BEGIN
        INSERT INTO fts_ingredients(rowid, name_fr, name_en, category)
        VALUES (new.id, new.name_fr, COALESCE(new.name_en,''), COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_update AFTER UPDATE ON ingredients BEGIN
        UPDATE fts_ingredients SET name_fr=new.name_fr, name_en=COALESCE(new.name_en,''), category=COALESCE(new.category,'')
        WHERE rowid=old.id;
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_ing_delete AFTER DELETE ON ingredients BEGIN
        DELETE FROM fts_ingredients WHERE rowid=old.id;
      END`).run();

      // Recreate sync triggers - forecast_products
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_insert AFTER INSERT ON forecast_products BEGIN
        INSERT INTO fts_forecast_products(rowid, name, category) VALUES (new.id, new.name, COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_update AFTER UPDATE ON forecast_products BEGIN
        UPDATE fts_forecast_products SET name=new.name, category=COALESCE(new.category,'') WHERE rowid=old.id;
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_delete AFTER DELETE ON forecast_products BEGIN
        DELETE FROM fts_forecast_products WHERE rowid=old.id;
      END`).run();
    },
  },
  {
    version: 9,
    description: 'General Ledger Core (Grand livre) - Sprint 2 Accounting Suite',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS accounting_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period_type TEXT NOT NULL,
        fiscal_year INTEGER NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        closed_at TEXT,
        closed_by_device_uuid TEXT,
        reopened_at TEXT,
        reopened_by_device_uuid TEXT,
        reopen_reason TEXT,
        location_id INTEGER,
        UNIQUE(period_type, start_date, end_date, location_id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_ap_year ON accounting_periods(fiscal_year, status)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS journal_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_number TEXT UNIQUE NOT NULL,
        entry_date TEXT NOT NULL,
        posting_date TEXT,
        period_id INTEGER NOT NULL,
        description TEXT,
        source_type TEXT NOT NULL,
        source_id INTEGER,
        source_formula_version TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        posted_at TEXT,
        posted_by_device_uuid TEXT,
        reversed_by_entry_id INTEGER,
        reverses_entry_id INTEGER,
        reversal_reason TEXT,
        reversed_at TEXT,
        reversed_by_device_uuid TEXT,
        device_uuid TEXT NOT NULL,
        location_id INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (period_id) REFERENCES accounting_periods(id),
        FOREIGN KEY (reversed_by_entry_id) REFERENCES journal_entries(id),
        FOREIGN KEY (reverses_entry_id) REFERENCES journal_entries(id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_je_period ON journal_entries(period_id, status)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_je_source ON journal_entries(source_type, source_id)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_je_date   ON journal_entries(entry_date)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS journal_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id INTEGER NOT NULL,
        line_number INTEGER NOT NULL,
        account_id INTEGER NOT NULL,
        debit_cents INTEGER NOT NULL DEFAULT 0,
        credit_cents INTEGER NOT NULL DEFAULT 0,
        memo TEXT,
        location_id INTEGER,
        contact_id INTEGER,
        tax_code TEXT,
        FOREIGN KEY (entry_id) REFERENCES journal_entries(id) ON DELETE CASCADE,
        FOREIGN KEY (account_id) REFERENCES chart_of_accounts(id),
        CHECK (debit_cents >= 0 AND credit_cents >= 0),
        CHECK (debit_cents = 0 OR credit_cents = 0),
        CHECK (debit_cents + credit_cents > 0)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_jl_entry   ON journal_lines(entry_id)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_jl_account ON journal_lines(account_id, entry_id)`).run();

      // Trigger: reject any INSERT/UPDATE that would produce an imbalanced posted entry.
      // The application layer validates first; this is the safety net.
      database.prepare(`
        CREATE TRIGGER IF NOT EXISTS trg_je_balance_insert
        AFTER INSERT ON journal_lines
        BEGIN
          SELECT CASE
            WHEN (
              SELECT status FROM journal_entries WHERE id = NEW.entry_id
            ) = 'posted'
            AND (
              SELECT ABS(SUM(debit_cents) - SUM(credit_cents))
              FROM journal_lines WHERE entry_id = NEW.entry_id
            ) > 0
            THEN RAISE(ABORT, 'Écriture déséquilibrée: total débit ≠ total crédit')
          END;
        END
      `).run();
    },
  },
  {
    version: 8,
    description: 'Chart of Accounts (Plan comptable) - Sprint 1 Accounting Suite',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS chart_of_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_number TEXT UNIQUE NOT NULL,
        name_fr TEXT NOT NULL,
        name_en TEXT NOT NULL,
        type TEXT NOT NULL,
        parent_account_id INTEGER,
        is_contra INTEGER DEFAULT 0,
        is_archived INTEGER DEFAULT 0,
        is_system INTEGER DEFAULT 0,
        is_simplified INTEGER DEFAULT 0,
        tax_hint TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_coa_number ON chart_of_accounts(account_number)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_coa_type ON chart_of_accounts(type)`).run();

      // Seed all 70+ accounts. Columns: account_number, name_fr, name_en, type, is_contra, is_simplified, tax_hint
      const ins = database.prepare(`INSERT OR IGNORE INTO chart_of_accounts
        (account_number, name_fr, name_en, type, is_contra, is_simplified, is_system, tax_hint)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)`);

      const seed = [
        // ── ACTIFS (assets) ──────────────────────────────────────────────────
        ['1010','Encaisse (banque opération)','Cash (operating bank account)','asset',0,1,null],
        ['1020','Encaisse (banque épargne)','Cash (savings account)','asset',0,0,null],
        ['1030','Petite caisse','Petty cash','asset',0,0,null],
        ['1100','Comptes clients','Accounts receivable','asset',0,1,null],
        ['1110','Provision pour créances douteuses','Allowance for doubtful accounts','asset',1,0,null],
        ['1200','Stock de marchandises','Merchandise inventory','asset',0,1,null],
        ['1210','Stock de nourriture et boissons','Food and beverage inventory','asset',0,0,null],
        ['1300','Frais payés d\'avance','Prepaid expenses','asset',0,0,null],
        ['1400','TPS à recevoir (CTI)','GST receivable (ITC)','asset',0,1,'tps'],
        ['1410','TVQ à recevoir (RTI)','QST receivable (ITR)','asset',0,1,'tvq'],
        ['1500','Équipement de cuisine','Kitchen equipment','asset',0,1,null],
        ['1510','Amortissement cumulé - équipement','Accumulated depreciation - equipment','asset',1,0,null],
        ['1520','Améliorations locatives','Leasehold improvements','asset',0,0,null],
        ['1530','Amortissement cumulé - améliorations','Accumulated depreciation - improvements','asset',1,0,null],
        ['1540','Mobilier et agencements','Furniture and fixtures','asset',0,0,null],
        ['1550','Amortissement cumulé - mobilier','Accumulated depreciation - furniture','asset',1,0,null],
        ['1560','Véhicules','Vehicles','asset',0,0,null],
        ['1570','Amortissement cumulé - véhicules','Accumulated depreciation - vehicles','asset',1,0,null],
        // ── PASSIFS (liabilities) ────────────────────────────────────────────
        ['2010','Comptes fournisseurs','Accounts payable','liability',0,1,null],
        ['2100','TPS à payer','GST payable','liability',0,1,'tps'],
        ['2110','TVQ à payer','QST payable','liability',0,1,'tvq'],
        ['2120','Retenues à la source (salaires)','Payroll withholdings','liability',0,0,null],
        ['2130','Cotisations employeur à payer','Employer contributions payable','liability',0,0,null],
        ['2200','Marge de crédit','Line of credit','liability',0,0,null],
        ['2210','Carte de crédit','Credit card','liability',0,1,null],
        ['2300','Emprunts à court terme','Short-term loans','liability',0,0,null],
        ['2400','Emprunts à long terme','Long-term loans','liability',0,0,null],
        ['2500','Dépôts de clients (acomptes)','Customer deposits (deposits)','liability',0,0,null],
        // ── CAPITAUX PROPRES (equity) ─────────────────────────────────────────
        ['3000','Capital-actions','Share capital','equity',0,1,null],
        ['3100','Bénéfices non répartis','Retained earnings','equity',0,1,null],
        ['3200','Prélèvements du propriétaire','Owner drawings','equity',0,0,null],
        ['3300','Mises de fonds du propriétaire','Owner contributions','equity',0,0,null],
        // ── REVENUS (revenue) ────────────────────────────────────────────────
        ['4000','Ventes - repas','Sales - meals','revenue',0,1,null],
        ['4010','Ventes - boissons','Sales - beverages','revenue',0,0,null],
        ['4020','Ventes - livraisons (brut)','Sales - delivery (gross)','revenue',0,1,null],
        ['4030','Ventes - alcool','Sales - alcohol','revenue',0,0,null],
        ['4040','Autres revenus','Other revenue','revenue',0,0,null],
        ['4100','Remises et remboursements','Sales returns and allowances','revenue',1,0,null],
        // ── COÛT DES MARCHANDISES VENDUES (cogs) ─────────────────────────────
        ['5000','Achats - nourriture','Purchases - food','cogs',0,1,'both'],
        ['5010','Achats - boissons non alcoolisées','Purchases - non-alcoholic beverages','cogs',0,0,'both'],
        ['5020','Achats - alcool','Purchases - alcohol','cogs',0,0,'both'],
        ['5030','Emballages et fournitures','Packaging and supplies','cogs',0,0,'both'],
        ['5040','Commissions - livraisons','Delivery commissions (DoorDash, Uber, Skip)','cogs',0,1,'both'],
        ['5100','Variation du stock','Inventory change (period adjustment)','cogs',0,0,null],
        // ── FRAIS D\'EXPLOITATION (expense) ──────────────────────────────────
        ['6000','Salaires et avantages (production)','Wages and benefits (production)','expense',0,1,null],
        ['6010','Salaires et avantages (administration)','Wages and benefits (administration)','expense',0,0,null],
        ['6020','CNESST','CNESST (workers\' compensation)','expense',0,0,null],
        ['6030','Avantages sociaux','Employee benefits','expense',0,0,null],
        ['6100','Loyer','Rent','expense',0,1,'both'],
        ['6110','Hydro-Québec','Hydro-Quebec (electricity)','expense',0,1,'both'],
        ['6120','Gaz naturel','Natural gas','expense',0,1,'both'],
        ['6130','Télécommunications','Telecommunications','expense',0,0,'both'],
        ['6140','Internet','Internet','expense',0,0,'both'],
        ['6200','Entretien et réparations - équipement','Equipment maintenance and repairs','expense',0,1,'both'],
        ['6210','Entretien et réparations - bâtiment','Building maintenance and repairs','expense',0,0,'both'],
        ['6220','Nettoyage et buanderie','Cleaning and laundry','expense',0,0,'both'],
        ['6300','Publicité et marketing','Advertising and marketing','expense',0,1,'both'],
        ['6310','Cartes-cadeaux et promotions','Gift cards and promotions','expense',0,0,'both'],
        ['6400','Frais bancaires','Bank charges','expense',0,1,null],
        ['6410','Frais de cartes de crédit (merchant)','Merchant credit card fees','expense',0,0,null],
        ['6420','Intérêts payés','Interest paid','expense',0,0,null],
        ['6500','Assurances','Insurance','expense',0,1,null],
        ['6510','Permis et licences','Permits and licences','expense',0,0,'both'],
        ['6520','Honoraires professionnels','Professional fees (accountant, lawyer)','expense',0,0,'both'],
        ['6530','Frais informatiques et logiciels','IT and software expenses','expense',0,0,'both'],
        ['6600','Fournitures de bureau','Office supplies','expense',0,0,'both'],
        ['6610','Fournitures d\'exploitation','Operating supplies','expense',0,0,'both'],
        ['6700','Amortissement','Depreciation','expense',0,0,null],
        ['6800','Déplacements et représentation','Travel and entertainment','expense',0,0,'both'],
        ['6900','Divers','Miscellaneous','expense',0,1,'both'],
      ];

      database.transaction(() => {
        for (const row of seed) ins.run(...row);
      })();
    },
  },
  {
    version: 7,
    description: 'Fix FTS5 forecast_products - UUID ids cannot be FTS5 rowids; switch to standalone table with fp_id column',
    up: (database) => {
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_insert`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_update`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_delete`).run();
      database.prepare(`DROP TABLE IF EXISTS fts_forecast_products`).run();

      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS fts_forecast_products USING fts5(
        fp_id UNINDEXED, name, category, tokenize='unicode61'
      )`).run();

      try {
        database.prepare(`INSERT INTO fts_forecast_products(fp_id, name, category)
          SELECT id, name, COALESCE(category,'') FROM forecast_products`).run();
      } catch(_) {}

      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_insert AFTER INSERT ON forecast_products BEGIN
        INSERT INTO fts_forecast_products(fp_id, name, category) VALUES (new.id, new.name, COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_update AFTER UPDATE ON forecast_products BEGIN
        INSERT INTO fts_forecast_products(fts_forecast_products, rowid, fp_id, name, category)
          SELECT 'delete', rowid, fp_id, name, category FROM fts_forecast_products WHERE fp_id=old.id LIMIT 1;
        INSERT INTO fts_forecast_products(fp_id, name, category) VALUES (new.id, new.name, COALESCE(new.category,''));
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS fts_fp_delete AFTER DELETE ON forecast_products BEGIN
        INSERT INTO fts_forecast_products(fts_forecast_products, rowid, fp_id, name, category)
          SELECT 'delete', rowid, fp_id, name, category FROM fts_forecast_products WHERE fp_id=old.id LIMIT 1;
      END`).run();
    },
  },
  {
    version: 10,
    description: 'Bank Reconciliation (Rapprochement bancaire) - Sprint 3 Accounting Suite',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS bank_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        account_type TEXT NOT NULL DEFAULT 'bank',
        coa_account_id INTEGER NOT NULL,
        opening_balance REAL NOT NULL DEFAULT 0,
        opening_date TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'CAD',
        csv_column_map TEXT,
        is_archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (coa_account_id) REFERENCES chart_of_accounts(id)
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS bank_statements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_account_id INTEGER NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        ending_balance REAL NOT NULL,
        imported_at TEXT DEFAULT CURRENT_TIMESTAMP,
        source_file_hash TEXT,
        reconciled INTEGER NOT NULL DEFAULT 0,
        reconciled_at TEXT,
        FOREIGN KEY (bank_account_id) REFERENCES bank_accounts(id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_bs_account ON bank_statements(bank_account_id)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS bank_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_account_id INTEGER NOT NULL,
        bank_statement_id INTEGER,
        transaction_date TEXT NOT NULL,
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        running_balance REAL,
        match_status TEXT NOT NULL DEFAULT 'unmatched',
        matched_entity_type TEXT,
        matched_entity_id INTEGER,
        coa_account_id INTEGER,
        notes TEXT,
        reconciled INTEGER NOT NULL DEFAULT 0,
        journal_entry_id INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (bank_account_id) REFERENCES bank_accounts(id),
        FOREIGN KEY (bank_statement_id) REFERENCES bank_statements(id),
        FOREIGN KEY (coa_account_id) REFERENCES chart_of_accounts(id),
        FOREIGN KEY (journal_entry_id) REFERENCES journal_entries(id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_bt_account_date ON bank_transactions(bank_account_id, transaction_date)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_bt_status ON bank_transactions(match_status)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS bank_match_learned (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        description_pattern TEXT NOT NULL,
        coa_account_id INTEGER NOT NULL,
        match_count INTEGER NOT NULL DEFAULT 1,
        last_used_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(description_pattern, coa_account_id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_bml_pattern ON bank_match_learned(description_pattern)`).run();
    },
  },
  {
    version: 11,
    description: 'CTI/RTI Input Tax Credits - Sprint 4 Accounting Suite',
    up: (database) => {
      // Add tax tracking columns to bank_transactions
      database.prepare(`ALTER TABLE bank_transactions ADD COLUMN tax_claimable INTEGER DEFAULT 0`).run();
      database.prepare(`ALTER TABLE bank_transactions ADD COLUMN suspense_entry_id INTEGER`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS supplier_tax_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_name TEXT NOT NULL,
        tps_rate REAL DEFAULT 0.05,
        tvq_rate REAL DEFAULT 0.09975,
        applies_tps INTEGER DEFAULT 1,
        applies_tvq INTEGER DEFAULT 1,
        notes TEXT,
        UNIQUE(supplier_name)
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS tax_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        period_type TEXT NOT NULL DEFAULT 'quarterly',
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        tps_collected REAL DEFAULT 0,
        tvq_collected REAL DEFAULT 0,
        tps_cti REAL DEFAULT 0,
        tvq_rti REAL DEFAULT 0,
        net_tps_owed REAL DEFAULT 0,
        net_tvq_owed REAL DEFAULT 0,
        status TEXT DEFAULT 'open',
        filed_at TEXT,
        paid_at TEXT,
        confirmation_number TEXT,
        journal_entry_id INTEGER,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS tax_calc_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tax_period_id INTEGER,
        calculation_type TEXT NOT NULL,
        formula_version TEXT NOT NULL DEFAULT 'v1.0-2026',
        input_snapshot TEXT,
        result REAL NOT NULL,
        calculated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
    },
  },
  {
    version: 12,
    description: 'Balance Sheet + AP Tracking + CCA Depreciation - Sprint 6 Accounting Suite',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS supplier_bills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        month_key TEXT NOT NULL,
        supplier_name TEXT NOT NULL,
        category TEXT,
        amount REAL NOT NULL,
        bill_date TEXT,
        note TEXT DEFAULT '',
        bill_id TEXT UNIQUE,
        amount_before_tax REAL,
        tps_paid REAL DEFAULT 0,
        tvq_paid REAL DEFAULT 0,
        tax_profile_id INTEGER,
        coa_account_id INTEGER,
        business_use_pct REAL DEFAULT 100.0,
        vault_document_id INTEGER,
        journal_entry_id INTEGER,
        invoice_number TEXT,
        due_date TEXT,
        paid INTEGER DEFAULT 0,
        payment_date TEXT,
        payment_method TEXT,
        bank_transaction_id INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_sb_month ON supplier_bills(month_key)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_sb_paid  ON supplier_bills(paid, due_date)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS supplier_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        supplier_bill_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        payment_date TEXT NOT NULL,
        payment_method TEXT,
        reference TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (supplier_bill_id) REFERENCES supplier_bills(id)
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        coa_account_id INTEGER NOT NULL,
        cca_class TEXT NOT NULL,
        acquisition_date TEXT NOT NULL,
        acquisition_cost REAL NOT NULL,
        personal_use_pct REAL DEFAULT 0,
        disposal_date TEXT,
        disposal_proceeds REAL,
        notes TEXT,
        source_document_id INTEGER,
        is_archived INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (coa_account_id) REFERENCES chart_of_accounts(id)
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS cca_class_rates (
        class TEXT PRIMARY KEY,
        rate REAL,
        method TEXT NOT NULL,
        description_fr TEXT,
        description_en TEXT,
        first_year_rule TEXT,
        effective_from TEXT,
        effective_to TEXT
      )`).run();

      const ccaIns = database.prepare(
        `INSERT OR IGNORE INTO cca_class_rates (class, rate, method, description_fr, description_en, first_year_rule, effective_from)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      ccaIns.run('8',  0.20, 'declining',    'Equipement divers (20%)',           'Miscellaneous equipment (20%)',  'half_year', '2024-01-01');
      ccaIns.run('10', 0.30, 'declining',    'Vehicules automobiles (30%)',        'Automobiles and vehicles (30%)', 'half_year', '2024-01-01');
      ccaIns.run('12', 1.00, 'full_year',    'Petits outils et uniformes (100%)',  'Small tools and uniforms (100%)','full_year', '2024-01-01');
      ccaIns.run('13', null, 'straight_line','Ameliorations locatives',            'Leasehold improvements',         'pro_rata',  '2024-01-01');
      ccaIns.run('50', 0.55, 'declining',    'Materiel informatique (55%)',        'Computer equipment (55%)',       'half_year', '2024-01-01');

      database.prepare(`CREATE TABLE IF NOT EXISTS asset_depreciation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        asset_id INTEGER NOT NULL,
        fiscal_year INTEGER NOT NULL,
        ucc_opening REAL NOT NULL,
        additions REAL DEFAULT 0,
        disposals REAL DEFAULT 0,
        cca_claimed REAL NOT NULL,
        ucc_closing REAL NOT NULL,
        formula_version TEXT NOT NULL,
        calculated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (asset_id) REFERENCES assets(id)
      )`).run();
      database.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_adl_asset_year ON asset_depreciation_log(asset_id, fiscal_year)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS balance_sheet_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        snapshot_date TEXT NOT NULL,
        fiscal_year INTEGER,
        status TEXT NOT NULL DEFAULT 'draft',
        data TEXT NOT NULL,
        total_assets_cents INTEGER,
        total_liabilities_cents INTEGER,
        total_equity_cents INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
    },
  },
  {
    version: 13,
    description: 'Source Document Vault + Recurring Transactions - Sprint 7 Accounting Suite',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS source_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        file_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mime_type TEXT,
        size_bytes INTEGER,
        sha256 TEXT NOT NULL,
        ocr_text TEXT,
        uploaded_to_cloud INTEGER DEFAULT 0,
        cloud_url TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_sd_entity ON source_documents(entity_type, entity_id)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_sd_sha256 ON source_documents(sha256)`).run();

      database.prepare(`CREATE VIRTUAL TABLE IF NOT EXISTS document_search USING fts5(
        file_name,
        ocr_text,
        content=source_documents,
        content_rowid=id
      )`).run();

      database.prepare(`CREATE TRIGGER IF NOT EXISTS sd_ai AFTER INSERT ON source_documents BEGIN
        INSERT INTO document_search(rowid, file_name, ocr_text) VALUES (new.id, new.file_name, new.ocr_text);
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS sd_ad AFTER DELETE ON source_documents BEGIN
        INSERT INTO document_search(document_search, rowid, file_name, ocr_text) VALUES ('delete', old.id, old.file_name, old.ocr_text);
      END`).run();
      database.prepare(`CREATE TRIGGER IF NOT EXISTS sd_au AFTER UPDATE ON source_documents BEGIN
        INSERT INTO document_search(document_search, rowid, file_name, ocr_text) VALUES ('delete', old.id, old.file_name, old.ocr_text);
        INSERT INTO document_search(rowid, file_name, ocr_text) VALUES (new.id, new.file_name, new.ocr_text);
      END`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS recurring_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_type TEXT NOT NULL,
        name TEXT NOT NULL,
        frequency TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT,
        day_of_month INTEGER,
        day_of_week INTEGER,
        template_json TEXT NOT NULL,
        auto_approve INTEGER DEFAULT 0,
        last_run_at TEXT,
        next_run_at TEXT NOT NULL,
        is_active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_rr_next_run ON recurring_rules(next_run_at, is_active)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS recurring_generated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id INTEGER NOT NULL,
        scheduled_for TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        entity_type TEXT,
        entity_id INTEGER,
        template_snapshot TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        approved_at TEXT,
        FOREIGN KEY (rule_id) REFERENCES recurring_rules(id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_rg_rule ON recurring_generated(rule_id, status)`).run();
    },
  },
  {
    version: 14,
    description: 'Sprint 9 - Reminder Ladder + Deposit Schedules',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS reminder_ladder (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        is_default INTEGER DEFAULT 0,
        applies_to_client_id INTEGER,
        is_active INTEGER DEFAULT 1
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS reminder_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ladder_id INTEGER NOT NULL,
        days_after_due INTEGER NOT NULL,
        subject_fr TEXT,
        subject_en TEXT,
        body_fr TEXT,
        body_en TEXT,
        attach_pdf INTEGER DEFAULT 1,
        include_payment_link INTEGER DEFAULT 1,
        FOREIGN KEY (ladder_id) REFERENCES reminder_ladder(id)
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS reminder_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        invoice_id TEXT NOT NULL,
        step_id INTEGER NOT NULL,
        sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
        sent_to TEXT,
        status TEXT
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_rl_invoice ON reminder_log(invoice_id)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS deposit_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commande_id TEXT NOT NULL,
        label TEXT NOT NULL,
        percentage REAL,
        fixed_amount REAL,
        trigger_type TEXT NOT NULL,
        trigger_date TEXT,
        generated_invoice_id TEXT,
        status TEXT DEFAULT 'pending',
        sort_order INTEGER DEFAULT 0
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_ds_commande ON deposit_schedules(commande_id)`).run();

      // Seed the default 5-step reminder ladder
      const ladderId = database.prepare(
        `INSERT INTO reminder_ladder (name, is_default, is_active) VALUES ('Défaut', 1, 1)`
      ).run().lastInsertRowid;
      const steps = [
        { days: 3,  sfr: 'Rappel amical - Facture {numero}',          sen: 'Friendly reminder - Invoice {numero}',
          bfr: 'Bonjour {client_name},\n\nNous vous rappelons que la facture {numero} d\'un montant de {amount_due} est due depuis {days_overdue} jour(s).\n\nMerci de votre règlement rapide.\n\n{company_name}',
          ben: 'Hello {client_name},\n\nThis is a friendly reminder that invoice {numero} for {amount_due} has been due for {days_overdue} day(s).\n\nThank you for your prompt payment.\n\n{company_name}' },
        { days: 7,  sfr: 'Rappel ferme - Facture {numero}',           sen: 'Payment reminder - Invoice {numero}',
          bfr: 'Bonjour {client_name},\n\nNous n\'avons pas encore reçu le paiement de la facture {numero} ({amount_due}), maintenant en retard de {days_overdue} jour(s).\n\nVeuillez procéder au paiement dès que possible.\n\n{company_name}',
          ben: 'Hello {client_name},\n\nWe have not yet received payment for invoice {numero} ({amount_due}), now {days_overdue} day(s) overdue.\n\nPlease arrange payment at your earliest convenience.\n\n{company_name}' },
        { days: 14, sfr: 'Compte en retard - Facture {numero}',       sen: 'Past due - Invoice {numero}',
          bfr: 'Bonjour {client_name},\n\nLa facture {numero} ({amount_due}) est maintenant en retard de {days_overdue} jours. Des intérêts peuvent s\'appliquer conformément à nos conditions.\n\nCommuniquez avec nous pour régulariser la situation.\n\n{company_name}',
          ben: 'Hello {client_name},\n\nInvoice {numero} ({amount_due}) is now {days_overdue} days past due. Interest charges may apply per our terms.\n\nPlease contact us to resolve this matter.\n\n{company_name}' },
        { days: 30, sfr: 'Dernier avis - Facture {numero}',           sen: 'Final notice - Invoice {numero}',
          bfr: 'Bonjour {client_name},\n\nCeci est un dernier avis concernant la facture {numero} ({amount_due}), maintenant en retard de {days_overdue} jours.\n\nSans règlement sous 7 jours, nous devrons transmettre ce dossier à notre service de recouvrement.\n\n{company_name}',
          ben: 'Hello {client_name},\n\nThis is a final notice regarding invoice {numero} ({amount_due}), now {days_overdue} days past due.\n\nIf payment is not received within 7 days, we will refer this matter to collections.\n\n{company_name}' },
        { days: 60, sfr: 'Mise en demeure - Facture {numero}',        sen: 'Collection notice - Invoice {numero}',
          bfr: 'Bonjour {client_name},\n\nMalgré nos rappels précédents, la facture {numero} ({amount_due}) demeure impayée depuis {days_overdue} jours.\n\nCe dossier sera remis à notre service juridique si aucun règlement n\'est effectué d\'ici 5 jours ouvrables.\n\n{company_name}',
          ben: 'Hello {client_name},\n\nDespite previous notices, invoice {numero} ({amount_due}) remains unpaid for {days_overdue} days.\n\nThis matter will be referred to our legal department if payment is not received within 5 business days.\n\n{company_name}' },
      ];
      const ins = database.prepare(
        `INSERT INTO reminder_steps (ladder_id, days_after_due, subject_fr, subject_en, body_fr, body_en, attach_pdf, include_payment_link)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`
      );
      for (const s of steps) ins.run(ladderId, s.days, s.sfr, s.sen, s.bfr, s.ben);
    },
  },
  {
    version: 15,
    description: 'Sprint 12 - Document Number Registry + Payment Plans',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS document_number_registry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_type TEXT NOT NULL,
        document_number TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(document_type, document_number)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_dnr_type ON document_number_registry(document_type)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS payment_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_invoice_id TEXT UNIQUE NOT NULL,
        total_installments INTEGER NOT NULL,
        cadence TEXT NOT NULL,
        start_date TEXT NOT NULL,
        use_pad INTEGER DEFAULT 0,
        status TEXT DEFAULT 'active',
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_pp_parent ON payment_plans(parent_invoice_id)`).run();
    },
  },
  {
    version: 16,
    description: 'Sprint 13 - Invoice Inventory Deductions',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS invoice_inventory_deductions (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL,
        invoice_numero TEXT,
        product_id TEXT NOT NULL,
        quantity REAL NOT NULL,
        revenue REAL DEFAULT 0,
        sale_date TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now','localtime')),
        UNIQUE(invoice_id, product_id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_iid_product ON invoice_inventory_deductions(product_id)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_iid_date ON invoice_inventory_deductions(sale_date)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_iid_invoice ON invoice_inventory_deductions(invoice_id)`).run();
    },
  },
  {
    version: 17,
    description: 'Sprint 15 - Bank match reason label',
    up: (database) => {
      try { database.prepare(`ALTER TABLE bank_transactions ADD COLUMN match_reason TEXT`).run(); } catch (_) {}
    },
  },
  {
    version: 18,
    description: 'Security sprint - durable cloud sync queue',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS sync_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        queued_at TEXT NOT NULL DEFAULT (datetime('now')),
        attempts INTEGER NOT NULL DEFAULT 0
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_sq_key ON sync_queue(key)`).run();
    },
  },
  {
    version: 19,
    description: 'Close Assurance - policies, sessions, register closures, exceptions, approvals',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS close_policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        location_id INTEGER,
        name TEXT NOT NULL DEFAULT 'default',
        blind_close_mode TEXT NOT NULL DEFAULT 'off',
        variance_per_register_cents INTEGER NOT NULL DEFAULT 100,
        variance_store_cents INTEGER NOT NULL DEFAULT 200,
        missing_required_checklist_rule TEXT NOT NULL DEFAULT 'inform',
        missing_pos_evidence_rule TEXT NOT NULL DEFAULT 'inform',
        missing_delivery_reconciliation_rule TEXT NOT NULL DEFAULT 'inform',
        manager_signoff_required INTEGER NOT NULL DEFAULT 0,
        approver_identity_method TEXT NOT NULL DEFAULT 'typed_name',
        denomination_mode TEXT NOT NULL DEFAULT 'total_only',
        shift_mode_enabled INTEGER NOT NULL DEFAULT 0,
        shift_signoff_required INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        CHECK (blind_close_mode IN ('off', 'register_blind', 'manager_reveal')),
        CHECK (denomination_mode IN ('total_only', 'denominations_optional', 'denominations_required')),
        CHECK (approver_identity_method IN ('typed_name', 'pin', 'cloud_user')),
        CHECK (missing_required_checklist_rule IN ('inform', 'require_reason', 'block')),
        CHECK (missing_pos_evidence_rule IN ('inform', 'require_reason', 'block')),
        CHECK (missing_delivery_reconciliation_rule IN ('inform', 'require_reason', 'block'))
      )`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS close_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date_key TEXT NOT NULL,
        shift_key TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        blind_close_mode TEXT NOT NULL DEFAULT 'off',
        policy_id INTEGER,
        prepared_by TEXT,
        submitted_at TEXT,
        approved_by TEXT,
        approved_at TEXT,
        reopened_by TEXT,
        reopened_at TEXT,
        reopen_reason TEXT,
        snapshot_id INTEGER,
        all_balanced INTEGER NOT NULL DEFAULT 0,
        warning_count INTEGER NOT NULL DEFAULT 0,
        blocker_count INTEGER NOT NULL DEFAULT 0,
        exception_summary_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (policy_id) REFERENCES close_policies(id),
        CHECK (status IN ('draft','submitted','approved','reopened','finalized'))
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_cs_date ON close_sessions(date_key)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_cs_status ON close_sessions(status)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS register_closures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        close_session_id INTEGER NOT NULL,
        register_key TEXT NOT NULL,
        register_label TEXT,
        cashier_id TEXT,
        cashier_name TEXT,
        float_cents INTEGER NOT NULL DEFAULT 0,
        pos_sales_cents INTEGER NOT NULL DEFAULT 0,
        pos_tps_cents INTEGER NOT NULL DEFAULT 0,
        pos_tvq_cents INTEGER NOT NULL DEFAULT 0,
        pos_delivery_cents INTEGER NOT NULL DEFAULT 0,
        terminal_cents INTEGER NOT NULL DEFAULT 0,
        deposits_cents INTEGER NOT NULL DEFAULT 0,
        final_cash_cents INTEGER NOT NULL DEFAULT 0,
        expected_in_register_cents INTEGER NOT NULL DEFAULT 0,
        expected_cash_cents INTEGER NOT NULL DEFAULT 0,
        physical_cash_cents INTEGER NOT NULL DEFAULT 0,
        variance_cents INTEGER NOT NULL DEFAULT 0,
        count_mode TEXT NOT NULL DEFAULT 'total_only',
        status TEXT NOT NULL DEFAULT 'draft',
        variance_reason_code TEXT,
        variance_reason_text TEXT,
        submitted_at TEXT,
        approved_at TEXT,
        FOREIGN KEY (close_session_id) REFERENCES close_sessions(id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_rc_session ON register_closures(close_session_id)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS close_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        close_session_id INTEGER NOT NULL,
        register_closure_id INTEGER,
        severity TEXT NOT NULL,
        exception_type TEXT NOT NULL,
        code TEXT NOT NULL,
        label_fr TEXT,
        label_en TEXT,
        payload_json TEXT,
        acknowledged_by TEXT,
        acknowledged_at TEXT,
        resolution_reason TEXT,
        FOREIGN KEY (close_session_id) REFERENCES close_sessions(id),
        CHECK (severity IN ('info','warning','blocker'))
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_ce_session ON close_exceptions(close_session_id)`).run();

      database.prepare(`CREATE TABLE IF NOT EXISTS close_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        close_session_id INTEGER NOT NULL,
        stage TEXT NOT NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT,
        approval_method TEXT,
        reason TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (close_session_id) REFERENCES close_sessions(id),
        CHECK (approval_method IN ('typed_name','pin','cloud_user'))
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_ca_session ON close_approvals(close_session_id)`).run();
    },
  },
  {
    version: 20,
    description: 'Close Assurance 2D - variance_register_rule column on close_policies',
    up: (database) => {
      try {
        database.prepare(`ALTER TABLE close_policies ADD COLUMN variance_register_rule TEXT NOT NULL DEFAULT 'require_reason'`).run();
      } catch (_) {}
    },
  },
  {
    version: 21,
    description: 'Close Assurance 3A - register_count_denominations table',
    up: (database) => {
      database.prepare(`
        CREATE TABLE IF NOT EXISTS register_count_denominations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          register_closure_id INTEGER NOT NULL,
          denomination_code TEXT NOT NULL,
          unit_value_cents INTEGER NOT NULL,
          quantity INTEGER NOT NULL DEFAULT 0,
          total_value_cents INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY (register_closure_id) REFERENCES register_closures(id)
        )
      `).run();
      database.prepare(`
        CREATE INDEX IF NOT EXISTS idx_rcd_closure ON register_count_denominations(register_closure_id)
      `).run();
      try {
        database.prepare(`ALTER TABLE close_policies ADD COLUMN denomination_mode TEXT NOT NULL DEFAULT 'total_only'`).run();
      } catch (_) {}
    },
  },
  {
    version: 22,
    description: 'Close Assurance 3B - safe_drop_events table',
    up: (database) => {
      database.prepare(`
        CREATE TABLE IF NOT EXISTS safe_drop_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          date_key TEXT NOT NULL,
          shift_key TEXT,
          register_closure_id INTEGER,
          amount_cents INTEGER NOT NULL,
          bag_reference TEXT,
          dropped_by TEXT NOT NULL,
          witnessed_by TEXT,
          event_timestamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          notes TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (register_closure_id) REFERENCES register_closures(id)
        )
      `).run();
      database.prepare(`
        CREATE INDEX IF NOT EXISTS idx_sde_date ON safe_drop_events(date_key)
      `).run();
    },
  },
  {
    version: 23,
    description: 'Close Assurance 3C - deposit_verifications table',
    up: (database) => {
      database.prepare(`
        -- Reserved for Sprint 6 bank reconciliation use.
        -- This table tracks actual bank deposit verification (safe-to-bank
        -- runs entered in Encaisse). It is NOT for the daily close's
        -- 'Deposits' field, which is a till-to-safe internal movement and
        -- is captured by safe_drop_events (Sub-Sprint 3B).
        CREATE TABLE IF NOT EXISTS deposit_verifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          close_session_id INTEGER,
          date_key TEXT NOT NULL,
          expected_amount_cents INTEGER NOT NULL,
          verified_amount_cents INTEGER,
          verified_date TEXT,
          verified_by TEXT,
          matched INTEGER NOT NULL DEFAULT 0,
          bank_transaction_id INTEGER,
          notes TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )
      `).run();
      database.prepare(`
        CREATE INDEX IF NOT EXISTS idx_dv_date ON deposit_verifications(date_key)
      `).run();
    },
  },
  {
    version: 24,
    description: 'Close Assurance 4A - local_users table',
    up: (database) => {
      database.prepare(`
        CREATE TABLE IF NOT EXISTS local_users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'cashier',
          pin_hash TEXT,
          pin_salt TEXT,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
          CHECK (role IN ('cashier','manager','owner'))
        )
      `).run();
      database.prepare(`
        CREATE INDEX IF NOT EXISTS idx_lu_active ON local_users(active)
      `).run();
    },
  },
  {
    version: 25,
    description: 'Close Assurance 5A - tender-aware reconciliation fields on register_closures',
    up: (database) => {
      const cols = [
        'paid_ins_cents INTEGER NOT NULL DEFAULT 0',
        'paid_outs_cents INTEGER NOT NULL DEFAULT 0',
        'cash_tips_paid_cents INTEGER NOT NULL DEFAULT 0',
        'till_transfers_in_cents INTEGER NOT NULL DEFAULT 0',
        'till_transfers_out_cents INTEGER NOT NULL DEFAULT 0',
        'gift_card_redemptions_cents INTEGER NOT NULL DEFAULT 0',
        'house_account_sales_cents INTEGER NOT NULL DEFAULT 0',
        "tender_mode TEXT NOT NULL DEFAULT 'simple'",
      ];
      cols.forEach(col => {
        database.prepare(`ALTER TABLE register_closures ADD COLUMN ${col}`).run();
      });
    },
  },
  {
    version: 26,
    description: 'Close Assurance 5B - shift close: is_final_shift + carry_forward_float_cents on close_sessions',
    up: (database) => {
      database.prepare(`ALTER TABLE close_sessions ADD COLUMN is_final_shift INTEGER NOT NULL DEFAULT 0`).run();
      database.prepare(`ALTER TABLE close_sessions ADD COLUMN carry_forward_float_cents INTEGER`).run();
    },
  },
  {
    version: 27,
    description: 'Close Assurance 5A fix - tender_mode_enabled on close_policies',
    up: (database) => {
      database.prepare(`ALTER TABLE close_policies ADD COLUMN tender_mode_enabled INTEGER NOT NULL DEFAULT 0`).run();
    },
  },
  {
    version: 28,
    description: 'Sprint 7B - Province-aware tax profiles',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS province_tax_profiles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        province_code TEXT NOT NULL UNIQUE,
        name_fr TEXT NOT NULL,
        name_en TEXT NOT NULL,
        gst_rate REAL NOT NULL DEFAULT 0,
        pst_rate REAL NOT NULL DEFAULT 0,
        hst_rate REAL NOT NULL DEFAULT 0,
        qst_rate REAL NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();

      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, gst_rate, qst_rate, is_default)
        VALUES ('QC', 'Québec', 'Quebec', 0.05, 0.09975, 1)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, hst_rate)
        VALUES ('ON', 'Ontario', 'Ontario', 0.13)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, gst_rate, pst_rate)
        VALUES ('BC', 'Colombie-Britannique', 'British Columbia', 0.05, 0.07)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, gst_rate)
        VALUES ('AB', 'Alberta', 'Alberta', 0.05)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, gst_rate, pst_rate)
        VALUES ('SK', 'Saskatchewan', 'Saskatchewan', 0.05, 0.06)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, gst_rate, pst_rate)
        VALUES ('MB', 'Manitoba', 'Manitoba', 0.05, 0.07)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, hst_rate)
        VALUES ('NB', 'Nouveau-Brunswick', 'New Brunswick', 0.15)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, hst_rate)
        VALUES ('NS', 'Nouvelle-Écosse', 'Nova Scotia', 0.15)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, hst_rate)
        VALUES ('NL', 'Terre-Neuve-et-Labrador', 'Newfoundland and Labrador', 0.15)`).run();
      database.prepare(`INSERT OR IGNORE INTO province_tax_profiles
        (province_code, name_fr, name_en, hst_rate)
        VALUES ('PE', 'Île-du-Prince-Édouard', 'Prince Edward Island', 0.15)`).run();

      database.prepare(`ALTER TABLE supplier_tax_profiles ADD COLUMN province_tax_profile_id INTEGER REFERENCES province_tax_profiles(id)`).run();
      database.prepare(`ALTER TABLE tax_calc_log ADD COLUMN province_tax_profile_id INTEGER`).run();
    },
  },
  {
    version: 29,
    description: 'Sprint 7C - Quebec tax registration table',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS tax_registration (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        location_id INTEGER,
        province_code TEXT NOT NULL DEFAULT 'QC',
        business_number TEXT,
        neq TEXT,
        tps_registered_at TEXT,
        tvq_registered_at TEXT,
        fiscal_year_end_month INTEGER NOT NULL DEFAULT 12,
        fiscal_year_end_day INTEGER NOT NULL DEFAULT 31,
        filing_frequency TEXT NOT NULL DEFAULT 'quarterly',
        first_filing_period TEXT,
        cra_contact TEXT,
        rq_contact TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        CHECK (filing_frequency IN ('monthly','quarterly','annual'))
      )`).run();
    },
  },
  {
    version: 30,
    description: 'Sprint 8A - Network compliance score table',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS network_compliance_score (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        location_id INTEGER NOT NULL,
        period TEXT NOT NULL,
        close_on_time REAL NOT NULL DEFAULT 0,
        deposit_reconciled REAL NOT NULL DEFAULT 0,
        royalty_data_complete REAL NOT NULL DEFAULT 0,
        documents_complete REAL NOT NULL DEFAULT 0,
        no_anomalies REAL NOT NULL DEFAULT 0,
        month_end_ready REAL NOT NULL DEFAULT 0,
        total_score REAL NOT NULL DEFAULT 0,
        computed_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(location_id, period)
      )`).run();
    },
  },
  {
    version: 31,
    description: 'Sprint 8B - Royalty exception queue table',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS royalty_exceptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        location_id INTEGER NOT NULL,
        exception_type TEXT NOT NULL,
        period TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'warning',
        description_fr TEXT NOT NULL DEFAULT '',
        description_en TEXT NOT NULL DEFAULT '',
        amount_at_risk REAL,
        days_overdue INTEGER,
        invoice_ref TEXT,
        acknowledged_at TEXT,
        acknowledged_by TEXT,
        resolved_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(location_id, period, exception_type)
      )`).run();
    },
  },
  {
    version: 32,
    description: 'Sprint 8E - Franchise onboarding packets',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS franchise_onboarding_packets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        franchisor_org_id TEXT NOT NULL DEFAULT '',
        packet_name TEXT NOT NULL,
        setup_checklist_json TEXT,
        required_docs_list_json TEXT,
        opening_chart_template_id INTEGER,
        royalty_profile_template_id INTEGER,
        close_checklist_template_id INTEGER,
        reporting_cadence TEXT NOT NULL DEFAULT 'monthly',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE TABLE IF NOT EXISTS franchise_location_onboarding (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        location_id INTEGER NOT NULL,
        packet_id INTEGER NOT NULL,
        checklist_json TEXT,
        royalty_rate REAL,
        ad_rate REAL,
        reporting_cadence TEXT NOT NULL DEFAULT 'monthly',
        applied_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(location_id)
      )`).run();
    },
  },
  {
    version: 33,
    description: 'Fix forecast_products FTS5 delete/update triggers - the v7 fix left the ' +
      'external-content-style special "delete" command (INSERT INTO fts(fts,rowid,cols...) ' +
      'VALUES(\'delete\',...)) on a table that was switched to a plain (non-external-content) ' +
      'FTS5 table. That special command form only works with content=\'\' or content=<table> ' +
      'tables; on a plain table it throws SQLITE_ERROR ("SQL logic error") on every DELETE or ' +
      'UPDATE against forecast_products, which is why forecast:clearAll (used by "Clear demo ' +
      'data") and any product deletion have been failing.',
    up: (database) => {
      // Always drop the broken triggers - DROP ... IF EXISTS is safe on any schema.
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_update`).run();
      database.prepare(`DROP TRIGGER IF EXISTS fts_fp_delete`).run();

      // Only rebuild if BOTH the base table and its FTS index exist. Partial schemas
      // (test fixtures, restored backups, installs that never created the forecast
      // module) must not abort startup - runMigrations rethrows, and a throw here
      // would leave the app unable to open its database at all.
      const has = (name) => !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?`
      ).get(name);

      if (!has('forecast_products') || !has('fts_forecast_products')) return;

      // Plain rowid-based delete - correct for a non-external-content FTS5 table.
      database.prepare(`CREATE TRIGGER fts_fp_delete AFTER DELETE ON forecast_products BEGIN
        DELETE FROM fts_forecast_products WHERE rowid IN (
          SELECT rowid FROM fts_forecast_products WHERE fp_id = old.id
        );
      END`).run();
      database.prepare(`CREATE TRIGGER fts_fp_update AFTER UPDATE ON forecast_products BEGIN
        DELETE FROM fts_forecast_products WHERE rowid IN (
          SELECT rowid FROM fts_forecast_products WHERE fp_id = old.id
        );
        INSERT INTO fts_forecast_products(fp_id, name, category)
          VALUES (new.id, new.name, COALESCE(new.category,''));
      END`).run();

      // Defensive rebuild: repopulate the index from forecast_products so any
      // install is consistent regardless of prior failed-trigger history.
      database.prepare(`DELETE FROM fts_forecast_products`).run();
      database.prepare(`INSERT INTO fts_forecast_products(fp_id, name, category)
        SELECT id, name, COALESCE(category,'') FROM forecast_products`).run();
    },
  },
  {
    version: 34,
    description: 'Add 1050 Undeposited funds - receipts collected but not yet at the bank. '
      + 'Invoice payments taken in cash land here rather than in 1010, which would claim '
      + 'the money is already in the bank account.',
    up: (database) => {
      const has = database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!has) return;
      database.prepare(
        `INSERT OR IGNORE INTO chart_of_accounts
           (account_number, name_fr, name_en, type, is_contra, is_simplified, tax_hint, is_system)
         VALUES ('1050', 'Encaisse - depots en transit', 'Undeposited funds', 'asset', 0, 0, NULL, 0)`
      ).run();
    },
  },
  {
    version: 35,
    description: 'Add tps_paid / tvq_paid to bank_transactions. Categorizing a bank line now '
      + 'captures the tax portion, so input tax credits can come from the ledger instead of '
      + 'only from hand-entered monthly P&L bills.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(bank_transactions)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('tps_paid')) {
        database.prepare(`ALTER TABLE bank_transactions ADD COLUMN tps_paid REAL`).run();
      }
      if (!cols.includes('tvq_paid')) {
        database.prepare(`ALTER TABLE bank_transactions ADD COLUMN tvq_paid REAL`).run();
      }
    },
  },
  {
    version: 36,
    description: 'Add 3400 Opening balance equity. A bank account\'s opening balance lived only '
      + 'on bank_accounts and never reached the ledger, so the balance sheet showed cash of just '
      + 'the period activity. The offsetting side of an opening balance goes here until an '
      + 'accountant reclassifies it.',
    up: (database) => {
      const has = database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!has) return;
      database.prepare(
        `INSERT OR IGNORE INTO chart_of_accounts
           (account_number, name_fr, name_en, type, is_contra, is_simplified, tax_hint, is_system)
         VALUES ('3400', 'Solde d''ouverture (capitaux)', 'Opening balance equity', 'equity', 0, 0, NULL, 0)`
      ).run();
    },
  },
  {
    version: 37,
    description: 'Append-only enforcement at the database level. audit_log and posted journal '
      + 'lines were append-only by convention only - the functions merely never updated them - '
      + 'so any other code path, or a bug, could rewrite history silently. These triggers make '
      + 'the intent explicit and stop the accidental and casual paths. They cannot stop someone '
      + 'with direct file access, who can drop the trigger; only a server-held database can.',
    up: (database) => {
      const has = (t) => !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`
      ).get(t);

      // The audit trail is never edited by any code path.
      if (has('audit_log')) {
        database.prepare(`DROP TRIGGER IF EXISTS trg_audit_no_update`).run();
        database.prepare(`DROP TRIGGER IF EXISTS trg_audit_no_delete`).run();
        database.prepare(`CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log
          BEGIN SELECT RAISE(ABORT, 'ERR_AUDIT_LOG_IMMUTABLE'); END`).run();
        database.prepare(`CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_log
          BEGIN SELECT RAISE(ABORT, 'ERR_AUDIT_LOG_IMMUTABLE'); END`).run();
      }

      // A daily snapshot is a point-in-time record; altering one is the thing
      // worth preventing. Deletion stays available because the demo reset needs
      // to clear them, and a missing snapshot leaves a visible gap.
      if (has('daily_snapshots')) {
        database.prepare(`DROP TRIGGER IF EXISTS trg_snapshot_no_update`).run();
        database.prepare(`CREATE TRIGGER trg_snapshot_no_update BEFORE UPDATE ON daily_snapshots
          BEGIN SELECT RAISE(ABORT, 'ERR_SNAPSHOT_IMMUTABLE'); END`).run();
      }

      // Lines of a POSTED entry are immutable - that is what makes an amount in
      // the ledger trustworthy. Drafts stay editable, and the demo seed data is
      // exempt so a demo reset still works.
      if (has('journal_lines') && has('journal_entries')) {
        const guard = (op) => `
          SELECT CASE WHEN (
            SELECT status FROM journal_entries WHERE id = OLD.entry_id
          ) = 'posted' AND COALESCE((
            SELECT source_type FROM journal_entries WHERE id = OLD.entry_id
          ), '') NOT IN ('demo', 'opening_balance')
          THEN RAISE(ABORT, 'ERR_POSTED_LINE_IMMUTABLE') END;`;
        database.prepare(`DROP TRIGGER IF EXISTS trg_jl_no_update_posted`).run();
        database.prepare(`DROP TRIGGER IF EXISTS trg_jl_no_delete_posted`).run();
        database.prepare(`CREATE TRIGGER trg_jl_no_update_posted BEFORE UPDATE ON journal_lines
          BEGIN ${guard('update')} END`).run();
        database.prepare(`CREATE TRIGGER trg_jl_no_delete_posted BEFORE DELETE ON journal_lines
          BEGIN ${guard('delete')} END`).run();
      }
    },
  },
  {
    version: 38,
    description: 'Box 101 of the FPZ-500 needs the taxable supplies figure, which was never '
      + 'stored. Collected tax was derived from daily register sales alone, so a business that '
      + 'invoices its customers rather than ringing them through a till reported zero tax '
      + 'collected and filed for a refund it was not owed.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(tax_periods)`).all().map(c => c.name);
      if (cols.length && !cols.includes('supplies')) {
        database.prepare(`ALTER TABLE tax_periods ADD COLUMN supplies REAL DEFAULT 0`).run();
      }
    },
  },
  {
    version: 39,
    description: 'Split the accounts a tax reviewer looks at hardest. 6800 lumped travel in with '
      + 'meals and entertainment, but only the meals half carries the 50% restriction on the '
      + 'deduction and on the input tax credit, and gifts are different again. One account for '
      + 'the three made the restricted figure impossible to read off the books.',
    up: (database) => {
      const hasTable = !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!hasTable) return;
      const cols = database.prepare(`PRAGMA table_info(chart_of_accounts)`).all().map(c => c.name);
      if (!cols.includes('account_number')) return;

      const has = (n) => !!database.prepare(
        `SELECT 1 FROM chart_of_accounts WHERE account_number=?`
      ).get(n);
      const ins = database.prepare(`INSERT OR IGNORE INTO chart_of_accounts
        (account_number, name_fr, name_en, type, is_contra, is_simplified, is_system, tax_hint)
        VALUES (?, ?, ?, ?, 0, 0, 1, 'both')`);

      const add = [
        ['6810', 'Repas et représentation (50%)', 'Meals and entertainment (50%)', 'expense'],
        ['6820', 'Cadeaux et dons',               'Gifts and donations',           'expense'],
        ['6830', 'Formation et congrès',          'Training and conferences',      'expense'],
      ];
      database.transaction(() => {
        for (const row of add) if (!has(row[0])) ins.run(...row);
        // 6800 keeps its number so nothing already posted to it moves, but its
        // name stops implying it covers meals.
        if (has('6800')) {
          database.prepare(
            `UPDATE chart_of_accounts SET name_fr=?, name_en=? WHERE account_number='6800'`
          ).run('Déplacements (transport, hébergement)', 'Travel (transport, lodging)');
        }
      })();
    },
  },
  {
    version: 40,
    description: 'Per-account input tax claim rate. Meals and entertainment carry a 50% limit on '
      + 'the input tax credit, and knowing to halve it by hand is exactly the kind of thing a new '
      + 'business owner does not know. The rate lives on the account, so choosing the account is '
      + 'the only decision anyone has to make.',
    up: (database) => {
      const hasTable = !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!hasTable) return;
      const cols = database.prepare(`PRAGMA table_info(chart_of_accounts)`).all().map(c => c.name);
      if (!cols.includes('itc_pct')) {
        database.prepare(`ALTER TABLE chart_of_accounts ADD COLUMN itc_pct INTEGER DEFAULT 100`).run();
      }
      database.prepare(`UPDATE chart_of_accounts SET itc_pct = 100 WHERE itc_pct IS NULL`).run();
      // The one restricted account the standard chart ships with. Anything else is
      // the operator's to set, with their accountant.
      database.prepare(`UPDATE chart_of_accounts SET itc_pct = 50 WHERE account_number = '6810'`).run();
    },
  },
  {
    version: 41,
    description: 'Flag purchases that belong on the balance sheet rather than the income statement. '
      + 'A laptop categorized to IT expenses deducts in full this year instead of over its life '
      + 'through CCA, and nothing in the app said a word about it. Adds computer equipment (class '
      + '50 has no home in the standard chart) and marks the expense accounts a capital purchase '
      + 'usually hides in.',
    up: (database) => {
      const hasTable = !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!hasTable) return;
      const cols = database.prepare(`PRAGMA table_info(chart_of_accounts)`).all().map(c => c.name);
      if (!cols.includes('capex_watch')) {
        database.prepare(`ALTER TABLE chart_of_accounts ADD COLUMN capex_watch INTEGER DEFAULT 0`).run();
      }

      const ins = database.prepare(`INSERT OR IGNORE INTO chart_of_accounts
        (account_number, name_fr, name_en, type, is_contra, is_simplified, is_system, tax_hint)
        VALUES (?, ?, ?, 'asset', ?, 0, 1, NULL)`);
      // Computer equipment is CCA class 50 and had nowhere to sit: the chart went
      // kitchen, leasehold, furniture, vehicles, and stopped.
      ins.run('1580', 'Matériel informatique', 'Computer equipment', 0);
      ins.run('1590', 'Amortissement cumulé - informatique', 'Accumulated depreciation - computer equipment', 1);

      // Only the accounts a capital purchase actually hides in. Flagging every
      // large expense would fire on rent and payroll every month and be ignored.
      const watch = ['6200', '6210', '6530', '6600', '6610'];
      const upd = database.prepare(`UPDATE chart_of_accounts SET capex_watch = 1 WHERE account_number = ?`);
      database.transaction(() => { for (const n of watch) upd.run(n); })();
    },
  },
  {
    version: 42,
    description: 'CCA classes a manufacturer needs. The seed covered equipment, vehicles, small '
      + 'tools, leasehold improvements and computers, which is a restaurant\'s list. Anyone who '
      + 'makes a product had nowhere to put the machinery that makes it.',
    up: (database) => {
      const hasTable = !!database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='cca_class_rates'`
      ).get();
      if (!hasTable) return;
      const ins = database.prepare(
        `INSERT OR IGNORE INTO cca_class_rates (class, rate, method, description_fr, description_en, first_year_rule, effective_from)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      database.transaction(() => {
        ins.run('1',    0.04, 'declining', 'Batiments (4%)',                      'Buildings (4%)',                             'half_year', '2024-01-01');
        ins.run('14.1', 0.05, 'declining', 'Achalandage et incorporels (5%)',     'Goodwill and intangibles (5%)',              'half_year', '2024-01-01');
        ins.run('43',   0.30, 'declining', 'Machinerie de fabrication (30%)',     'Manufacturing and processing machinery (30%)','half_year', '2024-01-01');
        ins.run('53',   0.50, 'declining', 'Machinerie de fabrication - acquise avant 2026 (50%)', 'Manufacturing machinery acquired before 2026 (50%)', 'half_year', '2024-01-01');
      })();
    },
  },
  {
    version: 43,
    description: 'Transfers between your own accounts. Paying a credit card off the chequing '
      + 'account is one movement of money that appears on two statements, and posting both sides '
      + 'records it twice. Marking one side a transfer keeps it in the reconciliation - the money '
      + 'really did leave - while leaving the entry to the other side.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(bank_transactions)`).all().map(c => c.name);
      if (cols.length && !cols.includes('is_transfer')) {
        database.prepare(`ALTER TABLE bank_transactions ADD COLUMN is_transfer INTEGER DEFAULT 0`).run();
      }
    },
  },
  {
    version: 44,
    description: 'Quantity and unit cost on supplier bills. Goods bought to resell arrive as a '
      + 'number of cases at a price, not just a total, and the unit cost is what a selling margin '
      + 'is worked out from. Both are optional; a bill for a service leaves them empty.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(supplier_bills)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('quantity')) database.prepare(`ALTER TABLE supplier_bills ADD COLUMN quantity REAL`).run();
      if (!cols.includes('unit_cost')) database.prepare(`ALTER TABLE supplier_bills ADD COLUMN unit_cost REAL`).run();
    },
  },
  {
    version: 45,
    description: 'Which account a bill was paid from when it is marked paid by hand. The payment '
      + 'used to be posted against a fixed cash account whatever the bill was really paid with; '
      + 'a card-paid bill understated the card and overstated cash.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(supplier_bills)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('paid_from_bank_account_id')) {
        database.prepare(`ALTER TABLE supplier_bills ADD COLUMN paid_from_bank_account_id INTEGER`).run();
      }
    },
  },
  {
    version: 46,
    description: 'Where a statement closing balance came from. A CSV carries no closing balance, '
      + 'so an import with the optional field left blank stored 0, and a reconciliation could never '
      + 'clear: a real zero and a missing figure looked the same.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(bank_statements)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('ending_balance_source')) {
        database.prepare(`ALTER TABLE bank_statements ADD COLUMN ending_balance_source TEXT`).run();
      }
    },
  },
  {
    version: 47,
    description: 'The balance a statement file says the account opened on, in cents. A first import '
      + 'fills an empty opening balance from it, but never overwrites one somebody typed, so an '
      + 'opening entered wrongly left a variance with nothing on screen to say why.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(bank_statements)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('file_opening_cents')) {
        database.prepare(`ALTER TABLE bank_statements ADD COLUMN file_opening_cents INTEGER`).run();
      }
    },
  },
  {
    version: 48,
    description: 'Fiscal years closed by the operator. Closing a year locks its months and records '
      + 'the profit it ended on; retained earnings for earlier years are worked out from the '
      + 'ledger rather than posted, so no report has to skip a closing entry.',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS fiscal_year_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fy_start TEXT NOT NULL,
        fy_end TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'closed',
        net_income_cents INTEGER NOT NULL DEFAULT 0,
        closed_at TEXT,
        reopened_at TEXT,
        reopen_reason TEXT
      )`).run();
    },
  },
  {
    version: 49,
    description: 'Bad debts expense account (6430). An invoice written off as uncollectible '
      + 'moves its unpaid balance, less the GST/QST recovered, to this account.',
    up: (database) => {
      const hasTable = database.prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!hasTable) return;
      database.prepare(`INSERT OR IGNORE INTO chart_of_accounts
        (account_number, name_fr, name_en, type, is_contra, is_simplified, is_system, tax_hint)
        VALUES ('6430', 'Mauvaises créances', 'Bad debts', 'expense', 0, 0, 1, 'both')`).run();
    },
  },
  {
    version: 50,
    description: 'Cheque register: cheques written and received, posted when written or recorded, '
      + 'and linked to the statement line where they clear so the bank side posts nothing twice.',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS cheques (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL,
        cheque_number TEXT,
        cheque_date TEXT NOT NULL,
        party_name TEXT,
        amount_cents INTEGER NOT NULL,
        bank_account_id INTEGER,
        coa_account_id INTEGER,
        tps_cents INTEGER NOT NULL DEFAULT 0,
        tvq_cents INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'account',
        bill_ids TEXT,
        invoice_refs TEXT,
        payment_ids TEXT,
        memo TEXT,
        status TEXT NOT NULL DEFAULT 'outstanding',
        bank_transaction_id INTEGER,
        cleared_date TEXT,
        journal_entry_id INTEGER,
        void_reason TEXT,
        voided_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_cheques_account_status ON cheques(bank_account_id, status)`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_cheques_tx ON cheques(bank_transaction_id)`).run();
    },
  },
  {
    version: 51,
    // A backup written before this version restores straight into it: the table
    // is rebuilt from the restored lists (see restoreAllTablesFromBackup).
    restoreSafe: true,
    description: 'Documents table: invoices and credit notes stored one row each (the kv_store lists stay as a mirror), '
      + 'imported from the existing lists in their order.',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS documents (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        numero TEXT,
        client_id TEXT,
        statut TEXT,
        doc_date TEXT,
        total_cents INTEGER,
        doc TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (kind, id)
      )`).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_documents_kind_position ON documents(kind, position)`).run();
      importDocumentsFromKv(database);
    },
  },
  {
    version: 52,
    // Purely additive columns: a backup written before this version restores
    // straight into it (missing columns take their defaults).
    restoreSafe: true,
    description: 'Ingredient pack pricing (price of a case/box/bag and what it holds), to-verify flag, '
      + 'and recipe selling price.',
    up: (database) => {
      const addColumns = (table, defs) => {
        const cols = database.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        if (cols.length === 0) return; // table not present (minimal test schemas)
        for (const [name, ddl] of defs) {
          if (!cols.includes(name)) database.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`).run();
        }
      };
      addColumns('ingredients', [
        ['pack_price_cents', 'INTEGER'],
        ['pack_qty', 'REAL'],
        ['pack_unit', 'TEXT'],
        ['pack_label', 'TEXT'],
        ['needs_verify', 'INTEGER NOT NULL DEFAULT 0'],
      ]);
      addColumns('recipes', [['sell_price_cents', 'INTEGER']]);
    },
  },
  {
    version: 53,
    // Purely additive: a new table. A backup written before this version restores
    // straight into it (the table is simply empty).
    restoreSafe: true,
    description: 'Bill inbox: messages pulled down from the cloud, waiting to be turned into a bill.',
    up: (database) => {
      database.prepare(`CREATE TABLE IF NOT EXISTS inbox_items (
        id TEXT PRIMARY KEY,
        received_at TEXT NOT NULL,
        from_address TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        files TEXT NOT NULL DEFAULT '[]',
        skipped INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','filed','dismissed')),
        bill_id INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        handled_at TEXT
      )`).run();
    },
  },
  {
    version: 54,
    // Additive: one empty column and a trigger. Rows from an older backup fit as they are.
    restoreSafe: true,
    description: 'A filed GST/QST period keeps the figures it was filed with. "Mark as filed" only '
      + 'set a status: the figures could still be overwritten. The period now stores what was '
      + 'filed, and the database refuses a change to it.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(tax_periods)`).all().map(c => c.name);
      if (!cols.length) return;
      if (!cols.includes('snapshot_json')) {
        database.prepare(`ALTER TABLE tax_periods ADD COLUMN snapshot_json TEXT`).run();
      }
      // The confirmation number, the payment date and the notes can still be
      // filled in after filing; the figures, the dates and the status cannot.
      database.prepare(`CREATE TRIGGER IF NOT EXISTS tax_periods_filed_frozen
        BEFORE UPDATE ON tax_periods
        FOR EACH ROW WHEN OLD.status = 'filed' AND (
             NEW.status        IS NOT OLD.status
          OR NEW.period_type   IS NOT OLD.period_type
          OR NEW.period_start  IS NOT OLD.period_start
          OR NEW.period_end    IS NOT OLD.period_end
          OR NEW.tps_collected IS NOT OLD.tps_collected
          OR NEW.tvq_collected IS NOT OLD.tvq_collected
          OR NEW.tps_cti       IS NOT OLD.tps_cti
          OR NEW.tvq_rti       IS NOT OLD.tvq_rti
          OR NEW.net_tps_owed  IS NOT OLD.net_tps_owed
          OR NEW.net_tvq_owed  IS NOT OLD.net_tvq_owed
          OR NEW.supplies      IS NOT OLD.supplies
          OR NEW.filed_at      IS NOT OLD.filed_at
          OR NEW.snapshot_json IS NOT OLD.snapshot_json
        )
        BEGIN
          SELECT RAISE(ABORT, 'A filed tax period cannot be changed');
        END`).run();
    },
  },
  {
    version: 55,
    // Additive: one empty column, an index and up to four accounts. Rows from an older backup fit as they are.
    restoreSafe: true,
    description: 'A closed day can be posted to the ledger. The accounts its entry uses are found by a key '
      + '(system_key), not by a number the owner may have given to something else; four accounts are '
      + 'added for the money in transit and the cash variance.',
    up: (database) => {
      const has = database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (!has) return;
      const cols = database.prepare(`PRAGMA table_info(chart_of_accounts)`).all().map(c => c.name);
      if (!cols.includes('system_key')) {
        database.prepare(`ALTER TABLE chart_of_accounts ADD COLUMN system_key TEXT`).run();
      }
      database.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_coa_system_key
        ON chart_of_accounts(system_key) WHERE system_key IS NOT NULL`).run();

      ensureCloseAccounts(database);
    },
  },
  {
    version: 56,
    // Additive: one new, empty table. An older backup simply has no rows for it.
    restoreSafe: true,
    description: 'The history of the cloud backups this computer sent: when, how large, and whether each one '
      + 'reached the cloud. No key, no code and no link is ever written here.',
    up: (database) => {
      database.prepare(`
        CREATE TABLE IF NOT EXISTS cloud_backup_log (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at     TEXT NOT NULL,
          finished_at    TEXT,
          status         TEXT NOT NULL,
          reason         TEXT,
          error          TEXT,
          backup_id      TEXT,
          size_bytes     INTEGER,
          sha256         TEXT,
          content_sha256 TEXT,
          files_sent     INTEGER NOT NULL DEFAULT 0,
          files_failed   INTEGER NOT NULL DEFAULT 0
        )
      `).run();
      database.prepare(`CREATE INDEX IF NOT EXISTS idx_cloud_backup_log_started ON cloud_backup_log(started_at)`).run();
    },
  },
  {
    version: 57,
    // Additive: empty columns, a trigger and one account. Rows from an older backup fit as they are.
    restoreSafe: true,
    description: 'A GST/QST return that ties to the ledger: a period keeps where its figures came from, the '
      + 'instalments and rebates typed in, the changes it carried from returns already filed, and the entry '
      + 'that closed it to "Net sales tax payable". The database refuses a change to any of it once filed.',
    up: (database) => {
      const cols = database.prepare(`PRAGMA table_info(tax_periods)`).all().map(c => c.name);
      if (cols.length) {
        const add = (name, type) => {
          if (!cols.includes(name)) database.prepare(`ALTER TABLE tax_periods ADD COLUMN ${name} ${type}`).run();
        };
        // 'books' (the method before the ledger held the sales), 'ledger' or 'mixed'.
        add('basis', 'TEXT');
        // The calculation the figures were worked out with (taxPeriod.mjs TAX_FORMULA).
        add('formula', 'TEXT');
        add('instalment_gst_cents', 'INTEGER NOT NULL DEFAULT 0');
        add('instalment_qst_cents', 'INTEGER NOT NULL DEFAULT 0');
        add('rebate_gst_cents', 'INTEGER NOT NULL DEFAULT 0');
        add('rebate_qst_cents', 'INTEGER NOT NULL DEFAULT 0');
        // The period's own figures, in cents, before anything carried from another return.
        add('own_json', 'TEXT');
        // What this return carried from returns already filed, in cents.
        add('adjust_json', 'TEXT');
        // Differences of this (filed) return the owner reported another way. Not frozen.
        add('settled_json', 'TEXT');
        database.prepare(`CREATE TRIGGER IF NOT EXISTS tax_periods_filed_frozen_ledger
          BEFORE UPDATE ON tax_periods
          FOR EACH ROW WHEN OLD.status = 'filed' AND (
               NEW.basis                IS NOT OLD.basis
            OR NEW.formula              IS NOT OLD.formula
            OR NEW.instalment_gst_cents IS NOT OLD.instalment_gst_cents
            OR NEW.instalment_qst_cents IS NOT OLD.instalment_qst_cents
            OR NEW.rebate_gst_cents     IS NOT OLD.rebate_gst_cents
            OR NEW.rebate_qst_cents     IS NOT OLD.rebate_qst_cents
            OR NEW.own_json             IS NOT OLD.own_json
            OR NEW.adjust_json          IS NOT OLD.adjust_json
            OR NEW.journal_entry_id     IS NOT OLD.journal_entry_id
          )
          BEGIN
            SELECT RAISE(ABORT, 'A filed tax period cannot be changed');
          END`).run();
      }
      const hasChart = database.prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table' AND name='chart_of_accounts'`
      ).get();
      if (hasChart) ensureTaxAccounts(database);
    },
  },
  {
    version: 58,
    // Additive: two columns with a default. Rows from an older backup fit as they are.
    restoreSafe: true,
    description: 'The package for the accountant: an account carries a GIFI code (CRA guide RC4088), seeded '
      + 'on the standard accounts that still carry their standard name, and a journal entry says what kind '
      + 'it is (normal, adjusting, import).',
    up: (database) => {
      const has = (table) => database.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table);
      const columns = (table) => database.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (has('chart_of_accounts')) {
        if (!columns('chart_of_accounts').includes('gifi_code')) {
          database.prepare(`ALTER TABLE chart_of_accounts ADD COLUMN gifi_code TEXT`).run();
        }
        const seed = database.prepare(
          `UPDATE chart_of_accounts SET gifi_code=? WHERE account_number=? AND name_fr=? AND gifi_code IS NULL`
        );
        for (const [number, name, code] of GIFI_STANDARD) seed.run(code, number, name);
      }
      if (has('journal_entries') && !columns('journal_entries').includes('entry_kind')) {
        database.prepare(`ALTER TABLE journal_entries ADD COLUMN entry_kind TEXT NOT NULL DEFAULT 'normal'`).run();
      }
    },
  },
  {
    version: 59,
    // Additive: empty columns and one key on an account. Rows from an older backup fit as they are.
    restoreSafe: true,
    description: 'Book depreciation: an asset says how it is depreciated in the books (method, life in months, '
      + 'the account that collects it), apart from its tax class, and the depreciation expense account carries a key.',
    up: (database) => {
      const has = (table) => database.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table);
      if (has('assets')) {
        const cols = database.prepare(`PRAGMA table_info(assets)`).all().map(c => c.name);
        const add = (name, type) => { if (!cols.includes(name)) database.prepare(`ALTER TABLE assets ADD COLUMN ${name} ${type}`).run(); };
        add('book_method', 'TEXT');
        add('book_life_months', 'INTEGER');
        add('accumulated_account_id', 'INTEGER');
      }
      if (has('chart_of_accounts')) {
        // src/utils/depreciation.mjs (DEPRECIATION_EXPENSE) names the same key and number.
        database.prepare(
          `UPDATE chart_of_accounts SET system_key='depreciation_expense'
            WHERE account_number='6700' AND type='expense' AND system_key IS NULL
              AND NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE system_key='depreciation_expense')`
        ).run();
      }
    },
  },
];

// kv_store keys that hold a whole list of documents, and the kind each one is
// stored under in the documents table. One definition for every reader and writer.
const DOCUMENT_KINDS = { 'dicann-fac-factures': 'facture', 'dicann-fac-creditnotes': 'creditnote' };

// The lookup columns copied out of a document. The document itself is stored
// untouched; these exist only so rows can be found without parsing every one.
function documentColumns(doc) {
  const text = (v) => (v === undefined || v === null ? null : String(v));
  const total = doc && doc.totauxCents && doc.totauxCents.total;
  return {
    id: String(doc.id),
    numero: text(doc.numero),
    client_id: text(doc.clientId),
    statut: text(doc.statut),
    doc_date: text(doc.date),
    total_cents: typeof total === 'number' && Number.isFinite(total) ? Math.round(total) : null,
  };
}

// A list can be stored as rows only when it is an array of objects with distinct,
// usable ids. Anything else is left alone (the kv_store copy keeps it).
function isStorableDocumentList(list) {
  if (!Array.isArray(list)) return false;
  const seen = new Set();
  for (const d of list) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
    if (d.id === undefined || d.id === null || d.id === '') return false;
    const id = String(d.id);
    if (seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// Fills the documents table from the lists held in kv_store, in list order.
// Safe to repeat: a kind that already has rows is left alone unless `force` is
// set, which rebuilds the kind from the list (used after a restore). A missing,
// empty or malformed list imports nothing.
function importDocumentsFromKv(database, { force = false } = {}) {
  const insert = database.prepare(
    `INSERT INTO documents (kind, id, position, numero, client_id, statut, doc_date, total_cents, doc)
     VALUES (@kind, @id, @position, @numero, @client_id, @statut, @doc_date, @total_cents, @doc)`);
  for (const [key, kind] of Object.entries(DOCUMENT_KINDS)) {
    if (!force && database.prepare('SELECT 1 FROM documents WHERE kind = ? LIMIT 1').get(kind)) continue;
    if (force) database.prepare('DELETE FROM documents WHERE kind = ?').run(kind);
    const row = database.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
    let list = null;
    try { list = row ? JSON.parse(row.value) : null; } catch (_) { list = null; }
    if (!isStorableDocumentList(list)) continue;
    list.forEach((doc, position) => {
      insert.run({ kind, position, ...documentColumns(doc), doc: JSON.stringify(doc) });
    });
  }
}

// Runs all pending migrations in ascending version order.
// If any migration fails the error is re-thrown.
function runMigrations(database) {
  const currentVersion = database.pragma('user_version', { simple: true });
  const pending = MIGRATIONS
    .filter(m => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);

  if (pending.length === 0) return;

  for (const migration of pending) {
    try {
      database.transaction(() => {
        migration.up(database);
        database.pragma(`user_version = ${migration.version}`);
      })();
    } catch (err) {
      const msg = `[DB] Migration v${migration.version} FAILED: ${err.message}`;
      throw new Error(msg);
    }
  }
}

module.exports = { MIGRATIONS, runMigrations, DOCUMENT_KINDS, documentColumns, isStorableDocumentList, importDocumentsFromKv, ensureCloseAccounts, ensureTaxAccounts, GIFI_STANDARD };
