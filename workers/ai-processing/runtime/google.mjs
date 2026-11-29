// Google search through Serper (docs/news-match-plan.md §2, owner 2026-11-29: "Finlight·GNews에 안나오면 구글 검색 …
// 기업 보도자료 ir 매칭되면 사용"). Google's own Custom Search JSON API is closed to new customers. Used only for unexplained
// movers after both news APIs found nothing; callers keep only the company's own press/IR pages. Off without a key file.
// The key travels only in the X-API-KEY header; redirects are refused; 20 s limit; at most 1 MB and 10 https results.
const API = 'https://google.serper.dev/search', MAX_BYTES = 1024 * 1024;

export function createSerperClient({ apiKey, fetchImpl = fetch, signal }) {
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9]{20,100}$/.test(apiKey)) throw new Error('GOOGLE_KEY_INVALID');
  return {
    async search(name) {
      if (typeof name !== 'string' || name.trim().length < 2 || name.length > 40 || /["\\]/.test(name)) throw new Error('GOOGLE_QUERY_INVALID');
      const response = await fetchImpl(API, { method: 'POST', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
        headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ q: '"' + name.trim() + '"', gl: 'kr', hl: 'ko', num: 10 }) });
      if (!response.ok) throw new Error('GOOGLE_HTTP_' + response.status);
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('GOOGLE_RESPONSE_TOO_LARGE');
      let body; try { body = JSON.parse(text); } catch { throw new Error('GOOGLE_RESPONSE_INVALID'); }
      if (!Array.isArray(body?.organic)) throw new Error('GOOGLE_RESPONSE_INVALID');
      return body.organic.flatMap(item => {
        try { const u = new URL(String(item?.link ?? '')); return u.protocol === 'https:' ? [{ url: u.href, title: String(item?.title ?? '').slice(0, 300) }] : []; } catch { return []; }
      }).slice(0, 10);
    },
  };
}
