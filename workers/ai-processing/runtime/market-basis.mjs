// Selection market basis of a draft (docs/overseas-company-plan.md §5; 홈순위-운영개정안 v1.0 §2): decided by time and the
// Korean trading calendar, never by where the sources come from. KR (stored for KR_COMBINED) when 08:10 ≤ KST < 20:00 on a
// day the KIS holiday API reported open; FOREIGN_US outside that window or on a day it reported closed. A day the calendar
// has not been checked for keeps the earlier default (KR inside the window) — holidays are not guessed from weekday names.
import { inSession, kstDay } from './kis.mjs';

export function ensureOpenDays(db) {
  db.exec('CREATE TABLE IF NOT EXISTS kr_open_days(day TEXT PRIMARY KEY,open INTEGER NOT NULL CHECK(open IN (0,1)),checked_at INTEGER NOT NULL) STRICT');
}
// Called by the KIS client after each holiday lookup (day as YYYYMMDD).
export function recordOpenDay(db, day, open, at) {
  ensureOpenDays(db);
  if (!/^\d{8}$/.test(day) || typeof open !== 'boolean') return;
  db.prepare('INSERT INTO kr_open_days VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET open=excluded.open,checked_at=excluded.checked_at').run(day, open ? 1 : 0, at);
  db.prepare('DELETE FROM kr_open_days WHERE checked_at<?').run(at - 400 * 86400000);
}
export function marketBasisAt(db, at) {
  if (!inSession(at)) return 'FOREIGN_US';
  ensureOpenDays(db);
  const row = db.prepare('SELECT open FROM kr_open_days WHERE day=?').get(kstDay(at));
  return row && row.open === 0 ? 'FOREIGN_US' : 'KR';
}
