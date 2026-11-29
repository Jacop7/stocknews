// Broker report text rules (docs/report-plan.md §3–§4, R6'', R7): deterministic, no model calls.
// - prose(): only prose sentences of the first three pages survive (tables, chart labels, captions and everything after
//   a disclaimer marker are dropped); the cover's rating / target-price line is kept.
// - reportTitle(), reportDate() with its basis, reportAnalyst(), reportCompany() over the cover zone only.
import { namesInTitle } from './evidence-match.mjs';

const day = 86400000;
export const COVER_CHARS = 300, MIN_PROSE = 300;
const DISCLAIMER = /(Compliance\s*Notice|본\s*조사\s*분석\s*자료는|고지\s*사항|투자의견\s*및\s*목표주가\s*변동|이해\s*관계|투자등급\s*관련\s*사항)/i;
const CAPTION = /^\s*(그림|도표|표|Figure|Chart|Table|자료\s*:|주\s*:|출처\s*:)/i;
const RATING = /(투자의견|목표주가|Target\s*Price|TP)\s*[:：]?\s*[\w가-힣.,\s]{0,20}(Buy|BUY|Hold|HOLD|매수|중립|Outperform|[\d,]+\s*원)/;
const HANGUL = /[가-힣]/g;

const sentences = line => line.split(/(?<=[.!?。])\s+|(?<=다\.|음\.|임\.|함\.|요\.)\s*/).map(x => x.trim()).filter(Boolean);
const isProse = s => (s.match(HANGUL) ?? []).length >= 20 && (s.replace(/[\s가-힣A-Za-z]/g, '').length / s.length) <= 0.3 && /(다|음|임|함|요)?\.$|[.!?]$/.test(s);

// The text the model and the verifier see. Lines joined within a page; pages separated by form feeds (\f).
export function prose(raw) {
  const pages = String(raw ?? '').normalize('NFKC').split('\f').slice(0, 3);
  const kept = [];
  for (const page of pages) {
    let lines = page.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const cut = lines.findIndex(l => DISCLAIMER.test(l)); if (cut >= 0) lines = lines.slice(0, cut);
    // Rebuild running text so sentences broken across lines are whole again; captions go first.
    const body = lines.filter(l => !CAPTION.test(l)).join(' ');
    for (const s of sentences(body)) if (isProse(s)) kept.push(s);
    for (const l of lines) { const m = RATING.exec(l); if (m && !kept.includes(m[0])) kept.unshift(m[0].trim()); }
    if (cut >= 0) break;
  }
  return [...new Set(kept)].join('\n');
}

// PDF text often splits numbers with spaces ("( 092730)", "2026.1 1.27"): digits split by spaces are joined first.
const joinDigits = text => text.replace(/(\d)\s+(?=\d)/g, '$1').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').replace(/(\d)\s*([.\/])\s*(?=\d)/g, '$1$2');
const cover = raw => joinDigits(String(raw ?? '').normalize('NFKC').split('\f')[0].replace(/\s+/g, ' ').trim()).slice(0, COVER_CHARS);

// Title: the cover line naming a company or a code, else the PDF title, else the first meaningful line.
export function reportTitle(raw, pdfTitle = '') {
  const lines = String(raw ?? '').normalize('NFKC').split('\f')[0].split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(l => (l.match(HANGUL) ?? []).length >= 4);
  const coded = lines.find(l => /\(A?\d{6}\)|\b\d{6}\s*(KS|KQ)\b/.test(l));
  const title = coded ?? (String(pdfTitle).trim().length >= 4 ? String(pdfTitle).trim() : lines[0] ?? '');
  return title.slice(0, 200);
}

// Date and its basis: the first date on the cover within −14…+1 days of the Telegram first sighting, else the PDF
// creation date in that range, else the sighting itself (shown as "확인일", never as the report date).
const ymd = (y, m, d) => { const t = Date.parse(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T00:00:00+09:00`); return Number.isFinite(t) ? t : null; };
export function reportDate(raw, creationDate, firstSeen) {
  const inRange = t => t !== null && t >= firstSeen - 14 * day && t <= firstSeen + day;
  const text = joinDigits(String(raw ?? '').normalize('NFKC').split('\f')[0]);
  for (const m of text.matchAll(/(20\d{2})\s*[.\/년-]\s*(\d{1,2})\s*[.\/월-]\s*(\d{1,2})\s*일?/g)) { const t = ymd(m[1], m[2], m[3]); if (inRange(t)) return { at: t, basis: 'VISIBLE_REPORT_DATE' }; }
  const c = /D:(\d{4})(\d{2})(\d{2})/.exec(String(creationDate ?? '')); const t = c ? ymd(c[1], c[2], c[3]) : null;
  if (inRange(t)) return { at: t, basis: 'PDF_METADATA' };
  return { at: firstSeen, basis: 'TELEGRAM_FIRST_SEEN' };
}

export function reportAnalyst(raw) {
  const m = /(?:Analyst|애널리스트|연구원)\s*[:：]?\s*([가-힣]{2,4})(?![가-힣])/.exec(cover(raw)) ?? /([가-힣]{2,4})\s*(?:Analyst|애널리스트|연구원)(?![가-힣])/.exec(cover(raw));
  return m ? m[1] : null;
}

// One company from the cover zone: explicit stock codes ((A123456), (123456), 123456 KS/KQ) and catalog names.
export function reportCompany(raw, master, names) {
  const zone = cover(raw), byCode = new Map(master.companies.map(c => [c.stockCode, c])), byName = new Map(master.companies.map(c => [c.name, c]));
  const codes = [...zone.matchAll(/\(A?(\d{6})\)|(?<!\d)(\d{6})\s*(?:KS|KQ)(?![A-Za-z])/g)].map(m => m[1] ?? m[2]).filter(c => byCode.has(c));
  const named = namesInTitle(zone, names).filter(n => byName.has(n));
  const ids = new Set([...codes.map(c => byCode.get(c).companyId), ...named.map(n => byName.get(n).companyId)]);
  const evidence = { codes: [...new Set(codes)], names: [...new Set(named)] };
  if (ids.size === 1) { const id = [...ids][0]; return { state: 'OK', company: master.companies.find(c => c.companyId === id), evidence }; }
  return { state: ids.size > 1 ? 'AMBIGUOUS' : 'UNKNOWN', company: null, evidence };
}
