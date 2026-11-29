// PDF text extractor (docs/report-plan.md R1'): runs alone in the `pdf-extractor` container (no network, read-only, its
// own memory limit), so a hostile or broken PDF can only take down this container — Docker restarts it and the AI
// processor keeps running. It reads one file at a time from the shared queue: in/<id>.pdf → out/<id>.json.
// pdf.js runs with no eval, no font faces, no network fetches and the packaged CMaps (Korean included).
import { readdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_PDF_BYTES = 8 * 1024 * 1024, MAX_PAGES = 12, MAX_ITEMS = 200_000, MAX_CHARS = 40_000, FILE_SECONDS = 20;
const asset = rel => fileURLToPath(new URL('../node_modules/pdfjs-dist/' + rel, import.meta.url));

// Text of the first pages as lines (pdf.js marks line ends with hasEOL), plus the document's own title and date.
export async function extractPdfText(bytes, pdfjs) {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_PDF_BYTES) throw new Error('PDF_TOO_LARGE');
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false, disableFontFace: true, useWorkerFetch: false, useSystemFonts: false,
    cMapUrl: asset('cmaps/'), cMapPacked: true, standardFontDataUrl: asset('standard_fonts/'), stopAtErrors: false }).promise;
  try {
    const meta = await doc.getMetadata().catch(() => null);
    let text = '', items = 0;
    for (let p = 1; p <= Math.min(doc.numPages, MAX_PAGES) && text.length < MAX_CHARS; p++) {
      const content = await (await doc.getPage(p)).getTextContent();
      for (const item of content.items) {
        if (++items > MAX_ITEMS) throw new Error('PDF_TOO_MANY_ITEMS');
        text += (item.str ?? '') + (item.hasEOL ? '\n' : '');
      }
      text += '\n\f\n'; // page break marker
    }
    return { text: text.slice(0, MAX_CHARS), pages: doc.numPages, title: String(meta?.info?.Title ?? '').slice(0, 300), creationDate: String(meta?.info?.CreationDate ?? '').slice(0, 40) };
  } finally { await doc.destroy().catch(() => {}); }
}

async function main(queue) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const inbox = join(queue, 'in'), outbox = join(queue, 'out');
  for (;;) {
    let next = null;
    try { next = readdirSync(inbox).filter(f => /^[a-f0-9]{32}\.pdf$/.test(f)).map(f => ({ f, at: statSync(join(inbox, f)).mtimeMs })).sort((a, b) => a.at - b.at)[0]?.f ?? null; } catch { next = null; }
    if (!next) { await new Promise(r => setTimeout(r, 500)); continue; }
    const id = next.slice(0, 32), file = join(inbox, next);
    // One file at a time; a file that takes longer than 20 s ends this process (Docker restarts the container).
    const guard = setTimeout(() => { try { rmSync(file, { force: true }); } catch {} process.exit(3); }, FILE_SECONDS * 1000);
    let result;
    try { result = { ok: true, ...await extractPdfText(new Uint8Array(readFileSync(file)), pdfjs) }; }
    catch (error) { result = { ok: false, reason: /^PDF_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'PDF_UNREADABLE' }; }
    clearTimeout(guard);
    const temp = join(outbox, id + '.json.tmp');
    writeFileSync(temp, JSON.stringify(result), { mode: 0o600 }); renameSync(temp, join(outbox, id + '.json'));
    rmSync(file, { force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.env.JUDOJU_PDF_QUEUE ?? '/pdfq').catch(() => process.exit(1));
