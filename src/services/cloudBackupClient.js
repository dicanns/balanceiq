// The cloud backup, as the screen reaches it. The screen holds the BalanceIQ
// sign-in and passes it with each call; the main process does the work
// (src/backup/cloudBackup.mjs) and keeps the key that seals the backups.
// Nothing in here throws to the caller: every method answers { ok, ... }.
import { supabase } from './supabase.js';

const EVERY_MS = 30 * 60 * 1000;
const FIRST_AFTER_MS = 60 * 1000;

async function token() {
  try {
    if (!supabase) return null;
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token || null;
  } catch (_) { return null; }
}

async function invoke(name, ...args) {
  const api = typeof window !== 'undefined' ? window.api?.cloudBackup : null;
  if (!api || typeof api[name] !== 'function') return { ok: false, error: 'not_available' };
  const t = await token();
  if (!t) return { ok: false, error: 'signed_out' };
  try { return (await api[name](t, ...args)) || { ok: false, error: 'failed' }; }
  catch (_) { return { ok: false, error: 'failed' }; }
}

let timer = null;
let first = null;

// What the owner should be told about the backup, wherever they are in the app:
// null, or 'locked' | 'first' | 'failed' | 'overdue' (see runIfDue in
// src/backup/cloudBackup.mjs). A backup that stopped must never go unseen.
let attention = null;
const listeners = new Set();
function setAttention(next) {
  const value = next || null;
  if (value === attention) return;
  attention = value;
  listeners.forEach((fn) => { try { fn(value); } catch (_) { /* a listener of the screen */ } });
}

export const cloudBackupApi = {
  status: () => invoke('status'),
  proposeCode: () => invoke('proposeCode'),
  setUp: (code, opts) => invoke('setUp', code, opts || {}),
  unlock: (code) => invoke('unlock', code),
  run: (opts) => invoke('run', opts || {}),
  list: () => invoke('list'),
  testRestore: (opts) => invoke('testRestore', opts || {}),
  restore: (opts) => invoke('restore', opts || {}),
  history: () => invoke('history'),
  erase: () => invoke('erase'),

  // While the app is open: a first look a minute after it starts, then every
  // half hour. The main process decides whether a copy is due.
  watch() {
    if (timer) return;
    const tick = async () => {
      const r = await invoke('runIfDue');
      // 'busy' (a backup the owner started is running) says nothing either way.
      if (r && 'attention' in r) setAttention(r.attention);
    };
    first = setTimeout(tick, FIRST_AFTER_MS);
    timer = setInterval(tick, EVERY_MS);
  },
  stopWatch() {
    if (first) { clearTimeout(first); first = null; }
    if (timer) { clearInterval(timer); timer = null; }
    setAttention(null);
  },

  // The app is closing: one more copy if the books changed, then let it close.
  // `allowed` is false when this plan or sign-in has no cloud backup. Returns
  // the way to stop listening.
  onQuit(allowed, onStart) {
    const api = typeof window !== 'undefined' ? window.api?.cloudBackup : null;
    if (!api || typeof api.onQuitNow !== 'function' || typeof api.quitDone !== 'function') return () => {};
    return api.onQuitNow(async () => {
      try {
        if (allowed()) {
          try { onStart && onStart(); } catch (_) { /* a listener of the screen */ }
          await invoke('runAtQuit');
        }
      } finally { api.quitDone(); }
    });
  },
  closeNow() {
    try { window.api?.cloudBackup?.quitDone?.(); } catch (_) { /* closing anyway */ }
  },

  // The notice shown across the app follows what the Settings card just read.
  noteStatus(st) {
    if (!st || !st.ok) return;
    setAttention(st.state === 'locked' ? 'locked' : st.firstPending ? 'first' : (st.state === 'ready' && st.overdue && st.last) ? 'overdue' : null);
  },
  onAttention(fn) {
    listeners.add(fn);
    try { fn(attention); } catch (_) { /* a listener of the screen */ }
    return () => { listeners.delete(fn); };
  },
};
