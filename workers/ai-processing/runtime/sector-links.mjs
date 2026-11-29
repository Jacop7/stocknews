// Catalog links between Korean sectors and overseas issuers (docs/overseas-company-plan.md rev 5 §4, owner decision
// 2026-11-29 "규칙 수정해줘 새로직짜서"): the planning sheet lists, for each Korean sector, its related US companies
// (data/us-sector-members.json, hash pinned). An overseas issuer's own announcement is a Korea path to the sectors the
// sheet links it to. The file is used only when its bytes match the pinned hash; otherwise there are no links (fail closed).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { US_SECTOR_MEMBERS_SHA256 } from './kis.mjs';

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
    const sectors = new Set((issuer.tickers ?? []).flatMap(t => [...(bySymbol.get(t) ?? [])]));
    if (sectors.size) out.set(issuer.issuerId, sectors);
  }
  return out;
}
export function issuerSectors() {
  if (cached) return cached;
  try {
    const members = readFileSync(new URL('../../../data/us-sector-members.json', import.meta.url), 'utf8');
    const issuers = JSON.parse(readFileSync(new URL('../../../data/overseas-issuers.json', import.meta.url), 'utf8')).issuers;
    cached = buildIssuerSectors(members, issuers);
  } catch { cached = new Map(); }
  return cached;
}
export const sectorLinked = (issuerId, sectorId, links = issuerSectors()) => Boolean(issuerId && sectorId && links.get(issuerId)?.has(sectorId));
