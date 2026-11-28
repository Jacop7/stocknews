// US sector members (owner 2026-11-28: US prices for the 20:00–08:10 window): each of the 56 catalog sectors → the
// tickers of the sheet's related US companies ("Name [TICKER] — note"), unique and sorted. These are discovery terms the
// sheet marks UNVERIFIED_SOURCE: they only order the English GNews sector searches and never become facts or links.
// Deterministic (no generation time); the AI processor compares the file's sha256 with a pinned constant.
// Usage: node scripts/tools/us-sector-members.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseCatalog, cellHash } from '../catalog/parse-catalog.mjs';

const root = new URL('../../', import.meta.url);
const read = p => readFileSync(new URL(p, root), 'utf8');
const sha = text => createHash('sha256').update(text).digest('hex');
export const TICKER = /\[([A-Z][A-Z0-9]{0,5}(?:\.[A-Z])?)\]/;

export function buildUsMembers(parsed) {
  return [...parsed.categories].sort((a, b) => (a.id < b.id ? -1 : 1)).map(c => ({ sectorId: c.id, name: c.name,
    tickers: [...new Set((c.foreignCompanies?.US?.entries ?? []).map(e => String(e.text ?? e.value ?? '').match(TICKER)?.[1]).filter(Boolean))].sort() }));
}

export function generate() {
  const sourceText = read('tests/fixtures/catalog/source-20261114.json'), registryText = read('tests/fixtures/catalog/registry-v1.json');
  const parsed = parseCatalog(JSON.parse(sourceText), JSON.parse(registryText), { sourceSha256: cellHash(sourceText) });
  const body = { format: 'US_SECTOR_MEMBERS_V1', sourceSha256: sha(sourceText), registrySha256: sha(registryText), sectors: buildUsMembers(parsed) };
  return JSON.stringify(body, null, 1) + '\n';
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('scripts/tools/us-sector-members.mjs')) {
  const text = generate();
  if (process.argv.includes('--check')) {
    if (read('data/us-sector-members.json') !== text) { console.error('US_SECTOR_MEMBERS_OUT_OF_DATE'); process.exitCode = 1; }
    else console.log(JSON.stringify({ ok: true, sha256: sha(text) }));
  } else {
    writeFileSync(new URL('data/us-sector-members.json', root), text);
    const s = JSON.parse(text).sectors;
    console.log(JSON.stringify({ sectors: s.length, withTickers: s.filter(x => x.tickers.length).length, tickers: new Set(s.flatMap(x => x.tickers)).size, sha256: sha(text) }));
  }
}
