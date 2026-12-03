// Long-running AI processing service for the server container.
// Every 10 minutes it imports saved links from the collector databases (read-only connections), then steps the
// processor one job at a time. Original reads and model calls need BOTH the config flags and JUDOJU_AI_EXECUTE=1;
// otherwise the service only imports and reports status. The API key is read from a file only when calls are on,
// kept in memory, and never logged.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isReportHost } from './routing.mjs';
import { moverStep, gnewsMover, recordSearch, namesCompany, ensureMoverTables } from './movers.mjs';
import { createSerperClient } from './google.mjs';
import { createPdfQueue } from './pdf-queue.mjs';
import { recordMoverDays } from './reports.mjs';
import { loadForeignTerms, detectCandidates, linkCandidates, nextSearchTerm, reserveTermAttempt, recordTermSearch, cleanupForeign, foreignStatus } from './foreign.mjs';
import { inWeekendQuiet } from './cadence.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { BacklogStore } from './store.mjs';
import { validateConfig, sourceGrant } from './contracts.mjs';
import { createOriginalReader, createOriginalTransport, setSecContact } from './original.mjs';
import { createSecFilings } from './sec-filings.mjs';
import { createFederalRegister } from './federal-register.mjs';
import { newsStatus } from './news-facts.mjs';
import { createCompanyFeedDiscovery, startCompanyFeedLoop } from './company-feeds.mjs';
import { createOverseasFeeds } from './overseas-feeds.mjs';
import { recordOpenDay } from './market-basis.mjs';
import { createGnewsClient, startGnewsLoop, loadSectorQueries } from './gnews.mjs';
import { loadMarketData, readMarket } from './market.mjs';
import { createKisClient, startKisLoop, US_SECTOR_MEMBERS_SHA256, krOnlyInWindow } from './kis.mjs';
import { createHash } from 'node:crypto';
import { gnewsEvery, finlightEvery, dartEvery } from './cadence.mjs';
import { createFinlightClient, startFinlightLoop } from './finlight.mjs';
import { createLinkResolver } from './resolver.mjs';
import { createOpenAiModel } from './model.mjs';
import { createBacklogProcessor } from './pipeline.mjs';
import { readSavedLinks } from './cli.mjs';
import { createDartClient, createDartReader, readCorpCodes } from './dart.mjs';
import { buildCompanyIndex, learnStockCodes, matchIssues, matchStatus } from './evidence-match.mjs';
import { sourceStatus } from './news-report.mjs';
import { linkSignals } from './ranking.mjs';
import { deliveryCycle } from './intake-client.mjs';
import { deliveryStatus } from './delivery.mjs';

const env = process.env;
const paths = { db: env.JUDOJU_AI_DB ?? '/ai/processing.sqlite', config: env.JUDOJU_AI_CONFIG ?? '/ai/config.json',
  telegram: env.JUDOJU_TELEGRAM_DB ?? '/collector/telegram-links.sqlite', web: env.JUDOJU_WEB_DB ?? '/collector/collection.sqlite',
  key: env.JUDOJU_AI_KEY_FILE ?? '/run/secrets/openai.key', dartKey: env.JUDOJU_DART_KEY_FILE ?? '/run/secrets/opendart.key', gnewsKey: env.JUDOJU_GNEWS_KEY_FILE ?? '/run/secrets/gnews.key', finlightKey: env.JUDOJU_FINLIGHT_KEY_FILE ?? '/run/secrets/finlight.key',
  kisAppkey: env.JUDOJU_KIS_APPKEY_FILE ?? '/run/secrets/kis-appkey.key', kisAppsecret: env.JUDOJU_KIS_APPSECRET_FILE ?? '/run/secrets/kis-appsecret.key', kisToken: env.JUDOJU_KIS_TOKEN ?? '/ai/kis-token.json', kisExchanges: env.JUDOJU_KIS_EXCHANGES ?? '/ai/kis-us-exchanges.json', googleKey: env.JUDOJU_GOOGLE_KEY_FILE ?? '/run/secrets/optional/serper.key', secContact: env.JUDOJU_SEC_CONTACT_FILE ?? '/run/secrets/optional/sec-contact.key',
  usSectorMembers: new URL('../../../data/us-sector-members.json', import.meta.url), foreignTerms: new URL('../../../data/foreign-terms.json', import.meta.url),
  corpCodes: env.JUDOJU_DART_CORP_CODES ?? new URL('../../../data/dart-corp-codes.tsv', import.meta.url),
  sectorQueries: new URL('../../../data/sector-queries.json', import.meta.url), sectorMembers: new URL('../../../data/sector-members.json', import.meta.url),
  stockMaster: new URL('../../../data/stock-master.json', import.meta.url), sectorMoves: env.JUDOJU_SECTOR_MOVES ?? '/run/market/sector-moves.json', heartbeat: env.JUDOJU_AI_HEARTBEAT ?? '/ai/heartbeat', status: env.JUDOJU_AI_STATUS ?? '/ai/status.json' };
