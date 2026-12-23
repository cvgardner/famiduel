// The business numbers from the anonymous stats (core/telemetry.ts): retention, stickiness,
// revenue per user and lifetime value, and how they compare with what an install costs.
// Pure: rows in, a report out. scripts/metrics.ts fetches the rows from PostHog and prints it.
// The formulas are explained in docs/telemetry.md.

import { unpackBundle } from './telemetry';

export type Row = { id: string; event: string; t: number; props: Record<string, unknown> };

/** The server export ({ts, props}[] of 'famiduel' bundles) as one row per event. */
export function rowsFromExport(raw: unknown): Row[] {
  const rows: Row[] = [];
  for (const r of (Array.isArray(raw) ? raw : []) as { props?: unknown }[]) {
    const props = typeof r?.props === 'string' ? r.props : JSON.stringify(r?.props ?? null);
    const b = unpackBundle(props);
    if (!b) continue;
    const { id, ...head } = b.head;
    for (const e of b.events) rows.push({ id, event: e.event, t: e.at, props: { ...head, ...e.props } });
  }
  return rows;
}

export type MetricsOptions = {
  /** "Now" for deciding which cohorts are old enough to count for day N. */
  now: number;
  /** Share of an in-app purchase that reaches you after Apple's cut (Small Business Program: 0.85). */
  iapShare?: number;
  /** Ad spend for the installs from `from` to `to` (UTC days, inclusive): gives CAC and LTV/CAC. */
  spend?: { amount: number; from: string; to: string };
  /** Days to project lifetime value over. */
  horizon?: number;
};

export const RETENTION_DAYS = [1, 2, 3, 7, 14, 30] as const;
export const LTV_DAYS = [0, 1, 3, 7, 14, 30, 60, 90] as const;

