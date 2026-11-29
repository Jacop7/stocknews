// Catalog links between Korean sectors and overseas issuers (docs/overseas-company-plan.md rev 5 §4, owner decision
// 2026-11-29 "규칙 수정해줘 새로직짜서"): the planning sheet lists, for each Korean sector, its related US companies
// (data/us-sector-members.json, hash pinned). An overseas issuer's own announcement is a Korea path to the sectors the
// sheet links it to. The file is used only when its bytes match the pinned hash; otherwise there are no links (fail closed).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { US_SECTOR_MEMBERS_SHA256 } from './kis.mjs';
import { FR_ISSUER } from './contracts.mjs';

let cached = null;
export function buildIssuerSectors(membersText, issuers) {
  if (typeof membersText !== 'string' || createHash('sha256').update(membersText).digest('hex') !== US_SECTOR_MEMBERS_SHA256) return new Map();
  const bySymbol = new Map();
  for (const sector of JSON.parse(membersText).sectors ?? []) for (const ticker of sector.tickers ?? []) {
    if (!bySymbol.has(ticker)) bySymbol.set(ticker, new Set());
    bySymbol.get(ticker).add(sector.sectorId);
  }
  const out = new Map();
  for (const issuer of issuers ?? []) {
    if (issuer.country !== 'US') continue;
    const sectors = new Set([...(out.get(issuer.issuerId) ?? []), ...(issuer.tickers ?? []).flatMap(t => [...(bySymbol.get(t) ?? [])])]);
    if (sectors.size) out.set(issuer.issuerId, sectors);
  }
  return out;
}
// The 6-K filer table (data/sec-foreign-filers.json), used only when its bytes match the pinned hash and every sector name
// resolves in the hash-pinned sheet; otherwise no links (fail closed).
export const FOREIGN_FILERS_SHA256 = 'abe463bf5fb09e518b898b7f6bb7f9359cf4f172c0f61fe8f8178a89310ce9df';
export function buildForeignFilerSectors(foreignText, membersText) {
  if (typeof foreignText !== 'string' || createHash('sha256').update(foreignText).digest('hex') !== FOREIGN_FILERS_SHA256) return new Map();
  if (typeof membersText !== 'string' || createHash('sha256').update(membersText).digest('hex') !== US_SECTOR_MEMBERS_SHA256) return new Map();
  const ids = new Map((JSON.parse(membersText).sectors ?? []).map(s => [s.name, s.sectorId]));
  const out = new Map();
  for (const f of JSON.parse(foreignText).filers ?? []) {
    const sectors = (f.sectors ?? []).map(name => ids.get(name));
    if (!sectors.length || sectors.some(id => !id)) return new Map();
    out.set(f.issuerId, new Set(sectors));
  }
  return out;
}
export function issuerSectors() {
  if (cached) return cached;
  try {
    const members = readFileSync(new URL('../../../data/us-sector-members.json', import.meta.url), 'utf8');
    const issuers = JSON.parse(readFileSync(new URL('../../../data/overseas-issuers.json', import.meta.url), 'utf8')).issuers;
    // SEC EDGAR filers (docs/sec-edgar-plan.md §4): the same sheet links, by the filer's tickers.
    const filers = JSON.parse(readFileSync(new URL('../../../data/sec-filers.json', import.meta.url), 'utf8')).filers.map(f => ({ issuerId: f.issuerId, country: 'US', tickers: f.tickers }));
    cached = buildIssuerSectors(members, [...issuers, ...filers]);
    // Foreign private issuers (6-K; docs/sec-edgar-plan.md rev 2 §1): the reviewed table names their Korean sectors.
    for (const [id, sectors] of buildForeignFilerSectors(readFileSync(new URL('../../../data/sec-foreign-filers.json', import.meta.url), 'utf8'), members))
      cached.set(id, new Set([...(cached.get(id) ?? []), ...sectors]));
  } catch { cached = new Map(); }
  return cached;
}
export const sectorLinked = (issuerId, sectorId, links = issuerSectors()) => Boolean(issuerId && sectorId && links.get(issuerId)?.has(sectorId));

// US government sources (docs/us-government-sources-plan.md §4, owner 2026-11-29): a government announcement is a Korea
// path to a sector when the fact's statement names a policy of the reviewed table (data/policy-sectors.json, hash pinned)
// whose sectors include that sector. A term with Hangul is matched inside the statement with spaces removed; a Latin term
// only as whole words (case folded, spaces or hyphens between its words, optional plural s), so NASDAQ is not NASA and
// "airport fee" is not "port fee".
export const POLICY_SECTORS_SHA256 = 'd3cb92ddbd50c4b1460b73cdd02772e0423a463427a5975ae1fa370441c022cb';
const squash = value => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const HANGUL = /[가-힣]/;
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function matcher(term) {
  const raw = String(term).normalize('NFKC').trim().toLowerCase();
  if (HANGUL.test(raw)) { const t = squash(raw); return t.length >= 2 ? text => squash(text).includes(t) : null; }
  const words = raw.split(/[\s-]+/).filter(Boolean);
  if (!words.length || words.join('').length < 3) return null;
  const re = new RegExp('(?<![a-z0-9])' + words.map(escape).join('[\\s-]+') + 's?(?![a-z0-9])');
  return text => re.test(String(text ?? '').normalize('NFKC').toLowerCase());
}
export function buildPolicyLinks(policyText, membersText, govText) {
  const empty = { govIssuers: new Set(), policies: [] };
  if (typeof policyText !== 'string' || createHash('sha256').update(policyText).digest('hex') !== POLICY_SECTORS_SHA256) return empty;
  if (typeof membersText !== 'string' || createHash('sha256').update(membersText).digest('hex') !== US_SECTOR_MEMBERS_SHA256) return empty;
  const ids = new Map((JSON.parse(membersText).sectors ?? []).map(s => [s.name, s.sectorId]));
  const policies = (JSON.parse(policyText).policies ?? []).map(p => ({ id: p.id, terms: (p.terms ?? []).map(matcher).filter(Boolean),
    sectors: new Set((p.sectors ?? []).map(name => ids.get(name)).filter(Boolean)) }));
  const govIssuers = new Set((JSON.parse(govText ?? '{}').issuers ?? []).filter(i => i.kind === 'GOVERNMENT').map(i => i.issuerId));
  return { govIssuers, policies };
}
let policyCache = null;
export function policyLinks() {
  if (policyCache) return policyCache;
  try {
    const read = p => readFileSync(new URL('../../../data/' + p, import.meta.url), 'utf8');
    policyCache = buildPolicyLinks(read('policy-sectors.json'), read('us-sector-members.json'), read('us-gov-sources.json'));
    // The Federal Register (docs/federal-register-plan.md §4) is a government issuer under the same policy table.
    if (policyCache.policies.length && JSON.parse(read('federal-register.json')).issuerId === FR_ISSUER) policyCache.govIssuers.add(FR_ISSUER);
  } catch { policyCache = { govIssuers: new Set(), policies: [] }; }
  return policyCache;
}
export function policyLinked(issuerId, statement, sectorId, links = policyLinks()) {
  if (!issuerId || !sectorId || !links.govIssuers.has(issuerId)) return false;
  return links.policies.some(p => p.sectors.has(sectorId) && p.terms.some(matches => matches(statement)));
}
