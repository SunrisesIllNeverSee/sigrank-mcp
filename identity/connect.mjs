// connect.mjs — pure predicates for the TUI consolidation (the TUI is the whole app).
// No fs, no I/O, no side effects — unit-testable in isolation. Used by tui.mjs to
// decide sign-in state and to classify keystrokes while the Connect code field is focused.

/** True iff this device identity is signed in (bound to an operator). */
export function isSignedIn(id) {
  return !!(id && id.codename && id.operator_id);
}

/** True iff `s` is a single character a connect code can contain ([A-Za-z0-9-]). */
export function isCodeChar(s) {
  return typeof s === "string" && /^[A-Za-z0-9-]$/.test(s);
}

/**
 * True iff `raw` is a connect code the server can accept: SIGR- and three groups of five
 * Crockford base32 characters. Folds what the server's normalizeConnectCode folds (case,
 * whitespace, and I/L→1, O→0 after the prefix), so nothing it accepts today is refused.
 */
export function isConnectCode(raw) {
  const up = String(raw).trim().toUpperCase().replace(/\s+/g, "");
  if (!up.startsWith("SIGR-")) return false;
  const body = up.slice(5).replace(/[ILO]/g, (c) => (c === "O" ? "0" : "1"));
  return /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/.test(body);
}
