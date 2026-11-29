// Link routing by destination host (2026-11-26, user decision B).
// - REDIRECT: short links and aggregator redirects; resolved to their destination first (no body read).
// - EVIDENCE: hosts registered as OFFICIAL or REPORT sources; read as originals when their grant is enabled.
// - SIGNAL: news and everything else; never read, kept only as a ranking/discovery signal (host, URL, times).
// - IRRELEVANT: shops, video, social, app stores; dropped.
// Kept in one place so the candidate generator and the processing pipeline agree.
export const REDIRECT_HOSTS = new Set(['buly.kr', 'tinyurl.com', 'han.gl', 'vo.la', 'naver.me', 'bit.ly', 'alie.kr', 't.co',
  'url.kr', 'me2.do', 'goo.gl', 'lrl.kr', 'abit.ly', 'vvd.bz', 'buff.ly', 'ow.ly', 'is.gd', 'rb.gy', 'cutt.ly', 'shorturl.at',
  'news.google.com', 'lnkd.in', 'flip.it', 'apple.news', 'feedproxy.google.com', 'da.gd', 'zrr.kr', 'muz.so', 'c11.kr', 'wo.to']);
export const IRRELEVANT = [/^amazon\./, /\.amazon\./, /coupang\.com$/, /youtube\.com$/, /^youtu\.be$/, /instagram\.com$/, /facebook\.com$/,
  /^x\.com$/, /twitter\.com$/, /apps\.apple\.com$/, /play\.google\.com$/, /aliexpress\.com$/];
export const REPORT_HOSTS = new Set(['report.jayjoai.com', 'r.jayjoai.com', 'bbn.kiwoom.com', 'iprovest.com', 'securities.miraeasset.com',
  'hanwhawm.com', 'research.ibk.co.kr', 'myasset.com', 'm.ibks.com', 'yuantakorea.com', 'kiwoom.com', 'm.nhsec.com',
  'msg.ls-sec.co.kr', 'home.imeritz.com', 'imeritz.com']);
export const OFFICIAL_PATTERNS = [/^dart\.fss\.or\.kr$/, /^kind\.krx\.co\.kr$/, /(^|\.)sec\.gov$/, /\.go\.kr$/, /(^|\.)fss\.or\.kr$/, /(^|\.)krx\.co\.kr$/];

export const bareHost = host => host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
export const isRedirectHost = host => REDIRECT_HOSTS.has(bareHost(host));
export const isIrrelevantHost = host => IRRELEVANT.some(pattern => pattern.test(bareHost(host)));
// Securities firms' domains (full review 2026-11-29): no page on them is visited — not their research sites and not
// their corporate/IR sites (their filings come through the DART API). Decision 2026-11-26/28 "증권사 사이트는 접속하지 않는다".
export const BROKER_DOMAINS = ['daishin.com', 'hmsec.com', 'nhsec.com', 'nhqv.com', 'samsungsecurities.co.kr', 'samsungpop.com', 'kiwoom.com', 'securities.miraeasset.com',
  'ls-sec.co.kr', 'imeritz.com', 'hanwhawm.com', 'iprovest.com', 'myasset.com', 'ibks.com', 'yuantakorea.com', 'shinhansec.com', 'shinhaninvest.com',
  'kbsec.com', 'truefriend.com', 'eugenefn.com', 'hi-ib.com', 'ebestsec.co.kr', 'db-fi.com', 'kyobosec.co.kr', 'hanaw.com',
  'skss.co.kr', 'sks.co.kr', 'shinyoung.com', 'heungkuksec.co.kr', 'bookook.co.kr', 'daolfn.com', 'sangsanginib.com', 'jayjoai.com'];
export const isBrokerHost = host => BROKER_DOMAINS.some(domain => bareHost(host) === domain || bareHost(host).endsWith('.' + domain));
// Broker research hosts: a registered REPORT source or a known report host (docs/news-match-plan.md §3).
export const isReportHost = (host, config) => REPORT_HOSTS.has(bareHost(host)) || isBrokerHost(host) ||
  (config?.sources ?? []).some(source => source?.kind === 'REPORT' && typeof source.host === 'string' && bareHost(source.host) === bareHost(host));

// Pipeline routing for a URL under the signal-only news policy.
export function routeLink(url, config) {
  const host = new URL(url).hostname;
  if (isRedirectHost(host)) return 'REDIRECT';
  if (isIrrelevantHost(host)) return 'IRRELEVANT';
  // Media excluded by earlier decisions are not kept even as signals.
  if ((config.excludedDomains ?? []).some(domain => bareHost(host) === domain || bareHost(host).endsWith('.' + domain))) return 'EXCLUDED';
  // Registered hosts match with or without "www." (the same normalisation isReportHost uses).
  const registered = (config.sources ?? []).find(source => typeof source.host === 'string' && bareHost(source.host) === bareHost(host));
  if (registered && ['OFFICIAL', 'REPORT'].includes(registered.kind)) return 'EVIDENCE';
  // Known report and official hosts are evidence even before they are registered, so they surface for review
  // (they are held until a grant is added) instead of being treated as news.
  if (REPORT_HOSTS.has(bareHost(host)) || OFFICIAL_PATTERNS.some(pattern => pattern.test(bareHost(host)))) return 'EVIDENCE';
  return 'SIGNAL';
}
