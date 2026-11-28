// News discovery cadence by time of day (owner 2026-11-28: "15분 주기를 더 줄일 수 없니"). During the KR window
// (08:10 to before 20:00 KST, 홈순위-운영개정안 v1.0 §2) the searches run more often; the other hours keep the old pace.
// Budgets, all on the existing plans (no added cost):
//   GNews 6 requests a pass: 710 min / 8 + 730 min / 15 ≈ 89 + 49 passes ≈ 828 a day ≤ the 900 cap (plan 1,000).
//   Finlight 1–2 a pass: 142 + 73 passes ≈ 215–430 a day, held by its own 300 a day and 9,300 per 31 days caps.
// The window is by clock only (a Korean holiday also gets the faster pace, still inside the caps above).
import { inSession } from './kis.mjs';

export const GNEWS_FAST = 8 * 60_000, GNEWS_SLOW = 15 * 60_000, FINLIGHT_FAST = 5 * 60_000, FINLIGHT_SLOW = 10 * 60_000;
export const gnewsEvery = now => (inSession(now) ? GNEWS_FAST : GNEWS_SLOW);
export const finlightEvery = now => (inSession(now) ? FINLIGHT_FAST : FINLIGHT_SLOW);

// DART new filings (list.json, up to 10 pages a check): every 10 minutes from 07:00 to before 20:00 KST, when almost all
// filings are made (pre-market filings start around 07:00), and every 30 minutes otherwise. About 104 checks a day,
// at most about 1,040 calls, far below the OpenDART daily limit.
export const DART_FAST = 10 * 60_000, DART_SLOW = 30 * 60_000;
export const dartEvery = now => { const d = new Date(now + 9 * 3600_000), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 7 * 60 && m < 20 * 60 ? DART_FAST : DART_SLOW; };
