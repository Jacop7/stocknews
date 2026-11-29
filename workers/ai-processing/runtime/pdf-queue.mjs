// The AI processor's side of the PDF queue (docs/report-plan.md R1'): hand a PDF to the separate extractor container and
// wait at most 30 s for its text. A missing answer (the extractor was killed by its memory limit, timed out or is not
// running) is PDF_EXTRACT_LIMIT, and the input is removed so nothing is left behind.
import { writeFileSync, renameSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const WAIT_MS = 30_000;
export function createPdfQueue({ dir, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now, waitMs = WAIT_MS, poll = 250 }) {
  const inbox = join(dir, 'in'), outbox = join(dir, 'out');
  try { mkdirSync(inbox, { recursive: true }); mkdirSync(outbox, { recursive: true }); } catch {}
  return async function extractPdf(body) {
    const id = randomBytes(16).toString('hex'), input = join(inbox, id + '.pdf'), output = join(outbox, id + '.json');
    writeFileSync(input + '.tmp', body, { mode: 0o600 }); renameSync(input + '.tmp', input);
    const until = now() + waitMs;
    try {
      while (now() < until) {
        if (existsSync(output)) {
          let result = null; try { result = JSON.parse(readFileSync(output, 'utf8')); } catch { result = null; }
          rmSync(output, { force: true });
          if (!result?.ok) return { error: /^PDF_[A-Z_]+$/.test(result?.reason ?? '') ? result.reason : 'PDF_UNREADABLE' };
          return { text: String(result.text ?? ''), title: String(result.title ?? ''), creationDate: String(result.creationDate ?? ''), pages: Number(result.pages) || 0 };
        }
        await sleep(poll);
      }
      return { error: 'PDF_EXTRACT_LIMIT' };
    } finally { rmSync(input, { force: true }); }
  };
}
