// The package for the accountant as one ZIP: the report files of
// accountantPackage.mjs, the workbook that holds the same reports, and the
// receivables read from the invoices. Kept apart from accountantPackage.mjs so
// that module stays free of the spreadsheet library and of the invoice maths.
import { packageFiles, workbookSheets, receivablesAt } from './accountantPackage.mjs';
import { workbookBuffer } from './spreadsheet.js';
import { zipFiles } from './zipStore.mjs';
import { invoiceTotalsFor } from './calculations.js';

// What customers owed on the last day, from the invoices as the app keeps them.
export function receivablesFromBooks(invoices, clients, end) {
  const list = Array.isArray(clients) ? clients : [];
  const byId = new Map(list.map((c) => [c.id, c]));
  return receivablesAt(invoices, {
    end,
    totalOf: (doc) => invoiceTotalsFor(doc, list).total,
    customerName: (id) => { const c = byId.get(id); return c ? (c.entreprise || c.nom || c.code || '') : ''; },
  });
}

export async function packageZip(pkg, { date = new Date() } = {}) {
  const workbook = Buffer.from(await workbookBuffer(workbookSheets(pkg)));
  return zipFiles([...packageFiles(pkg), { name: pkg.words.files.workbook, data: workbook }], { date });
}
