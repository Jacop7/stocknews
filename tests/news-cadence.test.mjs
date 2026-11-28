// News discovery cadence (workers/ai-processing/runtime/cadence.mjs): faster inside 08:10–20:00 KST, and a whole day of
// passes stays inside the GNews 900 cap (6 requests a pass) and, at one request a pass, the Finlight 300 cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gnewsEvery, finlightEvery, dartEvery, DART_FAST, DART_SLOW, GNEWS_FAST, GNEWS_SLOW, FINLIGHT_FAST, FINLIGHT_SLOW } from '../workers/ai-processing/runtime/cadence.mjs';
import { startGnewsLoop, MAX_PER_DAY } from '../workers/ai-processing/runtime/gnews.mjs';

const at = kst => Date.parse('2026-11-30T' + kst + ':00+09:00');
const passes = (every, start) => { let n = 0; for (let t = start; t < start + 86400000; t += every(t)) n++; return n; };

test('the fast pace applies from 08:10 to before 20:00 KST only', () => {
  assert.equal(gnewsEvery(at('08:05')), GNEWS_SLOW); assert.equal(gnewsEvery(at('08:10')), GNEWS_FAST);
  assert.equal(gnewsEvery(at('19:55')), GNEWS_FAST); assert.equal(gnewsEvery(at('20:00')), GNEWS_SLOW);
  assert.equal(finlightEvery(at('12:00')), FINLIGHT_FAST); assert.equal(finlightEvery(at('03:00')), FINLIGHT_SLOW);
});

test('a whole day stays inside the request caps', () => {
  for (const start of [at('00:00'), at('08:09'), at('19:59')]) {
    assert.ok(passes(gnewsEvery, start) * 6 <= MAX_PER_DAY, 'GNews ' + passes(gnewsEvery, start) * 6);
    assert.ok(passes(finlightEvery, start) <= 300, 'Finlight ' + passes(finlightEvery, start));
  }
});

test('the loop asks for the interval again after every pass', async () => {
  const stop = new AbortController(), waits = []; let asked = 0;
  const loop = startGnewsLoop({ client: { pass: async () => ({ entries: [], requestsToday: 1, slots: [] }) }, record: () => ({}), log: () => {}, signal: stop.signal,
    sleep: async ms => { waits.push(ms); if (waits.length === 3) stop.abort(); }, every: () => (++asked % 2 ? GNEWS_FAST : GNEWS_SLOW) });
  await loop;
  assert.deepEqual(waits, [GNEWS_FAST, GNEWS_SLOW, GNEWS_FAST]);
});

test('DART checks every 10 minutes from 07:00 to before 20:00 KST, every 30 otherwise', () => {
  assert.equal(dartEvery(at('06:55')), DART_SLOW); assert.equal(dartEvery(at('07:00')), DART_FAST);
  assert.equal(dartEvery(at('19:59')), DART_FAST); assert.equal(dartEvery(at('20:00')), DART_SLOW);
  assert.ok(passes(dartEvery, at('00:00')) * 10 <= 2000, 'at most 10 pages a check stays far below the OpenDART limit');
});
