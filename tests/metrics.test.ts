import { describe, expect, it } from 'vitest';
import { computeMetrics, expectedActiveDays, fitPowerLaw, reportMarkdown, rowsFromExport, type Row } from '../src/core/metrics';
import { packBundles } from '../src/core/telemetry';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 24, 12);
const NOW = Date.UTC(2027, 0, 31);

/** One phone: install on day 0, then active on `days`; each active day has a session, a match, and maybe an ad. */
function phone(n: number, days: number[], opts: { adValue?: number; buy?: boolean; installDay?: string; known?: boolean } = {}): Row[] {
  const id = `p${n}`;
  const rows: Row[] = [];
  const base = { install_day: opts.installDay ?? '2026-12-24', install_known: opts.known ?? true };
  days.forEach((d, i) => {
    const t = T0 + d * DAY;
    rows.push({ id, event: 'app_open', t, props: { ...base, day_n: d, session_n: i + 1 } });
    rows.push({ id, event: 'match_end', t: t + 60_000, props: { ...base, day_n: d, session_n: i + 1, game: d % 2 ? 'sumo' : 'airhockey', seats: 'duel', outcome: 'done', duration_s: 90 } });
    rows.push({ id, event: 'app_pause', t: t + 300_000, props: { ...base, day_n: d, session_n: i + 1, session_s: 300 } });
    if (opts.adValue) rows.push({ id, event: 'ad_impression', t: t + 120_000, props: { ...base, day_n: d, value: opts.adValue, currency: 'USD', precision: 1 } });
  });
  if (opts.buy) rows.push({ id, event: 'purchase', t: T0 + 1000, props: { ...base, day_n: 0, value: 4.99, currency: 'USD' } });
  return rows;
}

describe('metrics', () => {
  const rows: Row[] = [
    ...phone(1, [0, 1, 2, 7], { adValue: 0.01 }),
    ...phone(2, [0, 1, 7], { adValue: 0.01 }),
    ...phone(3, [0, 1], { buy: true }),
    ...phone(4, [0, 1]),
    ...phone(5, [0]),
    ...phone(6, [0]),
    ...phone(7, [0]),
    ...phone(8, [0]),
    ...phone(9, [0]),
    ...phone(10, [0]),
    ...phone(11, [3], { known: false, installDay: '2026-12-27' }),
  ];
  const r = computeMetrics(rows, { now: NOW, spend: { amount: 20, from: '2026-12-24', to: '2026-12-24' } });

  it('counts measured installs and leaves phones from before stats out of cohorts', () => {
    expect(r.users).toBe(11);
    expect(r.knownInstalls).toBe(10);
    expect(r.installsByDay).toEqual([{ day: '2026-12-24', installs: 10 }]);
  });

  it('day N retention is the share of the cohort active on exactly day N', () => {
    const byDay = Object.fromEntries(r.retention.map((x) => [x.day, x.rate]));
    expect(byDay[1]).toBeCloseTo(0.4);
    expect(byDay[2]).toBeCloseTo(0.1);
    expect(byDay[3]).toBe(0);
    expect(byDay[7]).toBeCloseTo(0.2);
    expect(r.cameBack).toBeCloseTo(0.4);
  });

  it('revenue: ads in full, purchases after Apple, per install by day', () => {
    expect(r.ads.revenue).toBeCloseTo(0.07);
    expect(r.iap.gross).toBeCloseTo(4.99);
    expect(r.iap.net).toBeCloseTo(4.2415);
    expect(r.revenue.total).toBeCloseTo(4.3115);
    const ltv = Object.fromEntries(r.ltvByDay.map((x) => [x.day, x.value]));
    expect(ltv[0]).toBeCloseTo((0.02 + 4.2415) / 10);
    expect(ltv[7]).toBeCloseTo(4.3115 / 10);
    // 18 active phone-days in all (17 measured + 1 from the older phone).
    expect(r.revenue.arpdau).toBeCloseTo(4.3115 / 18);
  });

  it('engagement: sessions, session length, games', () => {
    expect(r.avgSessionMinutes).toBeCloseTo(5);
    expect(r.matchesPerSession).toBe(1);
    expect(r.games[0].game).toBe('airhockey');
    expect(r.games.find((g) => g.game === 'sumo')!.repeatPlayers).toBe(2);
  });

  it('CAC, LTV/CAC and payback from the spend', () => {
    expect(r.cac!.installs).toBe(10);
    expect(r.cac!.cac).toBeCloseTo(2);
    expect(r.cac!.paybackDay).toBeNull();
    expect(r.projection).not.toBeNull();
    expect(r.cac!.ltvToCac).toBeCloseTo(r.projection!.ltv! / 2);
    const md = reportMarkdown(r, '2027-01-31');
    expect(md).toContain('CAC $2.00');
    expect(md).toContain('| D1 | 40.0% | 10 |');
  });

  it('a cohort too young for day N is left out of day N', () => {
    const young = computeMetrics(phone(1, [0]), { now: T0 + DAY / 2 });
    expect(young.retention.every((x) => x.rate === null)).toBe(true);
    expect(young.projection).toBeNull();
  });

  it('fits a power-law retention curve', () => {
    const f = fitPowerLaw([
      { day: 1, rate: 0.4 },
      { day: 7, rate: 0.4 * 7 ** -0.6 },
    ])!;
    expect(f.a).toBeCloseTo(0.4);
    expect(f.b).toBeCloseTo(0.6);
    expect(expectedActiveDays({ a: 0, b: 1 }, 180)).toBe(1);
    expect(expectedActiveDays({ a: 1, b: 0 }, 30)).toBe(30);
  });

  it('reads the server export back into rows', () => {
    const head = { id: 'abc', install_day: '2026-12-24', install_known: true, platform: 'iphone', lang: 'en-US', app_version: '1.1.3 (1)' };
    const [b] = packBundles(head, [{ event: 'app_open', at: T0, props: { day_n: 0, session_n: 1 } }]);
    const exported = [{ ts: 1, props: JSON.stringify(JSON.parse(b.body).props) }, { ts: 2, props: 'not json' }];
    expect(rowsFromExport(exported)).toEqual([{ id: 'abc', event: 'app_open', t: T0, props: { v: 1, install_day: '2026-12-24', install_known: true, platform: 'iphone', lang: 'en-US', app_version: '1.1.3 (1)', day_n: 0, session_n: 1 } }]);
  });
});
