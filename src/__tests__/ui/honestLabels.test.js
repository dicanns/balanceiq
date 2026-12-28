/**
 * HONEST: the app does not promise what it does not do.
 *   HONEST-001  no claim that the cloud copy is a full sync or reaches any computer
 *   HONEST-002  a POS with no import behind it is not offered
 *   HONEST-003  the monthly export that does not balance is switched off
 *   HONEST-004  the IIF export says which QuickBooks it is for
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8');
const TRANSLATIONS = read('src/i18n/translations.js');
const APP = read('src/App.jsx');
const MAIN = read('main.js');
const LEDGER = read('src/components/GrandLivreTab.jsx');
const VAULT = read('src/components/VaultTab.jsx');
const ABOUT = read('src/components/SettingsAboutPanel.jsx');

describe('HONEST-001 cloud wording', () => {
  it('nothing says the data can be reached from any computer, or that Pro syncs it', () => {
    expect(TRANSLATIONS).not.toMatch(/n'importe quel ordinateur/i);
    expect(TRANSLATIONS).not.toMatch(/from any computer/i);
    expect(TRANSLATIONS).not.toMatch(/synchronise automatiquement|syncs automatically/i);
    for (const src of [TRANSLATIONS, VAULT, ABOUT]) {
      expect(src).not.toMatch(/synchronisation (cloud|infonuagique)|cloud sync\b/i);
    }
  });

  it('the vault does not describe an upload that does not exist', () => {
    expect(VAULT).not.toMatch(/AES-256/);
    expect(VAULT).toMatch(/They are not sent to the cloud/);
    expect(VAULT).toMatch(/Ils ne sont pas envoyés dans le cloud/);
  });

  it('the partial copy is described in both languages, and shown once signed in', () => {
    const notes = TRANSLATIONS.match(/cfgCloudPartialNote:/g) || [];
    expect(notes.length).toBe(2);
    expect(TRANSLATIONS).toMatch(/Le grand livre et la banque n'y sont pas encore/);
    expect(TRANSLATIONS).toMatch(/The ledger and bank are not in it yet/);
    expect(APP).toMatch(/T\.cfgCloudPartialNote/);
  });
});

describe('HONEST-002 POS list', () => {
  const m = /const POS_WITH_IMPORT=\[([^\]]*)\]/.exec(APP);
  const offered = m ? m[1].split(',').map(s => s.trim().replace(/'/g, '')) : [];

  it('every POS offered has a fetch branch in the main process', () => {
    expect(offered.length).toBeGreaterThan(0);
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('pos:fetchDailySales'"));
    const body = handler.slice(0, handler.indexOf("return { error: 'Unknown POS type' }"));
    for (const id of offered) expect(body.includes(`posType === '${id}'`), id).toBe(true);
    expect(body.includes("posType === 'maitred'")).toBe(false);
  });

  it("Maitre D' is not offered unless a key was already saved", () => {
    expect(offered).not.toContain('maitred');
    expect(APP).toMatch(/\.filter\(pos=>POS_WITH_IMPORT\.includes\(pos\.id\)\|\|!!posCredentials\?\.\[pos\.id\]\?\.connected\)/);
  });
});

describe('HONEST-003 monthly Acomba / Sage 50 export', () => {
  it('is switched off, and both buttons sit behind the switch', () => {
    expect(APP).toMatch(/const PL_ACCOUNTING_EXPORT_LIVE=false;/);
    const first = APP.indexOf('exportPLAcomba("acomba")');
    const gate = APP.lastIndexOf('PL_ACCOUNTING_EXPORT_LIVE&&(', first);
    expect(first).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(0);
    expect(first - gate).toBeLessThan(400);
  });
});

describe('HONEST-004 QuickBooks export', () => {
  it('is labelled QuickBooks Desktop everywhere', () => {
    for (const src of [LEDGER, TRANSLATIONS]) {
      expect(src).not.toMatch(/QuickBooks \(IIF\)/);
      expect(src).toMatch(/QuickBooks Desktop \(IIF\)/);
    }
  });
});
