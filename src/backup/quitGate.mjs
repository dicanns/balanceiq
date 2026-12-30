// A last cloud backup when the app closes.
//
// The backup runs while the app is open, every few hours, so the work of the
// last hours could be missing from the newest copy. When the owner quits, the
// main process holds the quit for a moment and asks the screen (which holds the
// BalanceIQ sign-in) to send one more copy if the books changed. The gate below
// is the whole rule of that hold:
//   - nothing is held unless the backup is switched on and this computer holds
//     a key it already backs up with;
//   - the quit is held once, never twice, and never longer than `waitMs`;
//   - whatever happens on the screen side, the app closes.
export const QUIT_BACKUP_WAIT_MS = 30000;

export function createQuitGate({
  live, hasKey, ask, waitMs = QUIT_BACKUP_WAIT_MS,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  let state = 'idle';       // 'idle' | 'holding' | 'done'
  let timer = null;
  let proceed = null;

  function release() {
    if (state !== 'holding') return;
    state = 'done';
    if (timer != null) { try { clearTimer(timer); } catch (_) {} timer = null; }
    const go = proceed;
    proceed = null;
    try { if (go) go(); } catch (_) { /* the app is closing */ }
  }

  return {
    // Called when the app is about to close. True means: stop this close, `go`
    // will be called to close for good. False means: let it close now.
    hold(go) {
      if (state === 'holding') return true;
      if (state === 'done') return false;
      let wanted = false;
      try { wanted = !!live && !!hasKey(); } catch (_) { wanted = false; }
      if (!wanted) return false;
      state = 'holding';
      proceed = go;
      timer = setTimer(release, waitMs);
      try { ask(); } catch (_) {
        // No screen to ask: nothing to wait for.
        if (timer != null) { try { clearTimer(timer); } catch (_e) {} timer = null; }
        proceed = null;
        state = 'done';
        return false;
      }
      return true;
    },
    // The screen answered (sent, nothing to send, failed, or "close now").
    done: release,
    get state() { return state; },
  };
}
