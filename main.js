const { app, BrowserWindow, ipcMain, net, dialog, shell, nativeImage, Tray, Menu, utilityProcess, safeStorage } = require('electron');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Sentry = require('@sentry/electron/main');
// Load .env in development only (not available in packaged builds)
if (!app.isPackaged) { try { require('dotenv').config(); } catch(_) {} }

// A packaged app has no environment, so the DSN is written into dist/sentry.json
// at build time; without it every crash in this process went unreported.
// Nothing leaves without passing the scrubber.
const { scrubEvent, scrubBreadcrumb } = require('./src/services/sentryScrub.mjs');
const { fetchPosDay } = require('./src/services/pos/fetchDay.mjs');
const { SQUARE_VERSION } = require('./src/services/pos/square.mjs');
const { SHOPIFY_API_VERSION } = require('./src/services/pos/shopify.mjs');
const { caaPriceCentsFromHtml, plausiblePumpPrice } = require('./src/utils/gasPrice.mjs');
function sentryDsn() {
  if (process.env.SENTRY_DSN) return process.env.SENTRY_DSN;
  try {
    return JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'dist', 'sentry.json'), 'utf8')).dsn || '';
  } catch (_) { return ''; }
}
Sentry.init({
  dsn: sentryDsn(),
  environment: app.isPackaged ? 'production' : 'development',
  sendDefaultPii: false,
  beforeSend: scrubEvent,
  beforeBreadcrumb: scrubBreadcrumb,
});
const {
  storageGet, storageSet, storageGetAll,
  DOCUMENT_KINDS, withTransaction, documentsList, documentsListReconciled, documentsSaveChanges, documentsReplaceAll, booksCheck,
  stripApiConfigSecrets, mergeApiConfigSecrets, incomeStatement, coaSetItcPct, coaRename, coaSetGifi, coaSuggestGifi,
  accountantPackageData, adjustingEntriesDraft, depreciationPreview, depreciationDraft,
  fiscalYearEndGet, fiscalYearEndSet, fiscalYearList, fiscalYearClose, fiscalYearReopen, openingBalancesPreview, openingBalancesPost,
  supplierBillPost, supplierBillUnpost, supplierBillPostPayment, supplierBillSubledger,
  supplierBillRepairTaxAccounts,
  bankNeedsCategorizingCount, firstRunFacts,
  getAllTablesForBackup, restoreAllTablesFromBackup, backupDatabaseFile, backupRestoreVerdict,
  backupRestoreCheck, cloudBackupLogAdd, cloudBackupLogList, cloudBackupLastGood, vaultDocumentsForBackup,
  syncQueuePush, syncQueuePeek, syncQueueDelete, syncQueueIncrementAttempts, syncQueueLength,
  auditInsert, auditQuery, getDeviceId,
  snapshotSave, snapshotGetByDate, snapshotGetLatest, snapshotListDates,
  forecastClearAll, demoPurgeSqlite, demoCompanyStatus,
  forecastProductsGetAll, forecastProductUpsert,
  forecastSalesGetForDate, forecastSalesGetForProduct, forecastSalesGetRange, forecastSalesUpsert, forecastSalesDeleteForDate,
  forecastImportsGetAll, forecastImportLog, forecastImportDelete, forecastImportMarkReplaced,
  forecastWeatherGetRange, forecastWeatherUpsert,
  forecastCsvMappingsGetAll, forecastCsvMappingSave,
  learnedPatternsGetAll, learnedPatternUpsert,
  predAccuracyGetAll, predAccuracyGetForProduct, predAccuracyUpsert,
  insightsGetAll, insightsGetUnreadCount, insightUpsert, insightMarkRead, insightMarkAllRead,
  checklistTemplatesGetAll, checklistTemplateUpsert, checklistTemplateDelete,
  checklistEntriesGetForDate, checklistEntriesGetRange, checklistEntryUpsert,
  ingredientsGetAll, ingredientUpsert, ingredientDelete,
  ingredientAliasesGetForIngredient, ingredientAliasUpsert, ingredientAliasDelete, ingredientAliasFindMatch,
  priceHistoryGetForIngredient, priceHistoryGetLastPrice, priceHistorySave,
  recipesGetAll, recipeUpsert, recipeDelete,
  recipeIngredientsGet, recipeIngredientsSetAll,
  invoiceLineItemsSave, invoiceLineItemsGetForInvoice, invoiceLineItemsGetRecent,
  wasteGetRange, wasteSave, wasteDelete,
  tipPoolConfigGet, tipPoolConfigSave,
  tipPoolSessionGet, tipPoolSessionGetRange, tipPoolSessionSave,
  ecoItemsGetAll, ecoItemUpsert, ecoItemDelete,
  ecoConfigGet, ecoConfigSave,
  ecoRatesGetForYear, ecoRateUpsert,
  ecoUsageGetForYear, ecoUsageUpsert, ecoUsageDelete,
  posScanTemplatesGetAll, posScanTemplateSave, posScanTemplateDelete, posScanTemplateMarkUploaded,
  posScanHistorySave, posScanHistoryGetRecent, posScanHistoryGetForDate,
  upgradePromptGetDismissedAt, upgradePromptDismiss,
  onboardingGetAll, onboardingMarkDone, onboardingReset,
  plInvoiceHistoryRecord, plInvoiceHistoryGetLast, plInvoiceHistoryGetRecent,
  searchIngredients, searchForecastProducts, searchHistoryGet, searchHistorySave,
  searchWasteEntries,
  storageGetByPrefix,
  coaList, coaCreate, coaUpdate, coaArchive, coaUnarchive, coaImportCSV, coaExportCSV, coaMappingSuggestions,
  glDraftEntry, glUpdateDraft, glPostEntry, glReverseEntry, glCorrectEntry, glDeleteDraft,
  glGetEntry, glListEntries, glGetAccountHistory, glFindEntryBySource,
  trialBalance,
  periodList, periodOpen, periodClose, periodReopen,
  glAuditLogList,
  bankAccountsList, bankAccountCreate, bankAccountUpdate, bankAccountArchive,
  bankStatementImport, bankStatementPdfCheck, bankStatementsList, bankStatementDelete, bankStatementUpdate,
  bankAccountPostOpeningBalance, bankPostMissingEntries, bankSubledgerBalances, bankResyncOpeningEntries, bankRepairTransferFlags,
  bankTransactionsList, bankTransactionUnmatch, bankTransactionCategorize,
  bankLinesForBillAmount,
  bankReconcilePreview, bankReconcileClose, bankReconciliationStatus, bankReconcileReopen,
  bankLearnedRulesList, bankLearnedRuleDelete,
  taxPeriodCompute, taxPeriodSave, taxPeriodMarkFiled, taxPeriodSettleDifference, taxPeriodList, registerSalesNear,
  ledgerSalesStartGet, ledgerSalesStartSet, dailyClosePreview, dailyClosePost, dailyCloseUnpost, dailyCloseStatus,
  dailyCloseMonth, dailyClosePostMonth, dailyCloseDepositHint,
  taxSuspenseList, taxSuspenseClassifyAsCashExpense, taxSuspenseReverseCategorization,
  taxProfileList, taxProfileUpsert, taxProfileDelete,
  taxRegistrationGet, taxRegistrationSave,
  vaultComplianceCheck,
  networkScoreSave, networkScoreGet, networkScoreList,
  royaltyExceptionSave, royaltyExceptionList, royaltyExceptionAcknowledge, royaltyExceptionResolve,
  onboardingPacketSave, onboardingPacketList, onboardingPacketGet, onboardingPacketDelete,
  onboardingPacketApply, locationOnboardingGet,
  supplierBillList, supplierBillCreate, supplierBillUpdate, supplierBillMarkPaid, supplierBillMarkUnpaid, supplierBillDelete,
  supplierBillPayByBankTransaction, supplierBillPaymentCandidates, supplierBillSetDocument, supplierBillRecord, supplierBillCorrect,
  supplierBillSettle, supplierBillUnsettle,
  supplierPaymentsList, supplierPaymentCreate,
  assetList, assetCreate, assetUpdate, assetDelete,
  ccaClassesList, ccaComputeForAsset, ccaScheduleForYear,
  buildBalanceSheet, getBalanceSheetBlockers,
  balanceSheetSnapshotSave, balanceSheetSnapshotList, balanceSheetSnapshotGet,
  vaultAttach, vaultList, vaultListAll, vaultSearch, vaultDelete, vaultGetOrphans, vaultReassign, vaultGetStats,
  recurringRuleList, recurringRuleCreate, recurringRuleUpdate, recurringRuleDeactivate,
  recurringPendingList, recurringApprove, recurringSkip, recurringHistoryList,
  recurringCheckDue, recurringPendingCount,
  reminderLadderList, reminderLadderCreate, reminderLadderUpdate, reminderLadderDelete,
  reminderStepList, reminderStepCreate, reminderStepUpdate, reminderStepDelete,
  reminderLogList, reminderLogCreate, reminderCheckDue,
  depositScheduleList, depositScheduleCreate, depositScheduleUpdate, depositScheduleDelete, depositScheduleMarkGenerated,
  docNumRegister, docNumCheckConflicts, docNumList,
  paymentPlanCreate, paymentPlanGet, paymentPlanUpdate, paymentPlanCancel,
  inventoryDeductUpsert, inventoryDeductDeleteByInvoice, inventoryDeductListByProduct, inventoryDeductSummaryByDate,
  closePolicyGet, closePolicySave,
  closeSessionGet, closeSessionList, closeSessionCreateOrLoad,
  closeSessionTransition, closeStoreCarryForward, closeApprovalCreate, closeApprovalList,
  closeOverrideRecord,
  closeVarianceReveal,
  closeExceptionList, closeExceptionAcknowledge,
  evaluateCloseAssurance,
  complianceGetKPIs, complianceGetLists, closeExceptionPatterns,
  registerClosureSave,
  denominationSave,
  safeDropSave,
  safeDropList,
  safeDropDelete,
  depositVerificationCreate,
  depositVerificationListPending,
  depositVerificationMarkVerified,
  localUserList,
  localUserListWithHashes,
  localUserCreate,
  localUserDeactivate,
  localUserSetPin,
  setDataDir,
} = require('./src/db/database.js');

// ── Active company ───────────────────────────────────────────────────────────
// Each company keeps its own database, backups, Vault folder and window storage.
// The primary company - everything created before companies existed - stays in the
// app's data folder exactly as before. See companies.js.
const companies = require('./companies.js');
const USER_DATA_DIR = app.getPath('userData');
const ACTIVE_COMPANY = companies.activeCompany(USER_DATA_DIR);
const COMPANY_DATA_DIR = companies.dataDirFor(USER_DATA_DIR, ACTIVE_COMPANY);
try { fs.mkdirSync(COMPANY_DATA_DIR, { recursive: true }); } catch (_) {}
setDataDir(COMPANY_DATA_DIR);

const { hashPin, verifyPin, enforceRole, createActorRegistry } = require('./src/services/identityCore.js');

// ── AI CONNECTOR ─────────────────────────────────────────────────────────────
// Lets the owner's own AI assistant read these books through a fixed list of
// tools (src/connector). Off until turned on in Settings; this computer only;
// an access key on every call. Part of the Pro plan: it stays stopped until
// the screen reports a plan that includes it (connector:setAllowed). Built on
// first use, and a failure to load it leaves the rest of the app untouched.
let _connector = null;
let _proposals = null;
let _connectorFailed = false;
function aiConnector() {
  if (_connector || _connectorFailed) return _connector;
  try {
    const { createConnectorService } = require('./src/connector/service.mjs');
    const { ALL_TOOLS } = require('./src/connector/tools/index.mjs');
    const data = require('./src/db/database.js');
    // A stored value as a tool may see it: never a key that holds credentials
    // or the lock (those are encrypted at rest as well).
    const closed = (key) => secrets.keys.includes(key) || /lock|pin|password|secret|token|credential|api-config/i.test(key);
    const kv = (key) => {
      if (typeof key !== 'string' || closed(key)) return null;
      try { const r = storageGet(key); return r && r.value != null ? JSON.parse(r.value) : null; } catch (_) { return null; }
    };
    // What an assistant prepared and the owner has not dealt with yet (in memory only).
    const { createProposalStore } = require('./src/connector/proposals.mjs');
    _proposals = createProposalStore({ onChange: () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('connector:proposalsChanged'); } catch (_) {} } });
    _connector = createConnectorService({
      dir: USER_DATA_DIR,
      company: { id: ACTIVE_COMPANY.id, name: activeCompanyName() },
      version: app.getVersion(),
      tools: ALL_TOOLS,
      // No handle is passed: each data function opens this company's books itself.
      // The last two let an assistant read a document waiting in the bill inbox, with
      // the same reader the bill screen uses; a path outside the inbox folder is refused.
      makeCtx: () => ({ data, kv, propose: (p) => _proposals.add(p), proposal: (id) => _proposals.get(id),
        inboxFile: (rel) => require('./src/inbox/files.mjs').inboxFilePath(COMPANY_DATA_DIR, rel),
        readDocument: (absPath) => readBillDocument(absPath) }),
      getLang: () => companies.getUiLang(USER_DATA_DIR) || 'fr',
      allowed: false,
    });
  } catch (e) {
    _connectorFailed = true;
    try { Sentry.captureException(e); } catch (_) {}
  }
  return _connector;
}
const CONNECTOR_UNAVAILABLE = { ok: false, error: 'unavailable' };
ipcMain.handle('connector:status', () => { const c = aiConnector(); return c ? c.status() : null; });
// Every change to what an assistant may reach is written to the audit log.
function connectorAudit(action, result, detail) {
  if (result && result.ok) {
    try { auditInsert({ module: 'ai_connector', action, recordType: 'connector', recordId: ACTIVE_COMPANY.id, newValue: detail ?? null }); } catch (_) { /* the log must not block the switch */ }
  }
  return result;
}
ipcMain.handle('connector:enable', async () => { const c = aiConnector(); return c ? connectorAudit('turned_on', await c.enable()) : CONNECTOR_UNAVAILABLE; });
ipcMain.handle('connector:newKey', async () => { const c = aiConnector(); return c ? connectorAudit('new_key', await c.newKey()) : CONNECTOR_UNAVAILABLE; });
ipcMain.handle('connector:disable', async () => { const c = aiConnector(); return c ? connectorAudit('turned_off', await c.disable()) : CONNECTOR_UNAVAILABLE; });
ipcMain.handle('connector:setRelay', async (_e, on) => { const c = aiConnector(); return c ? connectorAudit(on === true ? 'relay_on' : 'relay_off', await c.setRelay(on === true)) : CONNECTOR_UNAVAILABLE; });
ipcMain.handle('connector:setLevel', async (_e, level) => { const c = aiConnector(); return c ? connectorAudit('level', await c.setLevel(level), String(level)) : CONNECTOR_UNAVAILABLE; });
// Entries an assistant prepared: the screen lists them, and tells us when the owner
// opened, saved or dismissed one. A saved one is marked in the audit log.
ipcMain.handle('connector:proposals', () => (aiConnector() && _proposals ? _proposals.open() : []));
ipcMain.handle('connector:markProposal', (_e, id, status, reference) => {
  if (!aiConnector() || !_proposals) return null;
  const p = _proposals.mark(id, status, reference);
  if (p && p.status === 'saved') {
    try {
      auditInsert({ userName: 'AI assistant', module: 'ai_connector', action: 'entry_saved', recordType: p.kind, recordId: p.reference || p.id,
        reason: 'Prepared by the AI assistant, reviewed and saved by the owner', metadata: { tool: p.tool } });
    } catch (_) { /* the entry is saved either way */ }
  }
  return p ? { id: p.id, status: p.status } : null;
});
// A question an online assistant put to this company through the relay. The screen
// fetched it with the owner's own sign-in; the answer is read-only, as always.
ipcMain.handle('connector:relayHandle', async (_e, message, headers) => { const c = aiConnector(); return c ? c.handleRelayed(message, headers) : { status: 403, body: null }; });
ipcMain.handle('connector:setAllowed', async (_e, allowed) => { const c = aiConnector(); return c ? c.setAllowed(allowed === true) : null; });

// ── Bill inbox ────────────────────────────────────────────────────────────────
// An email the owner forwarded to this company's private address. The screen
// fetched it from the cloud with the owner's own sign-in; here it is put on this
// computer (the note in the books file, the documents in the company folder) so
// the cloud copy can be erased. It is only ever a waiting item: it becomes a bill
// when the owner opens it in Supplier bills and saves.
const inboxChanged = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('inbox:changed'); } catch (_) {} };
const inboxText = (v, max) => String(v == null ? '' : v).slice(0, max);
ipcMain.handle('inbox:store', (_e, item) => {
  try {
    if (!item || typeof item.id !== 'string') return { ok: false, error: 'bad_item' };
    const data = require('./src/db/database.js');
    // Already here (the cloud copy was not erased last time): nothing to do, let it go.
    if (data.inboxItemGet(item.id)) return { ok: true, added: false };
    const { saveInboxFiles } = require('./src/inbox/files.mjs');
    const { files, rejected } = saveInboxFiles(COMPANY_DATA_DIR, item.id, Array.isArray(item.attachments) ? item.attachments : []);
    const r = data.inboxItemAdd({
      id: item.id,
      received_at: inboxText(item.received_at, 40) || new Date().toISOString(),
      from: inboxText(item.from, 320),
      subject: inboxText(item.subject, 300),
      note: inboxText(item.note, 8000),
      skipped: (Number(item.skipped) || 0) + (Number(rejected) || 0),
      files,
    });
    if (r && r.ok) inboxChanged();
    return { ok: !!(r && r.ok), added: !!(r && r.added) };
  } catch (e) {
    try { Sentry.captureException(e); } catch (_) {}
    return { ok: false, error: 'store_failed' };
  }
});
ipcMain.handle('inbox:list', () => {
  try {
    const { inboxFilePath } = require('./src/inbox/files.mjs');
    return require('./src/db/database.js').inboxItemsList({ status: 'waiting', limit: 50 }).map((it) => ({
      ...it,
      // A document that is no longer on the disk (a backup restored elsewhere) is left out; the note stays.
      files: (it.files || []).map((f) => ({ ...f, fullPath: inboxFilePath(COMPANY_DATA_DIR, f.path) }))
        .filter((f) => f.fullPath && fs.existsSync(f.fullPath)),
    }));
  } catch (_) { return []; }
});
ipcMain.handle('inbox:count', () => { try { return require('./src/db/database.js').inboxWaitingCount(); } catch (_) { return 0; } });
ipcMain.handle('inbox:mark', (_e, id, status, billId, opts) => {
  try {
    if (!['filed', 'dismissed'].includes(status)) return { ok: false };
    const r = require('./src/db/database.js').inboxItemMark(String(id), status, { billId: billId == null ? null : Number(billId) });
    // Once filed, the document lives in the Vault under the bill; the inbox copy goes,
    // unless the screen says filing it failed.
    if (r && r.ok && !(opts && opts.keepFiles === true)) require('./src/inbox/files.mjs').removeInboxFiles(COMPANY_DATA_DIR, String(id));
    if (r && r.ok) inboxChanged();
    return { ok: !!(r && r.ok) };
  } catch (_) { return { ok: false }; }
});

const BACKUP_DIR = () => path.join(COMPANY_DATA_DIR, 'Backups');
const BACKUP_KEEP_DAYS = 30;

// Dialogs and errors raised from this process, in the language the app runs in.
const { createMainStrings } = require('./src/services/mainStrings.cjs');
// The language of the screens, for the words the main process writes itself.
const uiLang = () => companies.getUiLang(USER_DATA_DIR)
  || (String(app.getLocale() || '').toLowerCase().startsWith('fr') ? 'fr' : 'en');
const tm = createMainStrings(uiLang);

// ── SECRETS AT REST ──────────────────────────────────────────────────────────
// Credentials pass through here on every read and write of their storage keys,
// so the renderer keeps seeing plain values while the database holds them
// encrypted with the OS keychain. See src/services/secretsAtRest.cjs.
const { createSecretStore } = require('./src/services/secretsAtRest.cjs');
const secrets = createSecretStore(safeStorage);
const secretGet = (key) => { const r = storageGet(key); if (r && r.value != null) r.value = secrets.revealValue(key, r.value); return r; };
const secretSet = (key, value) => storageSet(key, secrets.protectValue(key, value));
// Existing installs wrote credentials in the clear; once the keychain is
// available they are rewritten protected, unchanged for the renderer.
function protectExistingSecrets() {
  if (!secrets.available()) return 0;
  let n = 0;
  for (const key of secrets.keys) {
    const raw = storageGet(key)?.value;
    if (secrets.needsProtection(key, raw)) { secretSet(key, raw); n++; }
  }
  return n;
}

// ── URL SAFETY ────────────────────────────────────────────────────────────────
// Exact-match allowlist only - no suffix/wildcard matching.
// To allow a new subdomain, add it explicitly.
const ALLOWED_URL_SCHEMES = ['https:'];
const ALLOWED_URL_DOMAINS = [
  // BalanceIQ properties
  'balanceiq.ca',
  'www.balanceiq.ca',

  // GitHub (releases, repo links)
  'github.com',

  // Supabase - ONLY our specific project, not the whole supabase.com platform.
  // Suffix matching would allow any attacker-controlled *.supabase.co project.
  'etiwnesxjypdwhxqnqqq.supabase.co',

  // Stripe - billing portal and checkout only (not stripe.com broadly)
  'checkout.stripe.com',
  'billing.stripe.com',

  // Anthropic - API key setup and docs
  'console.anthropic.com',
  'docs.anthropic.com',

  // Delivery portals
  'www.doordash.com',
  'merchants.ubereats.com',
  'restaurants.skipthedishes.com',
];

// ── SUPABASE PROJECT URL ──────────────────────────────────────────────────────
// Vite inlines VITE_* variables into the RENDERER bundle at build time; it does
// not set them in the main process at runtime. dotenv only loads when the app is
// unpackaged, so in a packaged build process.env.VITE_SUPABASE_URL is empty and
// every main-process Supabase call failed ('supabase_not_configured' on sign-in,
// 'no_supabase' for PAD and quote acceptance).
//
// The project URL is public - it already ships inside the renderer bundle and is
// listed in ALLOWED_URL_DOMAINS above - so falling back to it here leaks nothing
// while making packaged builds work. The env var still wins for local dev.
const DEFAULT_SUPABASE_URL = 'https://etiwnesxjypdwhxqnqqq.supabase.co';

function getSupabaseUrl() {
  // .trim() guards against a trailing newline in the env var, which previously
  // broke net.fetch header validation.
  return (process.env.VITE_SUPABASE_URL || DEFAULT_SUPABASE_URL).trim();
}

// The renderer already holds the public anon key (Vite inlines it into the
// bundle). It registers it here at startup so main-process handlers (PAD, quote
// acceptance) can send it, rather than hardcoding a key into this file.
let _supabaseAnonKey = '';

function getSupabaseAnonKey() {
  return (_supabaseAnonKey || process.env.VITE_SUPABASE_ANON_KEY || '').replace(/\s/g, '');
}

// A mailto: link only opens the mail app with a draft: recipients plus the
// subject, body, cc and bcc fields. Any other field (an attachment path, for
// example) is refused.
const MAILTO_FIELDS = ['subject', 'body', 'cc', 'bcc'];
function isMailtoSafe(parsed, raw) {
  if (typeof raw !== 'string' || raw.length > 20000 || /[\r\n]/.test(raw)) return false;
  let to;
  try { to = decodeURIComponent(parsed.pathname || ''); } catch { return false; }
  const addrOk = (a) => /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(a.trim());
  if (to && !to.split(/[;,]/).filter(Boolean).every(addrOk)) return false;
  for (const [k, v] of parsed.searchParams) {
    const key = k.toLowerCase();
    if (!MAILTO_FIELDS.includes(key)) return false;
    if ((key === 'cc' || key === 'bcc') && v && !v.split(/[;,]/).filter(Boolean).every(addrOk)) return false;
  }
  return true;
}

function isUrlSafe(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === 'mailto:') return isMailtoSafe(parsed, urlString);
    if (!ALLOWED_URL_SCHEMES.includes(parsed.protocol)) return false;
    // Exact match only - no endsWith/suffix matching.
    return ALLOWED_URL_DOMAINS.includes(parsed.hostname);
  } catch {
    return false;
  }
}
// ─────────────────────────────────────────────────────────────────────────────

// Module-level window reference (needed for pos:oauth-result events)
let mainWindow = null;
let biqTray = null;

// POS secrets - main process only, never sent to renderer
const POS_SECRETS = {
  square: {
    sandbox:    { appSecret: process.env.SQUARE_SANDBOX_APP_SECRET || '' },
    production: { appSecret: process.env.SQUARE_APP_SECRET || '' },
  },
  clover: {
    sandbox:    { appSecret: process.env.CLOVER_SANDBOX_APP_SECRET || '' },
    production: { appSecret: process.env.CLOVER_APP_SECRET || '' },
  },
  shopify: {
    clientSecret: process.env.SHOPIFY_CLIENT_SECRET || '',
  },
};

// POS base URLs (env-aware)
function posBaseUrl(posType) {
  const isDev = !app.isPackaged;
  const map = {
    square:  isDev ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com',
    clover:  isDev ? 'https://sandbox.dev.clover.com'     : 'https://api.clover.com',
  };
  return map[posType] || '';
}

// Simple HTTP helper using Electron net module
function netRequest(opts) {
  return new Promise((resolve) => {
    const req = net.request(opts);
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          const body = Buffer.concat(chunks).toString('utf-8');
          resolve({ status: res.statusCode, headers: res.headers || {}, body: JSON.parse(body) });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers || {}, body: {} });
        }
      });
      res.on('error', () => resolve({ status: 0, body: {} }));
    });
    req.on('error', () => resolve({ status: 0, body: {} }));
    if (opts.data) req.write(opts.data);
    req.end();
  });
}

