/**
 * CHAIN: there is one migration list, and it is the one customers received.
 *   CHAIN-001  the app runs the very list the tests build their databases from
 *   CHAIN-002  a database upgraded in two steps ends with the same structure as one built in one go
 *   CHAIN-003  the text is the customers' text (accents kept, reminder texts filled in)
 *
 * The list existed twice. The app ran the copy in database.js; the tests built
 * their schema from migrations.js, and the two had drifted, so a test could pass
 * on a database no customer has.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { buildAccountingDb, buildPreLedgerDb } from '../helpers/testSchema.js';

const require = createRequire(import.meta.url);
const chain = require('../../../db/migrations.js');
const dbMod = require('../../../db/database.js');

const structure = (db) => db.prepare(
  `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
).all();

describe('CHAIN-001 one list', () => {
  it('database.js exposes the same array object as migrations.js', () => {
    expect(dbMod.MIGRATIONS).toBe(chain.MIGRATIONS);
    expect(dbMod.latestSchemaVersion()).toBe(Math.max(...chain.MIGRATIONS.map(m => m.version)));
  });

  it('every version from 1 to the latest is there once', () => {
    const versions = chain.MIGRATIONS.map(m => m.version).sort((a, b) => a - b);
    expect(versions).toEqual(versions.map((_, i) => i + 1));
  });
});

describe('CHAIN-002 upgrade path', () => {
  it('stopping at version 8 and upgrading again gives the same structure and the same chart', () => {
    // Both start from the same version 7 database.
    const oneGo = buildPreLedgerDb();
    chain.runMigrations(oneGo);

    const twoSteps = buildPreLedgerDb();
    expect(twoSteps.pragma('user_version', { simple: true })).toBe(7);
    twoSteps.transaction(() => {
      chain.MIGRATIONS.find(m => m.version === 8).up(twoSteps);
      twoSteps.pragma('user_version = 8');
    })();
    chain.runMigrations(twoSteps);

    expect(twoSteps.pragma('user_version', { simple: true })).toBe(oneGo.pragma('user_version', { simple: true }));
    expect(structure(twoSteps)).toEqual(structure(oneGo));
    const coa = (db) => db.prepare(`SELECT account_number, name_fr, name_en, type FROM chart_of_accounts ORDER BY account_number`).all();
    expect(coa(twoSteps)).toEqual(coa(oneGo));
    oneGo.close(); twoSteps.close();
  });
});

describe("CHAIN-003 the customers' text", () => {
  it('account names keep their accents', () => {
    const db = buildAccountingDb();
    const name = (n) => db.prepare(`SELECT name_fr FROM chart_of_accounts WHERE account_number = ?`).get(n)?.name_fr;
    expect(name('1010')).toBe('Encaisse (banque opération)');
    expect(name('1400')).toBe('TPS à recevoir (CTI)');
    expect(name('1510')).toBe('Amortissement cumulé - équipement');
    db.close();
  });

  it('the default reminder ladder comes with its message texts', () => {
    const db = buildAccountingDb();
    const steps = db.prepare(`SELECT * FROM reminder_steps ORDER BY 1`).all();
    expect(steps.length).toBeGreaterThanOrEqual(5);
    const texts = steps.flatMap(s => Object.values(s)).filter(v => typeof v === 'string');
    expect(texts.some(v => v.includes('Bonjour {client_name}'))).toBe(true);
    expect(texts.some(v => v.includes('Hello {client_name}'))).toBe(true);
    db.close();
  });
});
