// News discovery cadence by time of day (owner 2026-11-28: "15분 주기를 더 줄일 수 없니"). During the KR window
// (08:10 to before 20:00 KST, 홈순위-운영개정안 v1.0 §2) the searches run more often; the other hours keep the old pace.
// Budgets, all on the existing plans (no added cost):
//   GNews 6 requests a pass: 710 min / 8 + 730 min / 15 ≈ 89 + 49 passes ≈ 828 a day ≤ the 900 cap (plan 1,000).
//   Finlight 1–2 a pass: 142 + 73 passes ≈ 215–430 a day, held by its own 300 a day and 9,300 per 31 days caps.
//
// Weekend quiet window (owner 2026-11-29: "주말은 줄여도 될 것 같은데 … 미국주식 이슈가 있으니 시간대 조절 필요"):
// from Saturday 10:00 to Sunday 20:00 KST both markets are shut — the US Friday regular session ends at 06:00 KST in
// winter (05:00 in summer) and Nasdaq after-hours trading, where Friday earnings land, at 10:00 KST (09:00 in summer) —
// so GNews and Finlight run every 30 minutes and DART every hour. Saturday before 10:00 keeps the normal clock-based
// pace (night pace until 08:10, then the fast KR-window pace until 10:00) for the US Friday session, its close and
// after-hours; from Sunday 20:00 the normal night pace returns for weekend
// news ahead of Asia's Monday open (US index futures reopen Monday 07:00–08:00 KST, also on the normal pace).
// A wait never runs past Sunday 20:00 (the last one may be shorter than a minute).
// Korean weekday holidays keep the clock-based pace (still inside the caps above).
import { inSession } from './kis.mjs';

export const GNEWS_FAST = 8 * 60_000, GNEWS_SLOW = 15 * 60_000, FINLIGHT_FAST = 5 * 60_000, FINLIGHT_SLOW = 10 * 60_000;
export const QUIET = 30 * 60_000, DART_QUIET = 60 * 60_000;
const hour = 3600_000, day = 24 * hour;
// Minutes since Saturday 00:00 KST, or null outside Saturday/Sunday.
const weekendMinute = now => { const d = new Date(now + 9 * hour), wd = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return wd === 6 ? m : wd === 0 ? 1440 + m : null; };
export const QUIET_START = 10 * 60, QUIET_END = 1440 + 20 * 60; // Saturday 10:00, Sunday 20:00 KST
export const inWeekendQuiet = now => { const m = weekendMinute(now); return m !== null && m >= QUIET_START && m < QUIET_END; };
// Milliseconds until Sunday 20:00 KST from inside the quiet window.
const untilQuietEnd = now => { const d = new Date(now + 9 * hour), sat = d.getUTCDay() === 6 ? 0 : 1;
  const midnight = now + 9 * hour - ((now + 9 * hour) % day); return midnight - 9 * hour + (1 - sat) * day + 20 * hour - now; };
const quietWait = (now, pace) => Math.max(1000, Math.min(pace, untilQuietEnd(now)));

export const gnewsEvery = now => (inWeekendQuiet(now) ? quietWait(now, QUIET) : inSession(now) ? GNEWS_FAST : GNEWS_SLOW);
export const finlightEvery = now => (inWeekendQuiet(now) ? quietWait(now, QUIET) : inSession(now) ? FINLIGHT_FAST : FINLIGHT_SLOW);

// DART new filings (list.json, up to 10 pages a check): every 10 minutes from 07:00 to before 20:00 KST, when almost all
// filings are made (pre-market filings start around 07:00), and every 30 minutes otherwise; every hour in the weekend
// quiet window. About 104 checks on a weekday, at most about 1,040 calls, far below the OpenDART daily limit.
export const DART_FAST = 10 * 60_000, DART_SLOW = 30 * 60_000;
export const dartEvery = now => {
  if (inWeekendQuiet(now)) return quietWait(now, DART_QUIET);
  const d = new Date(now + 9 * hour), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 7 * 60 && m < 20 * 60 ? DART_FAST : DART_SLOW;
};
