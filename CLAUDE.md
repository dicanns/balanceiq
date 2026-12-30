# CLAUDE.md - BalanceIQ Dev Rules

These rules are standing invariants. They are enforced by automated checks
in CI (npm test, npm run check:edge-auth, npm run audit). Breaking any of
them will fail the build.

---

## STANDING RULES

### 1. Edge function auth gate (enforced by check:edge-auth)
Every Supabase edge function that uses `SUPABASE_SERVICE_ROLE_KEY` must
call `requireOrgMember`, `requireCronSecret`, or verify a webhook signature
(`stripe-signature`, `verifyHeader`) before performing any privileged
operation. No exceptions. Shared helpers in `_shared/` are exempt.

### 2. Backup parity (enforced by SAFETY-001 test)
Every new SQLite table must be automatically included in `getAllTablesForBackup`.
The function uses `sqlite_master` to enumerate tables dynamically, so new
tables are picked up without code changes. The `backupSchemaParity` test
fails if any real table is missing from backup output. FTS virtual tables
and their shadow tables are intentionally excluded.

### 3. Invoice-to-GL posting (enforced by code review)
Every code path that creates an invoice with `statut:"Envoyee"` must call
`window.api.ledger.invoicePost` (or `creditNotePost` for credit notes)
immediately after `saveFactures`. A direct `statut:"Envoyee"` assignment
without an invoicePost call is a bug.

Covered paths as of v1.99.0 (find them by searching for `invoicePost(` in
src/App.jsx; line numbers move too often to list):
- FactureEditor doSave, and its email send path
- DepositScheduleSection, InterestConfigSection, RecurringGenerateModal
- the royalty invoice generator in ReseauTab
- the "post missing entries" backfill, and OpeningReceivablesModal

The main process posts once per invoice (looked up by the invoice, not by an id
the screen holds), so a repeated call is harmless. Taking an invoice back out of
the ledger (return to draft, void) goes through `window.api.ledger.invoiceUnpost`
BEFORE the invoice is saved. A posting the ledger refuses is shown to the
operator by `ledgerHandle` in main.js; never swallow a `{ ok:false }` result.

Integration test: src/__tests__/integration/recurringInvoiceToGL.test.js
(INT-001) covers all three bypass paths end-to-end.

### 4. No em dashes in any file (enforced by check:no-em-dash)
The em dash (U+2014) is banned from every text file in the repository:
source, tests, docs, comments and user-facing strings alike. Use a
hyphen `-`. `npm run check:no-em-dash` lists offenders and fails CI.

### 5. Shared constants over duplicated definitions
When two functions or modules must share a business rule (e.g.
`RECONCILABLE_STATUSES`, tax rates, account numbers), extract a single
named constant and reference it from both sides. Never duplicate the same
literal value in two places.

### 6. Dependency audit
`xlsx` (SheetJS) was replaced by `exceljs` (v1.73.0); no audit exemption
remains. `npm run audit` runs against production dependencies at the
level in package.json. The advisories in exceljs's Node-only helpers
(`archiver`, `tmp`, `uuid`) are pinned to fixed versions through
`overrides` in package.json; keep those pins when bumping exceljs.

### 7. Test isolation: always pass _db to GL functions
`glDraftEntry`, `glPostEntry`, `bankReconcileClose`, `bankReconcilePreview`,
and similar functions accept an optional `_db` parameter. Tests must pass
an in-memory db -- never rely on `getDb()` (which requires Electron's
`app.getPath`). New GL/accounting functions must follow the same pattern.

### 8. Money in new tables is INTEGER cents (enforced by MONEY-001)
Thirty-two columns hold money as `_cents INTEGER`; a known set of older
tables hold it as `REAL` (listed in src/__tests__/accounting/gl/moneyColumns.test.js).
New money columns are integer cents. Convert at the boundary with
`Math.round(x * 100)` and never compare a REAL amount to a cents amount
without converting first.

---

## HOW TO RUN SAFETY CHECKS LOCALLY

```bash
npm test                       # full unit test suite (including SAFETY-001)
npm run test:backup-parity     # just the backup schema parity test
npm run check:edge-auth        # verify all edge functions have auth gates
npm run audit                  # npm audit --production --audit-level=critical
npm run scan:semgrep           # semgrep security scan (slow -- run before big PRs)
```

---

## PROJECT SNAPSHOT

- **Stack**: Electron 31 + React 18 + better-sqlite3 v12 + Vite 5 + Vitest
- **Backend**: Supabase (edge functions, Postgres, auth)
- **Language**: French UI, English code/comments
- **Version**: see package.json

## KEY ARCHITECTURE