const DAY = 86_400_000;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`);

type User = { id: string; cc: string; installDay: string; installAt: number; known: boolean; days: Set<number>; revenueByDay: Map<number, number> };

export type GameLine = { game: string; matches: number; players: number; repeatPlayers: number; quitRate: number; avgMinutes: number };

export type Report = {
  users: number;
  knownInstalls: number;
  installsByDay: { day: string; installs: number }[];
  /** Measured installs by country (the server's `cc`, looked up from the IP on arrival). */
  countries: Record<string, number>;
  /** Day N retention over cohorts old enough: share active on exactly day N. */
  retention: { day: number; rate: number | null; cohort: number }[];
  /** Share of installs that came back on any later day (old enough: installed 1+ day ago). */
  cameBack: number | null;
  /** Average daily active users over the last 7 and 30 days, and DAU/MAU (30 days). */
  dau7: number;
  dau30: number;
  mau30: number;
  stickiness: number | null;
  sessionsPerUserDay: number | null;
  avgSessionMinutes: number | null;
  matchesPerSession: number | null;
  seats: Record<string, number>;
  games: GameLine[];
  ads: { shown: number; impressions: number; missed: number; revenue: number; otherCurrency: number; ecpm: number | null; perDau: number | null };
  iap: { purchases: number; payers: number; gross: number; net: number; conversion: number | null; settingsOpens: number; taps: number };
  revenue: { total: number; arpdau: number | null; arpu: number | null };
  /** Average revenue per install by day N after install, over cohorts old enough. */
  ltvByDay: { day: number; value: number | null; cohort: number }[];
  /** Retention curve fit R(d) = a * d^-b, and the lifetime value it projects. */
  projection: { a: number; b: number; activeDays: number; ltv: number | null; horizon: number } | null;
  cac: { spend: number; installs: number; cac: number | null; ltvToCac: number | null; paybackDay: number | null } | null;
  notes: string[];
};

/** Least squares fit of log R = log a - b log d over points with R > 0. */
export function fitPowerLaw(points: { day: number; rate: number }[]): { a: number; b: number } | null {
  const p = points.filter((x) => x.day >= 1 && x.rate > 0);
  if (p.length === 0) return null;
  if (p.length === 1) return { a: p[0].rate, b: 0.5 }; // one point: assume a typical mobile decay shape
  const xs = p.map((x) => Math.log(x.day));
  const ys = p.map((x) => Math.log(x.rate));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
  }
  const slope = sxx ? sxy / sxx : -0.5;
  return { a: Math.min(1, Math.exp(my - slope * mx)), b: Math.max(0, -slope) };
}

/** Expected active days in the first `horizon` days: day 0 counts 1, then the fitted curve. */
export function expectedActiveDays(fit: { a: number; b: number }, horizon: number): number {
  let sum = 1;
  for (let d = 1; d < horizon; d++) sum += Math.min(1, fit.a * d ** -fit.b);
  return sum;
}

export function computeMetrics(rows: readonly Row[], opts: MetricsOptions): Report {
  const iapShare = opts.iapShare ?? 0.85;
  const horizon = opts.horizon ?? 180;
  const today = utcDay(opts.now);
  const notes: string[] = [];
  const users = new Map<string, User>();
  const sorted = [...rows].sort((a, b) => a.t - b.t);

  const seats: Record<string, number> = {};
  const games = new Map<string, { matches: number; quits: number; seconds: number; finished: number; players: Map<string, Set<string>> }>();
  let sessions = 0;
  let sessionSeconds = 0;
  let sessionsTimed = 0;
  const sessionLen = new Map<string, number>();
  let matches = 0;
  const ads = { shown: 0, impressions: 0, missed: 0, revenue: 0, otherCurrency: 0 };
  const iap = { purchases: 0, payers: new Set<string>(), gross: 0, settingsOpens: 0, taps: 0 };
  const activeByDay = new Map<string, Set<string>>();

  for (const r of sorted) {
    const p = r.props;
    let u = users.get(r.id);
    if (!u) {
      const installDay = str(p.install_day) ?? utcDay(r.t);
      u = { id: r.id, cc: str(p.cc) ?? '?', installDay, installAt: dayStart(installDay), known: p.install_known !== false, days: new Set(), revenueByDay: new Map() };
      users.set(r.id, u);
    }
    const dn = num(p.day_n) ?? Math.max(0, Math.floor((r.t - u.installAt) / DAY));
    u.days.add(dn);
    const day = utcDay(r.t);
    if (!activeByDay.has(day)) activeByDay.set(day, new Set());
    activeByDay.get(day)!.add(r.id);
    const addRevenue = (v: number) => u!.revenueByDay.set(dn, (u!.revenueByDay.get(dn) ?? 0) + v);
    const sessionKey = `${r.id}#${num(p.session_n) ?? 0}`;

    switch (r.event) {
      case 'app_open':
        sessions++;
        break;
      case 'app_pause': {
        const s = num(p.session_s);
        if (s !== null) sessionLen.set(sessionKey, Math.max(sessionLen.get(sessionKey) ?? 0, s));
        break;
      }
      case 'match_end': {
        const g = str(p.game) ?? '?';
        const line = games.get(g) ?? { matches: 0, quits: 0, seconds: 0, finished: 0, players: new Map() };
        games.set(g, line);
        line.matches++;
        if (p.outcome === 'quit' || p.outcome === 'restart') line.quits++;
        else {
          line.finished++;
          line.seconds += num(p.duration_s) ?? 0;
        }
        if (!line.players.has(r.id)) line.players.set(r.id, new Set());
        line.players.get(r.id)!.add(day);
        if (p.outcome === 'done') {
          matches++;
          const s = str(p.seats) ?? '?';
          seats[s] = (seats[s] ?? 0) + 1;
        }
        break;
      }
      case 'ad_shown':
        ads.shown++;
        break;
      case 'ad_missed':
        ads.missed++;
        break;
      case 'ad_impression': {
        ads.impressions++;
        const v = num(p.value) ?? 0;
        if ((str(p.currency) ?? 'USD') === 'USD') {
          ads.revenue += v;
          addRevenue(v);
        } else ads.otherCurrency++;
        break;
      }
      case 'purchase': {
        iap.purchases++;
        iap.payers.add(r.id);
        const v = num(p.value) ?? 4.99;
        if ((str(p.currency) ?? 'USD') !== 'USD') notes.push(`A purchase in ${String(p.currency)} counted at face value as USD.`);
        iap.gross += v;
        addRevenue(v * iapShare);
        break;
      }
      case 'settings_open':
        iap.settingsOpens++;
        break;
      case 'remove_ads_tap':
        iap.taps++;
        break;
    }
  }
  for (const s of sessionLen.values()) {
    sessionSeconds += s;
    sessionsTimed++;
  }
  if (ads.otherCurrency) notes.push(`${ads.otherCurrency} ad impressions reported in another currency were left out of revenue (AdMob normally reports USD).`);

  const all = [...users.values()];
  const known = all.filter((u) => u.known);
  const installs = new Map<string, number>();
  for (const u of known) installs.set(u.installDay, (installs.get(u.installDay) ?? 0) + 1);
  const ageDays = (u: User) => Math.floor((dayStart(today) - u.installAt) / DAY);

  const retention = RETENTION_DAYS.map((d) => {
    const cohort = known.filter((u) => ageDays(u) > d);
    return { day: d, cohort: cohort.length, rate: cohort.length ? cohort.filter((u) => u.days.has(d)).length / cohort.length : null };
  });
  const old = known.filter((u) => ageDays(u) >= 1);
  const cameBack = old.length ? old.filter((u) => [...u.days].some((d) => d >= 1)).length / old.length : null;

  // Daily actives over full days only (today is partial).
  const lastDays = (n: number) => Array.from({ length: n }, (_, i) => utcDay(dayStart(today) - (i + 1) * DAY));
  const avgDau = (n: number) => lastDays(n).reduce((s, d) => s + (activeByDay.get(d)?.size ?? 0), 0) / n;
  const mauSet = new Set<string>();
  for (const d of lastDays(30)) for (const id of activeByDay.get(d) ?? []) mauSet.add(id);
  const dau30 = avgDau(30);
  const userDays = [...activeByDay.values()].reduce((s, x) => s + x.size, 0);

  const gameLines: GameLine[] = [...games.entries()]
    .map(([game, g]) => ({
      game,
      matches: g.matches,
      players: g.players.size,
      repeatPlayers: [...g.players.values()].filter((days) => days.size >= 2).length,
      quitRate: g.matches ? g.quits / g.matches : 0,
      avgMinutes: g.finished ? g.seconds / g.finished / 60 : 0,
    }))
    .sort((a, b) => b.matches - a.matches);

  const total = ads.revenue + iap.gross * iapShare;
  const arpdau = userDays ? total / userDays : null;

  const ltvByDay = LTV_DAYS.map((d) => {
    const cohort = known.filter((u) => ageDays(u) > d);
    if (!cohort.length) return { day: d, value: null, cohort: 0 };
    let sum = 0;
    for (const u of cohort) for (const [dn, v] of u.revenueByDay) if (dn <= d) sum += v;
    return { day: d, value: sum / cohort.length, cohort: cohort.length };
  });

  const fit = fitPowerLaw(retention.filter((r) => r.rate !== null).map((r) => ({ day: r.day, rate: r.rate! })));
  let projection: Report['projection'] = null;
  if (fit) {
    const activeDays = expectedActiveDays(fit, horizon);
    projection = { ...fit, activeDays, horizon, ltv: arpdau === null ? null : arpdau * activeDays };
  } else notes.push('No retention yet (no install is a day old with a return visit), so no lifetime projection.');

  let cac: Report['cac'] = null;
  if (opts.spend) {
    const { amount, from, to } = opts.spend;
    const n = known.filter((u) => u.installDay >= from && u.installDay <= to).length;
    const c = n ? amount / n : null;
    let paybackDay: number | null = null;
    if (c !== null) for (const l of ltvByDay) if (l.value !== null && l.value >= c) {
      paybackDay = l.day;
      break;
    }
    cac = { spend: amount, installs: n, cac: c, ltvToCac: c && projection?.ltv != null ? projection.ltv / c : null, paybackDay };
  }
  if (known.length < 100) notes.push(`Only ${known.length} measured installs: treat every rate as rough (a few people change it a lot).`);

  return {
    users: all.length,
    knownInstalls: known.length,
    countries: known.reduce<Record<string, number>>((m, u) => ((m[u.cc] = (m[u.cc] ?? 0) + 1), m), {}),
    installsByDay: [...installs.entries()].sort().map(([day, n]) => ({ day, installs: n })),
    retention,
    cameBack,
    dau7: avgDau(7),
    dau30,
    mau30: mauSet.size,
    stickiness: mauSet.size ? dau30 / mauSet.size : null,
    sessionsPerUserDay: userDays ? sessions / userDays : null,
    avgSessionMinutes: sessionsTimed ? sessionSeconds / sessionsTimed / 60 : null,
    matchesPerSession: sessions ? matches / sessions : null,
    seats,
    games: gameLines,
    ads: { ...ads, ecpm: ads.impressions ? (ads.revenue / ads.impressions) * 1000 : null, perDau: userDays ? ads.impressions / userDays : null },
    iap: { purchases: iap.purchases, payers: iap.payers.size, gross: iap.gross, net: iap.gross * iapShare, conversion: all.length ? iap.payers.size / all.length : null, settingsOpens: iap.settingsOpens, taps: iap.taps },
    revenue: { total, arpdau, arpu: all.length ? total / all.length : null },
    ltvByDay,
    projection,
    cac,
    notes,
  };
}

