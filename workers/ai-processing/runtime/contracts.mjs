import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { normalizeArticleUrl } from '../../../scripts/providers/policy.mjs';

export const VERSION = 'BACKLOG_DRAFT_V1';
export const day = 86_400_000;
export function canonical(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b, 'en'))) : item);
}
export const digest = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
export function urlKey(value) {
  assert(typeof value === 'string' && value.length <= 2048 && !/[\u0000-\u0020\u007f]/u.test(value), 'UNSAFE_URL');
  const normalized = normalizeArticleUrl(value), url = new URL(normalized), host = url.hostname.toLowerCase();
  assert(host.includes('.') && !isIP(host) && !host.startsWith('[') &&
    !/(?:^|\.)(?:localhost|local|internal|test|invalid|example|t\.me|telegram\.org|telegram\.me)$/.test(host), 'UNSAFE_URL');
  return normalized;
}
export function exact(raw, keys) {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_OBJECT');
  assert.deepEqual(Object.keys(raw).sort(), [...keys].sort(), 'INVALID_FIELDS');
  return raw;
}
export function text(value, max = 4000, blank = false) {
  assert(typeof value === 'string' && value.length <= max && (blank || value.trim()), 'INVALID_TEXT');
  return value;
}
export function list(value, max = 100) { assert(Array.isArray(value) && value.length <= max, 'INVALID_LIST'); return value; }
export const numericTokens = value => [...new Set(value.match(/[+-]?\d+(?:[,.]\d+)*(?:%p|%|조원|억원|달러|원)?/gi) ?? [])];
// A host the configuration excludes (excludedDomains) has no grant and is never requested, scanner APIs included.
export const hostExcluded = (config, host) => (config.excludedDomains ?? []).some(h => host === h || host.endsWith('.' + h));
export function sourceGrant(config, rawUrl, now) {
  const url = new URL(urlKey(rawUrl));
  if (config.excludedDomains.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return null;
  if (config.excludedUrls.includes(url.href)) return null;
  const grant = config.sources.find(item => item.host === url.hostname);
  if (!grant || grant.status !== 'ENABLED' || grant.revokedAt ||
      grant.expiresAt !== null && Date.parse(grant.expiresAt) <= now) return null;
  return Array.isArray(grant.secFilers) ? secGrant(grant, url) : grant.federalRegister === true ? frGrant(grant, url) : grant;
}
// The grant for a network request (docs/news-facts-plan.md §2): a NEWS grant marked apiTextOnly authorizes the stored API
// title and summary only, never a page request (original reader, feed loops), on top of decision B.
export function fetchGrant(config, rawUrl, now) {
  const grant = sourceGrant(config, rawUrl, now);
  return grant && grant.apiTextOnly === true ? null : grant;
}
// Federal Register (docs/federal-register-plan.md §2): only the full-text HTML of a document is granted
// (/documents/full_text/html/YYYY/MM/DD/<document number>.html, no query); the issuer is the Federal Register.
export const FR_HOST = 'www.federalregister.gov', FR_ISSUER = 'us-gov-federal-register';
export const FR_PATH = /^\/documents\/full_text\/html\/(\d{4})\/(\d{2})\/(\d{2})\/((?:[A-Z]\d-)?\d{4}-\d{4,6})\.html$/;
function frGrant(grant, url) {
  if (!FR_PATH.test(url.pathname) || url.search) return null;
  const { federalRegister, ...rest } = grant;
  return { ...rest, fr: true, issuerId: FR_ISSUER, country: 'US' };
}
// SEC EDGAR (docs/sec-edgar-plan.md §2): one host for many companies. Only a filing document of a listed filer is granted
// (/Archives/edgar/data/<cik>/<18-digit accession>/<file>), and the grant names that filer as the issuer; any other path
// of www.sec.gov has no grant.
export const SEC_HOST = 'www.sec.gov';
export const SEC_PATH = /^\/Archives\/edgar\/data\/([1-9]\d{0,9})\/(\d{18})\/([A-Za-z0-9][A-Za-z0-9._-]{0,120})$/;
const secIndex = new WeakMap();
function secGrant(grant, url) {
  const m = SEC_PATH.exec(url.pathname);
  if (!m || url.search) return null;
  let index = secIndex.get(grant);
  if (!index) { index = new Map(grant.secFilers.map(f => [f.cik.replace(/^0+/, ''), f])); secIndex.set(grant, index); }
  const filer = index.get(m[1]);
  if (!filer) return null;
  const { secFilers, ...rest } = grant;
  return { ...rest, sec: true, issuerId: filer.issuerId, country: 'US', tickers: filer.tickers, issuerName: filer.name };
}
// Overseas feed paths (docs/overseas-company-plan.md §3): never the site root, a sitemap or a compressed file — checked on
// the fully percent-decoded path with repeated slashes collapsed; anything that cannot be decoded is refused (fail closed).
export function forbiddenPath(pathname) {
  let path = String(pathname);
  for (let i = 0; i < 4; i++) { let next; try { next = decodeURIComponent(path); } catch { return true; } if (next === path) break; path = next; if (i === 3) return true; }
  // Printable ASCII only (no controls, DEL, C1 or other non-ASCII), no backslash, no dot segments.
  if (!/^[\x21-\x7e]*$/.test(path) || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..')) return true;
  path = path.replace(/\/{2,}/g, '/');
  return path === '/' || path === '' || /sitemap/i.test(path) || /\.gz$/i.test(path);
}
export function feedPathOk(path) {
  if (typeof path !== 'string' || !/^\/(?!\/)[\x21-\x7e]{0,300}$/.test(path) || path.includes('\\') || path.includes('#')) return false;
  // The raw path is checked before URL normalization (which would remove dot segments), then the normalized one.
  if (forbiddenPath(path.split('?')[0])) return false;
  try { return !forbiddenPath(new URL(path, 'https://h.invalid').pathname); } catch { return false; }
}
export function validateConfig(raw) {
  const value = JSON.parse(JSON.stringify(raw));
  assert(value.version === VERSION && value.mode === 'BACKLOG_ONLY', 'INVALID_RUNTIME_MODE');
  assert(typeof value.readOriginals === 'boolean' && typeof value.callModels === 'boolean', 'INVALID_SWITCH');
  // Decision B: news hosts are signals only (never read). Absent means the earlier behaviour (news read with a grant).
  assert(value.newsAsSignalOnly === undefined || typeof value.newsAsSignalOnly === 'boolean', 'INVALID_SWITCH');
  assert(Number.isSafeInteger(value.maxDailyCalls) && value.maxDailyCalls >= 0 && value.maxDailyCalls <= 10000, 'INVALID_BUDGET');
  list(value.excludedDomains).forEach(host => assert(/^[a-z0-9.-]+$/.test(host) && !host.startsWith('.')));
  list(value.excludedUrls).forEach(urlKey);
  assert(value.catalog && typeof value.catalog.version === 'string', 'CATALOG_REQUIRED');
  const sectors = list(value.catalog.sectors, 200), entities = list(value.catalog.entities, 2000);
  for (const group of [sectors, entities]) {
    assert(new Set(group.map(item => item.id)).size === group.length, 'DUPLICATE_CATALOG_ID');
    group.forEach(item => { text(item.id, 100); text(item.name, 200); });
  }
  assert(value.models && ['triage', 'draft', 'verify'].every(stage => typeof value.models[stage] === 'string'), 'MODEL_CONFIG_REQUIRED');
  if (value.callModels) assert(value.models.draft && value.models.verify && value.models.draft !== value.models.verify, 'SEPARATE_VERIFIER_REQUIRED');
  // Up to 1,500 sources (overseas company feeds, docs/overseas-company-plan.md §3).
  const sources = list(value.sources, 1500);
  value.documentOrigins ??= [];
  for (const origin of list(value.documentOrigins, 20000)) {
    urlKey(origin.url); assert(/^[a-f0-9]{64}$/.test(origin.bodyHash), 'INVALID_ORIGIN_HASH');
    text(origin.originGroupId, 100); text(origin.quote, 500);
    assert(origin.verified === true, 'ORIGIN_ATTESTATION_REQUIRED');
  }
  assert(new Set(sources.map(item => item.host)).size === sources.length, 'DUPLICATE_SOURCE_HOST');
  for (const grant of sources) {
    assert(new URL('https://' + grant.host).host === grant.host && !grant.host.includes('/'), 'INVALID_HOST');
    assert(['ENABLED', 'DISABLED'].includes(grant.status) && ['NEWS', 'OFFICIAL', 'REPORT'].includes(grant.kind), 'INVALID_SOURCE');
    text(grant.id, 100); text(grant.version, 100);
    assert(grant.basis === 'EXPLICIT_INTERNAL_REVIEW' && grant.publicationAuthorized === false, 'SOURCE_BASIS_REQUIRED');
    assert(list(grant.evidence, 10).length > 0 && grant.evidence.every(item => typeof item === 'string' && item.trim()), 'ACCESS_EVIDENCE_REQUIRED');
    assert(Number.isInteger(grant.retentionDays) && grant.retentionDays >= 1 && grant.retentionDays <= 7, 'INVALID_RETENTION');
    assert(grant.expiresAt === null || Number.isFinite(Date.parse(grant.expiresAt)), 'INVALID_EXPIRY');
    assert(grant.revokedAt === null || Number.isFinite(Date.parse(grant.revokedAt)), 'INVALID_REVOCATION');
    assert(typeof grant.provenanceVerified === 'boolean', 'INVALID_PROVENANCE');
    for (const id of ['originGroupId', 'newsroomId', 'ownerGroupId']) assert(grant[id] === null || typeof grant[id] === 'string' && grant[id].trim(), 'INVALID_PROVENANCE');
    // Overseas company feeds: 1-3 same-host paths, the issuer and its country (OFFICIAL sources only).
    if (grant.feeds !== undefined || grant.issuerId !== undefined || grant.country !== undefined || grant.tickers !== undefined) {
      assert(grant.kind === 'OFFICIAL', 'INVALID_OVERSEAS_SOURCE');
      assert(Array.isArray(grant.feeds) && grant.feeds.length >= 1 && grant.feeds.length <= 3 && grant.feeds.every(feedPathOk), 'INVALID_FEEDS');
      assert(typeof grant.issuerId === 'string' && /^[a-z]{2}-[a-z0-9-]{1,80}$/.test(grant.issuerId), 'INVALID_ISSUER');
      assert(['US', 'JP', 'TW', 'CN', 'HK', 'EU', 'OTHER'].includes(grant.country), 'INVALID_COUNTRY');
      assert(grant.tickers === undefined || Array.isArray(grant.tickers) && grant.tickers.length <= 5 && grant.tickers.every(t => typeof t === 'string' && /^[A-Z][A-Z0-9.]{0,6}$/.test(t)), 'INVALID_TICKERS');
    }
    // SEC EDGAR filers (docs/sec-edgar-plan.md §2): www.sec.gov only, never together with feeds.
    if (grant.secFilers !== undefined || grant.host === SEC_HOST) {
      assert(grant.host === SEC_HOST && grant.kind === 'OFFICIAL' && grant.feeds === undefined && grant.issuerId === undefined && grant.country === undefined, 'INVALID_SEC_SOURCE');
      assert(Array.isArray(grant.secFilers) && grant.secFilers.length >= 1 && grant.secFilers.length <= 1000, 'INVALID_SEC_FILERS');
      for (const f of grant.secFilers) {
        assert(f && /^\d{10}$/.test(f.cik) && /^0*[1-9]\d*$/.test(f.cik) && typeof f.issuerId === 'string' && /^[a-z]{2}-[a-z0-9-]{1,80}$/.test(f.issuerId), 'INVALID_SEC_FILER');
        text(f.name, 200);
        assert(Array.isArray(f.tickers) && f.tickers.length <= 5 && f.tickers.every(t => typeof t === 'string' && /^[A-Z][A-Z0-9.]{0,6}$/.test(t)), 'INVALID_SEC_FILER');
      }
      assert(new Set(grant.secFilers.map(f => f.cik)).size === grant.secFilers.length && new Set(grant.secFilers.map(f => f.issuerId)).size === grant.secFilers.length, 'DUPLICATE_SEC_FILER');
    }
    // apiTextOnly (docs/news-facts-plan.md §2): a NEWS grant only.
    assert(grant.apiTextOnly === undefined || grant.apiTextOnly === true && grant.kind === 'NEWS' && grant.feeds === undefined, 'INVALID_API_TEXT_SOURCE');
    // Federal Register documents (docs/federal-register-plan.md §2): www.federalregister.gov only, never with feeds.
    if (grant.federalRegister !== undefined || grant.host === FR_HOST) {
      assert(grant.host === FR_HOST && grant.federalRegister === true && grant.kind === 'OFFICIAL' && grant.feeds === undefined && grant.issuerId === undefined
        && grant.country === undefined && grant.secFilers === undefined, 'INVALID_FR_SOURCE');
    }
  }
  return value;
}