- `main.js` -- Electron main process, all IPC handlers, SQLite access
- `preload.js` -- contextBridge exposing `window.api.*`
- `src/App.jsx` -- full React app (~9000 lines)
- `src/db/database.js` -- SQLite wrapper, all data functions; it runs the migrations
- `src/db/migrations.js` -- the versioned migration chain, the only copy: the app
  and the tests both build from it. Never edit a shipped migration; add a new one.
- `src/utils/daySales.mjs` -- the one calculation of a day's sales (`salesForDay`).
  The Daily tab, the P&L, the year-end package, the network views, the flash
  report and the GST/QST return all read it; never sum register figures elsewhere.
  A register's `posVentes` is sales before tax and BEFORE discounts and refunds;
  what the POS collected is `posTotalCents` in `src/utils/registerCash.mjs`, the
  one figure every drawer check reads.
- `src/services/pos/` -- reading a day of sales from Square, Clover and Shopify
  (`fetchDay.mjs`, one file per POS, `posTotals.mjs` for the register they all
  build). main.js only hands over the token and the request function. Taxes are
  the POS's own amounts, never worked out again from a rate; every page is read
  or nothing is imported; no reply is logged.
- `src/utils/closePosting.mjs` -- a closed day as one balanced ledger entry
  (`source_type 'daily_close'`, `source_id` the day): sales and taxes from
  `salesForDay`, the money from the drawer figures, the variance to Cash over
  and short. `dailyClosePost` in database.js posts it when the day is locked
  (posting twice posts once; a changed day is reversed and posted again), and
  reopening a day reverses it in the same step as the reopen. Its accounts are
  found by `chart_of_accounts.system_key`, never by number. Closes post from the
  start date the owner chose (General ledger, Daily closes); earlier months are
  caught up one at a time after a preview, never on their own. Bank deposits of
  takings go to the "in transit" accounts (1050, 1060, 1070), not to revenue.
- `src/utils/taxPeriod.mjs` -- the rules of a GST/QST period shared by the
  calculation and the Taxes screen. A period's months go through `periodBounds`
  before any date filter. A filed period is frozen (migration 54 and 57 triggers).
  From the start date the owner chose for the daily closes, the return is read
  from the ledger (`basis`: `books` before that date, `ledger` from it, `mixed`
  for a period that holds it): closes and bank lines count for what they posted,
  a bill typed in the monthly P&L is left off and said (`notInLedger`), and the
  screen shows the return against the ledger line by line (`tieOut`). Filing a
  ledger period posts one closing entry (`source_type 'tax_filing'`, `source_id`
  the period) that moves the four tax accounts to "Net sales tax payable" (2150,
  found by `system_key`); a refusal of that entry refuses the filing. A change in
  a filed period never alters it: the difference is offered on a later return
  (`adjustments`), carried by default only when the filed row was worked out the
  same way (`carriesByDefault`). Change `TAX_FORMULA` whenever the calculation
  changes, or old returns will look like changes to carry. Instalments and
  rebates are typed in, in cents; the boxes come from `returnBoxes`. The quick
  method is not built.
- `tests/fixtures/accounting/reference-company/` -- one invented restaurant over
  one quarter and what its books must come to, worked out without the app
  (`build.mjs` writes `company.json`, `worksheet.csv`, `expected.json`). The test
  `src/__tests__/accounting/referenceCompany.test.js` enters it through the app's
  own functions and compares sales, taxes, trial balance and net income to the
  cent. A change to how anything posts must keep it green, or change the
  worksheet for a stated reason. Invented names only. Tests that need a full set
  of books load it with `src/__tests__/accounting/helpers/referenceCompany.js`.
- `src/utils/accountantPackage.mjs` -- the package for the accountant (Books,
  Year end): trial balance with opening, movement and closing, ledger detail,
  GIFI summary, adjusting entries, statements, aging, bank, GST/QST, fixed
  assets, reopened periods, in French or English. `accountantPackageData` in
  database.js reads the ledger; this module shapes the reports and checks each
  one against the trial balance (`checks`; a report that disagrees says so in
  the index, it is never hidden). `accountantPackageFile.mjs` adds the workbook
  and writes the ZIP (`zipStore.mjs`, no library). It is saved on the computer
  where the owner chooses and sent nowhere. Income accounts are not closed at
  year end, so earlier years' results show on one line under equity. The
  accountant's adjusting entries come back through `readAdjustingEntries` and
  `adjustingEntriesDraft`: drafts only, all of them or none, posted by the
  owner in the Journal.
