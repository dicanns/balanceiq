// Book depreciation of the fixed assets: the amount for a period, and the lines
// of the entry that records it.
//
// This is the depreciation of the financial statements, not the tax deduction:
// capital cost allowance (the CCA schedule) is worked out apart and never posted.
// An asset is depreciated only once the owner has said how: a method, a life in
// months and the account that collects it. Nothing is assumed.
//
// Straight line, by whole months: the month an asset is acquired counts, the
// month it is disposed of does not, and no residual value is kept. What an asset
// has lost by a date is worked out from its own facts (cost, date, life), so
// the amount for a period is that figure at its end less that figure at its
// start: twelve monthly entries and one yearly entry come to the same cent.
export const STRAIGHT_LINE = 'straight_line';
export const BOOK_METHODS = [STRAIGHT_LINE];
export const DEPRECIATION_SOURCE = 'depreciation';
// The expense account, by its key on the chart; the number is only where to look
// when a chart restored from an older backup has lost its keys.
export const DEPRECIATION_EXPENSE = { key: 'depreciation_expense', number: '6700' };

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const monthIndex = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
const lastDayOf = (iso) => new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)), 0)).getUTCDate();
export const dayBefore = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

// The id a period's entry is kept under, and back.
export const periodKey = (start, end) => `${start}:${end}`;
export function periodOfKey(key) {
  const [start, end] = String(key || '').split(':');
  return ISO.test(start || '') && ISO.test(end || '') ? { start, end } : null;
}

export const costCents = (asset) => Math.round((Number(asset && asset.acquisition_cost) || 0) * 100);

// Why an asset is left out, or null when it is depreciated.
export function notDepreciated(asset) {
  if (!asset || !BOOK_METHODS.includes(asset.book_method)) return 'no_method';
  if (!(Number(asset.book_life_months) >= 1)) return 'no_life';
  if (!asset.accumulated_account_id) return 'no_account';
  if (!ISO.test(String(asset.acquisition_date || ''))) return 'no_date';
  if (costCents(asset) <= 0) return 'no_cost';
  return null;
}

// Whole months of service finished by the end of `asOf`.
export function monthsInService(asset, asOf) {
  if (notDepreciated(asset) || !ISO.test(String(asOf || ''))) return 0;
  const first = monthIndex(asset.acquisition_date);
  // A month counts once its last day has come.
  let last = monthIndex(asOf) - (Number(asOf.slice(8, 10)) < lastDayOf(asOf) ? 1 : 0);
  if (ISO.test(String(asset.disposal_date || ''))) last = Math.min(last, monthIndex(asset.disposal_date) - 1);
  return Math.max(0, Math.min(Math.round(Number(asset.book_life_months)), last - first + 1));
}

// What the asset has lost by the end of `asOf`, in cents.
export function accumulatedAt(asset, asOf) {
  const months = monthsInService(asset, asOf);
  return months ? Math.round(costCents(asset) * months / Math.round(Number(asset.book_life_months))) : 0;
}

// One row per asset for the period, and the total.
export function depreciationFor(assets, { start, end }) {
  const before = dayBefore(start);
  const rows = (assets || []).map((a) => {
    const reason = notDepreciated(a);
    const cost = costCents(a);
    if (reason) return { id: a.id, name: a.name, cost_cents: cost, amount_cents: 0, months: 0, accumulated_cents: 0, skipped: reason };
    const atEnd = accumulatedAt(a, end), atStart = accumulatedAt(a, before);
    return {
      id: a.id, name: a.name, cost_cents: cost, life_months: Math.round(Number(a.book_life_months)),
      months: monthsInService(a, end) - monthsInService(a, before),
      amount_cents: atEnd - atStart, accumulated_cents: atEnd, remaining_cents: cost - atEnd,
      accumulated_account_id: a.accumulated_account_id, skipped: null,
    };
  });
  return { rows, totalCents: rows.reduce((s, r) => s + r.amount_cents, 0) };
}

// The entry: the expense once, each accumulated-depreciation account once.
export function depreciationEntryLines(rows, expenseAccountId) {
  const byAccount = new Map();
  for (const r of rows || []) {
    if (r.skipped || r.amount_cents <= 0) continue;
    const cur = byAccount.get(r.accumulated_account_id) || { cents: 0, names: [] };
    cur.cents += r.amount_cents; cur.names.push(r.name);
    byAccount.set(r.accumulated_account_id, cur);
  }
  const total = [...byAccount.values()].reduce((s, v) => s + v.cents, 0);
  if (!total) return [];
  return [
    { account_id: expenseAccountId, debit_cents: total, credit_cents: 0, memo: null },
    ...[...byAccount.entries()].map(([account_id, v]) => ({ account_id, debit_cents: 0, credit_cents: v.cents, memo: v.names.join(', ').slice(0, 200) })),
  ];
}