const pct = (v: number | null) => (v === null ? '–' : `${(v * 100).toFixed(1)}%`);
const usd = (v: number | null, dp = 2) => (v === null ? '–' : `$${v.toFixed(dp)}`);
const n2 = (v: number | null) => (v === null ? '–' : v.toFixed(2));

/** The report as Markdown, for the terminal or a shared file. */
export function reportMarkdown(r: Report, generated: string): string {
  const L: string[] = [];
  L.push(`# FamiDuel metrics (${generated})`, '');
  L.push(`Measured installs: **${r.knownInstalls}** (phones seen: ${r.users}; the rest had the app before stats).`, '');
  const cc = Object.entries(r.countries).sort((a, b) => b[1] - a[1]);
  if (cc.length) L.push(`By country: ${cc.map(([k, v]) => `${k} ${v}`).join(', ')}`, '');
  L.push('## Retention', '', '| Day | Came back | Cohort |', '|---|---|---|');
  for (const x of r.retention) L.push(`| D${x.day} | ${pct(x.rate)} | ${x.cohort} |`);
  L.push('', `Came back on any later day: ${pct(r.cameBack)}`, '');
  L.push('## Stickiness and engagement', '');
  L.push(`- Daily actives: ${n2(r.dau7)} (7-day avg), ${n2(r.dau30)} (30-day avg); monthly actives ${r.mau30}; DAU/MAU ${pct(r.stickiness)}`);
  L.push(`- Sessions per active day: ${n2(r.sessionsPerUserDay)}; average session ${n2(r.avgSessionMinutes)} min; finished matches per session ${n2(r.matchesPerSession)}`);
  L.push(`- Who plays: ${Object.entries(r.seats).map(([k, v]) => `${k} ${v}`).join(', ') || '–'} (duel = two people, solo = against the bot)`, '');
  L.push('| Game | Matches | Players | Played on 2+ days | Quit/restart | Avg min |', '|---|---|---|---|---|---|');
  for (const g of r.games) L.push(`| ${g.game} | ${g.matches} | ${g.players} | ${g.repeatPlayers} | ${pct(g.quitRate)} | ${g.avgMinutes.toFixed(1)} |`);
  L.push('', '## Revenue', '');
  L.push(`- Ads: ${r.ads.shown} shown, ${r.ads.impressions} paid impressions, ${r.ads.missed} due but not loaded; earned ${usd(r.ads.revenue)}; eCPM ${usd(r.ads.ecpm)}; ads per active day ${n2(r.ads.perDau)}`);
  L.push(`- Remove Ads: ${r.iap.purchases} bought by ${r.iap.payers} phones (${pct(r.iap.conversion)} of phones); ${usd(r.iap.gross)} gross, ${usd(r.iap.net)} after Apple; Settings opened ${r.iap.settingsOpens}, Remove Ads tapped ${r.iap.taps}`);
  L.push(`- Total ${usd(r.revenue.total)}; **ARPDAU ${usd(r.revenue.arpdau, 4)}**; revenue per phone so far ${usd(r.revenue.arpu, 4)}`, '');
  L.push('## Lifetime value', '', '| By day | Revenue per install | Cohort |', '|---|---|---|');
  for (const x of r.ltvByDay) L.push(`| D${x.day} | ${usd(x.value, 4)} | ${x.cohort} |`);
  if (r.projection) {
    const p = r.projection;
    L.push('', `Projection: retention fits R(d) = ${p.a.toFixed(3)} × d^-${p.b.toFixed(2)}, so an install is active on about **${p.activeDays.toFixed(1)} days** in its first ${p.horizon}. LTV ≈ ARPDAU × active days = **${usd(p.ltv, 3)}**.`);
  }
  if (r.cac) {
    const c = r.cac;
    L.push('', '## Ad spend', '', `- Spend ${usd(c.spend)} for ${c.installs} measured installs: **CAC ${usd(c.cac)}**`);
    L.push(`- LTV/CAC ${c.ltvToCac === null ? '–' : c.ltvToCac.toFixed(2)} (above 1 means an install earns back what it cost); paid back by day ${c.paybackDay ?? 'not yet'}`);
  }
  if (r.notes.length) L.push('', '## Notes', '', ...r.notes.map((n) => `- ${n}`));
  return L.join('\n') + '\n';
}
