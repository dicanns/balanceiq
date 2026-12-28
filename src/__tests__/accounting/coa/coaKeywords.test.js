/**
 * COA-KW: the account suggested for a category name is an account of the
 * standard chart, and the right one. The earlier table used another numbering:
 * rent went to 6210 (building repairs), wages to 6110 (Hydro-Quebec).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { buildAccountingDb } from '../helpers/testSchema.js';
import { COA_KEYWORDS, suggestAccountNumber } from '../../../utils/coaKeywords.mjs';

const chart = () => {
  const db = buildAccountingDb();
  const rows = db.prepare(`SELECT account_number, name_en, type FROM chart_of_accounts`).all();
  db.close();
  return Object.fromEntries(rows.map(r => [r.account_number, r]));
};

describe('COA-KW-001 every keyword points at an account that exists', () => {
  it('in the chart the tests build', () => {
    const byNumber = chart();
    for (const [keyword, number] of COA_KEYWORDS) {
      expect(byNumber[number], `${keyword} -> ${number}`).toBeTruthy();
      expect(['cogs', 'expense']).toContain(byNumber[number].type);
    }
  });

  it('and in the chart the app seeds', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../db/migrations.js'), 'utf8');
    for (const number of new Set(COA_KEYWORDS.map(([, n]) => n))) {
      expect(src.includes(`['${number}',`), number).toBe(true);
    }
  });

  it('no keyword is listed twice', () => {
    const words = COA_KEYWORDS.map(([k]) => k);
    expect(new Set(words).size).toBe(words.length);
  });
});

describe('COA-KW-002 the suggestion is the right account', () => {
  const byNumber = chart();
  const nameOf = (label) => byNumber[suggestAccountNumber(label)]?.name_en;

  it('rent goes to Rent, not to building repairs', () => {
    expect(suggestAccountNumber('Loyer')).toBe('6100');
    expect(suggestAccountNumber('Rent - main location')).toBe('6100');
    expect(nameOf('Bail commercial')).toBe('Rent');
  });

  it('wages, utilities, insurance and fees land where their names say', () => {
    expect(nameOf('Salaires cuisine')).toMatch(/^Wages and benefits/);
    expect(nameOf('Hydro')).toMatch(/Hydro/);
    expect(nameOf('Gaz naturel')).toBe('Natural gas');
    expect(nameOf('Assurances')).toBe('Insurance');
    expect(nameOf('Assurance-emploi')).toBe('Employee benefits');
    expect(nameOf('Honoraires comptable')).toMatch(/^Professional fees/);
    expect(nameOf('Frais bancaires')).toBe('Bank charges');
    expect(nameOf('Publicité')).toBe('Advertising and marketing');
    expect(nameOf('Nourriture')).toBe('Purchases - food');
    expect(nameOf('Fournitures de bureau')).toBe('Office supplies');
    expect(nameOf('Entretien équipement')).toBe('Equipment maintenance and repairs');
    expect(nameOf('Divers')).toBe('Miscellaneous');
  });

  it('a name with no keyword, or no name, gets no suggestion', () => {
    expect(suggestAccountNumber('Zzz')).toBe(null);
    expect(suggestAccountNumber('')).toBe(null);
    expect(suggestAccountNumber(null)).toBe(null);
  });
});
