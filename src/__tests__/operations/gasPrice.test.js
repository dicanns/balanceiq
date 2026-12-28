/**
 * GAS: the CAA pump price is read from the page as plain text, with no HTML
 * parsing library (its dependencies kept failing the security audit).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { caaPriceCentsFromHtml, plausiblePumpPrice } from '../../utils/gasPrice.mjs';

describe('GAS-001 reading the price', () => {
  it('takes the national price block first', () => {
    const html = `<div class="other single_price"><span>199.9/L</span></div>
      <div class="national_single_price"><span class="n">156.4</span><small>/L</small></div>`;
    expect(caaPriceCentsFromHtml(html)).toBe(156.4);
  });

  it('accepts the national block among other classes, with single quotes', () => {
    expect(caaPriceCentsFromHtml(`<div id="x" class='row national_single_price big'>  148.25 /L </div>`)).toBe(148.25);
  });

  it('falls back on any "single price" block that holds a price', () => {
    const html = `<span class="prov_single_price">no price here</span><p class="qc_single_price_today">162.7/L</p>`;
    expect(caaPriceCentsFromHtml(html)).toBe(162.7);
  });

  it('then on the first plausible figure anywhere on the page', () => {
    expect(caaPriceCentsFromHtml(`<p>Average today: 171.3/L across Canada</p>`)).toBe(171.3);
  });

  it('returns nothing for a page with no price', () => {
    for (const html of ['', null, undefined, '<html><body>Maintenance</body></html>', '<div class="national_single_price">n/a</div>']) {
      expect(caaPriceCentsFromHtml(html)).toBe(null);
    }
  });

  it('only a pump price in range is believed', () => {
    expect(plausiblePumpPrice(156.4)).toBe(true);
    expect(plausiblePumpPrice(80)).toBe(false);
    expect(plausiblePumpPrice(999)).toBe(false);
    expect(plausiblePumpPrice(null)).toBe(false);
  });
});

describe('GAS-002 no HTML parsing library', () => {
  it('is neither required nor listed as a dependency', () => {
    const root = path.resolve(__dirname, '../../..');
    expect(fs.readFileSync(path.join(root, 'main.js'), 'utf8')).not.toMatch(/cheerio/);
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies.cheerio).toBeUndefined();
    expect(pkg.overrides.unzipper).toBe('>=0.12.5');
  });
});