// Exchange OAuth code for access token
// A Shopify shop is always <name>.myshopify.com. The shop domain arrives from a
// deep link anyone can craft, and the access token is sent to it, so anything
// else is refused before a request is built.
function shopifyShopDomain(raw) {
  const shop = String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return /^[a-z0-9][a-z0-9-]{0,98}\.myshopify\.com$/.test(shop) ? shop : null;
}

async function exchangePosOAuthCode(posType, code, shopDomain) {
  const isDev = !app.isPackaged;
  const env = isDev ? 'sandbox' : 'production';

  if (posType === 'square') {
    const secret = POS_SECRETS.square[env].appSecret;
    const appId  = isDev ? 'sandbox-sq0idb-vKGF3m-aVqnfr2d9YPC9cA' : 'sq0idp-8_k0M7m_P8VYYIYZbbF_nA';
    const body = JSON.stringify({
      client_id: appId, client_secret: secret,
      code, grant_type: 'authorization_code',
      redirect_uri: 'https://etiwnesxjypdwhxqnqqq.supabase.co/functions/v1/pos-oauth-callback',
    });
    const res = await netRequest({
      method: 'POST',
      url: `${posBaseUrl('square')}/oauth2/token`,
      headers: { 'Content-Type': 'application/json', 'Square-Version': SQUARE_VERSION },
      data: body,
    });
    if (res.status === 200 && res.body.access_token) {
      return { accessToken: res.body.access_token, merchantId: res.body.merchant_id };
    }
    return { error: res.body.message || `Square token exchange failed (${res.status})` };
  }

  if (posType === 'clover') {
    const secret = POS_SECRETS.clover[env].appSecret;
    const appId  = '5GTA1NCXTO5YY';
    const params = new URLSearchParams({ client_id: appId, client_secret: secret, code });
    const res = await netRequest({
      method: 'GET',
      url: `${posBaseUrl('clover')}/oauth/token?${params}`,
    });
    if (res.status === 200 && res.body.access_token) {
      return { accessToken: res.body.access_token, merchantId: res.body.merchant_id };
    }
    return { error: `Clover token exchange failed (${res.status})` };
  }

  if (posType === 'shopify' && shopDomain) {
    const shop = shopifyShopDomain(shopDomain);
    if (!shop) return { error: 'invalid_shop_domain' };
    const body = JSON.stringify({
      client_id: 'a728cf71c0b64c5d7e0694567a085d0d',
      client_secret: POS_SECRETS.shopify.clientSecret,
      code,
    });
    const res = await netRequest({
      method: 'POST',
      url: `https://${shop}/admin/oauth/access_token`,
      headers: { 'Content-Type': 'application/json' },
      data: body,
    });
    if (res.status === 200 && res.body.access_token) {
      return { accessToken: res.body.access_token, shopDomain: shop };
    }
    return { error: `Shopify token exchange failed (${res.status})` };
  }

  return { error: 'Unknown POS type' };
}

// Handle OAuth deep link callback (balanceiq://oauth/{posType}?code=xxx&state=posType:nonce)
async function handlePosOAuthCallback(url) {
  try {
    const parsed = new URL(url);
    const posType = parsed.hostname === 'oauth' ? parsed.pathname.replace('/', '') : null;
    const shopDomain = parsed.searchParams.get('shop') || null;
    // balanceiq://oauth/square?code=xxx  OR  balanceiq://oauth/shopify?code=xxx&shop=xxx
    const [, , rawPos] = parsed.pathname.split('/'); // /oauth/square → square
    const pos  = rawPos || posType || parsed.host;
    const code = parsed.searchParams.get('code');
    if (!pos || !code) return;

    // Verify the state nonce to prevent CSRF
    const returnedState = parsed.searchParams.get('state') || '';
    const [, returnedNonce] = returnedState.split(':');
    const expectedNonce = _pendingOAuthNonce[pos];
    delete _pendingOAuthNonce[pos]; // consume nonce regardless
    if (!expectedNonce || returnedNonce !== expectedNonce) {
      mainWindow?.webContents.send('pos:oauth-result', { posType: pos, error: 'OAuth state mismatch - possible CSRF. Please try connecting again.' });
      return;
    }

    const result = await exchangePosOAuthCode(pos, code, shopDomain);
    if (result.error) {
      mainWindow?.webContents.send('pos:oauth-result', { posType: pos, error: result.error });
      return;
    }

    // Fetch merchant info and save credentials
    await savePosToken(pos, result);
    const creds = getPosCredentialsMeta();
    mainWindow?.webContents.send('pos:oauth-result', { posType: pos, success: true, credentials: creds });
  } catch (err) {
    mainWindow?.webContents.send('pos:oauth-result', { error: err.message });
  }
}

// Save POS token to SQLite (never expose raw token to renderer)
async function savePosToken(posType, tokenData) {
  const stored = JSON.parse(secretGet('pos-credentials')?.value || '{}');
  const meta   = { connectedAt: new Date().toISOString(), hasToken: true, connected: true };

  if (posType === 'square') {
    // Fetch merchant info - use list endpoint when merchantId is not yet known
    let merchantName = 'Square Merchant';
    let resolvedMerchantId = tokenData.merchantId;
    let locations = [];
    try {
      if (!tokenData.merchantId || tokenData.merchantId === 'manual' || tokenData.merchantId === null) {
        // List merchants (returns the merchant associated with this token)
        const listRes = await netRequest({
          method: 'GET',
          url: `${posBaseUrl('square')}/v2/merchants`,
          headers: { Authorization: `Bearer ${tokenData.accessToken}`, 'Square-Version': SQUARE_VERSION },
        });
        const first = listRes.body?.merchants?.[0];
        if (first) { merchantName = first.business_name || merchantName; resolvedMerchantId = first.id; }
      } else {
        const merchantRes = await netRequest({
          method: 'GET',
          url: `${posBaseUrl('square')}/v2/merchants/${tokenData.merchantId}`,
          headers: { Authorization: `Bearer ${tokenData.accessToken}`, 'Square-Version': SQUARE_VERSION },
        });
        merchantName = merchantRes.body?.merchant?.business_name || merchantName;
      }
      const locsRes = await netRequest({
        method: 'GET',
        url: `${posBaseUrl('square')}/v2/locations`,
        headers: { Authorization: `Bearer ${tokenData.accessToken}`, 'Square-Version': SQUARE_VERSION },
      });
      locations = (locsRes.body?.locations || []).map(l => ({ id: l.id, name: l.name }));
      // Fall back to first location name if merchant name still unknown
      if (merchantName === 'Square Merchant' && locations[0]?.name) merchantName = locations[0].name;
    } catch (_) { /* network error - save anyway with defaults */ }
    stored.square = { ...meta, accessToken: tokenData.accessToken, merchantId: resolvedMerchantId, merchantName, locations, connected: true };
  }

  if (posType === 'clover') {
    let merchantName = 'Clover Merchant';
    let resolvedMerchantId = tokenData.merchantId;
    try {
      // /v3/merchant resolves the merchant tied to this token without needing a merchant ID
      const mRes = await netRequest({
        method: 'GET',
        url: `${posBaseUrl('clover')}/v3/merchant`,
        headers: { Authorization: `Bearer ${tokenData.accessToken}` },
      });
      if (mRes.status === 200 && mRes.body?.id) {
        resolvedMerchantId = mRes.body.id;
        merchantName = mRes.body.name || merchantName;
      }
    } catch (_) {}
    stored.clover = { ...meta, accessToken: tokenData.accessToken, merchantId: resolvedMerchantId, merchantName, connected: true };
  }

  if (posType === 'shopify') {
    let shopName = tokenData.shopDomain || 'Shopify POS';
    try {
      const shopRes = await netRequest({
        method: 'GET',
        url: `https://${tokenData.shopDomain}/admin/api/${SHOPIFY_API_VERSION}/shop.json`,
        headers: { 'X-Shopify-Access-Token': tokenData.accessToken },
      });
      shopName = shopRes.body?.shop?.name || shopName;
    } catch (_) {}
    stored.shopify = { ...meta, accessToken: tokenData.accessToken, shopDomain: tokenData.shopDomain, shopName, connected: true };
  }

  secretSet('pos-credentials', JSON.stringify(stored));
}

// Return credentials metadata (no raw tokens) for renderer
function getPosCredentialsMeta() {
  const stored = JSON.parse(secretGet('pos-credentials')?.value || '{}');
  const safe = {};
  for (const [k, v] of Object.entries(stored)) {
    if (v?.hasToken) {
      // Strip access token before sending to renderer
      const { accessToken: _, ...rest } = v;
      safe[k] = rest;
    }
  }
  return safe;
}

// The name the books go by: the company registry's, else the one typed in the
// company profile. A backup carries it so a restore can say whose data it holds.
function activeCompanyName() {
  if (ACTIVE_COMPANY?.name) return ACTIVE_COMPANY.name;
  try { return JSON.parse(storageGet('dicann-company-info')?.value || '{}').nom || ''; } catch (_) { return ''; }
}

function buildBackupData() {
  const { schemaVersion, schema, sqlite } = getAllTablesForBackup();
  const all = storageGetAll();
  const data = {
    schemaVersion,
    schema,
    company: { id: ACTIVE_COMPANY?.id || null, name: activeCompanyName() },
    appVersion: app.getVersion(),
    legacy: {
      liveData:  all['dicann-v7']          || {},
      roster:    all['dicann-roster']       || [],
      empRoster: all['dicann-emp-roster']   || [],
      suppliers: all['dicann-suppliers-v2'] || [],
      apiConfig: stripApiConfigSecrets(all['dicann-api-config'] || {}),
      plData: {},
    },
    sqlite,
    createdAt: new Date().toISOString(),
  };
  Object.entries(all).forEach(([key, val]) => {
    if (key.startsWith('dicann-pl-')) {
      data.legacy.plData[key.replace('dicann-pl-', '')] = val;
    }
  });
  return data;
}

// Write beside the target then rename, so a crash mid-write never leaves a
// truncated file under the real name.
function writeFileAtomic(filepath, text) {
  const tmp = `${filepath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, 'utf-8');
    fs.renameSync(tmp, filepath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}

async function performAutoBackup() {
  const dir = BACKUP_DIR();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const filepath = path.join(dir, `balanceiq-${today}.json`);
  if (fs.existsSync(filepath)) return; // already backed up today

  writeFileAtomic(filepath, JSON.stringify(buildBackupData(), null, 2));

  // Delete backups older than BACKUP_KEEP_DAYS
  try {
    fs.readdirSync(dir)
      .filter(f => /^balanceiq-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .forEach(f => {
        const d = new Date(f.slice(10, 20));
        const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - BACKUP_KEEP_DAYS);
        if (d < cutoff) fs.unlinkSync(path.join(dir, f));
      });
  } catch (_) {}
}

// A full backup saved where the operator chooses: a USB key, a cloud folder,
// anywhere off this Mac. Same file as the daily one, so it restores the same way.
ipcMain.handle('backup:export', async () => {
  const win = BrowserWindow.getFocusedWindow();
  const nowD = new Date();
  const stamp = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
  const safeName = (activeCompanyName() || 'BalanceIQ').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'BalanceIQ';
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: tm('backupExportTitle'),
    defaultPath: path.join(app.getPath('documents'), `${safeName} - balanceiq-${stamp}.json`),
    filters: [{ name: 'BalanceIQ Backup', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { cancelled: true };
  try {
    writeFileAtomic(filePath, JSON.stringify(buildBackupData(), null, 2));
    return { success: true, path: filePath };
  } catch (e) {
    return { error: `${tm('backupExportFailed')} ${e.message}` };
  }
});

// IPC handlers - daily snapshots (append-only, never update/delete)
ipcMain.handle('snapshot:save', (event, date, data) => {
  return snapshotSave(date, data);
});

ipcMain.handle('snapshot:getByDate', (event, date) => {
  return snapshotGetByDate(date);
});

ipcMain.handle('snapshot:getLatest', (event, date) => {
  return snapshotGetLatest(date);
});

ipcMain.handle('snapshot:listDates', () => {
  return snapshotListDates();
});

// ── Cloud auth token cache ─────────────────────────────────────────────────
// Renderer calls auth:setToken on sign-in/out so main.js can validate bearer.
let _accessToken = null;

// Renderer registers the public anon key at startup so main-process handlers
// (PAD, quote acceptance) can authenticate without a key baked into this file.
ipcMain.handle('supabase:setAnonKey', (_e, key) => {
  _supabaseAnonKey = typeof key === 'string' ? key.replace(/\s/g, '') : '';
  return true;
});

ipcMain.handle('auth:getAccessToken', () => _accessToken);
ipcMain.handle('auth:setToken', (_e, tok) => {
  _accessToken = typeof tok === 'string' && tok ? tok : null;
  return true;
});

// IPC handlers - audit log (append-only, never update/delete)
ipcMain.handle('audit:log', (event, entry) => {
  return auditInsert(entry);
});

ipcMain.handle('audit:query', (event, filters) => {
  return auditQuery(filters || {});
});

ipcMain.handle('audit:deviceId', () => {
  return getDeviceId();
});

// IPC handlers for storage
ipcMain.handle('storage:get', (event, key) => {
  return secretGet(key);
});

ipcMain.handle('storage:set', (event, key, value) => {
  // The invoice and credit note lists live as rows; a write of the whole list goes through the
  // document store, which keeps the rows and the kv_store mirror together.
  const kind = Object.prototype.hasOwnProperty.call(DOCUMENT_KINDS, key) ? DOCUMENT_KINDS[key] : null;
  if (kind) {
    let list;
    try { list = JSON.parse(value); } catch (_) { list = null; }
    const res = documentsReplaceAll(kind, list);
    if (!res.ok) throw new Error(`storage:set ${key}: ${res.error}`);
    return true;
  }
  return secretSet(key, value);
});

// One document at a time: the screen sends what changed, never the whole list.
ipcMain.handle('documents:list', (event, kind) => documentsListReconciled(kind));
ipcMain.handle('documents:saveChanges', (event, kind, changes) => {
  const res = documentsSaveChanges(kind, changes || {});
  if (!res.ok) throw new Error(`documents:saveChanges ${kind}: ${res.error}`);
  return res;
});
ipcMain.handle('books:check', () => {
  try { return booksCheck(); }
  catch (err) { return { ok: false, error: String(err?.message ?? err), checked: { invoices: 0, payments: 0, creditNotes: 0 }, findings: [] }; }
});

// IPC handler - restore from backup
ipcMain.handle('backup:restore', async () => {
  const win = BrowserWindow.getFocusedWindow();

  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: tm('restoreTitle'),
    filters: [{ name: 'BalanceIQ Backup', extensions: ['json'] }],
    properties: ['openFile'],
  });

  if (canceled || filePaths.length === 0) return { cancelled: true };

  let data;
  try {
    const content = fs.readFileSync(filePaths[0], 'utf-8');
    data = JSON.parse(content);
  } catch {
    return { error: tm('restoreInvalid') };
  }

  return restoreBackupData(win, data);
});

// Replace the books with a backup, whatever it came from (a file, the cloud):
// the same checks, the same questions to the owner, the same safety copy first.
//   finish  false when the caller has more to bring back (the documents of a
//           cloud backup) before the screen is told it is done
async function restoreBackupData(win, data, { finish = true } = {}) {
  // Support both new format (schemaVersion + sqlite) and legacy format
  const isNewFormat = data.schemaVersion !== undefined && data.sqlite !== undefined;
  const isLegacyFormat = !isNewFormat && data.liveData !== undefined;
  if (!isNewFormat && !isLegacyFormat) {
    return { error: tm('restoreInvalid') };
  }

  const currentName = activeCompanyName();
  let backupName = '';
  if (isNewFormat) {
    const { schemaVersion: currentVersion } = getAllTablesForBackup();
    if (data.schemaVersion > currentVersion) return { error: tm('restoreNewer') };
    if (backupRestoreVerdict(data) === 'too_old') return { error: tm('restoreTooOld') };
    backupName = data.company?.name || '';
    if (!backupName) {
      try {
        const row = (data.sqlite.kv_store || []).find(r => r.key === 'dicann-company-info');
        backupName = row ? (JSON.parse(row.value).nom || '') : '';
      } catch (_) { backupName = ''; }
    }
    // Another company's backup would replace these books with that company's.
    const norm = (n) => String(n || '').trim().toLowerCase();
    if (backupName && currentName && norm(backupName) !== norm(currentName)) {
      const { response } = await dialog.showMessageBox(win, {
        type: 'warning',
        buttons: [tm('cancel'), tm('restoreAnyway')],
        defaultId: 0,
        cancelId: 0,
        title: tm('restoreConfirmTitle'),
        message: tm('restoreOtherCompany').replace('{backup}', backupName).replace('{current}', currentName),
      });
      if (response === 0) return { cancelled: true };
    }
  }

  const when = (data.createdAt || '').slice(0, 10);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tm('cancel'), tm('restore')],
    defaultId: 0,
    cancelId: 0,
    title: tm('restoreConfirmTitle'),
    message: tm('restoreConfirmMessage'),
    detail: [currentName ? `${tm('restoreCompany')} ${currentName}` : '', when ? `${tm('restoreBackupOf')} ${when}` : '', tm('restoreSafetyCopy')]
      .filter(Boolean).join('\n'),
  });

  if (response === 0) return { cancelled: true };

  // The books as they are now, kept before anything is replaced.
  try {
    const dir = BACKUP_DIR();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    backupDatabaseFile(path.join(dir, `before-restore-${stamp}.db`));
  } catch (e) {
    console.error('backup:restore safety copy failed:', e);
    return { error: `${tm('restoreSafetyCopyFailed')} ${e.message}` };
  }

  if (isNewFormat) {
    // The backup's own tables hold everything, the window storage included; the
    // legacy block repeats part of it for older versions and is not replayed.
    try {
      restoreAllTablesFromBackup(data);
    } catch (e) {
      console.error('backup:restore sqlite error:', e);
      const known = { unbalanced_entries: 'restoreErrUnbalanced', foreign_key_violations: 'restoreErrOrphans', schema_version_newer: 'restoreNewer', schema_version_mismatch: 'restoreTooOld' };
      return { error: known[e.message] ? tm(known[e.message]) : `${tm('restoreFailed')} ${e.message}` };
    }
  } else {
    const legacy = data;
    if (legacy.liveData !== undefined)  storageSet('dicann-v7', JSON.stringify(legacy.liveData));
    if (legacy.roster !== undefined)    storageSet('dicann-roster', JSON.stringify(legacy.roster));
    if (legacy.empRoster !== undefined) storageSet('dicann-emp-roster', JSON.stringify(legacy.empRoster));
    if (legacy.suppliers !== undefined) storageSet('dicann-suppliers-v2', JSON.stringify(legacy.suppliers));
    if (legacy.apiConfig) {
      // A backup written since v1.50 carries no credentials, so a plain overwrite
      // would log the operator out of Stripe and Resend. Keep what is already here.
      let currentCfg = {};
      try { currentCfg = JSON.parse(storageGet('dicann-api-config')?.value || '{}'); } catch { /* no config yet */ }
      storageSet('dicann-api-config', JSON.stringify(mergeApiConfigSecrets(legacy.apiConfig, currentCfg)));
    }
    if (legacy.plData) {
      Object.entries(legacy.plData).forEach(([month, val]) => {
        storageSet(`dicann-pl-${month}`, JSON.stringify(val));
      });
    }
  }

  if (finish) await finishRestore(win);
  return { success: true };
}

async function finishRestore(win, detail = '', { reload = true } = {}) {
  const box = { type: 'info', buttons: ['OK'], title: 'BalanceIQ', message: '✓ ' + tm('restoreDone'), detail };
  await (win && !win.isDestroyed() ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box));
  if (!reload) return;
  const target = win || BrowserWindow.getAllWindows()[0];
  if (target) target.webContents.reload();
}

// IPC handlers - auto-backup info + open folder
ipcMain.handle('backup:getInfo', () => {
  const dir = BACKUP_DIR();
  let lastBackup = null;
  let count = 0;
  try {
    const files = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter(f => /^balanceiq-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
      : [];
    count = files.length;
    if (files.length) lastBackup = files[files.length - 1].slice(10, 20);
  } catch (_) {}
  return { dir, lastBackup, count };
});

ipcMain.handle('backup:openDir', () => {
  const dir = BACKUP_DIR();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  shell.openPath(dir);
});

// Print / PDF windows render generated HTML that can contain imported text. They get
// no script, a sandbox, no navigation, no popups and no permissions. They use their own
// in-memory session so the permission handlers below never touch the main window.
function hardenPrintWindow(win) {
  try {
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('will-redirect', (e) => e.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const ses = win.webContents.session;
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
  } catch (_) {}
}
const PRINT_WEB_PREFERENCES = { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false, partition: 'balanceiq-print' };

// IPC handler - render HTML to PDF bytes (base64) using Chromium's print engine
ipcMain.handle('pdf:toPDF', async (event, html) => {
  const tmpFile = path.join(os.tmpdir(), `balanceiq-topdf-${Date.now()}.html`);
  fs.writeFileSync(tmpFile, html, 'utf-8');
  const pdfWin = new BrowserWindow({
    width: 900, height: 1200, show: false,
    webPreferences: PRINT_WEB_PREFERENCES,
  });
  hardenPrintWindow(pdfWin);
  try {
    await pdfWin.loadFile(tmpFile);
    const pdfData = await pdfWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'Letter',
      margins: { marginType: 'default' },
    });
    pdfWin.close();
    try { fs.unlinkSync(tmpFile); } catch (_) {}
    return { data: pdfData.toString('base64') };
  } catch (err) {
    try { pdfWin.close(); } catch (_) {}
    try { fs.unlinkSync(tmpFile); } catch (_) {}
    return { error: err.message };
  }
});

// IPC handler - open print dialog for a document HTML string
ipcMain.handle('pdf:print', async (event, html, opts = {}) => {
  const tmpFile = path.join(os.tmpdir(), `balanceiq-print-${Date.now()}.html`);
  fs.writeFileSync(tmpFile, html, 'utf-8');
  const printWin = new BrowserWindow({
    width: 900, height: 1100,
    title: 'BalanceIQ - Impression',
    webPreferences: PRINT_WEB_PREFERENCES,
  });
  hardenPrintWindow(printWin);
  await printWin.loadFile(tmpFile);
  // exact: cheques on pre-printed stock, where a default margin or "fit to page"
  // would move every field. Letter size, no margins, no scaling, no headers.
  const printOpts = opts && opts.exact
    ? { margins: { marginType: 'none' }, pageSize: 'Letter', scaleFactor: 100, printBackground: true, landscape: false }
    : {};
  printWin.webContents.print(printOpts, () => {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  });
  return { success: true };
});

// IPC handler - send email via Resend API
// ── Companies ────────────────────────────────────────────────────────────────
ipcMain.handle('companies:list', () => {
  const reg = companies.load(USER_DATA_DIR);
  return { companies: reg.companies.map(companies.publicView), activeId: ACTIVE_COMPANY.id };
});
ipcMain.handle('companies:current', () => ({
  ...companies.publicView(ACTIVE_COMPANY),
  uiLang: companies.getUiLang(USER_DATA_DIR),
  // Used only when no language has been chosen yet on this Mac.
  osLang: String(app.getLocale() || '').toLowerCase().startsWith('fr') ? 'fr' : 'en',
}));
ipcMain.handle('companies:setUiLang', (_e, { lang } = {}) => ({ ok: companies.setUiLang(USER_DATA_DIR, lang) }));
ipcMain.handle('companies:create', (_e, { name } = {}) => {
  try { return { ok: true, company: companies.publicView(companies.createCompany(USER_DATA_DIR, name)) }; }
  catch (err) { return { ok: false, error: String(err?.message || err) }; }
});
ipcMain.handle('companies:rename', (_e, { id, name } = {}) => {
  try { return { ok: true, company: companies.publicView(companies.renameCompany(USER_DATA_DIR, id, name)) }; }
  catch (err) { return { ok: false, error: String(err?.message || err) }; }
});
// Switching restarts the app in the other company, so nothing of one company's
// session - database handle, sign-in, screens - can carry into the other.
ipcMain.handle('companies:switch', (_e, { id } = {}) => {
  try {
    companies.setActive(USER_DATA_DIR, id);
    setTimeout(() => { app.relaunch(); app.quit(); }, 150);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});
ipcMain.handle('companies:bindOrg', (_e, { orgId } = {}) => companies.bindOrg(USER_DATA_DIR, ACTIVE_COMPANY.id, orgId || null));

// ── Invoice delivery status (Resend) ─────────────────────────────────────────
// Where an emailed invoice stands: delivered, bounced, delayed, marked as spam.
// Uses the operator's own Resend key, which never leaves this computer.
ipcMain.handle('email:status', async (_e, { apiKey, id } = {}) => {
  if (!apiKey || !id || !/^[A-Za-z0-9-]{8,64}$/.test(String(id))) return { ok: false, error: 'invalid' };
  const res = await netRequest({ method: 'GET', url: `https://api.resend.com/emails/${encodeURIComponent(id)}`, headers: { Authorization: `Bearer ${apiKey}` } });
  if (res.status >= 200 && res.status < 300) return { ok: true, lastEvent: res.body?.last_event || null };
  return { ok: false, error: res.status === 404 ? 'not_found' : `http_${res.status}` };
});

