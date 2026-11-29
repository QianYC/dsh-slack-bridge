// Helpers shared by app.js, router.js and dsh-web.js.

import fs from 'node:fs';

/** Read a JSON file; any read or parse failure yields `fallback`. */
export function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write a JSON file atomically (temp file + rename), so a crash never leaves it half written. */
export function saveJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

/** The message of a thrown value. */
export const errText = (e) => String(e?.message ?? e);

/** Collapse whitespace and cut to `n` characters, marking the cut with "…". */
export function clip(text, n) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
