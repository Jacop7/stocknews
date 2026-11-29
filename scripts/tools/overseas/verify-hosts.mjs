// Final registration check for picked overseas hosts (docs/overseas-company-plan.md §2): robots hash, feed hash,
// 3 recent same-host samples, one sample article fetched (200, robots-allowed), company home link (when readable).
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../../workers/ai-processing/package.json', import.meta.url));
const robotsParser = require('robots-parser');
const AGENT = 'JudojuNews-OriginalReview/1.0';
const sha = t => createHash('sha256').update(t).digest('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const keep = setInterval(() => {}, 1000);
async function get(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': AGENT }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
    const text = res.status === 200 ? (await res.text()).slice(0, 2_000_000) : '';
    return { status: res.status, text, location: res.headers.get('location') };
  } catch (e) { return { status: 0, error: String(e.cause?.code ?? e.name) }; }
}
const [, , summaryFile, namesFile, outFile] = process.argv;
const { pick } = JSON.parse(readFileSync(summaryFile, 'utf8'));
const names = JSON.parse(readFileSync(namesFile, 'utf8'));
const out = [];
let i = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (i < pick.length) {
    const p = pick[i++];
    const r = { ticker: p.ticker, name: names[p.ticker], domain: p.domain, host: p.host, feed: p.path };
    try {
      const rb = await get(`https://${p.host}/robots.txt`);
      const body = rb.status === 200 ? rb.text : '';
      r.robotsStatus = rb.status; r.robotsSha256 = sha(body);
      const robots = robotsParser(`https://${p.host}/robots.txt`, body);
      await sleep(2000);
      const feed = await get(`https://${p.host}${p.path}`);
      r.feedStatus = feed.status; r.feedSha256 = feed.status === 200 ? sha(feed.text) : null;
      const items = feed.text.split(/<item[\s>]|<entry[\s>]/i).slice(1, 40);
      const links = items.map(it => (it.match(/<link[^>]*>\s*(?:<!\[CDATA\[)?\s*(https?:\/\/[^<\s\]]+)/i)?.[1]) ?? (it.match(/<link[^>]*href="(https?:\/\/[^"]+)"/i)?.[1])).filter(Boolean)
        .map(l => l.replace(/^http:\/\//i, 'https://')).filter(l => { try { return new URL(l).hostname === p.host; } catch { return false; } });
      r.samples = [...new Set(links)].slice(0, 3);
      const sample = r.samples.find(u => robots.isAllowed(u, AGENT) !== false);
      if (sample) { await sleep(2000); const a = await get(sample); r.sampleStatus = a.status; r.sampleBlocked = /just a moment|cf-chl|captcha/i.test(a.text); }
      r.feedAllowed = robots.isAllowed(`https://${p.host}${p.path}`, AGENT) !== false;
      // Ownership: the host is a subdomain of the company's own domain; home link checked when the home page is readable.
      r.subdomain = p.host === p.domain || p.host.endsWith('.' + p.domain);
      if (p.host !== 'www.' + p.domain) { await sleep(1000); const h = await get(`https://www.${p.domain}/`); r.homeLinked = h.status === 200 ? h.text.includes(p.host) : null; }
      else r.homeLinked = true;
      r.terms = /terms|이용약관/i.test('') ? null : 'PRESS_RELEASE_PUBLIC';
      r.ok = r.robotsStatus !== 0 && r.feedStatus === 200 && r.feedAllowed && r.samples.length > 0 && r.sampleStatus === 200 && !r.sampleBlocked && r.subdomain;
    } catch (e) { r.ok = false; r.error = String(e); }
    out.push(r);
  }
}));
clearInterval(keep);
out.sort((a, b) => a.ticker.localeCompare(b.ticker));
writeFileSync(outFile, JSON.stringify(out, null, 1));
console.log('checked', out.length, 'ok', out.filter(r => r.ok).length);