ipcMain.handle('email:sendResend', async (event, {apiKey, from, to, subject, html, attachments}) => {
  return new Promise((resolve) => {
    const body = JSON.stringify({from, to, subject, html, attachments});
    const req = net.request({
      method: 'POST',
      url: 'https://api.resend.com/emails',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    req.on('response', (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          if (response.statusCode >= 200 && response.statusCode < 300) {
            resolve({ success: true, id: json.id });
          } else {
            resolve({ error: json.message || `Erreur ${response.statusCode}` });
          }
        } catch {
          resolve({ error: tm('mailBadResponse') });
        }
      });
      response.on('error', () => resolve({ error: tm('mailNetwork') }));
    });
    req.on('error', () => resolve({ error: tm('mailNetwork') }));
    req.write(body);
    req.end();
  });
});

// ── IPC handler - gas price (Régie de l'énergie du Québec, location-aware)
//
// Fallback chain:
//   1. Régie de l'énergie - relevé quotidien PDF (updates daily, uses weather location)
//   2. Régie de l'énergie - bulletin hebdomadaire PDF (weekly, same region targeting)
//   3. CAA Canada HTML scraper (original source - kept as last-resort fallback)
//
// TODO: Régie de l'énergie announced real-time station-level prices API for
//       April 2026 launch (regie-energie.qc.ca). Switch to that API once live
//       - it will give per-city prices without PDF parsing and region guessing.
//
// Cache: 24h in-memory, keyed by region so different locations get different prices.
// Rollback: to restore original CAA-only behaviour, comment out the Régie
//   blocks below (steps 1 & 2) and the cache check, leaving only step 3.

const _gasPriceCache = {}; // { [regionKey]: { price, source, fetchedAt } }

// Map lat/lon → ordered list of PDF search terms for the Régie region.
// Terms are tried in order; first match wins in parseRegiePDF().
// Coordinates use signed decimals (negative = West / South).
function coordsToRegieSearchTerms(lat, lon) {
  if (!lat || !lon) return ['Montréal'];

  // Outaouais / Gatineau - west of -75.5°
  if (lon <= -75.5 && lat >= 45.0 && lat <= 47.0) return ['Outaouais', 'Gatineau'];

  // Abitibi-Témiscamingue - far northwest
  if (lon <= -76.0 && lat >= 47.0) return ['Abitibi', 'Val-d\'Or', 'Rouyn'];

  // Nord-du-Québec / Côte-Nord - very northern or far northeast
  if (lat >= 50.0) return ['Côte-Nord', 'Nord-du-Québec', 'Sept-Îles'];

  // Saguenay – Lac-Saint-Jean - lat 47.5–51, lon -69.5 to -76
  if (lat >= 47.5 && lat <= 51.0 && lon >= -76.0 && lon <= -69.5) return ['Saguenay', 'Chicoutimi', 'Lac-Saint-Jean'];

  // Bas-Saint-Laurent / Gaspésie - eastern Quebec, lon > -70.5
  if (lat >= 47.0 && lon >= -70.5) return ['Gaspésie', 'Bas-Saint-Laurent', 'Rimouski', 'Matane'];

  // Québec City / Chaudière-Appalaches - lat 46.3–47.5, lon -70.5 to -72.5
  if (lat >= 46.3 && lat <= 47.5 && lon >= -72.5 && lon <= -70.5) return ['Québec', 'Lévis', 'Sainte-Marie'];

  // Mauricie / Centre-du-Québec - lat 45.8–47, lon -72.5 to -73.8
  if (lat >= 45.8 && lat <= 47.0 && lon >= -73.8 && lon <= -72.5) return ['Mauricie', 'Trois-Rivières', 'Centre-du-Québec'];

  // Estrie / Sherbrooke - lat 45.0–46.3, lon -71.5 to -72.5
  if (lat >= 45.0 && lat <= 46.3 && lon >= -72.5 && lon <= -71.5) return ['Estrie', 'Sherbrooke'];

  // Lanaudière / Laurentides - north of Montréal, lat 45.7–47, lon -73.5 to -75
  if (lat >= 45.7 && lat <= 47.5 && lon >= -75.0 && lon <= -73.5) return ['Laurentides', 'Lanaudière', 'Montréal'];

  // Default: Montréal / Laval / Montérégie
  return ['Montréal', 'Laval', 'Montérégie'];
}

// Fetch a URL using Electron net, return Buffer
function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    const req = net.request({
      url,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BalanceIQ/1.0)',
        'Accept': 'application/pdf,*/*',
      },
    });
    req.on('response', (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

// ── PDF parsing, isolated ─────────────────────────────────────────────────
// Every PDF the app opens - supplier bills, the Régie gas price bulletin - is
// untrusted input, so it is parsed in pdf-worker.js: an Electron utility process
// with no database, no windows and no IPC to the screens. Oversized files are
// refused before it starts, and it is killed when it answers or times out.
const PDF_MAX_BYTES = 25 * 1024 * 1024;
const PDF_TIMEOUT_MS = 20000;

function readPdfIsolated(buffer, { maxPages = 5, timeoutMs = PDF_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!buffer || !buffer.length) return reject(new Error('empty_pdf'));
    if (buffer.length > PDF_MAX_BYTES) return reject(new Error('pdf_too_large'));
    let settled = false;
    const child = utilityProcess.fork(path.join(__dirname, 'pdf-worker.js'), [], {
      serviceName: 'BalanceIQ PDF reader',
      execArgv: ['--max-old-space-size=512'],
      stdio: 'ignore',
    });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch (_) {}
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('pdf_timeout')), timeoutMs);
    child.on('message', (msg) => (msg && msg.ok ? finish(null, msg) : finish(new Error((msg && msg.error) || 'pdf_failed'))));
    child.on('exit', (code) => finish(new Error(`pdf_reader_exited_${code}`)));
    child.once('spawn', () => child.postMessage({ bytes: new Uint8Array(buffer), maxPages }));
  });
}

async function extractRegiePDFText(buffer) {
  const { text } = await readPdfIsolated(buffer, { maxPages: 20 });
  return text;
}

// Parse Régie PDF buffer - extract "Essence ordinaire" price (¢/L) for the target region.
// searchTerms: ordered array of strings to search near (e.g. ['Montréal','Laval']).
// Returns price in ¢/L (integer or float), or null if parsing failed.
//
// PDF row format (per region):  "N.  RegionName  P_mon  P_tue  P_wed  MOYENNE"
// The second-to-last price in the row = most recent day's price (before the average).
async function parseRegiePDF(buffer, searchTerms = ['Montréal']) {
  const rawText = await extractRegiePDFText(buffer);

  // Normalise: collapse whitespace for consistent matching
  const norm = rawText.replace(/\s+/g, ' ');

  // Price pattern: 3-digit number optionally followed by decimal (¢/L, 100–250 range)
  const priceReG = /\b(1[0-9]\d(?:[.,]\d{1,2})?)\b/g;

  // Strategy A: find the location-specific term, collect all prices in the next ~300 chars,
  // take the second-to-last (= today's price; last = MOYENNE).
  for (const term of searchTerms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'i');
    const idx = norm.search(re);
    if (idx === -1) continue;
    const slice = norm.slice(idx, idx + 120);
    const prices = [];
    let m;
    const localRe = new RegExp(priceReG.source, 'g');
    while ((m = localRe.exec(slice)) !== null) {
      const v = parseFloat(m[1].replace(',', '.'));
      if (v >= 100 && v <= 250) prices.push(v);
    }
    if (prices.length >= 2) {
      // second-to-last = today's actual price; last = weekly average
      return prices[prices.length - 2];
    }
    if (prices.length === 1) return prices[0];
  }

  // Strategy B: last resort - first plausible price in the whole document
  const globalRe = /\b(1[0-9]\d(?:[.,]\d{1,2})?)\b/;
  const globalMatch = norm.match(globalRe);
  if (globalMatch) {
    const v = parseFloat(globalMatch[1].replace(',', '.'));
    if (v >= 100 && v <= 250) return v;
  }

  return null; // parse failed
}

ipcMain.handle('gas:getPrice', async (event, opts = {}) => {
  const { lat, lon } = opts;
  const searchTerms = coordsToRegieSearchTerms(lat, lon);
  const regionKey = searchTerms[0]; // cache key per region

  // ── 24h cache check (per region) ────────────────────────────────────────
  const cached = _gasPriceCache[regionKey];
  if (cached && (Date.now() - cached.fetchedAt) < 24 * 60 * 60 * 1000) {
    return { price: cached.price, source: cached.source, cached: true };
  }

  // ── Step 1: Régie de l'énergie - relevé quotidien ────────────────────────
  try {
    const buf = await fetchBuffer(
      'https://www.regie-energie.qc.ca/storage/app/media/consommateurs/informations-pratiques/prix-petrole/publications/Publications-quotidiennes/releve-quotidien/rqe.pdf'
    );
    const cents = await parseRegiePDF(buf, searchTerms);
    if (cents) {
      const result = {
        price: (cents / 100).toFixed(3),
        source: `Régie de l'énergie du Québec - ${regionKey} (daily report)`,
        fetchedAt: Date.now(),
      };
      _gasPriceCache[regionKey] = result;
      return { price: result.price, source: result.source };
    }
  } catch (_) { /* fall through */ }

  // ── Step 2: Régie de l'énergie - bulletin hebdomadaire ───────────────────
  try {
    const buf = await fetchBuffer(
      'https://www.regie-energie.qc.ca/storage/app/media/consommateurs/informations-pratiques/prix-petrole/publications/Publications-hebdomadaires/Bulletin/bulletin.pdf'
    );
    const cents = await parseRegiePDF(buf, searchTerms);
    if (cents) {
      const result = {
        price: (cents / 100).toFixed(3),
        source: `Régie de l'énergie du Québec - ${regionKey} (weekly bulletin)`,
        fetchedAt: Date.now(),
      };
      _gasPriceCache[regionKey] = result;
      return { price: result.price, source: result.source };
    }
  } catch (_) { /* fall through */ }

  // ── Step 3: CAA Canada fallback (read by src/utils/gasPrice.mjs) ─────────
  try {
    const buf = await fetchBuffer('https://www.caa.ca/gas-prices/');
    const priceCents = caaPriceCentsFromHtml(buf.toString('utf-8'));

    if (plausiblePumpPrice(priceCents)) {
      const result = {
        price: (priceCents / 100).toFixed(3),
        source: 'CAA Canada (national average - region unknown)',
        fetchedAt: Date.now(),
      };
      _gasPriceCache[regionKey] = result;
      return { price: result.price, source: result.source };
    }
  } catch (_) { /* fall through */ }

  return { error: 'Price unavailable - check internet connection.' };
});

function createWindow() {
  // Verify SQLite loads before creating the window - show a clear error if it fails
  try {
    const { storageGet, preMigrationSnapshot } = require('./src/db/database.js');
    // A copy of the database file before any migration touches it. The daily
    // export runs later, through the open database, so it cannot be this copy.
    try {
      const snap = preMigrationSnapshot(COMPANY_DATA_DIR, BACKUP_DIR());
      if (snap.taken) console.log('[db] pre-migration copy', JSON.stringify({ from: snap.onDisk, to: snap.latest }));
    } catch (e) { console.error('[db] pre-migration copy failed:', e.message); }
    storageGet('__init_check__');
    try {
      const n = protectExistingSecrets();
      if (n) console.log(`[secrets] ${n} stored credential value(s) now encrypted at rest`);
    } catch (e) { console.error('[secrets] protecting stored credentials failed:', e.message); }
  } catch (err) {
    const { dialog: d } = require('electron');
    d.showErrorBox(
      'Erreur base de données - BalanceIQ',
      `Impossible d'initialiser la base de données SQLite.\n\n${err.message}\n\nSur Mac: exécutez dans Terminal:\n  xattr -cr /Applications/BalanceIQ.app\n\npuis relancez l'application.`
    );
    app.quit();
    return;
  }

  const win = mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: ACTIVE_COMPANY.primary ? 'BalanceIQ' : `BalanceIQ - ${ACTIVE_COMPANY.name}`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Its own web storage per additional company: its own sign-in, its own plan.
      ...(companies.partitionFor(ACTIVE_COMPANY) ? { partition: companies.partitionFor(ACTIVE_COMPANY) } : {}),
    },
  });
  win.webContents.on('did-start-loading', () => { _quitScreenListening = false; });
  // Windows and Linux: closing the window is the quit, so the hold is here.
  win.on('close', (e) => {
    if (process.platform === 'darwin') return;
    try { if (quitGate.hold(() => { try { win.close(); } catch (_) {} })) e.preventDefault(); } catch (_) {}
  });

  const isDev = !app.isPackaged && process.env.NODE_ENV !== 'test';

  // The window shows the app and nothing else. A link with an external target
  // goes to the system browser through the same allowlist as shell:openExternal;
  // navigating the window itself away from the app is refused; and no web
  // permission is granted except the desktop notifications the app raises.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isUrlSafe(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    const own = isDev ? url.startsWith('http://localhost:5173') : url.startsWith('file://');
    if (own) return;
    event.preventDefault();
    if (isUrlSafe(url)) shell.openExternal(url);
  });
  if (app.isPackaged) {
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
    win.webContents.on('before-input-event', (event, input) => {
      const k = String(input.key || '').toLowerCase();
      const inspect = input.key === 'F12' || ((input.control || input.meta) && input.shift && (k === 'i' || k === 'j' || k === 'c')) || (input.meta && input.alt && k === 'i');
      if (inspect) event.preventDefault();
    });
  }
  win.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'notifications');
  });

  if (isDev) {
    win.loadURL('http://localhost:5173');
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(path.join(__dirname, 'dist', 'index.html'));
  }

  // ── SYSTEM TRAY ──────────────────────────────────────────────────────────
  try {
    const trayIconPath = path.join(__dirname, 'resources', 'tray-icon.png');
    let trayIcon;
    if (fs.existsSync(trayIconPath)) {
      trayIcon = nativeImage.createFromPath(trayIconPath).resize({ width: 16, height: 16 });
      if (process.platform === 'darwin') trayIcon.setTemplateImage(true);
    } else {
      trayIcon = nativeImage.createEmpty();
    }
    biqTray = new Tray(trayIcon);
    biqTray.setToolTip('BalanceIQ');
    // Double-click restores window (Windows behaviour)
    biqTray.on('double-click', () => { win.show(); win.focus(); });
  } catch (_e) {
    // Tray is non-critical - continue without it if icon is missing
  }
}

ipcMain.handle('shell:openExternal', (_event, url) => {
  if (!isUrlSafe(url)) {
    console.warn('Blocked unsafe external URL:', url);
    return Promise.resolve();
  }
  return shell.openExternal(url);
});

ipcMain.handle('url:validate', (_event, url) => isUrlSafe(url));

ipcMain.handle('tray:updateSales', (_event, { sales, date }) => {
  if (biqTray) biqTray.setToolTip(`BalanceIQ - ${date}: ${sales}`);
});

// ── POS INTEGRATION IPC ────────────────────────────────────────────────────

ipcMain.handle('pos:getCredentials', () => getPosCredentialsMeta());

const OAUTH_CALLBACK_URL = 'https://etiwnesxjypdwhxqnqqq.supabase.co/functions/v1/pos-oauth-callback';

// Pending OAuth nonces - keyed by posType. Cleared after use or on new flow start.
const _pendingOAuthNonce = {};

ipcMain.handle('pos:startOAuth', async (_event, posType, shopDomain) => {
  const isDev = !app.isPackaged;
  // The code exchange needs the app secret, and only a development environment
  // has one: a packaged build cannot finish this flow. Say so, instead of
  // opening the provider's page and failing after the user has consented.
  if (posType === 'square' || posType === 'clover') {
    const secret = POS_SECRETS[posType]?.[isDev ? 'sandbox' : 'production']?.appSecret;
    if (!secret) {
      mainWindow?.webContents.send('pos:oauth-result', { posType, success: false, error: 'pos_oauth_unavailable' });
      return { started: false, error: 'pos_oauth_unavailable' };
    }
  }
  // Generate a random nonce to bind this OAuth flow to this session
  const nonce = crypto.randomUUID();
  _pendingOAuthNonce[posType] = nonce;
  const state = `${posType}:${nonce}`;

  let authUrl;
  if (posType === 'square') {
    const appId = isDev ? 'sandbox-sq0idb-vKGF3m-aVqnfr2d9YPC9cA' : 'sq0idp-8_k0M7m_P8VYYIYZbbF_nA';
    const base  = isDev ? 'https://connect.squareupsandbox.com' : 'https://connect.squareup.com';
    const p = new URLSearchParams({ client_id: appId, scope: 'PAYMENTS_READ ORDERS_READ MERCHANT_PROFILE_READ', redirect_uri: OAUTH_CALLBACK_URL, state });
    authUrl = `${base}/oauth2/authorize?${p}`;
  } else if (posType === 'clover') {
    const base = isDev ? 'https://sandbox.dev.clover.com' : 'https://www.clover.com';
    const p = new URLSearchParams({ client_id: '5GTA1NCXTO5YY', redirect_uri: OAUTH_CALLBACK_URL, state });
    authUrl = `${base}/oauth/authorize?${p}`;
  } else if (posType === 'shopify' && shopDomain) {
    const shop = shopifyShopDomain(shopDomain);
    if (!shop) return { error: 'invalid_shop_domain' };
    const p = new URLSearchParams({ client_id: 'a728cf71c0b64c5d7e0694567a085d0d', scope: 'read_orders,read_products', redirect_uri: OAUTH_CALLBACK_URL, state });
    authUrl = `https://${shop}/admin/oauth/authorize?${p}`;
  }
  if (authUrl) shell.openExternal(authUrl);
  return { started: !!authUrl };
});

