// Reads the national average pump price (cents per litre) out of the CAA gas
// prices page. Three tries, most specific first: the national price block, any
// "single price" block, then the first plausible "NNN.N/L" anywhere on the page.
//
// This used an HTML parsing library for two text lookups. Plain text matching
// does the same job, and the library's own dependencies kept turning up in the
// security audit, so it is gone.

const PRICE = /(\d{2,3}(?:\.\d{1,2})?)\s*\/L/;

// The text of an element's opening tag to the next 400 characters, tags removed.
// Enough for a price label; the page is never trusted beyond a number.
function textAfter(html, tagStart) {
  const from = html.indexOf('>', tagStart);
  if (from < 0) return '';
  return html.slice(from + 1, from + 401).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}

// Every opening tag whose class attribute matches `test`, in page order.
function tagsWithClass(html, test) {
  const found = [];
  const re = /<[a-zA-Z][^>]*\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const cls = m[1] ?? m[2] ?? '';
    if (test(cls, m[0])) found.push(m.index);
  }
  return found;
}

export function caaPriceCentsFromHtml(html) {
  const page = String(html || '');
  if (!page) return null;

  // 1. <div class="national_single_price">
  const national = tagsWithClass(page, (cls, tag) => /^<div\b/i.test(tag) && cls.split(/\s+/).includes('national_single_price'));
  if (national.length) {
    const m = textAfter(page, national[0]).match(PRICE);
    if (m) return parseFloat(m[1]);
  }

  // 2. any element whose class holds "single_price"
  for (const at of tagsWithClass(page, (cls) => cls.includes('single_price'))) {
    const m = textAfter(page, at).match(PRICE);
    if (m) return parseFloat(m[1]);
  }

  // 3. the first figure between 120 and 199 followed by /L
  const m = page.match(/\b(1[2-9]\d(?:\.\d{1,2})?)\s*\/L/);
  return m ? parseFloat(m[1]) : null;
}

// A pump price outside this range is a parsing mistake, not a price.
export const plausiblePumpPrice = (cents) => Number.isFinite(cents) && cents > 80 && cents < 350;
