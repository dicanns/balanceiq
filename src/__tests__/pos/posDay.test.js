/**
 * POS-DAY: the limits of a sales day sent to a POS follow the store's clock,
 * summer and winter. A fixed winter offset put a 23:30 summer sale on the next day.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { posDayBounds, zoneOffsetFor, POS_TIME_ZONE } from '../../utils/posDay.mjs';

describe('posDayBounds', () => {
  it('POS-DAY-001 a winter day runs on -05:00', () => {
    const d = posDayBounds('2026-01-15');
    expect(d.begin).toBe('2026-01-15T00:00:00-05:00');
    expect(d.end).toBe('2026-01-15T23:59:59-05:00');
  });

  it('POS-DAY-002 a summer day runs on -04:00', () => {
    const d = posDayBounds('2026-07-15');
    expect(d.begin).toBe('2026-07-15T00:00:00-04:00');
    expect(d.end).toBe('2026-07-15T23:59:59-04:00');
  });

  it('POS-DAY-003 a sale at 23:30 on July 15 is inside July 15, and not inside July 16', () => {
    const sale = Date.parse('2026-07-16T03:30:00Z'); // 23:30 Eastern daylight time, July 15
    const jul15 = posDayBounds('2026-07-15');
    const jul16 = posDayBounds('2026-07-16');
    expect(sale >= jul15.beginMs && sale <= jul15.endMs).toBe(true);
    expect(sale >= jul16.beginMs && sale <= jul16.endMs).toBe(false);
  });

  it('POS-DAY-004 the day the clocks go forward starts in winter time and ends in summer time', () => {
    const d = posDayBounds('2026-03-08');
    expect(d.begin).toBe('2026-03-08T00:00:00-05:00');
    expect(d.end).toBe('2026-03-08T23:59:59-04:00');
    expect(Math.round((d.endMs - d.beginMs) / 3600000)).toBe(23);
  });

  it('POS-DAY-005 the day the clocks go back starts in summer time and ends in winter time', () => {
    const d = posDayBounds('2026-11-01');
    expect(d.begin).toBe('2026-11-01T00:00:00-04:00');
    expect(d.end).toBe('2026-11-01T23:59:59-05:00');
    expect(Math.round((d.endMs - d.beginMs) / 3600000)).toBe(25);
  });

  it('POS-DAY-006 consecutive days never overlap and leave no more than a second between them', () => {
    for (const [a, b] of [['2026-03-07', '2026-03-08'], ['2026-03-08', '2026-03-09'], ['2026-10-31', '2026-11-01'], ['2026-11-01', '2026-11-02'], ['2026-07-15', '2026-07-16']]) {
      expect(posDayBounds(b).beginMs - posDayBounds(a).endMs).toBe(1000);
    }
  });

  it('POS-DAY-007 anything that is not a date is refused', () => {
    expect(() => posDayBounds('2026-7-15')).toThrow();
    expect(() => posDayBounds('')).toThrow();
    expect(() => posDayBounds("2026-07-15T00:00:00Z&x=1")).toThrow();
  });

  it('POS-DAY-008 the offset is read for the zone asked', () => {
    expect(POS_TIME_ZONE).toBe('America/Toronto');
    expect(zoneOffsetFor('2026-07-15', '12:00:00', 'UTC')).toBe('+00:00');
    expect(zoneOffsetFor('2026-07-15', '12:00:00', 'America/Vancouver')).toBe('-07:00');
  });
});

describe('the POS import uses it', () => {
  it('POS-DAY-009 no fixed winter offset is left where a day is fetched', () => {
    const main = fs.readFileSync(path.resolve(__dirname, '../../../main.js'), 'utf8');
    const fetchDay = fs.readFileSync(path.resolve(__dirname, '../../services/pos/fetchDay.mjs'), 'utf8');
    expect(main.includes('-05:00')).toBe(false);
    expect(fetchDay.includes('-05:00')).toBe(false);
    // Each POS takes its day from the one definition.
    expect((fetchDay.match(/posDayBounds\(dateStr\)/g) || []).length).toBe(3);
  });
});