ipcMain.handle('pos:saveManualToken', async (_event, posType, accessToken, shopDomain) => {
  try {
    await savePosToken(posType, { accessToken, merchantId: null, shopDomain });
    const creds = getPosCredentialsMeta();
    return { success: true, credentials: creds };
  } catch (err) {
    console.error('[pos:saveManualToken]', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('pos:disconnect', (_event, posType) => {
  const stored = JSON.parse(secretGet('pos-credentials')?.value || '{}');
  delete stored[posType];
  secretSet('pos-credentials', JSON.stringify(stored));
  return { success: true };
});

ipcMain.handle('pos:testConnection', async (_event, posType) => {
  const stored = JSON.parse(secretGet('pos-credentials')?.value || '{}');
  const cred = stored[posType];
  if (!cred?.accessToken) return { connected: false, error: 'No token stored' };
  try {
    if (posType === 'square') {
      const url = `${posBaseUrl('square')}/v2/locations`;
      console.log('[pos:testConnection] square url:', url, 'merchant:', cred.merchantName || '(unknown)');
      const res = await netRequest({ method: 'GET', url, headers: { Authorization: `Bearer ${cred.accessToken}`, 'Square-Version': SQUARE_VERSION } });
      console.log('[pos:testConnection] square status:', res.status, 'body keys:', Object.keys(res.body||{}));
      const ok = res.status === 200;
      const name = ok ? (res.body?.locations?.[0]?.name || cred.merchantName || 'Square') : undefined;
      if (!ok) return { connected: false, error: `HTTP ${res.status}: ${JSON.stringify(res.body).slice(0,200)}` };
      return { connected: ok, merchantName: name };
    }
    if (posType === 'clover') {
      const url = cred.merchantId
        ? `${posBaseUrl('clover')}/v3/merchants/${cred.merchantId}`
        : `${posBaseUrl('clover')}/v3/merchant`;
      const res = await netRequest({ method: 'GET', url, headers: { Authorization: `Bearer ${cred.accessToken}` } });
      if (!res.status === 200) return { connected: false, error: `HTTP ${res.status}: ${JSON.stringify(res.body).slice(0,200)}` };
      return { connected: res.status === 200, merchantName: res.body?.name };
    }
    if (posType === 'shopify') {
      const res = await netRequest({ method: 'GET', url: `https://${shopifyShopDomain(cred.shopDomain) || 'invalid.myshopify.com.invalid'}/admin/api/${SHOPIFY_API_VERSION}/shop.json`, headers: { 'X-Shopify-Access-Token': cred.accessToken } });
      return { connected: res.status === 200, merchantName: res.body?.shop?.name };
    }
  } catch (err) { return { connected: false, error: err.message }; }
  return { connected: false };
});

// One day of sales from the connected POS. The reading itself is in
// src/services/pos/ (fetchDay.mjs and one file per POS); this hands it the stored
// token and the request function, so the token stays in the main process.
ipcMain.handle('pos:fetchDailySales', async (_event, posType, dateStr) => {
  let cred;
  try { cred = JSON.parse(secretGet('pos-credentials')?.value || '{}')[posType]; } catch (_) { cred = null; }
  if (!cred?.accessToken) return { error: 'pos_not_connected' };
  const result = await fetchPosDay({
    posType, cred, dateStr,
    request: netRequest,
    baseUrl: posBaseUrl(posType),
    shop: posType === 'shopify' ? shopifyShopDomain(cred.shopDomain) : null,
  });
  // The status is logged, never the reply: it holds the store's sales.
  if (result.error) console.warn('[pos:fetchDailySales]', posType, result.error, result.status ?? '');
  return result;
});

// ── DELIVERY PAYOUT WATCHER ────────────────────────────────────────────────
const DELIVERY_PATTERNS = {
  doordash: [/doordash/i, /door.dash/i, /dd.payout/i, /merchant.payment/i],
  ubereats: [/uber.eats/i, /ubereats/i, /ue.payout/i, /eats.report/i],
  skip: [/skipthedishes/i, /skip.dishes/i, /skip.payout/i, /skip.report/i],
};
function detectDeliveryPlatform(filename) {
  for (const [platform, patterns] of Object.entries(DELIVERY_PATTERNS)) {
    if (patterns.some(p => p.test(filename))) return platform;
  }
  return null;
}
let deliveryWatcher = null;

ipcMain.handle('delivery:watchDownloads', () => {
  if (deliveryWatcher) return { ok: true };
  const downloadsDir = app.getPath('downloads');
  try {
    deliveryWatcher = fs.watch(downloadsDir, (event, filename) => {
      if (!filename || event !== 'rename') return;
      if (!filename.toLowerCase().endsWith('.csv')) return;
      const platform = detectDeliveryPlatform(filename);
      if (!platform) return;
      const fullPath = path.join(downloadsDir, filename);
      setTimeout(() => {
        try {
          if (!fs.existsSync(fullPath)) return;
          const stat = fs.statSync(fullPath);
          if (stat.size < 50) return;
          const content = fs.readFileSync(fullPath, 'utf-8');
          mainWindow?.webContents.send('delivery:file-detected', { platform, fileName: filename, content });
        } catch {}
      }, 1200);
    });
    return { ok: true, dir: downloadsDir };
  } catch (e) {
    return { error: e.message };
  }
});

ipcMain.handle('delivery:stopWatch', () => {
  if (deliveryWatcher) { deliveryWatcher.close(); deliveryWatcher = null; }
  return { ok: true };
});

ipcMain.handle('ocr:selectImage', async () => {
  const result = await dialog.showOpenDialog({
    title: tm('pickInvoice'),
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  const filePath = result.filePaths[0];

  // Load image and resize to max 1800px on longest side (plenty for OCR)
  let img = nativeImage.createFromPath(filePath);
  const { width, height } = img.getSize();
  const MAX_DIM = 1800;
  if (width > MAX_DIM || height > MAX_DIM) {
    const scale = MAX_DIM / Math.max(width, height);
    img = img.resize({ width: Math.round(width * scale), height: Math.round(height * scale) });
  }

  // Always output JPEG at quality 85 - consistent and compact
  const jpeg = img.toJPEG(85);
  return {
    base64: jpeg.toString('base64'),
    mimeType: 'image/jpeg',
    fileName: path.basename(filePath),
  };
});

ipcMain.handle('delivery:openPortal', (_event, platform) => {
  const urls = {
    doordash: 'https://www.doordash.com/merchant/financials/payouts',
    ubereats: 'https://merchants.ubereats.com/manager/reports',
    skip: 'https://restaurants.skipthedishes.com/',
  };
  const url = urls[platform];
  if (url) shell.openExternal(url);
  return { ok: !!url };
});

ipcMain.handle('docs:download', async (_event, { url, filename }) => {
  try {
    // Allowlist: only Supabase signed storage URLs over https
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch { return { error: 'Invalid URL' }; }
    if (parsedUrl.protocol !== 'https:') return { error: 'Only https URLs are allowed' };
    let ownHost = '';
    try { ownHost = new URL(getSupabaseUrl()).hostname; } catch { /* none */ }
    if (!ownHost || parsedUrl.hostname !== ownHost) return { error: 'Only BalanceIQ storage URLs are allowed' };
    if (!parsedUrl.pathname.startsWith('/storage/v1/object/sign/')) return { error: 'Only signed storage URLs are allowed' };

    const downloadsDir = app.getPath('downloads');
    const safeName = path.basename(filename);
    if (!safeName || safeName === '.' || safeName === '..') {
      return { error: 'Invalid filename' };
    }
    const destPath = path.join(downloadsDir, safeName);
    const SIZE_LIMIT = 50 * 1024 * 1024; // 50 MB
    const response = await new Promise((resolve, reject) => {
      const req = net.request({ method: 'GET', url });
      const chunks = [];
      let totalSize = 0;
      req.on('response', res => {
        res.on('data', c => {
          totalSize += c.length;
          if (totalSize > SIZE_LIMIT) { req.abort(); reject(new Error('File too large (max 50 MB)')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    fs.writeFileSync(destPath, response);
    // Do NOT auto-open: download-and-open is effectively download-and-execute.
    // Return the path and folder so the renderer can show a notification with
    // explicit "Open" / "Show in folder" buttons (user's choice).
    return { ok: true, path: destPath, folder: downloadsDir };
  } catch(e) {
    return { error: e.message };
  }
});

// File types that run code when opened. They can be saved, never launched from
// inside the app.
const LAUNCHABLE_EXT = /\.(app|command|exe|msi|bat|cmd|com|scr|pif|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|jar|sh|bash|zsh|csh|pkg|dmg|iso|lnk|url|webloc|terminal|workflow|action|scpt|scptd|applescript|appex|dylib|so|dll|reg|hta|cpl|msc|docm|xlsm|pptm|settingcontent-ms|desktop|run|bin|deb|rpm|appimage)$/i;
const isLaunchableFile = (p) => LAUNCHABLE_EXT.test(String(p || '').trim().replace(/[. ]+$/, ''));

ipcMain.handle('file:openDownloaded', async (_event, filePath) => {
  // Verify the file is actually inside the downloads directory (defense in depth).
  const downloadsDir = app.getPath('downloads');
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(downloadsDir + path.sep) && resolved !== downloadsDir) {
    throw new Error('Cannot open files outside downloads directory');
  }
  if (isLaunchableFile(resolved)) throw new Error('This file type cannot be opened from BalanceIQ. Use Show in folder.');
  return shell.openPath(resolved);
});

ipcMain.handle('file:showInFolder', (_event, filePath) => {
  const downloadsDir = app.getPath('downloads');
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(downloadsDir + path.sep) && resolved !== downloadsDir) {
    throw new Error('Cannot show files outside downloads directory');
  }
  shell.showItemInFolder(resolved);
});

// ── FORECAST IPC ──
ipcMain.handle('forecast:clearAll', () => forecastClearAll());
ipcMain.handle('demo:purgeSqlite', () => demoPurgeSqlite());
ipcMain.handle('demo:status', () => demoCompanyStatus());
ipcMain.handle('forecast:products:getAll', () => forecastProductsGetAll());
ipcMain.handle('forecast:products:upsert', (_e, p) => forecastProductUpsert(p));

ipcMain.handle('forecast:sales:getForDate', (_e, date) => forecastSalesGetForDate(date));
ipcMain.handle('forecast:sales:getForProduct', (_e, productId, limit) => forecastSalesGetForProduct(productId, limit));
ipcMain.handle('forecast:sales:getRange', (_e, from, to) => forecastSalesGetRange(from, to));
ipcMain.handle('forecast:sales:upsert', (_e, record) => forecastSalesUpsert(record));
ipcMain.handle('forecast:sales:deleteForDate', (_e, date) => forecastSalesDeleteForDate(date));

ipcMain.handle('forecast:imports:getAll',        ()               => forecastImportsGetAll());
ipcMain.handle('forecast:imports:log',           (_e, record)     => forecastImportLog(record));
ipcMain.handle('forecast:imports:delete',        (_e, id)         => forecastImportDelete(id));
ipcMain.handle('forecast:imports:markReplaced',  (_e, date, byId) => forecastImportMarkReplaced(date, byId));

ipcMain.handle('forecast:weather:getRange', (_e, from, to) => forecastWeatherGetRange(from, to));
ipcMain.handle('forecast:weather:upsert', (_e, record) => forecastWeatherUpsert(record));

ipcMain.handle('forecast:csvMappings:getAll', () => forecastCsvMappingsGetAll());
ipcMain.handle('forecast:csvMappings:save', (_e, mapping) => forecastCsvMappingSave(mapping));

// Learned Patterns
ipcMain.handle('forecast:patterns:getAll', () => learnedPatternsGetAll());
ipcMain.handle('forecast:patterns:upsert', (_e, p) => learnedPatternUpsert(p));

// Prediction Accuracy
ipcMain.handle('forecast:accuracy:getAll', () => predAccuracyGetAll());
ipcMain.handle('forecast:accuracy:getForProduct', (_e, id) => predAccuracyGetForProduct(id));
ipcMain.handle('forecast:accuracy:upsert', (_e, r) => predAccuracyUpsert(r));

// Insights
ipcMain.handle('forecast:insights:getAll', () => insightsGetAll());
ipcMain.handle('forecast:insights:getUnreadCount', () => insightsGetUnreadCount());
ipcMain.handle('forecast:insights:upsert', (_e, ins) => insightUpsert(ins));
ipcMain.handle('forecast:insights:markRead', (_e, id) => insightMarkRead(id));
ipcMain.handle('forecast:insights:markAllRead', () => insightMarkAllRead());

// Checklist
ipcMain.handle('checklist:getTemplates',    ()          => checklistTemplatesGetAll());
ipcMain.handle('checklist:saveTemplate',    (_e, t)     => checklistTemplateUpsert(t));
ipcMain.handle('checklist:deleteTemplate',  (_e, id)    => checklistTemplateDelete(id));
ipcMain.handle('checklist:getEntries',      (_e, date)  => checklistEntriesGetForDate(date));
ipcMain.handle('checklist:getEntriesRange', (_e, f, to) => checklistEntriesGetRange(f, to));
ipcMain.handle('checklist:saveEntry',       (_e, entry) => checklistEntryUpsert(entry));

// ── Recipe Costing IPC ──────────────────────────────────────────────────────
ipcMain.handle('ingredients:getAll',           ()             => ingredientsGetAll());
ipcMain.handle('ingredients:save',             (_e, p)        => ingredientUpsert(p));
ipcMain.handle('ingredients:delete',           (_e, id)       => ingredientDelete(id));
ipcMain.handle('ingredients:aliasesGet',       (_e, id)       => ingredientAliasesGetForIngredient(id));
ipcMain.handle('ingredients:aliasSave',        (_e, a)        => ingredientAliasUpsert(a));
ipcMain.handle('ingredients:aliasDelete',      (_e, id)       => ingredientAliasDelete(id));
ipcMain.handle('ingredients:aliasFind',        (_e, alias, s) => ingredientAliasFindMatch(alias, s));
ipcMain.handle('priceHistory:get',             (_e, id)       => priceHistoryGetForIngredient(id));
ipcMain.handle('priceHistory:getLast',         (_e, id, s)    => priceHistoryGetLastPrice(id, s));
ipcMain.handle('priceHistory:save',            (_e, r)        => priceHistorySave(r));
ipcMain.handle('recipes:getAll',               ()             => recipesGetAll());
ipcMain.handle('recipes:save',                 (_e, r)        => recipeUpsert(r));
ipcMain.handle('recipes:delete',               (_e, id)       => recipeDelete(id));
ipcMain.handle('recipes:ingredientsGet',       (_e, id)       => recipeIngredientsGet(id));
ipcMain.handle('recipes:ingredientsSetAll',    (_e, id, list) => recipeIngredientsSetAll(id, list));
ipcMain.handle('invoiceLines:save',            (_e, items)    => invoiceLineItemsSave(items));
ipcMain.handle('invoiceLines:getForInvoice',   (_e, ref)      => invoiceLineItemsGetForInvoice(ref));
ipcMain.handle('invoiceLines:getRecent',       ()             => invoiceLineItemsGetRecent());

// ── Food Waste IPC ──────────────────────────────────────────────────────────
ipcMain.handle('waste:getRange',  (_e, f, to) => wasteGetRange(f, to));
ipcMain.handle('waste:save',      (_e, entry) => wasteSave(entry));
ipcMain.handle('waste:delete',    (_e, id)    => wasteDelete(id));

// ── Tip Pooling IPC ─────────────────────────────────────────────────────────
ipcMain.handle('tipPool:config:get',       ()             => tipPoolConfigGet());
ipcMain.handle('tipPool:config:save',      (_e, cfg)      => tipPoolConfigSave(cfg));
ipcMain.handle('tipPool:session:get',      (_e, date)     => tipPoolSessionGet(date));
ipcMain.handle('tipPool:session:getRange', (_e, f, to)    => tipPoolSessionGetRange(f, to));
ipcMain.handle('tipPool:session:save',     (_e, session)  => tipPoolSessionSave(session));

// ── Écocontribution IPC ──────────────────────────────────────────────────────
ipcMain.handle('eco:items:getAll',          ()              => ecoItemsGetAll());
ipcMain.handle('eco:items:upsert',          (_e, item)      => ecoItemUpsert(item));
ipcMain.handle('eco:items:delete',          (_e, id)        => ecoItemDelete(id));
ipcMain.handle('eco:config:get',            ()              => ecoConfigGet());
ipcMain.handle('eco:config:save',           (_e, cfg)       => ecoConfigSave(cfg));
ipcMain.handle('eco:rates:getForYear',      (_e, year)      => ecoRatesGetForYear(year));
ipcMain.handle('eco:rates:upsert',          (_e, rate)      => ecoRateUpsert(rate));
ipcMain.handle('eco:usage:getForYear',      (_e, year)      => ecoUsageGetForYear(year));
ipcMain.handle('eco:usage:upsert',          (_e, usage)     => ecoUsageUpsert(usage));
ipcMain.handle('eco:usage:delete',          (_e, y, pid, lid)=>ecoUsageDelete(y, pid, lid));

// Register balanceiq:// as protocol handler for OAuth callbacks
app.setAsDefaultProtocolClient('balanceiq');

// macOS: deep link via open-url event
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (url.startsWith('balanceiq://oauth/')) handlePosOAuthCallback(url);
  if (url.startsWith('balanceiq://subscription-success') || url.startsWith('balanceiq://portal-return')) {
    if (mainWindow) mainWindow.webContents.send('subscription:planRefresh');
  }
});

// Windows: deep link arrives as second argv when app is already running
if (process.env.NODE_ENV !== 'test' && !process.env.BIQ_PDF_SELFTEST && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const url = argv.find(a => a.startsWith('balanceiq://'));
    if (url?.startsWith('balanceiq://oauth/')) handlePosOAuthCallback(url);
    if (url?.startsWith('balanceiq://subscription-success') || url?.startsWith('balanceiq://portal-return')) {
      if (mainWindow) mainWindow.webContents.send('subscription:planRefresh');
    }
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });
}

app.on('will-quit', () => { try { if (_connector) _connector.stop(); } catch (_) {} });
app.whenReady().then(() => {
  // Packaging check: BIQ_PDF_SELFTEST=/path/to.pdf reads the file through the PDF
  // utility process, prints what it found and quits, without opening a window.
  if (process.env.BIQ_PDF_SELFTEST) {
    readPdfIsolated(fs.readFileSync(process.env.BIQ_PDF_SELFTEST), { maxPages: 2 })
      .then(r => console.log('PDF_SELFTEST_OK ' + JSON.stringify({ pages: r.pages.length, items: r.items.length, first: r.items[0] && r.items[0].str })))
      .catch(e => console.log('PDF_SELFTEST_FAIL ' + e.message))
      .finally(() => app.exit(0));
    return;
  }
  // The installed app has no reload and no developer tools. The menu keeps the
  // editing shortcuts, zoom, window controls and (on macOS) the app menu; role
  // items take their labels from the operating system's language.
  if (app.isPackaged) {
    const viewLabel = (companies.getUiLang(USER_DATA_DIR) || 'fr') === 'en' ? 'View' : 'Affichage';
    const tpl = [
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      { role: 'editMenu' },
      {
        label: viewLabel,
        submenu: [
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          // The same with "=" alone, the way the key is usually pressed without Shift.
          { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
  }
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  // Auto-backup - runs on every launch, one file per day
  setTimeout(() => { performAutoBackup().catch(() => {}); }, 3000);

  // Bills recorded on v1.69.0 to v1.70.0 put their recoverable tax in 2100 / 2110.
  // Repaired after the daily backup, so the copy taken today predates the change;
  // once done there is nothing left to find on later launches.
  setTimeout(() => {
    try {
      const doneKey = 'balanceiq-repair-bill-tax-accounts-done';
      const done = storageGet(doneKey);
      if (!done || !done.value) {
        const r = supplierBillRepairTaxAccounts();
        if (r.found) console.log('[bills] tax accounts repaired', JSON.stringify(r));
        const failed = (Array.isArray(r.failed) ? r.failed.length : Number(r.failed || r.errors || 0)) > 0;
        if (!failed) storageSet(doneKey, JSON.stringify({ at: new Date().toISOString() }));
      }
    } catch (e) { console.error('[bills] tax account repair failed:', e.message); }
    // Opening balances corrected before v1.81.0 left their ledger entry on the
    // old amount or date. Same timing as above: after today's backup.
    try {
      const r = bankResyncOpeningEntries();
      if (r.fixed.length) console.log('[bank] opening entries re-posted', JSON.stringify(r));
    } catch (e) { console.error('[bank] opening entry resync failed:', e.message); }
    // Card payments and transfers recorded on the wrong side before v1.86.0.
    try {
      const r = bankRepairTransferFlags();
      if (r.fixed.length) console.log('[bank] transfer sides repaired', JSON.stringify(r));
    } catch (e) { console.error('[bank] transfer side repair failed:', e.message); }
  }, 8000);

  // Auto-updater - GitHub API fetch (works without code signing)
  if (app.isPackaged) {
    const https = require('https');
    const currentVersion = app.getVersion();

    const fetchLatestVersion = () => new Promise((resolve, reject) => {
      const req = https.get(
        'https://api.github.com/repos/dicanns/balanceiq/releases/latest',
        { headers: { 'User-Agent': 'BalanceIQ-Updater' } },
        (res) => {
          let body = '';
          res.on('data', chunk => body += chunk);
          res.on('end', () => {
            try { resolve(JSON.parse(body)); }
            catch (e) { reject(e); }
          });
        }
      );
      req.on('error', reject);
      req.setTimeout(10000, () => { req.destroy(); reject(new Error('timeout')); });
    });

    // SECURITY NOTE: Update check trusts GitHub's release API and asset URLs.
    // The packaged app is code-signed (macOS) but there is no hash-pinned update
    // manifest or in-app signature verification. This is a known trust gap.
    // TODO: Implement signed update manifest when user base justifies the
    // infrastructure (see codex-review/codex_roadmap_LATER_2026-04-01.md).
    const checkForUpdate = async () => {
      try {
        const release = await fetchLatestVersion();
        const latest = (release.tag_name || '').replace(/^v/, '');
        const notify = (ch, p) => BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) w.webContents.send(ch, p);
        });
        if (latest && latest !== currentVersion) {
          const isWin = process.platform === 'win32';
          const url = release.assets?.find(a => isWin ? a.name.endsWith('.exe') : a.name.endsWith('.dmg'))?.browser_download_url
            || release.html_url;
          // Only this repository's own release pages and assets are ever offered,
          // whatever the API answered.
          if (typeof url === 'string' && /^https:\/\/github\.com\/dicanns\/balanceiq\/releases\//.test(url)) {
            notify('update:available', { version: latest, url });
          } else {
            console.warn('[update] release url not on this repository, ignored');
          }
        } else {
          notify('update:status', 'up-to-date');
        }
      } catch (e) {
        BrowserWindow.getAllWindows().forEach(w => {
          if (!w.isDestroyed()) w.webContents.send('update:status', 'error: ' + e.message);
        });
      }
    };

    // Check 5s after launch
    setTimeout(checkForUpdate, 5000);

    ipcMain.handle('updater:check', () => false); // kept for compat
    ipcMain.handle('updater:checkNow', async () => {
      await checkForUpdate();
    });
  }
});

// ── POS Report Scan ──────────────────────────────────────────────────────────
// Tesseract OCR worker (created once, reused across IPC calls)
let _ocrWorker = null;
ipcMain.handle('posScan:ocr', async (_e, base64PNG) => {
  if (!_ocrWorker) {
    const { createWorker } = require('tesseract.js');
    _ocrWorker = await createWorker(['fra', 'eng']);
  }
  const buf = Buffer.from(base64PNG, 'base64');
  const { data: { text } } = await _ocrWorker.recognize(buf);
  return text;
});

ipcMain.handle('posScan:selectFile', async () => {
  const result = await dialog.showOpenDialog({
    title: tm('pickPosReport'),
    filters: [
      { name: 'Rapports POS', extensions: ['pdf', 'png', 'jpg', 'jpeg'] },
    ],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  const filePath = result.filePaths[0];
  const ext = path.extname(filePath).toLowerCase().replace('.', '');
  const mimeMap = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
  const mimeType = mimeMap[ext] || 'application/octet-stream';
  const fileBuffer = fs.readFileSync(filePath);
  const base64 = fileBuffer.toString('base64');
  return { base64, mimeType, fileName: path.basename(filePath) };
});

ipcMain.handle('posScan:templates:getAll', () => posScanTemplatesGetAll());
ipcMain.handle('posScan:templates:save', (_e, tpl) => posScanTemplateSave(tpl));
ipcMain.handle('posScan:templates:delete', (_e, id) => posScanTemplateDelete(id));
ipcMain.handle('posScan:templates:markUploaded', (_e, id) => posScanTemplateMarkUploaded(id));

ipcMain.handle('posScan:history:save', (_e, entry) => posScanHistorySave(entry));
ipcMain.handle('posScan:history:getRecent', (_e, limit) => posScanHistoryGetRecent(limit));
ipcMain.handle('posScan:history:getForDate', (_e, dateKey) => posScanHistoryGetForDate(dateKey));

// ── Upgrade Prompt Dismissals ──────────────────────────────────────────────
ipcMain.handle('upgradePrompt:getDismissedAt', (_e, key) => upgradePromptGetDismissedAt(key));
ipcMain.handle('upgradePrompt:dismiss',        (_e, key) => upgradePromptDismiss(key));

// ── Onboarding Checklist ──────────────────────────────────────────────────
ipcMain.handle('onboarding:getAll',   ()         => onboardingGetAll());
ipcMain.handle('onboarding:markDone', (_e, key)  => onboardingMarkDone(key));
ipcMain.handle('onboarding:reset',    ()         => onboardingReset());

// ── P&L Invoice History (Vendor Price Intelligence) ────────────────────────
ipcMain.handle('plPriceIntel:record',    (_e, r)              => plInvoiceHistoryRecord(r));
ipcMain.handle('plPriceIntel:getLast',   (_e, key, excludeId) => plInvoiceHistoryGetLast(key, excludeId));
ipcMain.handle('plPriceIntel:getRecent', (_e, key, limit)     => plInvoiceHistoryGetRecent(key, limit));

// ── Chart of Accounts ─────────────────────────────────────────────────────────
ipcMain.handle('coa:list',               ()                   => coaList());
ipcMain.handle('coa:create',             (_e, fields)         => coaCreate(fields));
ipcMain.handle('coa:update',             (_e, id, fields)     => coaUpdate(id, fields));
ipcMain.handle('coa:archive',            (_e, id)             => coaArchive(id));
ipcMain.handle('coa:unarchive',          (_e, id)             => coaUnarchive(id));
ipcMain.handle('coa:importCSV',          (_e, csv, columnMap) => coaImportCSV(csv, undefined, columnMap));
ipcMain.handle('coa:exportCSV',          ()                   => coaExportCSV());
ipcMain.handle('coa:getMappingSuggestions', (_e, names)       => coaMappingSuggestions(names));

// ── General Ledger IPC ────────────────────────────────────────────────────────

// Create and immediately post a journal entry for an invoice finalization.
// Called by the renderer when a Facture transitions from Brouillon → Envoyée.

// ── Payment -> ledger (Bridge phase 1) ───────────────────────────────────────
// An invoice DEBITS accounts receivable when it is raised. Nothing used to
// credit it back when the customer paid, so GL receivables grew into the sum of
// everything ever invoiced while the invoicing module showed the true balance.
//
// Where the money lands depends on how it arrived: cash sits in the till until
// it is deposited, so it goes to 1050 undeposited funds rather than claiming to
// be in the bank. Everything else settles into the operating account.
const PAYMENT_MODE_ACCOUNT = {
  'Comptant':             '1050',
  'Chèque':               '1010',
  'Virement/E-Transfer':  '1010',
  'Carte de crédit':      '1010',
  'Carte de débit':       '1010',
  'Stripe':               '1010',
  'Autre':                '1010',
};

// The payment posting itself, synchronous so invoices:commitPayment can run it inside one
// transaction with the save. Returns { ok, entryId } or { ok:false, error }; a refusal by the
// ledger (closed period) throws.
function postPaymentToLedger({ paymentId, invoiceId, paymentDate, amountCents, mode, invoiceNumber } = {}) {
  if (!paymentId || !amountCents || amountCents <= 0) {
    return { ok: false, error: 'invalid_payment' };
  }

  // Idempotent: the same payment must never book the cash twice.
  const existing = glFindEntryBySource('payment', paymentId);
  if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };

  const accounts = coaList();
  const find = (num) => accounts.find(a => a.account_number === num);
  const ar   = find('1100');
  const cashNum = PAYMENT_MODE_ACCOUNT[mode] || '1010';
  // 1050 only exists after migration v34; fall back rather than fail the post.
  const cash = find(cashNum) || find('1010');

  if (!ar || !cash) {
    return { ok: false, error: 'missing_coa_accounts', detail: `1100 / ${cashNum}` };
  }

  const label = `Paiement ${invoiceNumber || invoiceId || ''}`.trim();
  const { entryId } = glDraftEntry({
    entry_date: paymentDate,
    description: label,
    source_type: 'payment',
    source_id: String(paymentId),
    lines: [
      { account_id: cash.id, debit_cents: amountCents, credit_cents: 0, memo: label },
      { account_id: ar.id,   debit_cents: 0, credit_cents: amountCents, memo: 'Comptes clients' },
    ],
  });
  glPostEntry(entryId);
  return { ok: true, entryId, account: cashNum };
}

ledgerHandle('ledger:payment:post', async (_e, args = {}) => {
  try {
    return postPaymentToLedger(args || {});
  } catch (err) {
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

// Deleting or amending a payment reverses its entry rather than removing it -
// the ledger stays append-only. Throws when the ledger refuses (closed period).
function reversePaymentInLedger({ paymentId, reason } = {}) {
  const entry = glFindEntryBySource('payment', paymentId);
  if (!entry) return { ok: true, nothingToReverse: true };
  if (entry.status === 'draft') { glDeleteDraft(entry.id); return { ok: true, deletedDraft: true }; }
  const res = glReverseEntry(entry.id, reason || 'Paiement annulé');
  return { ok: true, ...res };
}

ipcMain.handle('ledger:payment:reverse', async (_e, args = {}) => {
  try {
    return reversePaymentInLedger(args || {});
  } catch (err) {
    return { ok: false, error: 'reverse_failed', detail: String(err?.message ?? err) };
  }
});

// Bad debts: the write-off and its recovery. The split arrives in cents from
// badDebtTaxShare; the database checks it adds up and posts it once.
ipcMain.handle('ledger:badDebt:writeOff', (_e, opts) => {
  try { return require('./src/db/database.js').invoiceBadDebtWriteOff(opts || {}); }
  catch (err) { return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) }; }
});
ipcMain.handle('ledger:badDebt:recover', (_e, opts) => {
  try { return require('./src/db/database.js').invoiceBadDebtRecover(opts || {}); }
  catch (err) { return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) }; }
});

ipcMain.handle('ledger:creditnote:reverse', async (_e, { creditNoteId, reason }) => {
  // An edited credit note has to carry its correction into the ledger. Reversing
  // and re-posting leaves both the original entry and its mirror in place, which
  // is the whole point of an append-only trail - the correction is visible rather
  // than history being quietly rewritten. glFindEntryBySource only matches draft
  // and posted entries, so the re-post that follows this is not blocked by the
  // idempotency guard on the entry we just reversed.
  try {
    const entry = glFindEntryBySource('credit_note', creditNoteId);
    if (!entry) return { ok: true, nothingToReverse: true };
    if (entry.status === 'draft') { glDeleteDraft(entry.id); return { ok: true, deletedDraft: true }; }
    const res = glReverseEntry(entry.id, reason || 'Note de crédit modifiée');
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: 'reverse_failed', detail: String(err?.message ?? err) };
  }
});

// ── Customer deposits -> ledger ─────────────────────────────────────────────
// A deposit taken before an invoice is sent is money held for the customer - not
// revenue, and not a payment against a receivable that does not exist yet - so it
// is posted to 2500 Customer deposits when received. When the invoice is sent the
// deposit is applied (2500 against accounts receivable) and becomes a payment on
// the invoice. Both entries are idempotent on the deposit id; voiding reverses both.
function postDepositReceipt({ depositId, invoiceNumber, depositDate, amountCents, mode }) {
  const existing = glFindEntryBySource('deposit', depositId);
  if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };
  const accounts = coaList();
  const find = (num) => accounts.find(a => a.account_number === num);
  const deposits = find('2500');
  const cashNum = PAYMENT_MODE_ACCOUNT[mode] || '1010';
  const cash = find(cashNum) || find('1010');
  if (!deposits || !cash) return { ok: false, error: 'missing_coa_accounts', detail: `2500 / ${cashNum}` };
  const label = `Acompte ${invoiceNumber || ''}`.trim();
  const { entryId } = glDraftEntry({
    entry_date: depositDate,
    description: label,
    source_type: 'deposit',
    source_id: String(depositId),
    lines: [
      { account_id: cash.id, debit_cents: amountCents, credit_cents: 0, memo: label },
      { account_id: deposits.id, debit_cents: 0, credit_cents: amountCents, memo: 'Dépôts de clients' },
    ],
  });
  glPostEntry(entryId);
  return { ok: true, entryId, account: cashNum };
}

ledgerHandle('ledger:deposit:post', async (_e, { depositId, invoiceNumber, depositDate, amountCents, mode } = {}) => {
  try {
    if (!depositId || !amountCents || amountCents <= 0 || !depositDate) return { ok: false, error: 'invalid_deposit' };
    return postDepositReceipt({ depositId, invoiceNumber, depositDate, amountCents, mode });
  } catch (err) {
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

ledgerHandle('ledger:deposit:apply', async (_e, { depositId, invoiceNumber, depositDate, applyDate, amountCents, mode } = {}) => {
  try {
    if (!depositId || !amountCents || amountCents <= 0 || !applyDate) return { ok: false, error: 'invalid_deposit' };
    // A deposit recorded before this version never had its receipt posted.
    const receipt = postDepositReceipt({ depositId, invoiceNumber, depositDate: depositDate || applyDate, amountCents, mode });
    if (!receipt.ok) return receipt;
    const existing = glFindEntryBySource('deposit_apply', depositId);
    if (existing) return { ok: true, entryId: existing.id, receiptEntryId: receipt.entryId, alreadyPosted: true };
    const accounts = coaList();
    const find = (num) => accounts.find(a => a.account_number === num);
    const deposits = find('2500');
    const ar = find('1100');
    if (!deposits || !ar) return { ok: false, error: 'missing_coa_accounts', detail: '2500 / 1100' };
    const label = `Acompte appliqué ${invoiceNumber || ''}`.trim();
    const { entryId } = glDraftEntry({
      entry_date: applyDate,
      description: label,
      source_type: 'deposit_apply',
      source_id: String(depositId),
      lines: [
        { account_id: deposits.id, debit_cents: amountCents, credit_cents: 0, memo: label },
        { account_id: ar.id, debit_cents: 0, credit_cents: amountCents, memo: 'Comptes clients' },
      ],
    });
    glPostEntry(entryId);
    return { ok: true, entryId, receiptEntryId: receipt.entryId };
  } catch (err) {
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

// Customer credits (an overpayment kept on the customer's account). The money was
// received into 2500 when the credit was created (ledger:deposit:post, keyed by the
// credit id), so applying it to an invoice only moves 2500 against receivables:
// the receipt is deliberately NOT posted here. Idempotent on the application id.
ledgerHandle('ledger:credit:apply', async (_e, { applicationId, invoiceNumber, applyDate, amountCents } = {}) => {
  try {
    if (!applicationId || !amountCents || amountCents <= 0 || !applyDate) return { ok: false, error: 'invalid_credit_application' };
    const existing = glFindEntryBySource('credit_apply', applicationId);
    if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };
    const accounts = coaList();
    const find = (num) => accounts.find(a => a.account_number === num);
    const deposits = find('2500');
    const ar = find('1100');
    if (!deposits || !ar) return { ok: false, error: 'missing_coa_accounts', detail: '2500 / 1100' };
    const label = `Crédit client appliqué ${invoiceNumber || ''}`.trim();
    const { entryId } = glDraftEntry({
      entry_date: applyDate,
      description: label,
      source_type: 'credit_apply',
      source_id: String(applicationId),
      lines: [
        { account_id: deposits.id, debit_cents: amountCents, credit_cents: 0, memo: label },
        { account_id: ar.id, debit_cents: 0, credit_cents: amountCents, memo: 'Comptes clients' },
      ],
    });
    glPostEntry(entryId);
    return { ok: true, entryId };
  } catch (err) {
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

ledgerHandle('ledger:credit:applyReverse', async (_e, { applicationId, reason } = {}) => {
  try {
    const entry = glFindEntryBySource('credit_apply', applicationId);
    if (!entry) return { ok: true, nothingToReverse: true };
    if (entry.status === 'draft') { glDeleteDraft(entry.id); return { ok: true, deletedDraft: true }; }
    const res = glReverseEntry(entry.id, reason || 'Crédit client retiré');
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: 'reverse_failed', detail: String(err?.message ?? err) };
  }
});

// A refund of a customer credit to the customer: the credit is a liability (2500) and
// paying it back clears it against the cash account the payment mode settles into (the
// same account ledger:payment:post would debit for that mode). Cheque refunds do NOT
// come through here: they are created in the cheque register and post when written.
// Idempotent on the refund id.
ledgerHandle('ledger:credit:refund', async (_e, { refundId, refundDate, amountCents, mode, label } = {}) => {
  try {
    if (!refundId || !amountCents || amountCents <= 0 || !refundDate) return { ok: false, error: 'invalid_credit_refund' };
    const existing = glFindEntryBySource('credit_refund', refundId);
    if (existing) return { ok: true, entryId: existing.id, alreadyPosted: true };
    const accounts = coaList();
    const find = (num) => accounts.find(a => a.account_number === num);
    const deposits = find('2500');
    const cashNum = PAYMENT_MODE_ACCOUNT[mode] || '1010';
    const cash = find(cashNum) || find('1010');
    if (!deposits || !cash) return { ok: false, error: 'missing_coa_accounts', detail: `2500 / ${cashNum}` };
    const memo = String(label || 'Remboursement de crédit client').trim();
    const { entryId } = glDraftEntry({
      entry_date: refundDate,
      description: memo,
      source_type: 'credit_refund',
      source_id: String(refundId),
      lines: [
        { account_id: deposits.id, debit_cents: amountCents, credit_cents: 0, memo },
        { account_id: cash.id, debit_cents: 0, credit_cents: amountCents, memo },
      ],
    });
    glPostEntry(entryId);
    return { ok: true, entryId, account: cashNum };
  } catch (err) {
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

ledgerHandle('ledger:credit:refundReverse', async (_e, { refundId, reason } = {}) => {
  try {
    const entry = glFindEntryBySource('credit_refund', refundId);
    if (!entry) return { ok: true, nothingToReverse: true };
    if (entry.status === 'draft') { glDeleteDraft(entry.id); return { ok: true, deletedDraft: true }; }
    const res = glReverseEntry(entry.id, reason || 'Remboursement de crédit client annulé');
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: 'reverse_failed', detail: String(err?.message ?? err) };
  }
});

ipcMain.handle('ledger:deposit:reverse', async (_e, { depositId, reason } = {}) => {
  try {
    const out = {};
    for (const type of ['deposit_apply', 'deposit']) {
      const entry = glFindEntryBySource(type, depositId);
      if (!entry) continue;
      if (entry.status === 'draft') { glDeleteDraft(entry.id); out[type] = 'deleted_draft'; }
      else { glReverseEntry(entry.id, reason || 'Acompte annulé'); out[type] = 'reversed'; }
    }
    return { ok: true, ...out };
  } catch (err) {
    return { ok: false, error: 'reverse_failed', detail: String(err?.message ?? err) };
  }
});

const { ledgerSplit } = require('./src/services/ledgerSplit.js');

// Revenue split by account for an invoice or credit note. Each line goes to the
// revenue account of its product's category (Products > Categories); anything
// without one goes to the default sales account, as every invoice did before.
// The amounts are spread so they add up exactly to the revenue the split gives.
// deduction: a chain's remittance deduction, booked against Sales returns and
// allowances instead of the products' accounts.
// A posting the ledger refuses must not pass unseen: the document would exist
// for the customer and not in the books. Every posting handler goes through
// here; a refusal comes back as { ok:false } and the operator is told, once per
// burst (a batch can fail many times for the same reason).
let _ledgerFailureShownAt = 0;
function notifyLedgerFailure(res) {
  const error = String(res?.detail || res?.error || '');
  if (/^invalid_|^no_/.test(String(res?.error || ''))) return;      // nothing to post, not a refusal
  if (Date.now() - _ledgerFailureShownAt < 5000) return;
  _ledgerFailureShownAt = Date.now();
  const closed = /PERIOD_CLOSED/.test(error);
  const taxesBlank = /CLOSE_TAXES_BLANK/.test(error);
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const message = tm(closed ? 'ledgerClosedPeriod' : taxesBlank ? 'ledgerCloseTaxesBlank' : 'ledgerPostFailed');
  const box = { type: 'warning', buttons: ['OK'], title: 'BalanceIQ', message, detail: closed || taxesBlank ? '' : error };
  (win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box)).catch(() => {});
}
function ledgerHandle(channel, fn) {
  ipcMain.handle(channel, async (...args) => {
    let res;
    try { res = await fn(...args); }
    catch (err) { res = { ok: false, error: 'post_failed', detail: String(err?.message ?? err) }; }
    if (res && res.ok === false) notifyLedgerFailure(res);
    return res;
  });
}

// Whether a date falls in a month that has been closed (a year-end close locks
// every month of the year). Asked before a document is saved as sent.
ipcMain.handle('ledger:period:isClosed', (_e, date) => {
  try {
    const d = String(date || '').slice(0, 10);
    return periodList({}).some(p => p.status === 'closed' && p.start_date <= d && d <= p.end_date);
  } catch (_) { return false; }
});

// An invoice carried over from the previous software keeps that nature for good.
// The screen says so when it posts; the stored invoice is asked too, so a path
// that forgets cannot book it as a sale.
function storedInvoiceIsOpening(invoiceId) {
  try {
    const r = storageGet('dicann-fac-factures');
    const list = r?.value ? JSON.parse(r.value) : [];
    return Array.isArray(list) && list.some(f => f && String(f.id) === String(invoiceId) && f.openingBalance === true);
  } catch (_) { return false; }
}

function revenueAccountLines(doc, revenueCents, accounts, { debit = false, memo = 'Revenus' } = {}) {
  const { planRevenue } = require('./src/utils/revenueSplit.mjs');
  const read = (key) => { try { const r = storageGet(key); const v = r?.value ? JSON.parse(r.value) : []; return Array.isArray(v) ? v : []; } catch (_) { return []; } };
  const plan = planRevenue(doc, revenueCents, { accounts, produits: read('dicann-fac-produits'), categories: read('dicann-fac-categories') });
  return plan.map(p => ({ account_id: p.account_id, debit_cents: debit ? p.cents : 0, credit_cents: debit ? 0 : p.cents, memo }));
}

// The posting itself, synchronous so the commit below can run it inside one transaction. Returns
// { ok, entryId } or { ok:false, error }; a refusal by the ledger (closed period) throws.
function postInvoiceToLedger({
  invoiceId, invoiceDate, subtotalCents, tpsCents, tvqCents, totalCents, taxExempt,
  lignes, remiseGlobale, remiseGlobaleType, openingBalance,
} = {}) {
  // Idempotent: the renderer's glEntryId can be lost, and re-posting would
  // double the revenue and the receivable.
  const already = glFindEntryBySource('invoice', invoiceId);
  if (already && already.status === 'posted') return { ok: true, entryId: already.id, alreadyPosted: true };
  // A draft left behind is a posting the ledger refused (a cent out of balance,
  // before v1.84.0). Treating it as done linked the invoice to an entry that
  // never counted. It is replaced by a balanced one and posted.
  if (already && already.status === 'draft') glDeleteDraft(already.id);

  const { coaList } = require('./src/db/database.js');
  const accounts = coaList();
  const find = (num) => accounts.find(a => a.account_number === num);
  const ar      = find('1100');
  const revenue = find('4000');
  const tpsAcc  = find('2100');
  const tvqAcc  = find('2110');

  if (!ar || !revenue) {
    return { ok: false, error: 'missing_coa_accounts', detail: 'Comptes 1100 ou 4000 introuvables' };
  }

  // An invoice carried over from the previous software: owed to the business,
  // but counted as revenue (and taxed) there, not here. The receivable comes in
  // against opening balance equity, the same place every pre-BalanceIQ figure goes.
  if (openingBalance || storedInvoiceIsOpening(invoiceId)) {
    const opening = find('3400');
    if (!opening) return { ok: false, error: 'missing_coa_accounts', detail: 'Compte 3400 introuvable' };
    const cents = Math.round(Number(totalCents) || 0);
    if (cents <= 0) return { ok: false, error: 'invalid_amount' };
    const { entryId } = glDraftEntry({
      entry_date: invoiceDate, description: `Solde d'ouverture - facture ${invoiceId}`, source_type: 'invoice', source_id: String(invoiceId),
      lines: [
        { account_id: ar.id, debit_cents: cents, credit_cents: 0, memo: `Facture ${invoiceId}` },
        { account_id: opening.id, debit_cents: 0, credit_cents: cents, memo: "Solde d'ouverture" },
      ],
    });
    glPostEntry(entryId);
    return { ok: true, entryId, openingBalance: true };
  }

  // The renderer rounds subtotal, each tax and the total to cents separately,
  // and on about a third of invoices the parts miss the total by a cent. The
  // receivable is what the customer is billed, the taxes are what is owed to
  // the government, so the rounding cent lands in revenue: the entry always
  // balances instead of being refused and the invoice never reaching the books.
  const split = ledgerSplit({ totalCents, tpsCents, tvqCents, taxExempt, hasTps: !!tpsAcc, hasTvq: !!tvqAcc });
  if (!split.ok) return { ok: false, error: split.error };
  const lines = [];
  lines.push({ account_id: ar.id, debit_cents: split.totalCents, credit_cents: 0, memo: `Facture ${invoiceId}` });
  const revenueLines = revenueAccountLines({ lignes, remiseGlobale, remiseGlobaleType }, split.revenueCents, accounts,
    { memo: taxExempt ? 'Revenus (exonéré)' : 'Revenus' });
  if (taxExempt) {
    lines.push(...revenueLines);
  } else {
    lines.push(...revenueLines);
    if (split.tpsCents) lines.push({ account_id: tpsAcc.id, debit_cents: 0, credit_cents: split.tpsCents, memo: 'TPS à payer' });
    if (split.tvqCents) lines.push({ account_id: tvqAcc.id, debit_cents: 0, credit_cents: split.tvqCents, memo: 'TVQ à payer' });
  }

  const { entryId } = glDraftEntry({
    entry_date: invoiceDate,
    description: `Facture ${invoiceId}`,
    source_type: 'invoice',
    source_id: String(invoiceId),
    lines,
  });
  glPostEntry(entryId);
  return { ok: true, entryId };
}

ledgerHandle('ledger:invoice:post', async (_e, args) => postInvoiceToLedger(args));

// Totals the ledger holds for every posted invoice, to freeze the totals of
// invoices sent before the document kept its own.
ipcMain.handle('ledger:invoice:postedTotals', async () => {
  try {
    const { invoicePostedTotals } = require('./src/db/database.js');
    return { ok: true, totals: invoicePostedTotals() };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
});

// Take an invoice back out of the ledger: returned to draft for correction, or
// voided. Looked up by the invoice itself, not by an entry id the screen holds,
// so a stale id cannot leave the entry posted. A closed period refuses, and the
// screen must then keep the invoice as it was.
// Looked up by the invoice, throws when the ledger refuses (closed period).
function unpostInvoiceFromLedger({ invoiceId, reason } = {}) {
  if (!invoiceId) return { ok: false, error: 'invalid_invoice' };
  const entry = glFindEntryBySource('invoice', String(invoiceId));
  if (!entry) return { ok: true, reversed: false };
  if (entry.status === 'draft') { glDeleteDraft(entry.id); return { ok: true, reversed: false, deletedDraft: true }; }
  glReverseEntry(entry.id, reason || 'Facture retiree du grand livre');
  return { ok: true, reversed: true, entryId: entry.id };
}

ipcMain.handle('ledger:invoice:unpost', async (_e, args = {}) => {
  try { return unpostInvoiceFromLedger(args || {}); }
  catch (err) {
    return { ok: false, error: String(err?.message ?? err) };
  }
});

// Save an invoice and its ledger step as one: the ledger step runs first, inside the same
// transaction as the save, so a refusal leaves nothing saved and a saved invoice always has
// its posting. ledger is 'post', 'unpost' or 'none'. Refusals are shown like any ledger refusal.
class CommitRefused extends Error {
  constructor(res) { super(String(res?.detail || res?.error || 'refused')); this.res = res; }
}
ledgerHandle('invoices:commit', async (_e, { doc, ledger = 'none', post, reason, order } = {}) => {
  if (!doc || typeof doc !== 'object' || doc.id === undefined || doc.id === null || doc.id === '') {
    return { ok: false, error: 'invalid_invoice' };
  }
  if (!['post', 'unpost', 'none'].includes(ledger)) return { ok: false, error: 'invalid_ledger_step' };
  try {
    return withTransaction(() => {
      let entryId = doc.glEntryId ?? null;
      let alreadyPosted = false;
      let saved = doc;
      if (ledger === 'unpost') {
        const r = unpostInvoiceFromLedger({ invoiceId: doc.id, reason });
        if (!r.ok) throw new CommitRefused(r);
        entryId = null;
        saved = { ...doc, glEntryId: null };
      } else if (ledger === 'post') {
        const r = postInvoiceToLedger({ ...(post || {}), invoiceId: (post && post.invoiceId) || doc.id });
        if (!r.ok) throw new CommitRefused(r);
        entryId = r.entryId;
        alreadyPosted = !!r.alreadyPosted;
        saved = { ...doc, glEntryId: r.entryId };
      }
      const res = documentsSaveChanges('facture', { upserts: [saved], deletes: [], order });
      if (!res.ok) throw new CommitRefused(res);
      return { ok: true, doc: saved, entryId, alreadyPosted };
    });
  } catch (err) {
    if (err instanceof CommitRefused) return { ...err.res, ok: false };
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

// Record a payment on an invoice as one step: the payment's posting runs first, inside the
// same transaction as the save, so a refusal leaves the invoice exactly as it was and a saved
// payment row always carries its entry. payment takes the arguments of ledger:payment:post;
// doc already holds the new payment row (its id is payment.paymentId).
ledgerHandle('invoices:commitPayment', async (_e, { doc, payment, order } = {}) => {
  if (!doc || typeof doc !== 'object' || doc.id === undefined || doc.id === null || doc.id === '') {
    return { ok: false, error: 'invalid_invoice' };
  }
  if (!payment || !payment.paymentId) return { ok: false, error: 'invalid_payment' };
  if (!(doc.paiements || []).some(p => p && String(p.id) === String(payment.paymentId))) {
    return { ok: false, error: 'payment_row_missing' };
  }
  try {
    return withTransaction(() => {
      const r = postPaymentToLedger({ ...payment, invoiceId: payment.invoiceId ?? doc.id });
      if (!r.ok) throw new CommitRefused(r);
      const saved = { ...doc, paiements: doc.paiements.map(p => (String(p.id) === String(payment.paymentId) ? { ...p, glEntryId: r.entryId } : p)) };
      const res = documentsSaveChanges('facture', { upserts: [saved], deletes: [], order });
      if (!res.ok) throw new CommitRefused(res);
      return { ok: true, doc: saved, entryId: r.entryId };
    });
  } catch (err) {
    if (err instanceof CommitRefused) return { ...err.res, ok: false };
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

// Remove a payment from an invoice as one step: its entry is reversed first, in the same
// transaction as the save of the invoice without the row.
ledgerHandle('invoices:commitPaymentRemoval', async (_e, { doc, paymentId, reason, order } = {}) => {
  if (!doc || typeof doc !== 'object' || doc.id === undefined || doc.id === null || doc.id === '') {
    return { ok: false, error: 'invalid_invoice' };
  }
  if (!paymentId) return { ok: false, error: 'invalid_payment' };
  try {
    return withTransaction(() => {
      const r = reversePaymentInLedger({ paymentId, reason });
      if (!r.ok) throw new CommitRefused(r);
      const saved = { ...doc, paiements: (doc.paiements || []).filter(p => !(p && String(p.id) === String(paymentId))) };
      const res = documentsSaveChanges('facture', { upserts: [saved], deletes: [], order });
      if (!res.ok) throw new CommitRefused(res);
      return { ok: true, doc: saved };
    });
  } catch (err) {
    if (err instanceof CommitRefused) return { ...err.res, ok: false };
    return { ok: false, error: 'post_failed', detail: String(err?.message ?? err) };
  }
});

ledgerHandle('ledger:creditnote:post', async (_e, {
  creditNoteId, creditNoteDate, subtotalCents, tpsCents, tvqCents, totalCents, taxExempt,
  lignes, deduction, openingBalance,
}) => {
  const already = glFindEntryBySource('credit_note', creditNoteId);
  if (already && already.status === 'posted') return { ok: true, entryId: already.id, alreadyPosted: true };
  if (already && already.status === 'draft') glDeleteDraft(already.id);

  const { coaList } = require('./src/db/database.js');
  const accounts = coaList();
  const find = (num) => accounts.find(a => a.account_number === num);
  const ar      = find('1100');
  const revenue = find('4000');
  const tpsAcc  = find('2100');
  const tvqAcc  = find('2110');

  if (!ar || !revenue) {
    return { ok: false, error: 'missing_coa_accounts' };
  }

  // A credit on an invoice carried over from the previous software takes the
  // receivable back out against opening balance equity, where it came in.
  if (openingBalance) {
    const opening = find('3400');
    if (!opening) return { ok: false, error: 'missing_coa_accounts', detail: 'Compte 3400 introuvable' };
    const cents = Math.round(Number(totalCents) || 0);
    if (cents <= 0) return { ok: false, error: 'invalid_amount' };
    const { entryId } = glDraftEntry({
      entry_date: creditNoteDate, description: `Note de crédit ${creditNoteId} (solde d'ouverture)`, source_type: 'credit_note', source_id: String(creditNoteId),
      lines: [
        { account_id: ar.id, debit_cents: 0, credit_cents: cents, memo: `Note de crédit ${creditNoteId}` },
        { account_id: opening.id, debit_cents: cents, credit_cents: 0, memo: "Solde d'ouverture" },
      ],
    });
    glPostEntry(entryId);
    return { ok: true, entryId, openingBalance: true };
  }

  // Same split as an invoice, mirrored, so a credit note is the exact reverse.
  const split = ledgerSplit({ totalCents, tpsCents, tvqCents, taxExempt, hasTps: !!tpsAcc, hasTvq: !!tvqAcc });
  if (!split.ok) return { ok: false, error: split.error };
  const lines = [];
  lines.push({ account_id: ar.id, debit_cents: 0, credit_cents: split.totalCents, memo: `Note de crédit ${creditNoteId}` });
  // The mirror of the invoice: each line comes back out of the account it went
  // into, or all of it out of Sales returns and allowances for a chain deduction.
  const revenueLines = revenueAccountLines({ lignes, deduction }, split.revenueCents, accounts,
    { debit: true, memo: taxExempt ? 'Contra-revenus (exonéré)' : 'Contra-revenus' });
  if (taxExempt) {
    lines.push(...revenueLines);
  } else {
    lines.push(...revenueLines);
    if (split.tpsCents) lines.push({ account_id: tpsAcc.id, debit_cents: split.tpsCents, credit_cents: 0, memo: 'TPS – note de crédit' });
    if (split.tvqCents) lines.push({ account_id: tvqAcc.id, debit_cents: split.tvqCents, credit_cents: 0, memo: 'TVQ – note de crédit' });
  }

  const { entryId } = glDraftEntry({
    entry_date: creditNoteDate,
    description: `Note de crédit ${creditNoteId}`,
    source_type: 'credit_note',
    source_id: String(creditNoteId),
    lines,
  });
  glPostEntry(entryId);
  return { ok: true, entryId };
});

ipcMain.handle('ledger:entry:draft',   (_e, data)              => glDraftEntry(data));
ipcMain.handle('ledger:entry:update',  (_e, id, data)          => glUpdateDraft(id, data));
ipcMain.handle('ledger:entry:post',    (_e, id)                => glPostEntry(id));
// Entries that belong to a document are undone from that document; a manual
// reversal here would leave the document and the ledger disagreeing.
function assertManualEntry(id) {
  const { reversibleInJournal } = require('./src/utils/journalSources.mjs');
  const got = glGetEntry(id);
  const e = got?.entry || got;
  if (e && !reversibleInJournal(e)) throw new Error('ERR_ENTRY_HAS_SOURCE');
}
ipcMain.handle('ledger:entry:reverse', (_e, id, reason)        => { assertManualEntry(id); return glReverseEntry(id, reason); });
ipcMain.handle('ledger:entry:correct', (_e, id, newData, reason) => { assertManualEntry(id); return glCorrectEntry(id, newData, reason); });
ipcMain.handle('ledger:entry:delete',  (_e, id)                => glDeleteDraft(id));
ipcMain.handle('ledger:entry:get',     (_e, id)                => glGetEntry(id));
ipcMain.handle('ledger:entry:list',    (_e, opts)              => glListEntries(opts));
ipcMain.handle('ledger:account:history', (_e, accountId, opts) => glGetAccountHistory(accountId, opts));
ipcMain.handle('ledger:trial_balance', (_e, asOfDate, opts)    => trialBalance(asOfDate, { locationId: opts?.locationId ?? null }));
ipcMain.handle('ledger:income_statement', (_e, start, end, opts) => incomeStatement(start, end, opts || {}));
ipcMain.handle('ledger:fiscalYear:get',    ()                      => fiscalYearEndGet());
ipcMain.handle('ledger:fiscalYear:set',    (_e, fye)               => fiscalYearEndSet(fye || {}));
ipcMain.handle('ledger:fiscalYear:list',   ()                      => fiscalYearList());
ipcMain.handle('ledger:fiscalYear:close',  (_e, fyEnd, opts)       => fiscalYearClose(fyEnd, opts || {}));
ipcMain.handle('ledger:fiscalYear:reopen', (_e, fyEnd, reason)     => fiscalYearReopen(fyEnd, reason));
ipcMain.handle('ledger:opening:preview',   (_e, asOf, targets)     => openingBalancesPreview(asOf, targets || {}));
ipcMain.handle('ledger:opening:post',      (_e, asOf, targets)     => openingBalancesPost(asOf, targets || {}));
ipcMain.handle('coa:setItcPct', (_e, id, pct) => coaSetItcPct(id, pct));
ipcMain.handle('coa:rename',    (_e, id, names) => coaRename(id, names || {}));
ipcMain.handle('coa:setGifi',   (_e, id, code) => coaSetGifi(id, code));
ipcMain.handle('coa:suggestGifi', () => coaSuggestGifi());

// ── The package for the accountant ──────────────────────────────────────────
// Read from the ledger for the dates asked, checked against the trial balance,
// and (with save) written as one ZIP where the owner chooses. Nothing leaves
// the computer: the owner sends the file. Without save it only reports the
// checks, so the screen can show them before a file is made.
ipcMain.handle('accountant:package', async (_e, opts = {}) => {
  const lang = opts.lang === 'en' ? 'en' : 'fr';
  const data = accountantPackageData({ start: opts.start, end: opts.end });
  if (!data.ok) return data;
  const { buildPackage, packageName } = require('./src/utils/accountantPackage.mjs');
  const { receivablesFromBooks, packageZip } = require('./src/utils/accountantPackageFile.mjs');
  const { sourceLabel } = require('./src/utils/journalSources.mjs');
  let clients = [];
  try { const parsed = JSON.parse(storageGet('dicann-fac-clients')?.value || '[]'); if (Array.isArray(parsed)) clients = parsed; } catch (_) {}
  const company = activeCompanyName() || '';
  const now = new Date();
  const madeOn = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const pkg = buildPackage(data, {
    lang, company, appVersion: app.getVersion(), madeOn, sourceLabel,
    receivables: receivablesFromBooks(documentsList('facture') || [], clients, data.end),
  });
  const result = {
    ok: true, start: data.start, end: data.end, agrees: pkg.ok,
    checks: pkg.checks.map(c => ({ key: c.key, label: c.label, ok: c.ok, differenceCents: c.differenceCents, strict: c.strict })),
    notes: pkg.notes,
    netIncomeCents: pkg.summary.netIncome, accounts: pkg.summary.accounts, lines: pkg.summary.lines,
    withoutGifi: pkg.summary.gifiWithoutCode.length,
  };
  if (!opts.save) return result;
  const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow(), {
    title: pkg.words.title,
    defaultPath: path.join(app.getPath('documents'), packageName(company, data.end)),
    filters: [{ name: 'ZIP', extensions: ['zip'] }],
  });
  if (canceled || !filePath) return { ...result, cancelled: true };
  try {
    const zip = await packageZip(pkg);
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, zip);
    fs.renameSync(tmp, filePath);
    return { ...result, saved: true, path: filePath };
  } catch (e) {
    return { ...result, ok: false, error: 'write_failed', detail: e.message };
  }
});

// The accountant's adjusting entries, already read from their file by the
// screen: written as drafts only. The owner opens each one in the Journal and
// posts it there.
ipcMain.handle('accountant:adjustingDraft', (_e, entries) => adjustingEntriesDraft(entries));

// Book depreciation of a period: what each asset comes to, and the draft entry
// (never posted from here; the owner posts it in the Journal).
ipcMain.handle('depreciation:preview', (_e, range) => depreciationPreview(range || {}));
ipcMain.handle('depreciation:draft',   (_e, range) => depreciationDraft(range || {}));
ipcMain.handle('supplier:bill:subledger', (_e, asOf) => supplierBillSubledger(asOf));
ipcMain.handle('bank:needsCategorizing', () => bankNeedsCategorizingCount());
ipcMain.handle('onboarding:facts', () => firstRunFacts());

// Read a supplier invoice and hand its text back for parsing. A PDF with a text
// layer - which is what anything emailed by a supplier's accounting system is -
// reads directly and exactly. A scan or a photo has no text layer, so it goes to
// the OCR worker that already serves the POS scanner. Nothing leaves the machine
// either way: the document is a financial record and there is no reason to ship
// it anywhere to read six fields off it.
ipcMain.handle('bill:readDocument', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Facture fournisseur',
    properties: ['openFile'],
    filters: [
      { name: 'Factures', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp'] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
    ],
  });
  if (canceled || !filePaths?.length) return { ok: false, cancelled: true };
  return readBillDocument(filePaths[0]);
});

// Split out so a dropped file can take the same path as a chosen one.
ipcMain.handle('bill:readDocumentAt', async (_e, filePath) => readBillDocument(filePath));

async function readBillDocument(filePath) {
  try {
    const ext = String(path.extname(filePath || '')).toLowerCase();
    const buffer = fs.readFileSync(filePath);
    const name = path.basename(filePath);

    // Every word goes back with where it sits on the page (top-left origin), so
    // the reader can rebuild lines by layout - a PDF stores text in whatever
    // order its generator wrote it - and the bill screen can show the page for
    // the operator to point at the right value.
    if (ext === '.pdf') {
      const { items, pages, text } = await readPdfIsolated(buffer, { maxPages: 5 });
      const trimmed = String(text || '').trim();
      if (trimmed.length >= 20) return { ok: true, text: trimmed, items, pages, source: 'pdf', fileName: name, filePath };
      // A PDF that is only a scanned image has no text layer worth reading.
      return { ok: false, error: 'pdf_has_no_text', fileName: name, filePath };
    }

    if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
      const { createWorker } = require('tesseract.js');
      if (!_ocrWorker) _ocrWorker = await createWorker(['fra', 'eng']);
      const { data } = await _ocrWorker.recognize(buffer);
      const trimmed = String(data?.text || '').trim();
      if (!trimmed) return { ok: false, error: 'ocr_empty', fileName: name, filePath };
      const words = Array.isArray(data?.words) && data.words.length
        ? data.words
        : (data?.blocks || []).flatMap(bl => (bl.paragraphs || []).flatMap(p => (p.lines || []).flatMap(l => l.words || [])));
      const items = words
        .filter(w => w?.text && w.text.trim() && w.bbox)
        .map(w => ({ str: w.text, x: w.bbox.x0, y: w.bbox.y0, w: w.bbox.x1 - w.bbox.x0, h: w.bbox.y1 - w.bbox.y0, page: 1 }));
      let size = { width: 0, height: 0 };
      try { size = nativeImage.createFromBuffer(buffer).getSize(); } catch (_) {}
      if (!size.width) {
        size = { width: Math.max(0, ...items.map(i => i.x + i.w)), height: Math.max(0, ...items.map(i => i.y + i.h)) };
      }
      return { ok: true, text: trimmed, items, pages: [{ page: 1, ...size }], source: 'ocr', fileName: name, filePath };
    }

    return { ok: false, error: 'unsupported_type', fileName: name };
  } catch (err) {
    return { ok: false, error: 'read_failed', detail: String(err?.message ?? err) };
  }
}
ipcMain.handle('ledger:audit:list',    (_e, opts)              => glAuditLogList(opts));
ipcMain.handle('period:list',          (_e, opts)              => periodList(opts));
ipcMain.handle('period:open',          (_e, data)              => periodOpen(data));
ipcMain.handle('period:close',         (_e, id)                => periodClose(id));
ipcMain.handle('period:reopen',        (_e, id, reason)        => periodReopen(id, reason));

// ── Bank Reconciliation (Sprint 3) ────────────────────────────────────────────
ipcMain.handle('bank:accounts:list',       ()                          => bankAccountsList());
ipcMain.handle('bank:accounts:create',     (_e, fields)                => bankAccountCreate(fields));
ipcMain.handle('bank:accounts:update',     (_e, id, fields)            => bankAccountUpdate(id, fields));
ipcMain.handle('bank:accounts:archive',    (_e, id)                    => bankAccountArchive(id));

ipcMain.handle('bank:statement:import',    (_e, opts)                  => {
  const res = bankStatementImport(opts);
  // Cheques already in the register clear on the lines just imported.
  try { if (res && res.ok !== false && opts?.bankAccountId) res.chequesLinked = require('./src/db/database.js').chequeAutoMatch(opts.bankAccountId).linked; } catch (_) { /* matching is a courtesy */ }
  return res;
});
// Cheque register: written and received cheques, and the statement lines they clear on.
ipcMain.handle('bank:monthlySummary', (_e, opts) => require('./src/db/database.js').bankMonthlySummary(opts || {}));
ipcMain.handle('cheques:list',        (_e, opts)          => require('./src/db/database.js').chequeList(opts || {}));
ipcMain.handle('cheques:record',      (_e, data)          => require('./src/db/database.js').chequeRecord(data || {}));
ipcMain.handle('cheques:void',        (_e, id, reason)    => require('./src/db/database.js').chequeVoid(id, reason));
ipcMain.handle('cheques:link',        (_e, txId, ids)     => require('./src/db/database.js').chequeLink(txId, ids));
ipcMain.handle('cheques:candidates',  (_e, txId)          => require('./src/db/database.js').chequeCandidatesForTx(txId));
ipcMain.handle('cheques:removePayment', (_e, paymentId, cents) => require('./src/db/database.js').chequeRemoveInvoicePayment(paymentId, cents));
ipcMain.handle('cheques:outstanding', (_e, accId, asOf)   => require('./src/db/database.js').chequeOutstandingSummary(accId, asOf));

// A statement PDF: read in the isolated PDF process like every other PDF, then
// turned into a statement (src/utils/statementPdf.mjs), then compared with what
// the books already hold. Nothing is imported here; the operator looks it over
// first. The card number, name and address on the page are never kept.
ipcMain.handle('bank:statement:readPdf', async (_e, bytes, bankAccountId) => {
  try {
    const buffer = Buffer.from(bytes || []);
    const { items } = await readPdfIsolated(buffer, { maxPages: 20 });
    const { parseStatementPdf } = require('./src/utils/statementPdf.mjs');
    const statement = parseStatementPdf(items || []);
    if (!statement.hasText) return { ok: false, error: 'pdf_has_no_text' };
    if (!statement.rows.length) return { ok: false, error: 'pdf_no_lines', statement: { bank: statement.bank } };
    const sourceHash = require('crypto').createHash('sha256').update(buffer).digest('hex');
    const check = bankAccountId
      ? bankStatementPdfCheck(bankAccountId, { periodStart: statement.period.start, periodEnd: statement.period.end, rows: statement.rows.map(r => ({ date: r.date, amount: r.delta })) })
      : null;
    return { ok: true, statement, sourceHash, check };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});
ipcMain.handle('bank:statement:pdfCheck', (_e, bankAccountId, info) => bankStatementPdfCheck(bankAccountId, info));
ipcMain.handle('bank:statement:delete', (_e, id) => bankStatementDelete(id));
ipcMain.handle('bank:statement:update', (_e, id, fields) => bankStatementUpdate(id, fields || {}));
ipcMain.handle('bank:reconcile:status', () => bankReconciliationStatus());
ipcMain.handle('bank:accounts:postOpening', (_e, id) => bankAccountPostOpeningBalance(id));
ipcMain.handle('bank:postMissingEntries',   (_e, id) => bankPostMissingEntries(id));
ipcMain.handle('bank:subledgerBalances',    (_e, asOf) => bankSubledgerBalances(asOf));
ipcMain.handle('bank:statement:list',      (_e, bankAccountId)         => bankStatementsList(bankAccountId));

ipcMain.handle('bank:transactions:list',   (_e, bankAccountId, opts)   => bankTransactionsList(bankAccountId, opts));
ipcMain.handle('bank:transactions:unmatch',(_e, txId)                  => bankTransactionUnmatch(txId));
ipcMain.handle('bank:transactions:categorize', (_e, txId, coaId, notes, tax) => bankTransactionCategorize(txId, coaId, notes, tax));

ipcMain.handle('bank:reconcile:preview',   (_e, bankAccountId, asOf)   => bankReconcilePreview(bankAccountId, asOf));
ipcMain.handle('bank:reconcile:close',     (_e, bankAccountId, stmtId) => bankReconcileClose(bankAccountId, stmtId));
ipcMain.handle('bank:reconcile:reopen',    (_e, bankAccountId, stmtId, reason) => bankReconcileReopen(bankAccountId, stmtId, reason));

ipcMain.handle('bank:learned:list',        ()                          => bankLearnedRulesList());
ipcMain.handle('bank:learned:delete',      (_e, id)                    => bankLearnedRuleDelete(id));

// opts.adjustFrom: the filed periods whose changes the return carries (by id).
ipcMain.handle('tax:period:compute',            (_e, start, end, opts)                  => taxPeriodCompute(start, end, undefined, {
  adjustFrom: Array.isArray(opts?.adjustFrom) ? opts.adjustFrom.map((v) => Number(v)).filter(Number.isInteger) : null,
}));
ipcMain.handle('tax:period:save',               (_e, data)                              => taxPeriodSave(data));
// Filing a period read from the ledger posts the entry that closes it. A refusal
// comes back as { ok:false, code } and the Taxes screen shows it.
ipcMain.handle('tax:period:markFiled',          (_e, id, confirmNum, paidAmt)           => taxPeriodMarkFiled(id, confirmNum, paidAmt, undefined, { lang: uiLang() }));
ipcMain.handle('tax:period:settleDifference',   (_e, id, note)                          => taxPeriodSettleDifference(id, note, undefined, { lang: uiLang() }));
ipcMain.handle('tax:period:list',               ()                                      => taxPeriodList());
ipcMain.handle('tax:registerSalesNear',         (_e, date)                              => registerSalesNear(date));

// ── The daily close in the ledger (rules in src/utils/closePosting.mjs) ──────
// Posting reads the day as stored: the screen saves it before asking. A refusal
// (closed month, missing account) goes through ledgerHandle, so it is shown.
ledgerHandle('ledger:dailyClose:post',      (_e, date)         => dailyClosePost(date, undefined, { lang: uiLang() }));
ledgerHandle('ledger:dailyClose:reverse',   (_e, date, reason) => dailyCloseUnpost(date, reason || null));
ledgerHandle('ledger:dailyClose:postMonth', (_e, month)        => dailyClosePostMonth(month, undefined, { lang: uiLang() }));
ipcMain.handle('ledger:dailyClose:preview',     (_e, date)  => dailyClosePreview(date, undefined, { lang: uiLang() }));
ipcMain.handle('ledger:dailyClose:status',      (_e, date)  => dailyCloseStatus(date));
ipcMain.handle('ledger:dailyClose:month',       (_e, month) => dailyCloseMonth(month));
ipcMain.handle('ledger:dailyClose:startGet',    ()          => ledgerSalesStartGet());
ipcMain.handle('ledger:dailyClose:startSet',    (_e, date)  => ledgerSalesStartSet(date));
ipcMain.handle('ledger:dailyClose:depositHint', (_e, date)  => dailyCloseDepositHint(date));
ipcMain.handle('tax:suspense:list',             (_e, opts)                              => taxSuspenseList(opts));
ipcMain.handle('tax:suspense:classifyCash',     (_e, txId, coaId, reason)               => taxSuspenseClassifyAsCashExpense(txId, coaId, reason));
ipcMain.handle('tax:suspense:reverse',          (_e, txId)                              => taxSuspenseReverseCategorization(txId));
ipcMain.handle('tax:profile:list',              ()                                      => taxProfileList());
ipcMain.handle('tax:profile:upsert',            (_e, data)                              => taxProfileUpsert(data));
ipcMain.handle('tax:profile:delete',            (_e, id)                                => taxProfileDelete(id));
ipcMain.handle('tax:registration:get',          (_e, locationId)                        => taxRegistrationGet(locationId ?? null));
ipcMain.handle('tax:registration:save',         (_e, data)                              => taxRegistrationSave(data));
ipcMain.handle('vault:compliance:check',        ()                                      => vaultComplianceCheck());
ipcMain.handle('network:score:save',            (_e, data)                              => networkScoreSave(data));
ipcMain.handle('network:score:get',             (_e, locationId, period)                => networkScoreGet(locationId, period));
ipcMain.handle('network:score:list',            (_e, period)                            => networkScoreList(period));
ipcMain.handle('royalty:exception:save',        (_e, data)                              => royaltyExceptionSave(data));
ipcMain.handle('royalty:exception:list',        (_e, opts)                              => royaltyExceptionList(opts || {}));
ipcMain.handle('royalty:exception:acknowledge', (_e, id, by)                            => royaltyExceptionAcknowledge(id, by || 'franchisor'));
ipcMain.handle('royalty:exception:resolve',     (_e, id)                                => royaltyExceptionResolve(id));

// ── Franchise Onboarding Packets - Sprint 8E ─────────────────────────────────
ipcMain.handle('franchise:onboarding:packet:save',    (_e, data)                              => onboardingPacketSave(data));
ipcMain.handle('franchise:onboarding:packet:list',    ()                                      => onboardingPacketList());
ipcMain.handle('franchise:onboarding:packet:get',     (_e, id)                                => onboardingPacketGet(id));
ipcMain.handle('franchise:onboarding:packet:delete',  (_e, id)                                => onboardingPacketDelete(id));
ipcMain.handle('franchise:onboarding:packet:apply',   (_e, packetId, locationId, rr, ar)      => onboardingPacketApply(packetId, locationId, rr ?? null, ar ?? null));
ipcMain.handle('franchise:onboarding:location:get',   (_e, locationId)                        => locationOnboardingGet(locationId));

// ── Bilan (Balance Sheet) - Sprint 6 ─────────────────────────────────────────
try {
ipcMain.handle('bilan:compute',          (_e, asOfDate, opts)  => buildBalanceSheet(asOfDate, opts || {}));
ipcMain.handle('bilan:blockers',         (_e, asOfDate)        => getBalanceSheetBlockers(asOfDate));
ipcMain.handle('bilan:snapshot:save',    (_e, data)            => balanceSheetSnapshotSave(data));
ipcMain.handle('bilan:snapshot:list',    ()                    => balanceSheetSnapshotList());
ipcMain.handle('bilan:snapshot:get',     (_e, id)              => balanceSheetSnapshotGet(id));

// ── Supplier Bills (AP) - Sprint 6 ───────────────────────────────────────────
ipcMain.handle('supplier:bill:list',     (_e, opts)            => supplierBillList(opts || {}));
// A document that changes what you owe reaches the ledger the moment it is
// recorded: Dr expense, Dr recoverable tax, Cr accounts payable (2010). Row and
// entry are one transaction; a closed period is refused before anything is written.
ipcMain.handle('supplier:bill:create',   (_e, data)            => supplierBillRecord(data));
// A correction has to reach the books too: reverse what the old figures posted,
// then post the new ones, in one transaction. A note-only edit leaves the ledger
// alone; a bill settled by a statement line keeps its money fields.
ipcMain.handle('supplier:bill:update',   (_e, id, data)        => supplierBillCorrect(id, data));
// Marking a bill paid by hand, with no statement line behind it: the payment
// settles the payable against the bank or card account it was paid from, as one
// transaction. Paying it from a statement line goes through payByBankTx instead.
ipcMain.handle('supplier:bill:markPaid', (_e, id, payData)     => supplierBillSettle(id, payData || {}));
ipcMain.handle('supplier:bill:markUnpaid',(_e, id)             => supplierBillUnsettle(id));
// Removing a bill that should never have been recorded here. Any ledger entry is
// reversed first, so the books keep the record of what happened.
ipcMain.handle('supplier:bill:delete', (_e, id)          => {
  const r = supplierBillDelete(id);
  for (const rel of r.documents || []) {
    try {
      const abs = resolveVaultPath(rel);
      if (abs && fs.existsSync(abs)) fs.unlinkSync(abs);
    } catch (_) { /* the row is gone; a stray file is harmless */ }
  }
  return r;
});
ipcMain.handle('supplier:bill:setDocument', (_e, id, docId) => supplierBillSetDocument(id, docId));
// Linking a statement line to the bill it paid: proof of payment on both sides.
ipcMain.handle('supplier:bill:payByBankTx', (_e, txId, billIds) => supplierBillPayByBankTransaction(txId, billIds));
// Statement lines that could be a bill's payment, for the statement-first order.
ipcMain.handle('supplier:bill:linesForAmount', (_e, amount) => bankLinesForBillAmount(amount));
ipcMain.handle('supplier:bill:paymentCandidates', () => supplierBillPaymentCandidates());
ipcMain.handle('supplier:payments:list', (_e, billId)          => supplierPaymentsList(billId));
ipcMain.handle('supplier:payments:create',(_e, data)           => supplierPaymentCreate(data));

// ── Assets & CCA - Sprint 6 ───────────────────────────────────────────────────
ipcMain.handle('asset:list',   (_e, opts)              => assetList(opts || {}));
ipcMain.handle('asset:create', (_e, data)              => assetCreate(data));
ipcMain.handle('asset:update', (_e, id, data)          => assetUpdate(id, data));
ipcMain.handle('asset:delete', (_e, id)                => assetDelete(id));
ipcMain.handle('cca:classes',  ()                      => ccaClassesList());
ipcMain.handle('cca:compute',  (_e, assetId, year)     => ccaComputeForAsset(assetId, year));
ipcMain.handle('cca:schedule', (_e, year)              => ccaScheduleForYear(year));
} catch(e) { /* handlers already registered in hot-reload */ }

// ── Global Search - covers every data source in the app ───────────────────────
ipcMain.handle('search:global', async (_e, { query, limit = 5 }) => {
  if (!query || query.trim().length === 0) {
    return { results: {}, history: searchHistoryGet(5) };
  }

  const q = query.trim().toLowerCase();
  // Accent-normalized query - strips diacritics so "ete" matches "été", "caisse" matches "caïsse"
  const normalize = s => !s ? '' : String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const nq = normalize(q);
  const results = {};

  // ── kv_store helpers ──
  const readKV = (key) => {
    try {
      const row = storageGet(key);
      if (!row?.value) return [];
      const parsed = JSON.parse(row.value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) { return []; }
  };

  const readKVObj = (key) => {
    try {
      const row = storageGet(key);
      return row?.value ? JSON.parse(row.value) : {};
    } catch (_) { return {}; }
  };

  // matchStr: accent-insensitive substring match. "ete" matches "été", "caisse" matches "caïsse".
  const matchStr = (str) => {
    if (!str) return false;
    const nt = normalize(str);
    return nt.includes(nq);
  };
  // scoreMatch: rank by match quality (3=exact, 2=starts-with, 1=contains, 0=no match)
  const scoreMatch = (str) => {
    if (!str) return 0;
    const nt = normalize(str);
    if (nt === nq) return 3;
    if (nt.startsWith(nq)) return 2;
    if (nt.includes(nq)) return 1;
    return 0;
  };

  // ── Numeric query parsing - handles French format (2 335,51) and English (2,335.51) ──
  const parseNumericQuery = (raw) => {
    let s = raw.replace(/[$\s]/g, ''); // strip $ and spaces (thousands sep in FR)
    // French decimal: comma followed by 1-2 digits at end → convert to period
    if (/,\d{1,2}$/.test(s)) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, ''); // English: comma is thousands separator
    }
    return parseFloat(s);
  };
  const numQ = parseNumericQuery(q);
  const isNumericSearch = !isNaN(numQ) && numQ > 0;

  // ── Clients (dicann-fac-clients) ──
  const clients = readKV('dicann-fac-clients');
  results.clients = clients
    .map(c => {
      const score = Math.max(scoreMatch(c.entreprise), scoreMatch(c.courriel), scoreMatch(c.telephone), scoreMatch(c.ville), scoreMatch(c.code), scoreMatch(c.adresse), scoreMatch(c.adresse2));
      return score > 0 ? { ...c, _score: score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(c => ({ id: c.id, entreprise: c.entreprise || '', courriel: c.courriel || '', ville: c.ville || '', code: c.code || '' }));

  // ── Invoices/Factures (dicann-fac-factures) - also soumissions, commandes, credit notes ──
  const factures = readKV('dicann-fac-factures');
  const soumissions = readKV('dicann-fac-soumissions');
  const commandes = readKV('dicann-fac-commandes');
  const creditNotes = readKV('dicann-fac-creditnotes');
  const allDocs = [...factures, ...soumissions, ...commandes, ...creditNotes];

  results.invoices = allDocs
    .map(f => {
      const cl = clients.find(c => c.id === f.clientId);
      const numericMatch = isNumericSearch && Math.abs((f.total || 0) - numQ) < 1;
      const score = Math.max(
        scoreMatch(f.numero), scoreMatch(f.referenceClient), scoreMatch(cl?.entreprise),
        (f.lignes || []).reduce((s, l) => Math.max(s, scoreMatch(l.description)), 0),
        numericMatch ? 1 : 0
      );
      return score > 0 ? { ...f, _score: score, _cl: cl } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(f => {
      const total = typeof f.total === 'number' ? f.total
        : (f.lignes || []).reduce((s, l) => s + ((l.quantite || 1) * (l.prixUnitaire || 0)), 0);
      return { id: f.id, numero: f.numero || '', clientName: f._cl?.entreprise || '', total, date: f.date || '', statut: f.statut || '', type: f._type || 'facture' };
    });

  // ── Employees (dicann-emp-roster) ──
  const employees = readKV('dicann-emp-roster');
  results.employees = employees
    .map(e => {
      const fullName = `${e.prenom || ''} ${e.nom || ''}`.trim();
      const score = Math.max(scoreMatch(e.nom), scoreMatch(e.prenom), scoreMatch(fullName), scoreMatch(e.role));
      return score > 0 ? { ...e, _score: score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(e => ({ id: e.id, nom: `${e.prenom || ''} ${e.nom || ''}`.trim(), role: e.role || '' }));

  // ── Cashiers / Roster (dicann-roster) ──
  const roster = readKV('dicann-roster');
  results.cashiers = roster
    .filter(r => matchStr(r.name) || matchStr(r.nom))
    .slice(0, limit)
    .map(r => ({ id: r.id, name: r.name || r.nom || '' }));

  // ── Suppliers (dicann-suppliers-v2) ──
  const suppliersV2 = readKV('dicann-suppliers-v2');
  results.suppliers = suppliersV2
    .map(s => {
      const score = Math.max(scoreMatch(s.name), scoreMatch(s.category), scoreMatch(s.id));
      return score > 0 ? { ...s, _score: score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(s => ({ key: `sup_${s.id}`, name: s.name || '', category: s.category || '' }));

  // ── Daily totals (dicann-v7) - numeric search only ──
  // Checks: net sales (posVentes), gross total (posVentes+TPS+TVQ), manual count
  // (interac+finalCash+deposits) - both day-level and per-register.
  // Also checks dayObj.venteNet directly (present in demo/legacy data).
  results.dailyTotals = [];
  if (isNumericSearch) {
    try {
      const dailyRaw = storageGet('dicann-v7');
      if (dailyRaw?.value) {
        const dailyData = JSON.parse(dailyRaw.value);
        for (const [date, dayObj] of Object.entries(dailyData || {})) {
          let matched = false;

          // Legacy / demo data stores venteNet directly on the day object
          if (!matched && dayObj.venteNet && Math.abs(dayObj.venteNet - numQ) < 1) matched = true;

          // Compute from cashes array (real data) - field is "cashes" (not "caisses")
          if (!matched) {
            const cashes = Array.isArray(dayObj?.cashes) ? dayObj.cashes : [];
            let posVN = 0, grossT = 0, manT = 0;
            for (const c of cashes) {
              const pv = parseFloat(c.posVentes) || 0;
              const tps = parseFloat(c.posTPS) || 0;
              const tvq = parseFloat(c.posTVQ) || 0;
              const man = (parseFloat(c.interac) || 0) + (parseFloat(c.finalCash) || 0) + (parseFloat(c.deposits) || 0);
              posVN += pv; grossT += pv + tps + tvq; manT += man;

              // Per-register match
              if (!matched && (Math.abs(pv - numQ) < 1 || Math.abs(pv + tps + tvq - numQ) < 1 || Math.abs(man - numQ) < 1)) matched = true;
            }
            // Day-level sums
            if (!matched && posVN > 0 && Math.abs(posVN - numQ) < 1) matched = true;
            if (!matched && grossT > 0 && Math.abs(grossT - numQ) < 1) matched = true;
            if (!matched && manT > 0 && Math.abs(manT - numQ) < 1) matched = true;
          }

          if (matched) {
            // Compute display total (gross = posVentes+TPS+TVQ, fall back to venteNet)
            const cashes = Array.isArray(dayObj?.cashes) ? dayObj.cashes : [];
            const displayTotal = cashes.length > 0
              ? cashes.reduce((s, c) => s + (parseFloat(c.posVentes) || 0) + (parseFloat(c.posTPS) || 0) + (parseFloat(c.posTVQ) || 0), 0)
              : (dayObj.venteNet || 0);
            results.dailyTotals.push({ date, total: displayTotal || numQ });
            if (results.dailyTotals.length >= limit) break;
          }
        }
      }
    } catch (_) {}
  }

  // ── Ingredients (FTS5 - SQLite table) ──
  results.ingredients = searchIngredients(query, limit);

  // ── Forecast products (FTS5 - SQLite table) ──
  results.forecastProducts = searchForecastProducts(query, limit);

  // ── Daily text search - notes + cashier names (dicann-v7) ──
  results.dailyEntries = [];
  try {
    const dailyRaw = storageGet('dicann-v7');
    if (dailyRaw?.value) {
      const dailyData = JSON.parse(dailyRaw.value);
      const matches = [];
      for (const [date, dayObj] of Object.entries(dailyData || {})) {
        if (dayObj.notes && String(dayObj.notes).toLowerCase().includes(q)) {
          matches.push({ type: 'daily_note', date, reason: 'note', preview: String(dayObj.notes).substring(0, 80) });
        } else {
          const cashes = Array.isArray(dayObj?.cashes) ? dayObj.cashes : [];
          for (const c of cashes) {
            if (c.cashier && String(c.cashier).toLowerCase().includes(q)) {
              matches.push({ type: 'daily_cashier', date, reason: 'cashier', cashier: c.cashier });
              break;
            }
          }
        }
        if (matches.length >= limit) break;
      }
      results.dailyEntries = matches.slice(0, limit);
    }
  } catch (_) {}

  // ── P&L monthly bills - search all dicann-pl-* keys ──
  // Build supplier display-name lookup: P&L key = "sup_${s.id}", names from dicann-suppliers-v2
  results.plBills = [];
  try {
    const supplierNameMap = {};
    suppliersV2.forEach(s => {
      if (s.id) supplierNameMap[`sup_${s.id}`] = s.name || s.id;
    });
    // Also map expense items: P&L key = "exp_${item.id}", labels from dicann-pl-expense-items
    const expenseItems = readKV('dicann-pl-expense-items');
    expenseItems.forEach(item => {
      if (item.id) supplierNameMap[`exp_${item.id}`] = item.label || item.name || item.id;
    });

    const plRows = storageGetByPrefix('dicann-pl-');
    const plMatches = [];
    for (const row of plRows) {
      if (plMatches.length >= limit) break;
      try {
        const plData = JSON.parse(row.value);
        const month = row.key.replace('dicann-pl-', '');
        for (const [k, v] of Object.entries(plData)) {
          if (!k.endsWith('_bills') || !Array.isArray(v)) continue;
          const supplierKey = k.replace('_bills', '');
          const displayName = supplierNameMap[supplierKey] || supplierKey;
          const supplierMatches = matchStr(displayName) || matchStr(supplierKey);
          for (const bill of v) {
            const amtStr = bill.amount != null ? String(Number(bill.amount).toFixed(2)) : '';
            const billMatches = matchStr(bill.note) || matchStr(amtStr) ||
              (isNumericSearch && bill.amount != null && Math.abs(bill.amount - numQ) < 0.02);
            if (supplierMatches || billMatches) {
              plMatches.push({ type: 'pl_bill', month, supplierKey, supplierName: displayName, note: bill.note || '', amount: bill.amount || 0, date: bill.date || month });
              if (plMatches.length >= limit) break;
            }
          }
          if (plMatches.length >= limit) break;
        }
      } catch (_) {}
    }
    results.plBills = plMatches.slice(0, limit);
  } catch (_) {}

  // ── P&L expense categories (dicann-pl-expense-items) - search by label/name ──
  results.expenseItems = readKV('dicann-pl-expense-items')
    .map(item => {
      const score = Math.max(scoreMatch(item.label), scoreMatch(item.name));
      return score > 0 ? { ...item, _score: score } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b._score - a._score)
    .slice(0, limit)
    .map(item => ({ id: item.id, label: item.label || item.name || '' }));

  // ── Encaisse - sorties, autreEntrees, notes (dicann-encaisse) ──
  // Fix: sorties use field `categorie` (French) not `category`
  results.encaisseEntries = [];
  try {
    const encRaw = storageGet('dicann-encaisse');
    if (encRaw?.value) {
      const encData = JSON.parse(encRaw.value);
      const matches = [];
      for (const [date, dayObj] of Object.entries(encData || {})) {
        if (date.startsWith('_')) continue;
        let matched = false;
        if (dayObj.notes && String(dayObj.notes).toLowerCase().includes(q)) {
          matches.push({ type: 'encaisse_note', date, preview: String(dayObj.notes).substring(0, 80) });
          matched = true;
        }
        if (!matched) {
          for (const s of (Array.isArray(dayObj.sorties) ? dayObj.sorties : [])) {
            if (matchStr(s.categorie) || matchStr(s.description) || matchStr(s.note)) {
              matches.push({ type: 'encaisse_sortie', date, category: s.categorie || s.description || '', amount: s.montant || 0 });
              matched = true; break;
            }
          }
        }
        if (!matched) {
          for (const e of (Array.isArray(dayObj.autreEntrees) ? dayObj.autreEntrees : [])) {
            if (matchStr(e.description)) {
              matches.push({ type: 'encaisse_entree', date, description: e.description || '', amount: e.montant || 0 });
              matched = true; break;
            }
          }
        }
        if (matches.length >= limit) break;
      }
      results.encaisseEntries = matches.slice(0, limit);
    }
  } catch (_) {}

  // ── Delivery platforms (dicann-platforms) ──
  results.platforms = [];
  try {
    const platRaw = storageGet('dicann-platforms');
    if (platRaw?.value) {
      results.platforms = JSON.parse(platRaw.value)
        .filter(p => matchStr(p.name) || matchStr(p.id))
        .slice(0, limit)
        .map(p => ({ id: p.id, name: p.name, emoji: p.emoji || '' }));
    }
  } catch (_) {}

  // ── Facturation products catalog (dicann-fac-produits) ──
  results.facProducts = readKV('dicann-fac-produits')
    .filter(p => p.actif !== false && (matchStr(p.description) || matchStr(p.code) || matchStr(p.notes)))
    .slice(0, limit)
    .map(p => ({ id: p.id, code: p.code || '', description: p.description || '', prix: p.prixUnitaire || 0 }));

  // ── Facturation categories (dicann-fac-categories) ──
  results.facCategories = readKV('dicann-fac-categories')
    .filter(c => c.actif !== false && matchStr(c.nom))
    .slice(0, limit)
    .map(c => ({ id: c.id, nom: c.nom || '' }));

  // ── Recurring invoice templates (dicann-fac-recurrents) ──
  results.recurrents = [];
  try {
    const recurrents = readKV('dicann-fac-recurrents');
    const clients = readKV('dicann-fac-clients');
    results.recurrents = recurrents
      .filter(r => {
        if (!r.actif) return false;
        if (matchStr(r.description)) return true;
        const cl = clients.find(c => c.id === r.clientId);
        if (matchStr(cl?.entreprise)) return true;
        return (r.lignes || []).some(l => matchStr(l.description));
      })
      .slice(0, limit)
      .map(r => {
        const cl = clients.find(c => c.id === r.clientId);
        return { id: r.clientId, description: r.description || '', clientName: cl?.entreprise || '', frequence: r.frequence || '' };
      });
  } catch (_) {}

  // ── Franchise locations (balanceiq-locations) ──
  results.locations = readKV('balanceiq-locations')
    .filter(l => matchStr(l.nom) || matchStr(l.name) || matchStr(l.adresse) || matchStr(l.ville))
    .slice(0, limit)
    .map(l => ({ id: l.id, nom: l.nom || l.name || '', ville: l.ville || '' }));

  // ── Waste entries (SQLite waste_entries table) ──
  results.wasteEntries = searchWasteEntries(q, limit).map(w => ({
    id: w.id, date: w.date,
    ingredientName: w.name_fr || w.name_en || '',
    category: w.category || '', reason: w.reason || '',
    notes: w.notes || '', dollarValue: w.dollar_value || 0,
  }));

  return { results, history: [] };
});

ipcMain.handle('search:save-history', async (_e, { query, result_type, result_id }) => {
  searchHistorySave(query, result_type, result_id);
});

// ── Source Document Vault ─────────────────────────────────────────────────────
const crypto = require('crypto');

const VAULT_ROOT = () => companies.vaultDirFor(path.join(os.homedir(), 'Documents', 'BalanceIQ Vault'), ACTIVE_COMPANY);

function vaultFilePath(year, month, sha256prefix, fileName) {
  const dir = path.join(VAULT_ROOT(), String(year), String(month).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const safe = path.basename(fileName).replace(/[^a-zA-Z0-9._\-]/g, '_');
  return path.join(dir, `${sha256prefix.slice(0, 8)}_${safe}`);
}

ipcMain.handle('vault:attach', async (_e, { entity_type, entity_id, src_path, file_name, mime_type }) => {
  try {
    let filePath = src_path;
    if (!filePath) {
      const result = await dialog.showOpenDialog({ properties: ['openFile'], title: tm('pickDocument') });
      if (result.canceled || !result.filePaths.length) return { ok: false, error: 'cancelled' };
      filePath = result.filePaths[0];
    }
    const buf = fs.readFileSync(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const fname = file_name || path.basename(filePath);
    const dest = vaultFilePath(year, month, sha256, fname);
    fs.copyFileSync(filePath, dest);
    const relPath = path.relative(VAULT_ROOT(), dest);
    const size_bytes = buf.length;
    const mimeType = mime_type || (fname.endsWith('.pdf') ? 'application/pdf' : fname.match(/\.(jpg|jpeg)$/i) ? 'image/jpeg' : fname.endsWith('.png') ? 'image/png' : 'application/octet-stream');
    const doc = vaultAttach({ entity_type, entity_id, file_name: fname, file_path: relPath, mime_type: mimeType, size_bytes, sha256 });
    return { ok: true, doc };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('vault:attachFile', async (_e, { entity_type, entity_id, file_name, mime_type, data_base64 }) => {
  try {
    const buf = Buffer.from(data_base64, 'base64');
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const dest = vaultFilePath(year, month, sha256, file_name);
    fs.writeFileSync(dest, buf);
    const relPath = path.relative(VAULT_ROOT(), dest);
    const doc = vaultAttach({ entity_type, entity_id, file_name, file_path: relPath, mime_type: mime_type || null, size_bytes: buf.length, sha256 });
    return { ok: true, doc };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('vault:list',    (_e, entity_type, entity_id) => vaultList(entity_type, entity_id));
ipcMain.handle('vault:listAll', (_e, opts) => vaultListAll(opts || {}));
ipcMain.handle('vault:search',  (_e, query) => vaultSearch(query));
ipcMain.handle('vault:stats',   () => vaultGetStats());
ipcMain.handle('vault:orphans', () => vaultGetOrphans());
ipcMain.handle('vault:reassign',(_e, id, entity_type, entity_id) => vaultReassign(id, entity_type, entity_id));

// Returns the resolved absolute path only if it stays inside the vault root.
// Guards all vault file ops against path traversal via malicious DB values or IPC args.
function resolveVaultPath(relOrAbs) {
  const root = path.resolve(VAULT_ROOT());
  const resolved = path.resolve(path.join(root, relOrAbs));
  if (!resolved.startsWith(root + path.sep) && resolved !== root) return null;
  return resolved;
}

// ── Cloud backup ─────────────────────────────────────────────────────────────
// The whole flow is in src/backup/cloudBackup.mjs; this hands it the cloud, the
// keychain, the books and the vault. The screen holds the sign-in and passes it
// with each call; it never sees the key. Off until CLOUD_BACKUP_LIVE is true.
const { CLOUD_BACKUP_LIVE } = require('./src/backup/live.mjs');
const { createCloudBackup, MAX_FILE_BYTES: CLOUD_MAX_FILE_BYTES } = require('./src/backup/cloudBackup.mjs');

// The key that seals the backups, kept beside the company's data and encrypted
// with the computer's keychain. It is not in the database, so it is in no
// backup, and no screen can read it. Without a keychain it is not kept at all.
const cloudBackupKeyFile = () => path.join(COMPANY_DATA_DIR, 'cloud-backup-key');
const cloudBackupKeyStore = {
  // Asked before a key record is sent anywhere: a key that cannot be kept here is not made.
  ready() { try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; } },
  get() {
    try {
      if (!safeStorage.isEncryptionAvailable() || !fs.existsSync(cloudBackupKeyFile())) return null;
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(cloudBackupKeyFile())));
    } catch (_) { return null; }
  },
  set(key) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('keychain_unavailable');
    const file = cloudBackupKeyFile();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(key)), { mode: 0o600 });
    fs.renameSync(tmp, file);
  },
  clear() { try { fs.unlinkSync(cloudBackupKeyFile()); } catch (_) {} },
};

// A document's place in the vault, whichever computer wrote the path.
const cloudVaultPath = (rel) => resolveVaultPath(String(rel || '').split(/[\\/]+/).join(path.sep));

let _cloudBackup = null;
function cloudBackupService() {
  if (_cloudBackup) return _cloudBackup;
  const fn = `${SUPABASE_URL}/functions/v1/company-backup`;
  _cloudBackup = createCloudBackup({
    storageOrigin: new URL(SUPABASE_URL).origin,
    appVersion: app.getVersion(),
    companyId: ACTIVE_COMPANY?.id || null,
    // Nothing of a reply is logged: it can hold a signed link.
    call: async (token, route, body) => {
      const res = await net.fetch(`${fn}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(token).replace(/[\r\n]/g, '')}` },
        body: JSON.stringify(body || {}),
      });
      let data = null;
      try { data = JSON.parse(await res.text()); } catch (_) { data = null; }
      return { ok: res.ok, status: res.status, data };
    },
    putBytes: async (url, bytes) => {
      const res = await net.fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes });
      return { ok: res.ok, status: res.status };
    },
    getBytes: async (url, maxBytes) => {
      const res = await net.fetch(url);
      if (!res.ok) return { ok: false, status: res.status };
      if (Number(res.headers.get('content-length') || 0) > maxBytes) return { ok: false, status: 413 };
      const bytes = Buffer.from(await res.arrayBuffer());
      return bytes.length > maxBytes ? { ok: false, status: 413 } : { ok: true, status: res.status, bytes };
    },
    buildBackup: () => buildBackupData(),
    keyStore: cloudBackupKeyStore,
    vault: {
      list: () => vaultDocumentsForBackup(),
      read: (rel) => {
        const file = cloudVaultPath(rel);
        if (!file || fs.statSync(file).size > CLOUD_MAX_FILE_BYTES) throw new Error('vault_file');
        return fs.readFileSync(file);
      },
      has: (rel) => { const file = cloudVaultPath(rel); return !!file && fs.existsSync(file); },
      write: (rel, bytes) => {
        const file = cloudVaultPath(rel);
        if (!file) throw new Error('vault_file');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, file);
      },
    },
    checkRestore: (data) => backupRestoreCheck(data),
    applyRestore: async (data) => {
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
      const res = await restoreBackupData(win, data, { finish: false });
      if (res?.success) return { ok: true };
      return { ok: false, cancelled: !!res?.cancelled, error: res?.cancelled ? 'cancelled' : 'restore_failed', detail: res?.error || '' };
    },
    // The screen still shows the books as they were: it is reloaded as soon as
    // they are replaced, before the documents come down.
    afterApply: () => {
      for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.reload(); } catch (_) { /* a closed window */ } }
    },
    log: (entry) => { cloudBackupLogAdd(entry); },
    lastGood: () => cloudBackupLastGood(),
  });
  return _cloudBackup;
}

// One at a time, and nothing at all while the switch is off. `token` is the
// owner's BalanceIQ sign-in, passed by the screen for this call only.
let _cloudBackupBusy = false;
function cloudBackupHandle(channel, fn, { exclusive = true } = {}) {
  ipcMain.handle(channel, async (_e, token, ...args) => {
    if (!CLOUD_BACKUP_LIVE) return { ok: false, error: 'not_available' };
    if (!SUPABASE_URL) return { ok: false, error: 'unreachable' };
    if (typeof token !== 'string' || token.length < 20 || token.length > 8000) return { ok: false, error: 'signed_out' };
    if (exclusive && _cloudBackupBusy) return { ok: false, error: 'busy' };
    if (exclusive) _cloudBackupBusy = true;
    try { return await fn(cloudBackupService(), token, ...args); }
    catch (_) { return { ok: false, error: 'failed' }; }
    finally { if (exclusive) _cloudBackupBusy = false; }
  });
}
const cloudCode = (v) => (typeof v === 'string' && v.length <= 80 ? v : '');
// The copy the owner picked, or null for the newest.
const cloudCopyId = (v) => (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v : null);
cloudBackupHandle('cloudBackup:status',      (svc, token) => svc.status(token), { exclusive: false });
cloudBackupHandle('cloudBackup:proposeCode', (svc) => svc.proposeCode(), { exclusive: false });
cloudBackupHandle('cloudBackup:setUp',       (svc, token, code, opts) => svc.setUp(token, cloudCode(code), { replace: opts?.replace === true }));
cloudBackupHandle('cloudBackup:unlock',      (svc, token, code) => svc.unlock(token, cloudCode(code)));
cloudBackupHandle('cloudBackup:run',         (svc, token, opts) => svc.run(token, { reason: 'manual', confirmFirst: opts?.confirmFirst === true }));
cloudBackupHandle('cloudBackup:list',        (svc, token) => svc.list(token), { exclusive: false });
cloudBackupHandle('cloudBackup:runIfDue',    (svc, token) => svc.runIfDue(token));
cloudBackupHandle('cloudBackup:runAtQuit',   (svc, token) => svc.runAtQuit(token));

// One more copy as the app closes (src/backup/quitGate.mjs). The close is held
// once, for a bounded time, and only on a computer that already backs up; the
// screen answers on 'cloudBackup:quitDone' whatever happened.
const { createQuitGate } = require('./src/backup/quitGate.mjs');
// True while the screen has said it will answer; a screen that is loading, on
// the lock screen or gone is never waited for.
let _quitScreenListening = false;
ipcMain.on('cloudBackup:quitListening', (_e, on) => { _quitScreenListening = on === true; });
const quitGate = createQuitGate({
  live: CLOUD_BACKUP_LIVE,
  hasKey: () => { if (!_quitScreenListening) return false; const k = cloudBackupKeyStore.get(); return !!(k && k.auto); },
  ask: () => {
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('no_window');
    mainWindow.webContents.send('cloudBackup:quitNow');
  },
});
ipcMain.on('cloudBackup:quitDone', () => quitGate.done());
// macOS: quitting leaves the window open until the quit goes through.
app.on('before-quit', (e) => { if (quitGate.hold(() => app.quit())) e.preventDefault(); });
cloudBackupHandle('cloudBackup:testRestore', (svc, token, opts) => svc.testRestore(token, { id: cloudCopyId(opts?.id), code: cloudCode(opts?.code) || null }));
cloudBackupHandle('cloudBackup:restore',     async (svc, token, opts) => {
  const res = await svc.restore(token, { id: cloudCopyId(opts?.id), code: cloudCode(opts?.code) || null });
  if (res.ok) {
    const d = res.documents || {};
    const detail = d.total ? tm('cloudRestoreDocuments').replace('{fetched}', (d.fetched || 0) + (d.present || 0)).replace('{total}', d.total) : '';
    // The screen was reloaded when the books were replaced (afterApply).
    await finishRestore(BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0], detail, { reload: false });
  }
  return res;
});
cloudBackupHandle('cloudBackup:history',     () => ({ ok: true, rows: cloudBackupLogList(10) }), { exclusive: false });
// Erasing every cloud copy is confirmed here, in a window of the computer's own.
cloudBackupHandle('cloudBackup:erase',       async (svc, token) => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const box = { type: 'warning', buttons: [tm('cancel'), tm('cloudEraseConfirmBtn')], defaultId: 0, cancelId: 0, title: 'BalanceIQ', message: tm('cloudEraseConfirm') };
  const { response } = await (win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box));
  if (response === 0) return { ok: false, cancelled: true, error: 'cancelled' };
  return svc.eraseAll(token);
});

ipcMain.handle('vault:open', (_e, docId) => {
  const { rows } = vaultListAll({ limit: 9999 });
  const doc = rows.find(d => d.id === docId);
  if (!doc) return { ok: false, error: 'Not found' };
  const abs = resolveVaultPath(doc.file_path);
  if (!abs) return { ok: false, error: 'Invalid document path' };
  if (!fs.existsSync(abs)) return { ok: false, error: 'File not found on disk' };
  if (isLaunchableFile(abs)) return { ok: false, error: 'This file type cannot be opened from BalanceIQ' };
  shell.openPath(abs);
  return { ok: true };
});

ipcMain.handle('vault:openById', (_e, docId) => {
  const { rows } = vaultListAll({ limit: 9999 });
  const doc = rows.find(d => d.id === docId);
  if (!doc) return { ok: false, error: 'Not found' };
  const abs = resolveVaultPath(doc.file_path);
  if (!abs) return { ok: false, error: 'Invalid document path' };
  if (!fs.existsSync(abs)) return { ok: false, error: 'File not found on disk' };
  if (isLaunchableFile(abs)) return { ok: false, error: 'This file type cannot be opened from BalanceIQ' };
  shell.openPath(abs);
  return { ok: true };
});

ipcMain.handle('vault:delete', async (_e, docId) => {
  try {
    const result = vaultDelete(docId);
    if (!result.ok) return result;
    if (result.file_path) {
      const abs = resolveVaultPath(result.file_path);
      if (abs && fs.existsSync(abs)) fs.unlinkSync(abs);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('vault:exportYear', async (_e, year) => {
  try {
    // Reject anything that is not a 4-digit calendar year (2000-2099).
    const yearNum = parseInt(String(year), 10);
    if (isNaN(yearNum) || yearNum < 2000 || yearNum > 2099) {
      return { ok: false, error: 'Invalid year' };
    }
    const yearDir = resolveVaultPath(String(yearNum));
    if (!yearDir) return { ok: false, error: 'Invalid year path' };
    if (!fs.existsSync(yearDir)) return { ok: false, error: 'No vault documents for this year' };
    const { filePath } = await dialog.showSaveDialog({
      title: `Exporter les documents ${yearNum}`,
      defaultPath: `BalanceIQ_Vault_${yearNum}`,
      properties: ['createDirectory'],
    });
    if (!filePath) return { ok: false, error: 'cancelled' };
    fs.mkdirSync(filePath, { recursive: true });
    const copyDir = (src, dest) => {
      fs.mkdirSync(dest, { recursive: true });
      for (const entry of fs.readdirSync(src)) {
        const s = path.join(src, entry);
        const d = path.join(dest, entry);
        if (fs.statSync(s).isDirectory()) copyDir(s, d);
        else fs.copyFileSync(s, d);
      }
    };
    copyDir(yearDir, filePath);
    shell.showItemInFolder(filePath);
    return { ok: true, dest: filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('vault:openRoot', () => {
  const root = VAULT_ROOT();
  fs.mkdirSync(root, { recursive: true });
  shell.openPath(root);
  return { ok: true };
});

// ── Recurring Rules ────────────────────────────────────────────────────────────

ipcMain.handle('recurring:list',       (_e, opts)      => recurringRuleList(opts || {}));
ipcMain.handle('recurring:create',     (_e, data)      => recurringRuleCreate(data));
ipcMain.handle('recurring:update',     (_e, id, data)  => recurringRuleUpdate(id, data));
ipcMain.handle('recurring:deactivate', (_e, id)        => recurringRuleDeactivate(id));
ipcMain.handle('recurring:pending',    ()              => recurringPendingList());
ipcMain.handle('recurring:pendingCount',()             => recurringPendingCount());
ipcMain.handle('recurring:approve',    (_e, id)        => recurringApprove(id));
ipcMain.handle('recurring:skip',       (_e, id)        => recurringSkip(id));
ipcMain.handle('recurring:history',    (_e, ruleId)    => recurringHistoryList(ruleId));
ipcMain.handle('recurring:checkDue',   (_e, today)     => recurringCheckDue(today));

// ── Reminder Ladder ────────────────────────────────────────────────────────────

ipcMain.handle('reminder:ladder:list',   ()                  => reminderLadderList());
ipcMain.handle('reminder:ladder:create', (_e, data)          => reminderLadderCreate(data));
ipcMain.handle('reminder:ladder:update', (_e, id, data)      => reminderLadderUpdate(id, data));
ipcMain.handle('reminder:ladder:delete', (_e, id)            => reminderLadderDelete(id));

ipcMain.handle('reminder:step:list',     (_e, ladderId)      => reminderStepList(ladderId));
ipcMain.handle('reminder:step:create',   (_e, data)          => reminderStepCreate(data));
ipcMain.handle('reminder:step:update',   (_e, id, data)      => reminderStepUpdate(id, data));
ipcMain.handle('reminder:step:delete',   (_e, id)            => reminderStepDelete(id));

ipcMain.handle('reminder:log:list',      (_e, opts)          => reminderLogList(opts || {}));
ipcMain.handle('reminder:log:create',    (_e, data)          => reminderLogCreate(data));

ipcMain.handle('reminder:check',         (_e, factures)      => reminderCheckDue(factures || []));

// ── Deposit Schedules ──────────────────────────────────────────────────────────

ipcMain.handle('deposit:list',           (_e, commandeId)    => depositScheduleList(commandeId));
ipcMain.handle('deposit:create',         (_e, data)          => depositScheduleCreate(data));
ipcMain.handle('deposit:update',         (_e, id, data)      => depositScheduleUpdate(id, data));
ipcMain.handle('deposit:delete',         (_e, id)            => depositScheduleDelete(id));
ipcMain.handle('deposit:markGenerated',  (_e, id, factureId) => depositScheduleMarkGenerated(id, factureId));

// ── Document Number Registry ──────────────────────────────────────────────
ipcMain.handle('docnum:register',        (_e, docType, number, entityId) => docNumRegister(docType, number, entityId));
ipcMain.handle('docnum:checkConflicts',  (_e, docType, numbersList)      => docNumCheckConflicts(docType, numbersList));
ipcMain.handle('docnum:list',            (_e, docType)                   => docNumList(docType));

// ── Payment Plans ─────────────────────────────────────────────────────────
ipcMain.handle('paymentPlan:create',     (_e, data)              => paymentPlanCreate(data));
ipcMain.handle('paymentPlan:get',        (_e, parentInvoiceId)   => paymentPlanGet(parentInvoiceId));
ipcMain.handle('paymentPlan:update',     (_e, parentInvoiceId, data) => paymentPlanUpdate(parentInvoiceId, data));
ipcMain.handle('paymentPlan:cancel',     (_e, parentInvoiceId)   => paymentPlanCancel(parentInvoiceId));
ipcMain.handle('inventory:deduct:upsert',   (_e, args)           => inventoryDeductUpsert(args));
ipcMain.handle('inventory:deduct:delete',   (_e, invoiceId)      => inventoryDeductDeleteByInvoice(invoiceId));
ipcMain.handle('inventory:deduct:byProduct',(_e, productId)      => inventoryDeductListByProduct(productId));
ipcMain.handle('inventory:deduct:byDate',   (_e, date)           => inventoryDeductSummaryByDate(date));

// ── Stripe Merchant Payments ───────────────────────────────────────────────
// Uses the restaurant owner's own Stripe secret key (stored in apiConfig).
// Desktop-safe: no inbound webhook needed - status is polled on demand.

ipcMain.handle('stripe:createCheckout', async (_e, { secretKey, invoiceId, invoiceNum, amountCents, clientEmail, currency = 'cad' }) => {
  if (!secretKey || !amountCents) throw new Error('Missing secretKey or amountCents');
  const body = new URLSearchParams({
    mode: 'payment',
    'line_items[0][price_data][currency]': currency,
    'line_items[0][price_data][unit_amount]': String(Math.round(amountCents)),
    'line_items[0][price_data][product_data][name]': `Facture ${invoiceNum || invoiceId}`,
    'success_url': 'https://balanceiq.ca/payment-success?session_id={CHECKOUT_SESSION_ID}',
    'cancel_url': 'https://balanceiq.ca/payment-cancel',
    'metadata[invoice_id]': invoiceId || '',
    'metadata[invoice_num]': invoiceNum || '',
  });
  if (clientEmail) body.append('customer_email', clientEmail);
  const res = await net.fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return { sessionId: data.id, url: data.url };
});

ipcMain.handle('stripe:checkSession', async (_e, { secretKey, sessionId }) => {
  if (!secretKey || !sessionId) throw new Error('Missing params');
  const res = await net.fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    headers: { 'Authorization': `Bearer ${secretKey}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return { status: data.status, paymentStatus: data.payment_status, amountTotal: data.amount_total, currency: data.currency };
});

ipcMain.handle('stripe:testKey', async (_e, { secretKey }) => {
  if (!secretKey) throw new Error('No key provided');
  const res = await net.fetch('https://api.stripe.com/v1/account', {
    headers: { 'Authorization': `Bearer ${secretKey}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || `Stripe error ${res.status}`);
  return { valid: true, businessName: data.business_profile?.name || data.display_name || data.id };
});

ipcMain.handle('stripe:generateQR', async (_e, { url, size = 180 }) => {
  const dataUrl = await QRCode.toDataURL(url, { width: size, margin: 1, errorCorrectionLevel: 'M' });
  return { dataUrl };
});

// ── Quote E-Acceptance (spec 3.9) ──────────────────────────────────────────

const SUPABASE_URL = getSupabaseUrl();
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ACCEPTANCE_BASE_URL = `${SUPABASE_URL}/functions/v1/accept-quote`;

function generateAcceptanceToken() {
  const { randomBytes } = require('crypto');
  return randomBytes(16).toString('hex'); // 128-bit
}

// Send quote for acceptance: create token via edge function (has service role), return acceptance URL
ipcMain.handle('soumission:sendAcceptance', async (_e, { accessToken, quoteId, quoteNumber, quoteHtml, clientName, clientEmail, operatorEmail, orgId, expiresAt }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase', message: 'Supabase not configured.' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const token = generateAcceptanceToken();
    const res = await net.fetch(`${ACCEPTANCE_BASE_URL}?action=create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ token, org_id: orgId, quote_id: quoteId, quote_number: quoteNumber, quote_html: quoteHtml, client_name: clientName || null, client_email: clientEmail || null, operator_email: operatorEmail || null, expires_at: expiresAt }),
    });
    if (!res.ok) { const text = await res.text(); return { error: 'insert_failed', message: text }; }
    const acceptanceUrl = `https://biq-accept-quote.sweet-bird-4d5f.workers.dev?token=${token}`;
    return { ok: true, token, acceptanceUrl };
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

// Check acceptance status: poll via edge function
ipcMain.handle('soumission:checkAcceptance', async (_e, { accessToken, token }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${ACCEPTANCE_BASE_URL}?action=check&token=${encodeURIComponent(token)}`, {
      headers: { 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
    });
    if (!res.ok) return { error: 'fetch_failed' };
    return await res.json();
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

// Revoke token: mark as expired via edge function
ipcMain.handle('soumission:revokeToken', async (_e, { accessToken, token }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${ACCEPTANCE_BASE_URL}?action=revoke&token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
    });
    return res.ok ? { ok: true } : { error: 'revoke_failed' };
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

// ── View invoice links ───────────────────────────────────────────────────────
// A link in the invoice email to a page on balanceiq.ca that shows the invoice and
// records when the client opened it. Links last 180 days.
const INVOICE_VIEW_FN = `${SUPABASE_URL}/functions/v1/invoice-view`;
const INVOICE_VIEW_PAGE = 'https://balanceiq.ca/invoice.html';

// A link is only put in an email once the page behind it is actually live, so a
// client is never sent to a page that does not exist. A yes is remembered for the
// session; a no is asked again next time.
let invoiceViewPageLive = false;
async function checkInvoiceViewPage() {
  if (invoiceViewPageLive) return true;
  try {
    const res = await net.fetch(INVOICE_VIEW_PAGE, { method: 'HEAD' });
    invoiceViewPageLive = res.ok;
  } catch (_) {
    return false;
  }
  return invoiceViewPageLive;
}

ipcMain.handle('invoiceView:create', async (_e, { accessToken, orgId, invoiceId, invoiceNumber, html, companyName, lang } = {}) => {
  if (!SUPABASE_URL) return { ok: false, error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { ok: false, error: 'no_session' };
  if (!orgId || !invoiceId || !html) return { ok: false, error: 'missing_params' };
  if (!(await checkInvoiceViewPage())) return { ok: false, error: 'view_page_unavailable' };
  const token = require('crypto').randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + 180 * 86400000).toISOString();
  try {
    const res = await net.fetch(`${INVOICE_VIEW_FN}?action=create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ token, org_id: orgId, invoice_id: invoiceId, invoice_number: invoiceNumber || null, invoice_html: html, company_name: companyName || null, lang: lang === 'en' ? 'en' : 'fr', expires_at: expiresAt }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) return { ok: false, error: body.error || `http_${res.status}` };
    return { ok: true, token, url: `${INVOICE_VIEW_PAGE}?t=${token}`, expiresAt };
  } catch (e) {
    return { ok: false, error: 'network_error' };
  }
});

ipcMain.handle('invoiceView:status', async (_e, { accessToken, orgId, tokens } = {}) => {
  if (!SUPABASE_URL) return { ok: false, error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { ok: false, error: 'no_session' };
  try {
    const res = await net.fetch(`${INVOICE_VIEW_FN}?action=status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ org_id: orgId, tokens: Array.isArray(tokens) ? tokens.slice(0, 200) : [] }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) return { ok: false, error: body.error || `http_${res.status}` };
    return { ok: true, views: body.views || {} };
  } catch (e) {
    return { ok: false, error: 'network_error' };
  }
});

// ── PAD / ACSS Debit (spec 3.11) ──────────────────────────────────────────

const PAD_BASE_URL = `${SUPABASE_URL}/functions/v1`;

ipcMain.handle('pad:createMandate', async (_e, { accessToken, org_id, client_id, client_name, client_email, operator_email, followup_enabled, stripe_secret_key }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase', message: 'Supabase not configured.' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${PAD_BASE_URL}/create-pad-mandate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ org_id, client_id, client_name, client_email, operator_email, followup_enabled, stripe_secret_key }),
    });
    if (!res.ok) { const t = await res.text(); return { error: 'request_failed', message: t }; }
    return await res.json();
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

ipcMain.handle('pad:listMandates', async (_e, { accessToken, org_id, client_id }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    let url = `${SUPABASE_URL}/rest/v1/pad_mandates?org_id=eq.${encodeURIComponent(org_id)}&order=created_at.desc`;
    if (client_id) url += `&client_id=eq.${encodeURIComponent(client_id)}`;
    const res = await net.fetch(url, {
      headers: { 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json' },
    });
    if (!res.ok) return { error: 'request_failed' };
    return { ok: true, mandates: await res.json() };
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

ipcMain.handle('pad:cancelMandate', async (_e, { accessToken, org_id, mandate_id }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${SUPABASE_URL}/rest/v1/pad_mandates?id=eq.${encodeURIComponent(mandate_id)}&org_id=eq.${encodeURIComponent(org_id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}`, 'Prefer': 'return=minimal' },
      body: JSON.stringify({ status: 'cancelled', updated_at: new Date().toISOString() }),
    });
    return res.ok ? { ok: true } : { error: 'cancel_failed' };
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

ipcMain.handle('pad:chargeMandate', async (_e, { accessToken, org_id, mandate_id, amount_cents, invoice_id, description }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${PAD_BASE_URL}/charge-pad-mandate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ org_id, mandate_id, amount_cents, invoice_id, description }),
    });
    if (!res.ok) {
      const t = await res.text();
      // Refusals (forbidden_role, already_charged, amount_over_limit) carry a code the screen can explain.
      try { const parsed = JSON.parse(t); if (parsed?.error) return parsed; } catch (_) {}
      return { error: 'request_failed', message: t };
    }
    return await res.json();
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

ipcMain.handle('pad:saveConfig', async (_e, { accessToken, org_id, webhook_secret }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${PAD_BASE_URL}/set-pad-config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ org_id, webhook_secret }),
    });
    if (!res.ok) { const t = await res.text(); return { error: 'request_failed', message: t }; }
    return await res.json();
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

ipcMain.handle('pad:runFollowup', async (_e, { accessToken, org_id, resend_api_key, resend_from, operator_email }) => {
  if (!SUPABASE_URL) return { error: 'no_supabase' };
  const anonKey = getSupabaseAnonKey();
  if (!accessToken || accessToken === anonKey) return { error: 'no_session' };
  try {
    const res = await net.fetch(`${PAD_BASE_URL}/pad-followup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': anonKey, 'Authorization': `Bearer ${accessToken}` },
      body: JSON.stringify({ org_id, resend_api_key, resend_from, operator_email }),
    });
    if (!res.ok) { const t = await res.text(); return { error: 'request_failed', message: t }; }
    return await res.json();
  } catch (e) {
    return { error: 'network_error', message: String(e?.message || e) };
  }
});

// ── Accounting Export (Acomba / Sage 50 / QuickBooks) ─────────────────────

ipcMain.handle('ledger:exportAcomba', (_e, opts = {}) => {
  const { glExportLines } = require('./src/db/database.js');
  const rows = glExportLines(opts);
  const format = opts.format || 'acomba';
  let csv = '';
  let rowCount = 0;
  // Free text from the books goes into a spreadsheet or an import file (see csvSafe.mjs).
  const { flat, cell } = require('./src/utils/csvSafe.mjs');

  if (format === 'acomba') {
    csv = 'Date,No. compte,Description,Débit,Crédit,Projet,Taxe\n';
    for (const r of rows) {
      const debit  = r.debit_cents  > 0 ? (r.debit_cents  / 100).toFixed(2) : '';
      const credit = r.credit_cents > 0 ? (r.credit_cents / 100).toFixed(2) : '';
      const desc   = cell(r.line_memo || r.description || '').replace(/"/g, '""');
      csv += `${r.entry_date},${r.account_number},"${desc}",${debit},${credit},,\n`;
      rowCount++;
    }
  } else if (format === 'sage50') {
    csv = 'Réf,Date,No. compte,Nom du compte,Débit,Crédit,Description\n';
    for (const r of rows) {
      const debit  = (r.debit_cents  / 100).toFixed(2);
      const credit = (r.credit_cents / 100).toFixed(2);
      const acctName = cell(r.account_name_fr || '').replace(/"/g, '""');
      const desc = cell(r.description || '').replace(/"/g, '""');
      csv += `${r.entry_number || r.entry_id},${r.entry_date},${r.account_number},"${acctName}",${debit},${credit},"${desc}"\n`;
      rowCount++;
    }
  } else if (format === 'qb') {
    csv = '!TRNS\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tMEMO\n!SPL\tTRNSTYPE\tDATE\tACCNT\tAMOUNT\tMEMO\n!ENDTRNS\n';
    let prevEntryId = null;
    for (const r of rows) {
      const isFirst = r.entry_id !== prevEntryId;
      if (isFirst && prevEntryId !== null) csv += 'ENDTRNS\n';
      const amount = ((r.debit_cents - r.credit_cents) / 100).toFixed(2);
      const acctName = flat(r.account_name_en || r.account_name_fr || '');
      const tag = isFirst ? 'TRNS' : 'SPL';
      csv += `${tag}\tGENERAL JOURNAL\t${r.entry_date}\t${acctName}\t${amount}\t${flat(r.description)}\n`;
      prevEntryId = r.entry_id;
      rowCount++;
    }
    if (prevEntryId !== null) csv += 'ENDTRNS\n';
  }

  return { csv, rowCount };
});

// ── File Save Dialog ───────────────────────────────────────────────────────

ipcMain.handle('file:save', async (_e, { defaultPath, content }) => {
  const { filePath } = await dialog.showSaveDialog({ defaultPath });
  if (!filePath) return null;
  fs.writeFileSync(filePath, content, 'utf8');
  return { filePath };
});

// ── Supabase Proxy Fetch ───────────────────────────────────────────────────
// Routes Supabase HTTP calls through Electron's net module (main process) to
// bypass renderer window.fetch "Invalid value" validation in Electron 31.
// Restricted to our Supabase project host - prevents SSRF via renderer XSS.
ipcMain.handle('supabase:fetch', async (_e, { url, method, headers, body }) => {
  const _supabaseUrl = getSupabaseUrl();
  if (!_supabaseUrl) throw new Error('supabase_not_configured');
  const _supabaseHost = new URL(_supabaseUrl).host;
  const parsed = new URL(url);
  if (parsed.host !== _supabaseHost) throw new Error('forbidden_host');

  // Strip CR/LF from all header values - net.fetch enforces strict RFC 7230
  // validation that rejects headers containing newline characters (which can
  // be present in long env-var tokens due to copy-paste line wrapping).
  const cleanHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    cleanHeaders[k] = String(v).replace(/[\r\n]/g, '');
  }
  const opts = { method: method || 'GET', headers: cleanHeaders };
  if (body != null) opts.body = body;
  const res = await net.fetch(url, opts);
  const text = await res.text();
  const resHeaders = {};
  res.headers.forEach((value, key) => { resHeaders[key] = value; });
  return { ok: res.ok, status: res.status, statusText: res.statusText, headers: resHeaders, body: text };
});

// ── Cloud Sync Queue IPC ─────────────────────────────────────────────────────
// Stripping at the IPC boundary rather than at the caller means any future push
// of this key is covered by the same guard.
ipcMain.handle('syncQueue:push',              (_e, key, value) =>
  syncQueuePush(key, key === 'dicann-api-config' ? stripApiConfigSecrets(value) : value));
ipcMain.handle('syncQueue:peek',              (_e, limit)      => syncQueuePeek(limit));
ipcMain.handle('syncQueue:delete',            (_e, id)         => syncQueueDelete(id));
ipcMain.handle('syncQueue:incrementAttempts', (_e, id)         => syncQueueIncrementAttempts(id));
ipcMain.handle('syncQueue:length',            ()               => syncQueueLength());

// ── Close Assurance ───────────────────────────────────────────────────────────
ipcMain.handle('close:policy:get',            (_e, locationId) => closePolicyGet(locationId));
ipcMain.handle('close:policy:save',           (_e, policy)     => closePolicySave(policy));
ipcMain.handle('close:session:get',             (_e, id)         => closeSessionGet(id));
ipcMain.handle('close:session:list',            (_e, opts)       => closeSessionList(opts || {}));
ipcMain.handle('close:session:createOrLoad',    (_e, opts)       => closeSessionCreateOrLoad(opts));
// Reopening a day takes its entry back out of the ledger in the same step
// (closeSessionTransition). When the ledger refuses, the day stays closed and
// the operator is told why, in words.
ipcMain.handle('close:session:transition', (_e, opts) => {
  const verified = withVerifiedActor(opts);
  try { return closeSessionTransition(verified); }
  catch (err) {
    const error = String(err?.message ?? err);
    if (verified?.to !== 'reopened' || !/^ERR_/.test(error)) throw err;
    notifyLedgerFailure({ ok: false, error });
    throw new Error(tm(/PERIOD_CLOSED/.test(error) ? 'ledgerClosedPeriod' : 'ledgerPostFailed'));
  }
});
ipcMain.handle('close:session:setCarryForward', (_e, opts)       => closeStoreCarryForward(opts || {}));
ipcMain.handle('close:approval:create',       (_e, opts)       => closeApprovalCreate(withVerifiedActor(opts)));
ipcMain.handle('close:approval:list',         (_e, sessionId)  => closeApprovalList(sessionId));
ipcMain.handle('close:override:record',       (_e, opts)       => closeOverrideRecord(opts || {}));
ipcMain.handle('close:variance:reveal',       (_e, closureId, actor) => closeVarianceReveal(closureId, actor));
ipcMain.handle('close:exception:list',        (_e, sessionId)  => closeExceptionList(sessionId));
ipcMain.handle('close:exception:acknowledge', (_e, id, actor, reason) => closeExceptionAcknowledge(id, actor, reason));
ipcMain.handle('close:evaluate',              (_e, opts)             => evaluateCloseAssurance(opts || {}));
ipcMain.handle('close:closure:save',          (_e, opts)             => registerClosureSave(opts || {}));
ipcMain.handle('close:denomination:save',     (_e, closureId, denoms) => denominationSave(closureId, denoms || []));
ipcMain.handle('close:safedrop:save',         (_e, opts)              => safeDropSave(opts || {}));
ipcMain.handle('close:safedrop:list',         (_e, dateKey)           => safeDropList(dateKey));
ipcMain.handle('close:safedrop:delete',       (_e, id)                => safeDropDelete(id));
ipcMain.handle('close:compliance:kpis',               (_e, opts) => complianceGetKPIs(opts || {}));
ipcMain.handle('close:compliance:lists',              (_e, opts) => complianceGetLists(opts || {}));
ipcMain.handle('close:compliance:exceptionPatterns',  (_e, opts) => closeExceptionPatterns(opts || {}));
ipcMain.handle('deposit:verify:create',       (_e, opts)              => depositVerificationCreate(opts || {}));
ipcMain.handle('deposit:verify:listPending',  (_e, beforeDate)        => depositVerificationListPending(beforeDate));
ipcMain.handle('deposit:verify:markVerified', (_e, opts)              => depositVerificationMarkVerified(opts || {}));

// ── Identity (4A) ─────────────────────────────────────────────────────────────
ipcMain.handle('identity:users:list',       ()         => localUserList());
ipcMain.handle('identity:users:create',     (_e, opts) => {
  const { name, role, pin } = opts || {};
  const { hash, salt } = hashPin(pin);
  return localUserCreate({ name, role, pin_hash: hash, pin_salt: salt });
});
ipcMain.handle('identity:users:deactivate', (_e, id)   => localUserDeactivate(id));
ipcMain.handle('identity:users:setPin',     (_e, opts) => {
  const { id, pin } = opts || {};
  const { hash, salt } = hashPin(pin);
  return localUserSetPin({ id, pin_hash: hash, pin_salt: salt });
});
// Verified-actor tokens (see identityCore.createActorRegistry): a transition or
// approval claiming a PIN or signed-in verification must carry the token that
// verification issued.
let _pinFailures = 0, _pinLockLevel = 0, _pinLockedUntil = 0;
const actorRegistry = createActorRegistry();
const withVerifiedActor = (opts) => actorRegistry.trust(opts);

ipcMain.handle('identity:verify', async (_e, opts) => {
  const { method, name, pin, requiredRole } = opts || {};
  let actor = null;
  if (method === 'typed_name') {
    if (!name?.trim()) return { ok: false, error: 'name_required' };
    actor = { name: name.trim(), role: null, identity_method: 'typed_name' };
  } else if (method === 'pin') {
    if (!/^\d{4}$/.test(String(pin ?? ''))) return { ok: false, error: 'pin_format' };
    if (Date.now() < _pinLockedUntil) return { ok: false, error: 'pin_locked', retry_after_ms: _pinLockedUntil - Date.now() };
    const users = localUserListWithHashes();
    for (const u of users) {
      if (!u.pin_hash || !u.pin_salt) continue;
      if (verifyPin(pin, u.pin_hash, u.pin_salt)) {
        actor = { name: u.name, role: u.role, identity_method: 'pin' };
        break;
      }
    }
    if (!actor) {
      // Five wrong PINs in a row lock PIN checks for a minute, doubling each time.
      if (++_pinFailures >= 5) {
        _pinLockLevel = Math.min(_pinLockLevel + 1, 6);
        _pinLockedUntil = Date.now() + 60000 * (2 ** (_pinLockLevel - 1));
        _pinFailures = 0;
      }
      return { ok: false, error: 'invalid_pin' };
    }
    _pinFailures = 0; _pinLockLevel = 0;
  } else if (method === 'cloud_user') {
    // The signed-in user is whoever Supabase says owns the session token; the
    // email and role the screen sends are not trusted.
    const base = getSupabaseUrl(), anon = getSupabaseAnonKey();
    if (!_accessToken || !base || !anon) return { ok: false, error: 'not_signed_in' };
    const res = await netRequest({ method: 'GET', url: `${base}/auth/v1/user`, headers: { apikey: anon, Authorization: `Bearer ${_accessToken}` } });
    const email = res.status === 200 && typeof res.body?.email === 'string' ? res.body.email.trim() : '';
    if (!email) return { ok: false, error: 'not_signed_in' };
    actor = { name: email, role: 'manager', identity_method: 'cloud_user' };
  } else {
    return { ok: false, error: 'unknown_method' };
  }
  if (requiredRole && !enforceRole(actor.role, requiredRole)) {
    return { ok: false, error: 'role_insufficient', actor };
  }
  return { ok: true, actor: { ...actor, actor_token: actorRegistry.issue(actor) } };
});

app.on('window-all-closed', () => {
  if (biqTray) { biqTray.destroy(); biqTray = null; }
  if (process.platform !== 'darwin') app.quit();
});
