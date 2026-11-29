// Telegram broker reports (docs/report-plan.md §4–§5, R2, R3'): what a read report is about, the movers of each KST day
// (company only — no price or change), and the one-time move of a waiting report to analysis when its company moves.
const hour = 3600_000, day = 24 * hour;
export const kstDay = ms => new Date(ms + 9 * hour).toISOString().slice(0, 10);

export function ensureReportTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mover_days(company_id TEXT NOT NULL,kst_day TEXT NOT NULL,first_at INTEGER NOT NULL,PRIMARY KEY(company_id,kst_day)) STRICT;
    CREATE TABLE IF NOT EXISTS report_docs(job_id TEXT PRIMARY KEY,company_id TEXT,report_day TEXT NOT NULL,requeued_day TEXT,
      state TEXT NOT NULL CHECK(state IN ('OK','AMBIGUOUS','UNKNOWN')),recorded_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS report_docs_company ON report_docs(company_id,report_day)`);
}

// After a Telegram report was read and saved (job in TRIAGE): record what it is about and decide its state, in one
// transaction. Analysis only when its company is a mover on the report's own KST day and that day is today.
export function gateReport(db, args) {
  ensureReportTables(db);
  db.exec('BEGIN IMMEDIATE');
  try { const state = gateReportTx(db, args); db.exec('COMMIT'); return state; }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
// The same, inside the caller's open transaction (the pipeline saves the report and gates it together).
export function gateReportTx(db, { jobId, company, reportDay, today, tooLittle, title, url, now }) {
  {
    db.prepare('INSERT OR IGNORE INTO report_docs VALUES (?,?,?,NULL,?,?)').run(jobId, company.company?.companyId ?? null, reportDay, company.state, now);
    // The report signal keeps the report's title (used to tell whether a mover is explained).
    db.prepare("UPDATE news_signals SET title=coalesce(nullif(title,''),?) WHERE url=? AND kind='REPORT'").run(String(title ?? '').slice(0, 300), url);
    let state = 'TRIAGE', reason = null;
    if (tooLittle) { state = 'HOLD_REPORT_TEXT_TOO_LITTLE'; reason = state; }
    else if (company.state === 'AMBIGUOUS') { state = 'HOLD_REPORT_COMPANY_AMBIGUOUS'; reason = state; }
    else if (company.state === 'UNKNOWN') { state = 'HOLD_REPORT_COMPANY_UNKNOWN'; reason = state; }
    else if (!(reportDay === today && db.prepare('SELECT 1 FROM mover_days WHERE company_id=? AND kst_day=?').get(company.company.companyId, reportDay))) { state = 'HOLD_REPORT_NO_MOVE'; reason = state; }
    if (state === 'TRIAGE') db.prepare('UPDATE report_docs SET requeued_day=? WHERE job_id=? AND requeued_day IS NULL').run(reportDay, jobId);
    else {
      db.prepare("UPDATE jobs SET state=?,next_at=? WHERE id=? AND state='TRIAGE'").run(state, now, jobId);
      db.prepare('INSERT INTO events(job_id,state,reason,observed_at) VALUES (?,?,?,?)').run(jobId, state, reason, now);
    }
    return state;
  }
}

// From a fresh, successful KR round (state OK, in session): its movers for today. New mover days move that company's
// waiting same-day reports to analysis — only jobs actually moved get requeued_day (one statement, one transaction).
export function recordMoverDays(db, view, now) {
  ensureReportTables(db);
  if (view?.mode !== 'KR' || view.source !== 'KIS' || !Array.isArray(view.movers)) return { movers: 0, requeued: 0 };
  const today = kstDay(view.finishedAt);
  let added = 0, requeued = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const m of view.movers) {
      if (!db.prepare('INSERT OR IGNORE INTO mover_days VALUES (?,?,?)').run(m.companyId, today, view.finishedAt).changes) continue;
      added++;
      const moved = db.prepare(`UPDATE jobs SET state='TRIAGE',next_at=? WHERE state='HOLD_REPORT_NO_MOVE' AND id IN
        (SELECT job_id FROM report_docs WHERE company_id=? AND report_day=? AND requeued_day IS NULL) RETURNING id`).all(now, m.companyId, today);
      for (const row of moved) {
        db.prepare('UPDATE report_docs SET requeued_day=? WHERE job_id=? AND requeued_day IS NULL').run(today, row.id);
        db.prepare("INSERT INTO events(job_id,state,reason,observed_at) VALUES (?,'TRIAGE','REPORT_COMPANY_MOVED',?)").run(row.id, now);
      }
      requeued += moved.length;
    }
    db.prepare('DELETE FROM mover_days WHERE first_at<=?').run(now - 7 * day);
    db.prepare('DELETE FROM report_docs WHERE job_id NOT IN (SELECT id FROM jobs)').run();
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  return { movers: added, requeued };
}
