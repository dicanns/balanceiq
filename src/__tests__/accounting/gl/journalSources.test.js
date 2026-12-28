/**
 * JRNL-001  only entries the Journal owns can be reversed from it
 * JRNL-002  the main process applies the same rule, with a lookup it really has
 * JRNL-003  every source BalanceIQ writes has a label in both languages
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { reversibleInJournal, MANUAL_SOURCE_LABELS, SYSTEM_SOURCE_LABELS, sourceLabel, sourceUndoHint } from '../../../utils/journalSources.mjs';

const MAIN = fs.readFileSync(path.resolve(__dirname, '../../../../main.js'), 'utf8');

describe('JRNL-001 what the Journal may reverse', () => {
  it('hand-typed entries and the bookkeeper opening balances, not document entries', () => {
    expect(reversibleInJournal({ source_type: 'manual', source_id: null })).toBe(true);
    expect(reversibleInJournal({ source_type: null, source_id: null })).toBe(true);
    expect(reversibleInJournal({ source_type: 'opening_adjustment', source_id: 'opening:2026-10-31:1' })).toBe(true);
    // A hand-typed entry given a label in the form has no document behind it.
    expect(reversibleInJournal({ source_type: 'invoice', source_id: null })).toBe(true);
    for (const t of ['invoice', 'payment', 'supplier_bill', 'bank_tx', 'cheque', 'bank_opening']) {
      expect(reversibleInJournal({ source_type: t, source_id: '42' })).toBe(false);
    }
    expect(reversibleInJournal(null)).toBe(false);
  });
});

describe('JRNL-002 main process', () => {
  it('guards reverse and correct with the shared rule and never calls a function it does not import', () => {
    expect(MAIN).toMatch(/ipcMain\.handle\('ledger:entry:reverse'[^\n]*assertManualEntry\(id\)/);
    expect(MAIN).toMatch(/ipcMain\.handle\('ledger:entry:correct'[^\n]*assertManualEntry\(id\)/);
    expect(MAIN).toMatch(/reversibleInJournal/);
    expect(MAIN).not.toMatch(/\bgetDb\(\)/);
  });
});

describe('JRNL-003 the Journal names every source', () => {
  const DB = fs.readFileSync(path.resolve(__dirname, '../../../db/database.js'), 'utf8');
  // Every source the code gives an entry it writes: source_type: 'x', sourceType: 'x', source_type = 'x'.
  const written = new Set();
  for (const src of [DB, MAIN]) {
    for (const m of src.matchAll(/(?:source_type|sourceType)\s*[:=]\s*'([a-z_]+)'/g)) written.add(m[1]);
  }

  it('finds the sources the code writes', () => {
    for (const t of ['invoice', 'credit_note', 'payment', 'supplier_bill', 'supplier_bill_payment', 'cheque', 'bank_tx']) {
      expect(written.has(t), t).toBe(true);
    }
  });

  it('each one has a French and an English label, never the internal name', () => {
    for (const t of written) {
      for (const lang of ['fr', 'en']) {
        const label = sourceLabel(t, lang);
        expect(label, `${t} ${lang}`).toBeTruthy();
        expect(label, `${t} ${lang}`).not.toBe(t);
        expect(label).not.toMatch(/_/);
      }
    }
  });

  it('a label is defined once, with both languages', () => {
    for (const key of Object.keys(SYSTEM_SOURCE_LABELS)) expect(MANUAL_SOURCE_LABELS[key], key).toBeUndefined();
    for (const entry of [...Object.values(MANUAL_SOURCE_LABELS), ...Object.values(SYSTEM_SOURCE_LABELS)]) {
      expect(entry.fr && entry.en).toBeTruthy();
    }
  });

  it('a source nobody named is shown as it is, never blank', () => {
    expect(sourceLabel('something_new', 'fr')).toBe('something_new');
    expect(sourceLabel(null, 'en')).toBe('');
  });

  it('the undo hint names the real document for the sources the code writes', () => {
    expect(sourceUndoHint('supplier_bill', 'en')).toBe('Undo from the bill');
    expect(sourceUndoHint('payment', 'en')).toBe('Undo from the invoice payment');
    expect(sourceUndoHint('credit_note', 'fr')).toBe('À annuler depuis la note de crédit');
    expect(sourceUndoHint('cheque', 'fr')).toBe('À annuler depuis le chèque');
    expect(sourceUndoHint('unknown', 'en')).toBe('Undo from the source document');
  });
});