const execute = env.JUDOJU_AI_EXECUTE === '1';
const importEvery = 10 * 60_000;

const log = event => console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
export function effectiveConfig(raw, executeAllowed) {
  const value = validateConfig(raw);
  // Decision B (news is a signal, never read; broker sites are not accessed) is policy: the running service always has it on.
  return { ...value, newsAsSignalOnly: true, readOriginals: value.readOriginals && executeAllowed, callModels: value.callModels && executeAllowed };
}

async function main() {
  const store = new BacklogStore(paths.db);
  const loadConfig = () => effectiveConfig(JSON.parse(readFileSync(paths.config, 'utf8')), execute);
  const initial = loadConfig();
  const model = initial.callModels ? createOpenAiModel({ apiKey: readFileSync(paths.key, 'utf8').trim() })
    : async () => { throw new Error('MODEL_EXECUTION_DISABLED'); };
  const robots = { loadRobots: (origin, now) => store.loadRobots(origin, now), saveRobots: (origin, value) => store.saveRobots(origin, value) };
  // OpenDART: filings are listed and read only through the official API (the DART website disallows robots).
  const dart = existsSync(paths.dartKey) ? createDartClient({ apiKey: readFileSync(paths.dartKey, 'utf8').trim() }) : null;
  const corpCodes = dart ? readCorpCodes(readFileSync(paths.corpCodes, 'utf8')) : new Map();
  // Telegram broker reports (docs/report-plan.md): PDFs go to the separate extractor container through the shared queue.
  const extractPdf = createPdfQueue({ dir: env.JUDOJU_PDF_QUEUE ?? '/pdfq' });
  const readOriginal = createDartReader({ client: dart, fallback: createOriginalReader({ ...robots, extractPdf }) });
  let reportMaster = null; try { reportMaster = JSON.parse(readFileSync(new URL('../../../data/stock-master.json', import.meta.url), 'utf8')); } catch { reportMaster = null; }
  const reports = reportMaster ? { master: reportMaster, names: reportMaster.companies.map(c => c.name).sort((a, b) => b.length - a.length || (a < b ? -1 : 1)) } : null;
  // News facts use only providers whose key is installed (docs/news-facts-plan.md §6).
  // An outlet the configuration excludes (earlier media decisions, deletion requests) is never stored as a news snapshot.
  store.newsAllowed = url => { try { return Boolean(sourceGrant(loadConfig(), url, Date.now())); } catch { return false; } };
  const newsProviders = new Set([...(existsSync(paths.gnewsKey) ? ['gnews'] : []), ...(existsSync(paths.finlightKey) ? ['finlight'] : [])]);
  // Each official triage (a few dozen a day) first runs the issue match over current data, so the news matched to it is
  // attached (no throttle: a pass skipped for a job listed since would cache that triage without its news).
  const matchNow = () => {
    try { matchIssues(store.db, buildCompanyIndex(loadConfig(), [...corpCodes.values()]), Date.now()); }
    catch (error) { log({ event: 'AI_TRIAGE_MATCH_FAILED' }); throw error; }
  };
  const processor = createBacklogProcessor({ store, loadConfig, model, readOriginal, resolveLink: createLinkResolver(robots), reports, newsProviders, matchNow });
  const stop = new AbortController(); process.once('SIGTERM', () => stop.abort()); process.once('SIGINT', () => stop.abort());
  log({ event: 'AI_SERVICE_START', execute, readOriginals: initial.readOriginals, callModels: initial.callModels, maxDailyCalls: initial.maxDailyCalls, dart: Boolean(dart), watchedCompanies: corpCodes.size });
  // Company press/newsroom/IR feeds (2026-11-28): a separate background loop (one host per minute, each host once a
  // day), so its polite waits never hold up processing, delivery or the heartbeat.
  const pause = ms => sleep(ms, undefined, { signal: stop.signal });
  const discoverOne = createCompanyFeedDiscovery({ transport: createOriginalTransport(), store, sleep: pause, signal: stop.signal });
  const companyLoop = startCompanyFeedLoop({ discoverOne, loadConfig, importLinks: links => store.importLinks(links, Date.now()), log, signal: stop.signal, sleep: pause });
  // Overseas company press-release feeds (docs/overseas-company-plan.md §3): their own fixed-rate loop.
  const overseas = createOverseasFeeds({ transport: createOriginalTransport(), store, sleep: pause, signal: stop.signal });
  const overseasLoop = overseas.start({ loadConfig, importLinks: links => store.importLinks(links, Date.now()), log });
  // SEC EDGAR 8-K exhibits (docs/sec-edgar-plan.md): only with the contact address of the private server file.
  let secReady = false; try { secReady = existsSync(paths.secContact) && setSecContact(readFileSync(paths.secContact, 'utf8')); } catch { secReady = false; }
  log({ event: 'AI_SEC_CONTACT', ready: secReady });
  const sec = createSecFilings({ transport: createOriginalTransport(), store, sleep: pause, signal: stop.signal });
  const secLoop = sec.start({ loadConfig, importLinks: links => store.importLinks(links, Date.now()), log });
  // Federal Register API (docs/federal-register-plan.md): hourly.
  const fedReg = createFederalRegister({ transport: createOriginalTransport(), store, sleep: pause, signal: stop.signal });
  const fedRegLoop = fedReg.start({ loadConfig, importLinks: links => store.importLinks(links, Date.now()), log });
  // GNews Essential (2026-11-28): news discovery as signals only, every 15 minutes (<=300 requests a day).
  // Signals only, recorded straight into news_signals (never queued for reading); its own background loop.
  // Sector news (docs/sector-news-plan.md §2): the query file and the market data files are used only when their bytes
  // match the pinned hashes; otherwise sector search is off (headlines and themes go on) and the mode stays US.
  const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
  let sectorQueries = null; try { sectorQueries = loadSectorQueries(readText(paths.sectorQueries)); } catch { sectorQueries = null; }
  let marketData = null; try { marketData = loadMarketData(readText(paths.sectorMembers) ?? '', readText(paths.stockMaster) ?? ''); } catch { marketData = null; }
  // KIS quotes (owner 2026-11-28): sector averages in memory only; used while fresh, otherwise the mounted upload (US when absent).
  let kis = null;
  // Execution off (JUDOJU_AI_EXECUTE≠1) means no external paid/quote API at all: KIS, GNews, Finlight, Google stay off.
  if (execute && marketData && existsSync(paths.kisAppkey) && existsSync(paths.kisAppsecret)) {
    try { kis = createKisClient({ appkey: readFileSync(paths.kisAppkey, 'utf8').trim(), appsecret: readFileSync(paths.kisAppsecret, 'utf8').trim(), tokenFile: paths.kisToken,
      master: JSON.parse(readText(paths.stockMaster)), members: JSON.parse(readText(paths.sectorMembers)), signal: stop.signal, pause,
      // US sector members only when the deployed file matches the pinned hash (otherwise no US moves; US mode stays oldest-first).
      usMembers: (() => { const t = readText(paths.usSectorMembers); return t && createHash('sha256').update(t).digest('hex') === US_SECTOR_MEMBERS_SHA256 ? JSON.parse(t) : null; })(),
      exchangesFile: paths.kisExchanges, onOpenDay: (day, open, at) => recordOpenDay(store.db, day, open, at) }); }
    catch (error) { log({ event: 'AI_KIS_FAILED', reason: error?.message === 'KIS_KEY_INVALID' ? 'KIS_KEY_INVALID' : 'KIS_SETUP_FAILED' }); kis = null; }
  }
  // The old PC upload may only give KR inside 08:10–20:00 KST; outside it the basis is US whatever the upload says.
  const upload = () => krOnlyInWindow(readMarket(paths.sectorMoves, marketData), Date.now());
  const market = () => kis?.current() ?? kis?.currentUs() ?? upload();
  const kisLoop = kis ? startKisLoop({ client: kis, log, signal: stop.signal, sleep: pause }) : Promise.resolve();
  log({ event: 'AI_SECTOR_NEWS', queries: sectorQueries ? sectorQueries.length : 0, marketData: Boolean(marketData), kis: Boolean(kis) });
  // Unexplained movers (docs/news-match-plan.md §2): names come from the company index, built at most every 10 minutes.
  ensureMoverTables(store.db);
  let foreignTerms = null; try { foreignTerms = loadForeignTerms(readText(paths.foreignTerms)); } catch { foreignTerms = null; }
  log({ event: 'AI_FOREIGN_TERMS', terms: foreignTerms ? foreignTerms.length : 0 });
  let moverIndex = null, moverIndexAt = 0;
  const companyIndex = () => { if (!moverIndex || Date.now() - moverIndexAt > 10 * 60_000) { moverIndex = buildCompanyIndex(loadConfig(), [...corpCodes.values()]); moverIndexAt = Date.now(); } return moverIndex; };
  const moverFor = () => { const view = kis?.current(); return view?.movers?.length ? gnewsMover(store.db, view.movers, companyIndex().names, Date.now()) : null; };
  const moverResult = (company, found) => recordSearch(store.db, company.companyId, 'gnews', found === null ? 'FAILED' : namesCompany(found, company, companyIndex().names) ? 'FOUND' : 'NONE', Date.now());
  let google = null;
  if (execute && existsSync(paths.googleKey)) { try { google = createSerperClient({ apiKey: readFileSync(paths.googleKey, 'utf8').trim(), signal: stop.signal }); } catch { log({ event: 'AI_GOOGLE_FAILED', reason: 'GOOGLE_KEY_INVALID' }); } }
  const gnews = execute && existsSync(paths.gnewsKey) ? createGnewsClient({ apiKey: readFileSync(paths.gnewsKey, 'utf8').trim(), db: store.db, signal: stop.signal,
    queries: sectorQueries, market, mover: () => moverFor(), onMover: (company, found) => moverResult(company, found),
    // Foreign-issue English searches: off in the weekend quiet window; the term's waiting Korean articles are linked at once.
    // Reuse first: English results this pass just recorded are linked before a search term is chosen.
    foreign: () => { if (!foreignTerms || inWeekendQuiet(Date.now())) return null; detectCandidates(store.db, foreignTerms, Date.now()); linkCandidates(store.db, foreignTerms, Date.now()); return nextSearchTerm(store.db, foreignTerms, Date.now()); },
    onForeignReserve: term => reserveTermAttempt(store.db, term.termId, Date.now()),
    onForeign: (term, found) => {
      const at = Date.now(), linked = found === null ? 0 : linkCandidates(store.db, foreignTerms, at, { termId: term.termId, via: 'SEARCH' }).links;
      recordTermSearch(store.db, term.termId, found === null ? 'FAILED' : linked ? 'FOUND' : 'NONE', at);
    } }) : null;
  const gnewsLoop = gnews ? startGnewsLoop({ client: gnews, record: (entries, topic) => store.recordNewsSignals(entries, Date.now(), topic), log, signal: stop.signal, sleep: pause, every: () => gnewsEvery(Date.now()) }) : Promise.resolve();
  // Finlight Pro Light (2026-11-28): Korean news signals with tickers, every 10 minutes, its own background loop.
  const finlight = execute && existsSync(paths.finlightKey) ? createFinlightClient({ apiKey: readFileSync(paths.finlightKey, 'utf8').trim(), db: store.db, signal: stop.signal }) : null;
  const finlightLoop = finlight ? startFinlightLoop({ client: finlight, record: entries => store.recordNewsSignals(entries, Date.now()), log, signal: stop.signal, sleep: pause, every: () => finlightEvery(Date.now()) }) : Promise.resolve();
  // Mover searches every 5 minutes while a fresh KR view exists (08:10–20:00 KST, open day): Finlight, then Google.
  const moverLoop = kis ? (async () => {
    while (!stop.signal.aborted) {
      const view = kis.current();
      // Today's movers (company only) and the one-time move of their waiting same-day reports to analysis.
      if (view) { try { const r = recordMoverDays(store.db, view, Date.now()); if (r.movers || r.requeued) log({ event: 'AI_REPORT_MOVERS', ...r }); } catch { log({ event: 'AI_REPORT_MOVERS_FAILED' }); } }
      if (view?.movers?.length) {
        try { log({ event: 'AI_MOVERS', ...await moverStep({ db: store.db, movers: view.movers, index: companyIndex(), finlight, google,
          record: entries => store.recordNewsSignals(entries, Date.now()), importLinks: links => store.importLinks(links, Date.now()) }) }); }
        catch { log({ event: 'AI_MOVERS_FAILED' }); }
      }
      await pause(5 * 60_000).catch(() => {}); // every 5 minutes (foreign-issue plan §1)
    }
  })() : Promise.resolve();
  let nextImport = 0, nextDart = 0, nextMatch = 0, sources = null, matches = null, nextSources = 0;
  try {
    while (!stop.signal.aborted) {
      const now = Date.now();
      if (now >= nextImport) {
        const entries = [];
        for (const [file, kind] of [[paths.telegram, 'telegram'], [paths.web, 'web']]) {
          try { if (existsSync(file)) entries.push(...readSavedLinks(file, kind, now)); } catch { log({ event: 'AI_IMPORT_SOURCE_FAILED', kind }); }
        }
        // Import in batches of 20,000 (the importer's limit), each in its own try: one bad batch or a busy database never stops the service.
        for (let i = 0; i < entries.length || i === 0; i += 20000) {
          try { log({ event: 'AI_IMPORT', ...store.importLinks(entries.slice(i, i + 20000), now) }); } catch { log({ event: 'AI_IMPORT_FAILED' }); }
          if (!entries.length) break;
        }
        try { const config = loadConfig(), reports = store.recordHeldReportSignals(host => isReportHost(host, config), now); if (reports) log({ event: 'AI_REPORT_SIGNALS', recorded: reports }); }
        catch { log({ event: 'AI_REPORT_SIGNALS_FAILED' }); }
        nextImport = now + importEvery;
      }
      let readOriginals = false; try { readOriginals = loadConfig().readOriginals; } catch { log({ event: 'AI_CONFIG_READ_FAILED' }); }
      if (dart && readOriginals && now >= nextDart) {
        try { const filings = await dart.newFilings(corpCodes, now); log({ event: 'AI_DART_LIST', filings: filings.length, stockCodes: learnStockCodes(store.db, filings, now), ...store.importLinks(filings, now) }); }
        catch (error) { log({ event: 'AI_DART_LIST_FAILED', reason: /^DART_[A-Z_0-9]+$/.test(error.message) ? error.message : 'DART_LIST_FAILED' }); }
        nextDart = now + dartEvery(now);
      }
      // Issue → evidence matching: news-API company issues move that company's queued DART and company-site documents forward.
      if (now >= nextMatch) {
        try { log({ event: 'AI_ISSUE_MATCH', ...matchIssues(store.db, buildCompanyIndex(loadConfig(), [...corpCodes.values()]), now) }); }
        catch { log({ event: 'AI_ISSUE_MATCH_FAILED' }); }
        // Home ranking v2 R1: news signal → issue links for the diagnostic preview.
        try { log({ event: 'AI_SIGNAL_LINKS', ...linkSignals(store.db, loadConfig(), now) }); } catch { log({ event: 'AI_SIGNAL_LINKS_FAILED' }); }
        // Foreign-issue candidates: detect, link from searches already made, clean up.
        if (foreignTerms) {
          try { log({ event: 'AI_FOREIGN', detected: detectCandidates(store.db, foreignTerms, now), ...linkCandidates(store.db, foreignTerms, now) }); cleanupForeign(store.db, now); }
          catch { log({ event: 'AI_FOREIGN_FAILED' }); }
        }
        nextMatch = now + importEvery;
      }
      let result;
      try { result = await processor.step(); } catch { result = { state: 'STEP_FAILED' }; }
      if (result.state !== 'IDLE' && result.state !== 'PAUSED') log({ event: 'AI_STEP', state: result.state, reason: result.reason ?? null });
      // Publish stage 2A: cloud delivery, only while the push setting file says so (re-read every cycle).
      try {
        const delivery = await deliveryCycle({ db: store.db });
        if (!['OFF', 'IDLE'].includes(delivery.state)) log({ event: 'AI_DELIVERY', ...delivery });
      } catch { log({ event: 'AI_DELIVERY_FAILED' }); }
      try { writeFileSync(paths.heartbeat, String(Date.now())); } catch { log({ event: 'AI_HEARTBEAT_FAILED' }); }
      // Per-source status (24 hours), refreshed once a minute.
      if (Date.now() >= nextSources) {
        try { const m = market(); const base = sourceStatus(store.db, Date.now()); sources = { ...base, overseas: overseas.status(loadConfig()), sec: sec.status(loadConfig()), federalRegister: fedReg.status(loadConfig()), newsFacts: newsStatus(store.db, Date.now()), gnews: base.gnews ? { ...base.gnews, foreign24h: foreignTerms ? foreignStatus(store.db, Date.now()) : null } : base.gnews, market: { mode: m.mode, reason: m.reason, source: m.source ?? (m.mode === 'KR' ? 'UPLOAD' : null), kis: kis ? kis.status() : null, finishedAt: m.finishedAt ?? null, coverage: m.coverage ?? null, receivedAt: m.receivedAt ?? null } }; } catch { sources = null; }
        try { matches = matchStatus(store.db, Date.now()); } catch { matches = null; }
        nextSources = Date.now() + 60_000;
      }
      try {
        writeFileSync(paths.status + '.pending', JSON.stringify({ at: Date.now(), execute, ...store.status(), issueMatches: matches, sources, delivery: deliveryStatus(store.db, Date.now()) }));
        renameSync(paths.status + '.pending', paths.status);
      } catch { log({ event: 'AI_STATUS_WRITE_FAILED' }); }
      const idle = result.state === 'IDLE' || result.state === 'PAUSED';
      await sleep(idle ? 30_000 : 1000, undefined, { signal: stop.signal }).catch(error => { if (!stop.signal.aborted) throw error; });
    }
  } finally {
    stop.abort();
    // Let an in-flight feed request finish (8 s timeout) before the database closes.
    await Promise.race([Promise.all([companyLoop, overseasLoop, secLoop, fedRegLoop, gnewsLoop, finlightLoop, kisLoop, moverLoop]), sleep(10_000)]).catch(() => {});
    store.close();
  }
}

if (process.argv[1]?.endsWith('service.mjs')) main().catch(() => { console.error('AI_SERVICE_FAILED'); process.exitCode = 1; });
