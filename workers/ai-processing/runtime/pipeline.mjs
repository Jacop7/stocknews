import assert from 'node:assert/strict';
import { canonical, digest, validateConfig, sourceGrant, day } from './contracts.mjs';
import { validateTriage, mergeFacts, evidenceSufficient, validateDraft, validateVerification } from './editorial.mjs';
import { writingBrief } from './writer.mjs';
import { DRAFT_DAYS } from './store.mjs';
import { routeLink, isReportHost, isBrokerHost } from './routing.mjs';
import { prose, reportTitle, reportDate, reportCompany, reportAnalyst, MIN_PROSE } from './report-text.mjs';
import { gateReportTx, kstDay } from './reports.mjs';
import { isQuarantined, quarantine } from './overseas-feeds.mjs';
import { secAcceptedAt } from './sec-filings.mjs';
import { frRecord } from './federal-register.mjs';
import { currentPlan, snapshotsForJob, storeNewsDocument, recordTriageNews, recordNewsFacts, clearNewsFacts, newsFactIds, countNews } from './news-facts.mjs';

// Retryable read outcomes (full review 2026-11-29): a rate limit, a refusal that names a retry time, a server error or a
// failed read is tried again later (15 min, 1 h, 4 h) instead of being held for good; after three tries it is held.
export const RETRY_DELAYS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];
export function retryable(result) {
  return (Number.isFinite(result?.nextAt) && result?.reason !== 'ACCESS_DENIED') || ['ORIGINAL_READ_FAILED', 'ROBOTS_UNAVAILABLE'].includes(result?.reason) ||
    /^(ORIGINAL_HTTP_|SHORT_LINK_HTTP_|DART_DOCUMENT_HTTP_)(5\d\d|408)$/.test(result?.reason ?? '');
}
import { SOURCES as FINLIGHT_SOURCES } from './finlight.mjs';
import { assessImpact, institutionOf, GOV_HOSTS, RANKING_POLICY } from './ranking.mjs';

