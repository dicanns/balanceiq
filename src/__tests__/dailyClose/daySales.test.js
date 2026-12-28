/**
 * DAYSALES: one calculation of a day's sales, for every screen and the return.
 *   DAYSALES-001  a register with POS figures
 *   DAYSALES-002  a register with counted money only: the tax is taken out of it
 *   DAYSALES-003  a day closed by shift counts every shift once
 *   DAYSALES-004  the GST/QST return reads the same figures (shift mode, discounts, refunds)
 *   DAYSALES-005  no screen keeps a formula of its own
 *   DAYSALES-006  which months the correction changed
 *   DAYSALES-007  a period already saved or filed keeps its figures
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';
import { buildAccountingDb } from '../accounting/helpers/testSchema.js';
import {
  salesForRegister, salesForDay, salesForDayDollars, registersOfDay,
  dayChangedByCorrection, monthsChangedByCorrection, GST_RATE, QST_RATE,
} from '../../utils/daySales.mjs';

const require = createRequire(import.meta.url);
const { taxPeriodCompute } = require('../../db/database.js');
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8');

describe('DAYSALES-001 POS figures', () => {
  it('net is POS sales less discounts and refunds, taxes are the POS own', () => {
    const r = salesForRegister({ posVentes: 1000, posTPS: 47.5, posTVQ: 94.76, posDiscounts: 30, posRefunds: 20, interac: 600, posLivraisons: 80 });
    expect(r).toMatchObject({ source: 'pos', gross: 100000, discounts: 3000, refunds: 2000, net: 95000, gst: 4750, qst: 9476, cards: 60000, deliveries: 8000 });
    // The total is what was collected: net sales plus the taxes.
    expect(r.total).toBe(95000 + 4750 + 9476);
  });

  it('with no tax typed, the rates apply to the taxable part of net', () => {
    const r = salesForRegister({ posVentes: 200, posNonTaxable: 50 });
    expect(r).toMatchObject({ net: 20000, nonTaxable: 5000, taxable: 15000, gst: 750, qst: 1496 });
  });

  it('POS sales of zero are zero sales, whatever sits in the drawer', () => {
    const r = salesForRegister({ posVentes: 0, float: 200, finalCash: 200, interac: 0 });
    expect(r).toMatchObject({ source: 'pos', net: 0, gst: 0, qst: 0, total: 0 });
  });

  it('a blank field is not a figure', () => {
    expect(salesForRegister({ posVentes: '', interac: null, finalCash: null }).source).toBe(null);
    expect(salesForRegister({ posVentes: null }).source).toBe(null);
    expect(salesForRegister(null).source).toBe(null);
  });
});

describe('DAYSALES-002 counted money', () => {
  it('$114.98 counted with no POS figures is $100.00 net, $5.00 GST and $9.98 QST', () => {
    const r = salesForRegister({ interac: 64.98, finalCash: 250, float: 200 });
    expect(r).toMatchObject({ source: 'counted', total: 11498, net: 10000, gst: 500, qst: 998 });
    expect(r.net + r.gst + r.qst).toBe(r.total);
  });

  it('counts the drops to the safe and the deliveries, and takes the float out', () => {
    const r = salesForRegister({ interac: 300, finalCash: 350, deposits: 400, livraisons: 99.75, float: 0 });
    expect(r.total).toBe(114975);
    expect(r).toMatchObject({ net: 100000, gst: 5000, qst: 9975 });
    expect(salesForRegister({ interac: 300, finalCash: 550, deposits: 400, livraisons: 99.75, float: 200 }).net).toBe(100000);
  });

  it('a cash count alone is not enough to report sales', () => {
    expect(salesForRegister({ finalCash: 200 }).source).toBe(null);
  });
});

describe('DAYSALES-003 the registers of a day', () => {
  const day = (net) => ({ posVentes: net, posTPS: net * GST_RATE, posTVQ: net * QST_RATE });

  it('a day closed by shift counts every shift, and each once', () => {
    const d = { cashes: [{ posVentes: null }], shiftCashes: { am: [day(400)], pm: [day(600), day(100)] } };
    expect(registersOfDay(d)).toHaveLength(3);
    const s = salesForDay(d);
    expect(s).toMatchObject({ source: 'pos', registers: 3, net: 110000, gst: 5500, qst: 10973 });
  });

  it('without shifts, the day own registers are used', () => {
    const d = { cashes: [day(400), day(100)], shiftCashes: {} };
    expect(salesForDay(d).net).toBe(50000);
  });

  it('registers with and without POS figures add up, each by its own rule', () => {
    const d = { cashes: [day(100), { interac: 114.98, finalCash: 0, float: 0 }] };
    const s = salesForDay(d);
    expect(s).toMatchObject({ source: 'mixed', registers: 2, net: 20000, gst: 1000 });
  });

  it('nothing typed gives zeros and no source', () => {
    for (const d of [null, undefined, {}, { cashes: [] }, { cashes: [{}] }, { cashes: 'x' }]) {
      expect(salesForDay(d)).toMatchObject({ source: null, registers: 0, net: 0, gst: 0, qst: 0, total: 0 });
    }
  });

  it('the dollar view is the cents view divided by 100', () => {
    const d = { cashes: [{ posVentes: 123.45, posTPS: 6.17, posTVQ: 12.31 }] };
    expect(salesForDayDollars(d)).toMatchObject({ net: 123.45, gst: 6.17, qst: 12.31, total: 141.93 });
  });
});

describe('DAYSALES-004 the GST/QST return', () => {
  const withDays = (days) => {
    const db = buildAccountingDb();
    db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES ('dicann-v7', ?)`).run(JSON.stringify(days));
    return db;
  };
  const DAYS = {
    // closed by shift: the return used to see nothing here
    '2026-07-02': { cashes: [{ posVentes: null }], shiftCashes: { am: [{ posVentes: 400, posTPS: 20, posTVQ: 39.9 }], pm: [{ posVentes: 600, posTPS: 30, posTVQ: 59.85 }] } },
    // discounts and refunds: the return used to ignore them
    '2026-07-03': { cashes: [{ posVentes: 1000, posTPS: 47.5, posTVQ: 94.76, posDiscounts: 30, posRefunds: 20 }] },
    // counted money only
    '2026-07-04': { cashes: [{ interac: 64.98, finalCash: 250, float: 200 }] },
  };

  it('reports the same sales and tax as the shared calculation, day for day', () => {
    const db = withDays(DAYS);
    const r = taxPeriodCompute('2026-07-01', '2026-09-30', db, { log: false });
    const sum = Object.values(DAYS).map(salesForDay).reduce((a, s) => ({ net: a.net + s.net, gst: a.gst + s.gst, qst: a.qst + s.qst }), { net: 0, gst: 0, qst: 0 });
    expect(sum).toEqual({ net: 100000 + 95000 + 10000, gst: 5000 + 4750 + 500, qst: 9975 + 9476 + 998 });
    expect(Math.round(r.tpsCollectedFromRegister * 100)).toBe(sum.gst);
    expect(Math.round(r.tvqCollectedFromRegister * 100)).toBe(sum.qst);
    expect(Math.round(r.plRevenue * 100)).toBe(sum.net);
    db.close();
  });

  it('a store closing by shift reports its sales', () => {
    const db = withDays({ '2026-07-02': DAYS['2026-07-02'] });
    const r = taxPeriodCompute('2026-07-01', '2026-09-30', db, { log: false });
    expect(r.plRevenue).toBeCloseTo(1000, 2);
    expect(r.tpsCollectedFromRegister).toBeCloseTo(50, 2);
    expect(r.tvqCollectedFromRegister).toBeCloseTo(99.75, 2);
    db.close();
  });
});

describe('DAYSALES-005 one formula', () => {
  const APP = read('src/App.jsx');
  const DB = read('src/db/database.js');
  const YEAR_END = read('src/components/YearEndPackage.jsx');

  it('the return and the year-end package call the shared calculation', () => {
    expect(DB).toMatch(/function _dayRegisterSales\(dayData\) \{\s*const s = salesForDay\(dayData\);/);
    expect(DB).toMatch(/const REGISTER_TPS_RATE = GST_RATE;/);
    expect(YEAR_END).toMatch(/salesForDay\(/);
    expect(YEAR_END).not.toMatch(/finalCash/);
    expect(YEAR_END).not.toMatch(/0\.09975/);
  });

  it('the Daily tab, the flash report and the network views do too', () => {
    expect(APP).toMatch(/const sales=salesForDayDollars\(liveData\[dt\]\);\s*const vN=sales\.net;/);
    expect(APP).toMatch(/const calcNet=\(day\)=>salesForDayDollars\(day\)\.net;/);
    // No private fallback of "POS sales, or else the counted money" is left.
    expect(APP).not.toMatch(/posVentes!=null\)return s\+/);
    expect(APP).not.toMatch(/\?pv:mv/);
    expect(APP).not.toMatch(/hasPOS\?posVN/);
  });

  it('the rates are the Quebec rates', () => {
    expect(GST_RATE).toBe(0.05);
    expect(QST_RATE).toBe(0.09975);
  });
});

describe('DAYSALES-006 what the correction changed', () => {
  const pos = { posVentes: 100, posTPS: 5, posTVQ: 9.98, interac: 50, finalCash: 64.98, float: 0 };

  it('a plain POS day did not change', () => {
    expect(dayChangedByCorrection({ cashes: [pos] })).toBe(false);
    expect(dayChangedByCorrection({})).toBe(false);
    expect(dayChangedByCorrection(null)).toBe(false);
  });

  it('shift days, discounts, refunds and counted-only days did', () => {
    expect(dayChangedByCorrection({ shiftCashes: { am: [pos] } })).toBe(true);
    expect(dayChangedByCorrection({ cashes: [{ ...pos, posDiscounts: 5 }] })).toBe(true);
    expect(dayChangedByCorrection({ cashes: [{ ...pos, posRefunds: 5 }] })).toBe(true);
    expect(dayChangedByCorrection({ cashes: [{ interac: 50, finalCash: 64.98, float: 0 }] })).toBe(true);
    expect(dayChangedByCorrection({ cashes: [{ posVentes: 0, finalCash: 200, float: 200 }] })).toBe(true);
  });

  it('lists the months once each, oldest first, and ignores keys that are not days', () => {
    const live = {
      '2026-03-02': { cashes: [pos] },
      '2026-05-10': { shiftCashes: { am: [pos] } },
      '2026-05-11': { shiftCashes: { am: [pos] } },
      '2026-01-20': { cashes: [{ ...pos, posDiscounts: 1 }] },
      settings: { shiftCashes: { am: [pos] } },
    };
    expect(monthsChangedByCorrection(live)).toEqual(['2026-01', '2026-05']);
    expect(monthsChangedByCorrection({})).toEqual([]);
    expect(monthsChangedByCorrection(null)).toEqual([]);
  });

  it('the notice is wired in both languages and shown once', () => {
    const APP = read('src/App.jsx');
    const TR = read('src/i18n/translations.js');
    expect((TR.match(/salesFixNotice:/g) || []).length).toBe(2);
    expect((TR.match(/salesFixTitle:/g) || []).length).toBe(2);
    expect(TR).toMatch(/Vérifiez vos déclarations de TPS\/TVQ déjà produites\./);
    expect(TR).toMatch(/Check any GST\/QST returns you already filed\./);
    expect(APP).toMatch(/monthsChangedByCorrection\(ld\)/);
    expect(APP).toMatch(/storage\?\.set\?\.\(SALES_FIX_NOTICE_KEY/);
  });
});

describe('DAYSALES-007 a saved period', () => {
  it('keeps the figures it was saved with: computing reads the days, it never rewrites a period', () => {
    const db = buildAccountingDb();
    db.prepare(`INSERT INTO tax_periods (period_type, period_start, period_end, tps_collected, tvq_collected, tps_cti, tvq_rti, net_tps_owed, net_tvq_owed, status)
                VALUES ('quarterly', '2026-07-01', '2026-09-30', 123.45, 246.9, 10, 20, 113.45, 226.9, 'filed')`).run();
    db.prepare(`INSERT OR REPLACE INTO kv_store (key, value) VALUES ('dicann-v7', ?)`)
      .run(JSON.stringify({ '2026-07-02': { shiftCashes: { am: [{ posVentes: 400, posTPS: 20, posTVQ: 39.9 }] } } }));
    const before = db.prepare(`SELECT * FROM tax_periods`).all();
    taxPeriodCompute('2026-07-01', '2026-09-30', db, { log: false });
    expect(db.prepare(`SELECT * FROM tax_periods`).all()).toEqual(before);
    db.close();
  });
});