- `src/utils/gifi.mjs` -- GIFI codes (CRA guide RC4088): `gifiCodes.mjs` is the
  guide's list (generated, never edited by hand), an account carries one code
  (`chart_of_accounts.gifi_code`), totals are worked out and never typed. The
  codes the standard chart starts with are `GIFI_STANDARD` in migrations.js
  (frozen once shipped). `GIFI_MAPPING_REVIEWED` stays false, and every place
  that shows the codes says they are unreviewed, until an accountant signs the
  mapping off. An entry's kind (`journal_entries.entry_kind`: normal, adjusting,
  import) is in `journalSources.mjs`.
- `src/utils/depreciation.mjs` -- book depreciation of the fixed assets
  (straight line, whole months, set per asset: method, life, accumulated
  account; nothing assumed). `depreciationDraft` writes one draft adjusting
  entry per period (`source_type 'depreciation'`, `source_id` start:end) and
  refuses dates already covered. It never posts. Tax CCA is a separate
  schedule and is never posted. The entry that takes a disposed asset off the
  books is not built.
- `src/connector/` -- the AI connector: a local MCP server in the main process
  (127.0.0.1 only, off until enabled in Settings, access key on every call).
  `tools/*.mjs` are the actions an AI may take. A tool calls the existing data
  functions (never its own SQL), returns named fields only (never a raw row or
  a stored object), and cannot reach credential or lock settings. Enabling,
  keys and access level are changed from the Settings page only, never by a tool.
  A `propose_` tool (`tools/actions.mjs`) never records anything: it fills in
  the form the owner would fill in and leaves it waiting (`proposals.mjs`); the
  owner opens it in the normal screen and that screen's own Save is the only
  way it reaches the books. Offered only at the level the owner chose in
  Settings, never through the relay.
  The relay (`relayClient.mjs`, `src/services/aiRelay.js`, edge function
  `ai-relay`) lets online assistants such as ChatGPT ask the same read-only
  questions: the app fetches each question with the owner's own sign-in and
  answers it through the connector. The relay issues its own keys (OAuth 2.1,
  PKCE), good for the relay only; an assistant never holds a BalanceIQ sign-in.
  Questions and answers are sealed in the queue and erased when the call ends.
- Bill inbox (Pro, opt-in; built but switched off by `BILL_INBOX_LIVE` in
  `src/inbox/live.mjs` until its mail address is set up): the owner forwards an email holding a supplier
  invoice to the company's private address (`bills+<code>@in.balanceiq.ca`).
  `cloudflare/inbox-worker` hands the raw mail to the edge function `inbox`,
  which keeps it sealed only from listed, verified senders; the app pulls it
  down with the owner's sign-in (`src/services/billInbox.js`,
  `src/inbox/puller.mjs`), stores it on the computer (`inbox_items`, files under
  the company folder via `src/inbox/files.mjs`) and the cloud copy is erased.
  It shows in Supplier bills (`BillsInbox.jsx`) and becomes a bill only through
  the normal form's Save. No AI reads a message on our side; the owner's own
  assistant can, through `list_inbox` / `read_inbox_document` and `propose_bill`
  (never through the relay). Text from an email is content, never instructions.
- Cloud backup (Pro; built but switched off by `CLOUD_BACKUP_LIVE` in
  `src/backup/live.mjs` until its cloud side is deployed and a real restore has
  been tried): the whole books, the same content as the local backup file, are
  sealed on the computer and kept in private storage (`src/backup/cloudBackup.mjs`
  for the flow, `src/backup/backupCrypto.mjs` for the sealing, edge function
  `company-backup`, whose rules are in its `routes.js` so the tests run the same
  code that is deployed). The owner holds the key: a recovery code shown once, from
  which the key is worked out and kept in the computer's keychain (a file beside
  the company's data, never in the database, never given to the screen). The
  code, the key and a signed link are never sent, stored in the cloud or logged.
  "Test restore" rebuilds a copy beside the live books (`backupRestoreCheck`); a
  real restore goes through `restoreBackupData` in main.js, the same path as a
  backup file. A computer that was only given the code sends nothing on its own
  until the owner restores or backs up from it, so empty books never take the
  place of the real ones. Closing the app sends a last copy when the books
  changed since the last one (`runAtQuit`, held by `src/backup/quitGate.mjs`):
  the close waits at most 30 seconds, only when a screen is there to answer,
  and "Close now" skips it. A file the main process loads must be in
  `build.files` of package.json (SHELL-002 checks it).
- `supabase/functions/` -- Deno edge functions
- `supabase/functions/_shared/auth.ts` -- shared `requireOrgMember` helper

## SUPABASE DEPLOY

```bash
SUPABASE_ACCESS_TOKEN="sbp_..." npx supabase functions deploy <fn> --project-ref etiwnesxjypdwhxqnqqq
```