const hold = reason => ({ state: 'HOLD', reason });
// Home ranking v2 R1 (docs/home-ranking-v2-plan.md §3.1, §3.3): the issue-level impact assessment from the writer's
// grades and the verifier's support, and the institution of every source the graded facts cite, fixed now while
// the document titles still exist. A grading failure leaves the issue without I; it never blocks the draft.
export function rankingRecord({ grades, support, facts, documents, triage, draft, config, configHash, now }) {
  const factDocs = new Map(facts.map(fact => [fact.id, [...new Set(fact.refs.map(ref => ref.docId))]]));
  const host = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return ''; } };
  const govDocIds = new Set(documents.filter(doc => doc.sources.some(source => GOV_HOSTS.has(host(source.url)))).map(doc => doc.id));
  let assessment = null, assessmentError = null;
  try {
    const graded = assessImpact({ grades, support, facts, factDocs, documents, articleKind: triage.articleKind, impacts: draft.impacts, govDocIds });
    // Audit fields (plan §3.1): prompt, configuration, the documents and facts the assessment saw, and when.
    assessment = { ...graded, promptVersion: 'V14', configHash, docIds: documents.map(doc => doc.id).sort(), factIds: facts.map(fact => fact.id).sort(), assessedAt: now };
  } catch (error) { assessmentError = /^[A-Z][A-Z_]{2,60}$/.test(error?.message ?? '') ? error.message : 'IMPACT_ASSESSMENT_FAILED'; }
  const cited = new Set(assessment ? Object.values(assessment.grades).flatMap(item => item.factIds.flatMap(id => factDocs.get(id) ?? [])) : []);
  const evidence = documents.filter(doc => cited.has(doc.id)).flatMap(doc => doc.sources.map(source => ({ docId: doc.id, url: source.url, institution: institutionOf(source, doc, config) })));
  return { policy: RANKING_POLICY, assessment, assessmentError, evidence, institutionBasis: { catalogVersion: config.catalog.version, configHash } };
}
// reports: { master, names } for Telegram broker reports (docs/report-plan.md); without it reports stay unread signals.
export function createBacklogProcessor({ store, readOriginal, resolveLink, model, loadConfig, now = Date.now, reports = null, newsPlan = currentPlan, newsProviders = new Set(['gnews', 'finlight']), matchNow = null }) {
  async function executeModel(job, stage, input, config, authorize, retentionUntil = job.expires_at, documentIds = [job.payload.docId]) {
    if (!config.callModels) return hold('MODEL_EXECUTION_DISABLED');
    if (!authorize()) return hold('AUTHORITY_CHANGED');
    const modelId = config.models[stage];
    if (!modelId.trim() || modelId.length >= 120 || canonical(input).length > 150000) return hold('MODEL_INPUT_LIMIT');
    // An operator re-queue (publish 1A) asks for a fresh writing and verification: its own run identity, so an earlier,
    // already purged run with the same input is not taken as its answer.
    const requeue = stage !== 'triage' && job.payload.exportRequeueAt ? { requeue: job.payload.exportRequeueAt } : {};
    const key = digest({ stage, model: modelId, input, config: digest(config), prompt: 'BACKLOG_PROMPTS_V15', ...requeue });
    const scope = job.payload.docId + ':' + stage;
    const reserved = store.beginRun(key, scope, stage, modelId, config.maxDailyCalls, now(), retentionUntil, documentIds);
    if (reserved.state === 'CACHED') return { state: 'RESULT', value: reserved.value };
    if (reserved.state !== 'DISPATCH_ONCE') return reserved;
    try {
      const value = await model({ stage, model: modelId, input });
      if (!authorize()) { store.finishRun(key, 'REJECTED'); return hold('AUTHORITY_CHANGED'); }
      store.finishRun(key, 'COMPLETE', value);
      return { state: 'RESULT', value };
    } catch (error) {
      // 429 (rate limit or no credit) means the request was not processed: release the reservation so the same
      // input is retried later instead of being blocked for good. Other outcomes keep the no-redispatch rule.
      if (error.httpStatus === 429) { store.releaseRun(key); return hold('MODEL_RATE_LIMITED'); }
      store.finishRun(key, error.knownRejection ? 'REJECTED' : 'UNKNOWN');
      // The HTTP status (never the response body) tells a schema error (400) from limits (429) or a refusal.
      return hold(error.knownRejection ? (error.httpStatus ? 'MODEL_REJECTED_HTTP_' + error.httpStatus : error.message === 'MODEL_REFUSED' ? 'MODEL_REFUSED' : 'MODEL_REJECTED') : 'MODEL_RESPONSE_UNKNOWN');
    }
  }
  return {
    async step() {
      store.maintain(null, now());
      let config; try { config = validateConfig(loadConfig()); } catch { return hold('CONFIG_INVALID'); }
      store.maintain(config, now());
      // Merely importing modules or inspecting status never starts networking.
      if (!config.readOriginals && !config.callModels) return { state: 'PAUSED' };
      const job = store.claim(now()); if (!job) return { state: 'IDLE' };
      const expectedConfig = digest(config);
      const authority = (docIds = []) => {
        try {
          return store.owns(job, now()) && digest(validateConfig(loadConfig())) === expectedConfig &&
            store.documents(docIds, config, now()).length === new Set(docIds).size;
        } catch { return false; }
      };
      const settle = (state, payload = job.payload, reason = null, nextAt = now()) => store.settle(job, state, payload, now(), reason, nextAt);
      // A retryable failure goes back to FETCH at its retry time (or the next backoff step); the third failure is held.
      const retryOrHold = (result, payload = job.payload) => {
        const tries = Number.isInteger(payload.retries) ? payload.retries : 0;
        if (!retryable(result) || tries >= RETRY_DELAYS.length) return settle('HOLD_ORIGINAL', payload, result.reason);
        return settle('FETCH', { ...payload, retries: tries + 1 }, result.reason, Math.max(result.nextAt ?? 0, now() + RETRY_DELAYS[tries]));
      };
      // A spent daily budget waits for the next KST day (the budget resets at KST midnight) instead of a re-check
      // every minute, so a busy queue does not log an event per job per minute.
      const nextKstMidnight = () => { const kst = now() + 9 * 3600_000; return kst - (kst % 86400000) + 86400000 - 9 * 3600_000; };
      const modelHold = result => ['MODEL_DAILY_BUDGET', 'MODEL_REPORT_BUDGET', 'MODEL_OVERSEAS_BUDGET'].includes(result.reason) ? settle(job.state, job.payload, result.reason, nextKstMidnight())
        : result.reason === 'MODEL_EXECUTION_DISABLED' ? settle(job.state, job.payload, result.reason, now() + 60000)
        : result.reason === 'MODEL_RATE_LIMITED' ? settle(job.state, job.payload, result.reason, now() + 15 * 60000)
          : settle('HOLD_MODEL', job.payload, result.reason);
      try {
        if (job.state === 'FETCH') {
          if (!config.readOriginals) return settle('FETCH', job.payload, 'ORIGINAL_EXECUTION_DISABLED', now() + 60000);
          // Decision B: short links are resolved first; news stays a signal and is never read.
          // The service always runs with newsAsSignalOnly (effectiveConfig forces it: decision B is policy, not a setting).
          const route = config.newsAsSignalOnly ? routeLink(job.payload.fetchUrl, config) : null;
          if (route === 'REDIRECT') {
            if (!resolveLink) return settle('HOLD_ORIGINAL', job.payload, 'LINK_RESOLVER_UNAVAILABLE');
            const link = await resolveLink({ url: job.payload.fetchUrl, hops: job.payload.redirects ?? 0, enabled: config.readOriginals,
              authorize: () => authority(), reserveHost: (...args) => store.reserveHost(...args) });
            if (link.state === 'DEFER') return settle('FETCH', { ...job.payload, fetchUrl: link.url, redirects: link.hops }, 'LINK_DEFERRED', link.nextAt);
            if (link.state === 'RESOLVED') return settle('FETCH', { ...job.payload, retries: 0, fetchUrl: link.url, redirects: link.hops,
              shortLink: job.payload.shortLink ?? job.payload.fetchUrl }, 'LINK_RESOLVED', now());
            return retryOrHold(link);
          }
          if (route === 'IRRELEVANT') return settle('EXCLUDED', job.payload, 'IRRELEVANT_LINK');
          // Broker report links from Telegram are report signals and are not read (decision 2026-11-26, news-match plan §3),
          // even if a REPORT source were enabled.
          // Telegram broker report links (owner 2026-11-29, docs/report-plan.md): the linked document itself is read when its
          // host has a REPORT grant and the link's first Telegram sighting is known; otherwise it stays an unread report signal.
          const host = new URL(job.payload.fetchUrl).hostname;
          const telegramReport = route === 'EVIDENCE' && store.viaTelegram(job.id) && isReportHost(host, config);
          if (telegramReport && !(reports && Number.isSafeInteger(job.payload.telegramFirstSeen))) return store.recordReportSignal(job, job.payload.fetchUrl, now());
          if (telegramReport && sourceGrant(config, job.payload.fetchUrl, now())?.kind !== 'REPORT') {
            store.noteReportSignal(job.id, job.payload.fetchUrl, '', now());
            return settle('HOLD_ORIGINAL', job.payload, 'REPORT_GRANT_REQUIRED');
          }
          // Broker sites are otherwise not visited (no list crawling; links not from Telegram), whatever the configuration says.
          if (!telegramReport && (isBrokerHost(host) || (route && isReportHost(host, config)))) return settle('HOLD_ORIGINAL', job.payload, 'BROKER_SITE_NOT_ACCESSED');
          if (route === 'EXCLUDED') return settle('EXCLUDED', job.payload, 'EXCLUDED_SOURCE');
          // Owner decision 2026-11-28: a news link from Telegram is kept only when its outlet is one the licensed news
          // APIs cover (Finlight's Korean outlets, or an outlet GNews has returned in the last 30 days).
          if (route === 'SIGNAL') return store.newsOutletCovered(job.payload.fetchUrl, FINLIGHT_SOURCES, now())
            ? store.recordSignal(job, job.payload.fetchUrl, now()) : settle('EXCLUDED', job.payload, 'NEWS_OUTLET_NOT_COVERED');
          // A report link may move at most three times (counted from the Telegram link).
          if (telegramReport && (job.payload.redirects ?? 0) > 3) return settle('HOLD_ORIGINAL', job.payload, 'REDIRECT_LIMIT');
          // Overseas company hosts (docs/overseas-company-plan.md §3): a quarantined host is not read; a refusal (401/403/451)
          // of one of its articles quarantines the whole host at once and for good.
          const overseasGrant = sourceGrant(config, job.payload.fetchUrl, now()), overseasHost = Array.isArray(overseasGrant?.feeds) || overseasGrant?.sec === true || overseasGrant?.fr === true;
          if (overseasHost && isQuarantined(store.db, host)) return settle('HOLD_ORIGINAL', job.payload, 'SOURCE_QUARANTINED');
          const original = await readOriginal({ url: job.payload.fetchUrl, redirects: job.payload.redirects, ...(telegramReport ? { maxRedirects: 3, report: true } : {}),
            loadConfig: () => validateConfig(loadConfig()), expectedConfig, authorize: () => authority() && !(overseasHost && isQuarantined(store.db, host)),
            reserveHost: (...args) => store.reserveHost(...args) });
          if (overseasHost && original.reason === 'ACCESS_DENIED') { quarantine(store.db, host, now(), 'ARTICLE_DENIED'); return settle('HOLD_ORIGINAL', job.payload, 'ACCESS_DENIED'); }
          if (original.state === 'DEFER') return settle('FETCH', { ...job.payload, fetchUrl: original.url, redirects: original.redirects }, 'ORIGINAL_DEFERRED', original.nextAt);
          if (original.state !== 'ORIGINAL') return retryOrHold(original);
          assert(authority(), 'AUTHORITY_CHANGED');
          const grant = sourceGrant(config, original.url, now()); assert(grant, 'AUTHORITY_CHANGED');
          // SEC exhibits (docs/sec-edgar-plan.md §3): dated by the SEC acceptance time the scanner recorded.
          if (!telegramReport && grant.sec === true && !original.publishedAt) return store.saveOriginal(job, { ...original, publishedAt: secAcceptedAt(store.db, original.url) }, grant, expectedConfig, now());
          // Federal Register documents (docs/federal-register-plan.md §3): title and publication date from the API record the
          // scanner kept; a document it did not queue stays held for its date.
          if (!telegramReport && grant.fr === true) { const rec = frRecord(store.db, original.url);
            return store.saveOriginal(job, { ...original, ...(rec ? { title: rec.title || original.title, publishedAt: rec.publishedAt } : { publishedAt: null }) }, grant, expectedConfig, now()); }
          if (!telegramReport) return store.saveOriginal(job, original, grant, expectedConfig, now());
          // Only a REPORT grant at the document's final host (an OFFICIAL grant there would bypass the report rules).
          if (grant.kind !== 'REPORT') return settle('HOLD_ORIGINAL', job.payload, 'REPORT_GRANT_REQUIRED');
          // Report: prose only (no tables, captions or disclaimers), title, date with its basis, one company from the cover.
          const text = prose(original.text), first = job.payload.telegramFirstSeen;
          const date = reportDate(original.text, original.pdf?.creationDate, first), company = reportCompany(original.text, reports.master, reports.names);
          const title = reportTitle(original.text, original.pdf?.title) || original.title;
          const report = { companyId: company.company?.companyId ?? null, companyName: company.company?.name ?? null, company: company.state, evidence: company.evidence,
            dateBasis: date.basis, reportDate: date.basis === 'TELEGRAM_FIRST_SEEN' ? null : new Date(date.at).toISOString(), seenAt: new Date(first).toISOString(),
            analyst: reportAnalyst(original.text), issuer: grant.name, provenanceVerified: grant.provenanceVerified === true, title };
          if (text.length < 100) return settle('HOLD_ORIGINAL', { ...job.payload, report }, 'HOLD_REPORT_TEXT_TOO_LITTLE');
          // Saving, the report signal and the gate happen in one transaction (never a report in plain triage).
          const at = now(), reportSource = { issuer: report.issuer, title, dateBasis: report.dateBasis, reportDate: report.reportDate, seenAt: report.seenAt, analyst: report.analyst };
          let state = 'TRIAGE';
          const saved = store.saveOriginal({ ...job, payload: { ...job.payload, report } }, { ...original, title, text, publishedAt: new Date(date.at).toISOString(), report: reportSource,
            bodyHash: digest(text.normalize('NFKC').replace(/\s+/g, ' ')) }, grant, expectedConfig, at, () => {
            store.noteReportSignalTx(job.id, job.payload.fetchUrl, title, at);
            state = gateReportTx(store.db, { jobId: job.id, company, reportDay: kstDay(first), today: kstDay(at), tooLittle: text.length < MIN_PROSE, title, url: job.payload.fetchUrl, now: at });
          });
          return { ...saved, state };
        }
        const documents = store.documents([job.payload.docId], config, now());
        assert(documents.length === 1, 'ORIGINAL_EXPIRED_OR_REVOKED');
        const document = documents[0];
        if (job.state === 'TRIAGE') {
          const published = Date.parse(document.publishedAt);
          if (!Number.isFinite(published) || published > now() + 300000) return settle('HOLD_DATE', job.payload, 'PUBLICATION_TIME_UNVERIFIED');
          const known = store.knownTriage(document.id, expectedConfig);
          if (known) return settle('DRAFT', { ...job.payload, storyKey: known.storyKey, triage: known.value, configHash: expectedConfig });
          // News facts (docs/news-facts-plan.md §3): an official document's triage also sees up to 3 matched snapshots of
          // listed outlets (their licensed title and summary, stored as documents; no page request, no extra model call).
          let newsDocs = [];
          if (document.sources.some(source => source.kind === 'OFFICIAL')) {
            // The news → evidence match pass runs every 10 minutes, while a new filing is usually triaged within minutes of
            // being listed (observed 2026-12-03: every matched official triage ran before its match). Match first.
            // A failed pass defers the triage (5 minutes, at most 3 times) rather than caching a triage without its news.
            if (matchNow) {
              try { matchNow(); } catch {
                const tries = Number.isSafeInteger(job.payload.newsMatchTries) ? job.payload.newsMatchTries : 0;
                if (tries < 3) return settle('TRIAGE', { ...job.payload, newsMatchTries: tries + 1 }, 'NEWS_MATCH_DEFERRED', now() + 5 * 60_000);
              }
            }
            const plan = newsPlan(), ids = [];
            for (const snap of snapshotsForJob(store.db, job.id, now(), plan, newsProviders)) {
              const grant = sourceGrant(config, snap.url, now());
              if (grant?.kind === 'NEWS' && grant.apiTextOnly === true) ids.push(storeNewsDocument(store.db, snap, grant, now()));
            }
            newsDocs = ids.length ? store.documents(ids, config, now()).filter(doc => doc.sources.some(source => source.kind === 'NEWS' && source.apiTextOnly === true)) : [];
          }
          const newsIds = newsDocs.map(doc => doc.id);
          const triageInput = { document: { id: document.id, title: document.title, text: document.text, publishedAt: document.publishedAt },
            ...(newsDocs.length ? { news: newsDocs.map(doc => ({ id: doc.id, outlet: doc.sources[0].name, title: doc.title, text: doc.text, publishedAt: doc.publishedAt })) } : {}), catalog: config.catalog };
          const result = await executeModel(job, 'triage', triageInput, config, () => authority([document.id, ...newsIds]),
            Math.min(document.expiresAt, ...newsDocs.map(doc => doc.expiresAt)), [document.id, ...newsIds]);
          if (result.state !== 'RESULT') return modelHold(result);
          const allowedTokens = [...config.catalog.entities.map(item => item.name), ...config.catalog.sectors.map(item => item.name), ...newsDocs.map(doc => doc.sources[0].name)];
          const triage = validateTriage(result.value, [...documents, ...newsDocs], config.catalog, { newsDocIds: new Set(newsIds), allowedTokens });
          if (triage.state === 'EXCLUDED') {
            // Excluded originals (ads, price recaps, unrelated) are not kept for later.
            const result = settle('EXCLUDED', job.payload, triage.reason); store.releaseOriginals([document.id]); return result;
          }
          if (triage.state !== 'RELEVANT') return settle('HOLD_TRIAGE', job.payload, triage.reason);
          store.saveTriage(job, triage, expectedConfig, now());
          // A fact an official document now supports is no longer optional for updates (news_facts marker cleared).
          clearNewsFacts(store.db, triage.value.facts.filter(fact => fact.refs.some(ref => ref.docId === document.id)).map(fact => fact.id));
          if (newsDocs.length) {
            recordTriageNews(store.db, document.id, expectedConfig, newsDocs.filter(doc => (triage.newsUsed ?? []).includes(doc.id)).map(doc => ({ id: doc.id, url: doc.sources[0].url })), now());
            countNews(store.db, 'attached', newsDocs.length, now()); countNews(store.db, 'used', (triage.newsUsed ?? []).length, now());
            recordNewsFacts(store.db, triage.value.facts.filter(fact => fact.refs.every(ref => newsIds.includes(ref.docId))).map(fact => fact.id), now());
            if (triage.newsDropped) countNews(store.db, 'droppedFacts', triage.newsDropped, now());
          }
          return settle('DRAFT', { ...job.payload, storyKey: triage.storyKey, triage: triage.value, configHash: expectedConfig });
        }
        if (job.payload.configHash !== expectedConfig) return settle('HOLD_CONFIG_CHANGED', job.payload, 'RECHECK_ORIGINAL_AND_TRIAGE');
        const context = store.context(job.payload.storyKey, expectedConfig, config, now(), document.id);
        if (context.overflow) return settle('HOLD_CONTEXT_LIMIT', job.payload, 'EVENT_CONTEXT_REQUIRES_COMPACTION');
        const docIds = context.documents.map(doc => doc.id);
        assert(docIds.includes(document.id) && authority(docIds), 'ORIGINAL_EXPIRED_OR_REVOKED');
        const facts = mergeFacts(context.triages);
        // News facts (docs/news-facts-plan.md §4): a fact an official document supports keeps only its official refs; a fact
        // only news supports stays only with a domestic catalog subject or as evidence of an impact of this triage (else it
        // could not get a Korea path); impacts keep only the facts that remain.
        const newsCtx = new Set(context.documents.filter(doc => doc.sources.length > 0 && doc.sources.every(source => source.kind === 'NEWS' && source.apiTextOnly === true)).map(doc => doc.id));
        let triageView = job.payload.triage;
        if (newsCtx.size) {
          for (const fact of facts) if (fact.refs.some(ref => !newsCtx.has(ref.docId))) fact.refs = fact.refs.filter(ref => !newsCtx.has(ref.docId));
          const onImpact = new Set((job.payload.triage.impacts ?? []).flatMap(item => item.factIds)), domestic = new Set(config.catalog.entities.map(item => item.id));
          // A macro article never carries a news-only fact (the cloud requires official originals for macro claims).
          const macro = job.payload.triage.articleKind === 'MACRO';
          for (let i = facts.length - 1; i >= 0; i--) if (facts[i].refs.every(ref => newsCtx.has(ref.docId)) && (macro || !domestic.has(facts[i].subjectId) && !onImpact.has(facts[i].id))) facts.splice(i, 1);
          const kept = new Set(facts.map(fact => fact.id));
          triageView = { ...job.payload.triage, impacts: (job.payload.triage.impacts ?? []).map(item => ({ ...item, factIds: item.factIds.filter(id => kept.has(id)) })).filter(item => item.factIds.length > 0) };
        }
        if (facts.length > 80) return settle('HOLD_CONTEXT_LIMIT', job.payload, 'FACT_CONTEXT_REQUIRES_COMPACTION');
        if (!facts.length || facts.some(fact => !evidenceSufficient(fact, context.documents))) return settle('HOLD_EVIDENCE', job.payload, 'CORROBORATION_INCOMPLETE');
        const keys = new Map();
        for (const fact of facts) {
          const key = digest([fact.subjectId, fact.predicate, fact.unit, fact.period]);
          assert(!keys.has(key) || keys.get(key) === fact.value, 'SOURCE_FACT_CONFLICT'); keys.set(key, fact.value);
        }
        const published = Date.parse(document.publishedAt);
        if (!Number.isFinite(published) || published > now() + 300000) return settle('HOLD_DATE', job.payload, 'PUBLICATION_TIME_UNVERIFIED');
        const eventDate = Date.parse(job.payload.triage.event.date ?? '');
        if (published < now() - 3 * day && (!Number.isFinite(eventDate) || eventDate < now() - 3 * day)) return settle('HOLD_OLD_EVENT', job.payload, 'OLD_EVENT_NOT_NEW_CATALYST');
        const snapshot = context.issues.map(issue => ({ id: issue.id, version: issue.version }));
        // A deleted body's past deadline must not make a new model run expire on arrival.
        const retentionUntil = Math.min(job.expires_at, ...context.documents.map(doc => doc.purged ? doc.expiresAt : Math.min(doc.expiresAt, doc.bodyExpiresAt)));
        const input = { facts, triage: triageView, catalog: config.catalog,
          // A deleted original arrives as purged: the verifier checks those facts against their stored quotes.
          originals: context.documents.map(doc => ({ id: doc.id, title: doc.title, text: doc.text, publishedAt: doc.publishedAt, ...(doc.purged ? { purged: true } : {}) })),
          // An operator re-queue re-issues its own issue: that issue is the one being rewritten, not another existing
          // story, so the writer and the verifier do not see it as a duplicate (the commit still checks its version).
          existingIssues: context.issues.filter(issue => !(job.payload.exportRequeue && issue.id === job.payload.issueId)).map(issue => ({ id: issue.id, version: issue.version, title: issue.payload.title,
            angleKey: issue.angle_key, factIds: JSON.parse(issue.fact_ids) })) };
        if (job.state === 'DRAFT') {
          const angle = digest(triageView.impacts.map(item => [item.sectorId, item.direction, item.conditionalDirection, item.category]).sort());
          const duplicate = context.issues.find(issue => issue.angle_key === angle &&
            facts.every(fact => JSON.parse(issue.fact_ids).includes(fact.id)));
          // An operator re-queue for export goes on to writing and verification so its snapshot carries a fresh check.
          if (duplicate && !job.payload.exportRequeue) return store.recordDuplicate(job, duplicate, context.documents, now());
          const prior = context.issues.find(issue => issue.angle_key === angle);
          // A fact only news supported (aged out after 7 days, §6) need not be carried by an update.
          const optional = newsFactIds(store.db, now());
          if (prior && JSON.parse(prior.fact_ids).some(id => !optional.has(id) && !facts.some(fact => fact.id === id))) {
            return settle('HOLD_INCOMPLETE_UPDATE', job.payload, 'PRIOR_FACTS_REQUIRE_REBASE');
          }
          // The writer gets verified facts only: no original titles, bodies or evidence quotes.
          const brief = writingBrief({ facts, triage: triageView, documents: context.documents, catalog: config.catalog,
            existingIssues: input.existingIssues });
          const result = await executeModel(job, 'draft', brief, config, () => authority(docIds), retentionUntil, docIds);
          if (result.state !== 'RESULT') return modelHold(result);
          const draft = validateDraft(result.value, { facts, documents: context.documents, triage: triageView, catalog: config.catalog, now: now() });
          return settle('VERIFY', { ...job.payload, draft, impactGrades: result.value.impact_grades, contextDigest: digest(input), expectedIssues: snapshot });
        }
        assert(job.state === 'VERIFY' && job.payload.contextDigest === digest(input), 'CONTEXT_CHANGED');
        // The verifier judges the writer's impact grades too (gradeSupport); jobs drafted before V14 carry none.
        const result = await executeModel(job, 'verify', { ...input, draft: job.payload.draft, impact_grades: job.payload.impactGrades ?? null }, config, () => authority(docIds), retentionUntil, docIds);
        if (result.state !== 'RESULT') return modelHold(result);
        validateVerification(result.value, facts, input.existingIssues.length > 0);
        assert(authority(docIds), 'AUTHORITY_CHANGED');
        const ranking = rankingRecord({ grades: job.payload.impactGrades, support: result.value.gradeSupport, facts, documents: context.documents,
          triage: triageView, draft: job.payload.draft, config, configHash: expectedConfig, now: now() });
        return store.commitDraft(job, job.payload.draft, facts, job.payload.expectedIssues, now(), now() + DRAFT_DAYS * day,
          { registry: config.catalog.version, sha256: digest(config.catalog) }, ranking);
      } catch (error) {
        const reason = /^[A-Z][A-Z_]{2,80}$/.test(error.message ?? '') ? error.message : 'PROCESSING_VALIDATION_FAILED';
        if (!store.owns(job, now())) return hold('LEASE_STALE');
        return settle('HOLD_VALIDATION', job.payload, reason);
      }
    },
  };
}
