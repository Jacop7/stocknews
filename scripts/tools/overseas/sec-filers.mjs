// SEC EDGAR filers (docs/sec-edgar-plan.md §1): every US ticker of the planning sheet (data/us-sector-members.json)
// mapped to its SEC CIK through the SEC's own ticker file (https://www.sec.gov/files/company_tickers.json). An issuer of
// data/overseas-issuers.json keeps its issuerId; other companies get us-<slug of the SEC name>. Writes data/sec-filers.json.
// The request carries the SEC contact User-Agent (owner decision 2026-11-30), read from the file given by --contact-file.
// Usage: node scripts/tools/overseas/sec-filers.mjs --contact-file .local-data/sec/sec-contact.key
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../../../', import.meta.url);
const read = p => JSON.parse(readFileSync(new URL(p, root), 'utf8'));
const arg = process.argv.indexOf('--contact-file');
const contact = arg > 0 ? readFileSync(process.argv[arg + 1], 'utf8').trim() : '';
if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(contact)) throw new Error('--contact-file with an email address required');
const res = await fetch('https://www.sec.gov/files/company_tickers.json', { headers: { 'User-Agent': `JudojuNews/1.0 ${contact}` }, redirect: 'error' });
if (res.status !== 200) throw new Error('SEC ticker file HTTP ' + res.status);
const secByTicker = new Map(Object.values(await res.json()).map(r => [String(r.ticker).toUpperCase(), r]));
const members = read('data/us-sector-members.json'), issuers = read('data/overseas-issuers.json').issuers;
const known = new Map(issuers.flatMap(i => i.tickers.map(t => [t, i])));
const slug = name => 'us-' + String(name).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').replace(/-(inc|corp|corporation|co|ltd|plc|n-v|nv|sa|ag|holdings?|group|company)$/g, '').slice(0, 60).replace(/-$/, '');
const byCik = new Map(), missing = [];
for (const ticker of [...new Set(members.sectors.flatMap(s => s.tickers))].sort()) {
  const sec = secByTicker.get(ticker.replace('.', '-')) ?? secByTicker.get(ticker);
  if (!sec) { missing.push(ticker); continue; }
  const cik = String(sec.cik_str).padStart(10, '0');
  const entry = byCik.get(cik) ?? { cik, issuerId: known.get(ticker)?.issuerId ?? slug(sec.title), name: known.get(ticker)?.name ?? sec.title, tickers: [] };
  if (!entry.tickers.includes(ticker)) entry.tickers.push(ticker);
  if (known.get(ticker)) { entry.issuerId = known.get(ticker).issuerId; entry.name = known.get(ticker).name; }
  byCik.set(cik, entry);
}
// Foreign private issuers (6-K) from the reviewed table data/sec-foreign-filers.json (docs/sec-edgar-plan.md rev 2 §1).
for (const f of read('data/sec-foreign-filers.json').filers) {
  const sec = secByTicker.get(f.ticker);
  if (!sec) { missing.push(f.ticker); continue; }
  const cik = String(sec.cik_str).padStart(10, '0');
  if (byCik.has(cik)) throw new Error('foreign filer already in the sheet: ' + f.ticker);
  byCik.set(cik, { cik, issuerId: f.issuerId, name: f.name, tickers: [f.ticker], foreign: true });
}
const filers = [...byCik.values()].sort((a, b) => a.issuerId.localeCompare(b.issuerId));
const ids = new Set();
for (const f of filers) { if (ids.has(f.issuerId)) f.issuerId = (f.issuerId + '-' + f.cik.replace(/^0+/, '')).slice(0, 80); ids.add(f.issuerId); f.tickers = f.tickers.slice(0, 5); }
const out = { format: 'sec-filers-v1', plan: 'docs/sec-edgar-plan.md', source: 'https://www.sec.gov/files/company_tickers.json', builtAt: new Date().toISOString().slice(0, 10),
  forms: ['8-K', '6-K'], items: ['1.01', '2.01', '2.02', '7.01', '8.01'], filers, notListed: missing };
writeFileSync(new URL('data/sec-filers.json', root), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify({ filers: filers.length, notListed: missing.length, missing }));
