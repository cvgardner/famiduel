import { describe, expect, it } from 'vitest';
import { QUEUE_CAP, SESSION_GAP_MS, dayN, enqueue, freshState, isNewSession, packBundles, unpackBundle, readState, BUNDLE_CHARS, startSession, utcDay, fromMicros } from '../src/core/telemetry';
import { MemorySink, Stats, type StatsSink } from '../src/engine/telemetry';

class MemStorage implements Storage {
  m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

const T0 = Date.UTC(2026, 11, 24, 10, 0, 0);
const H = 3600_000;
type Sent = { event: string; at: number; properties: Record<string, unknown> };
const events = (sink: StatsSink): Sent[] =>
  (sink as MemorySink).bodies.flatMap((b) => {
    const body = JSON.parse(b) as { event: string; props: unknown };
    expect(body.event).toBe('famiduel');
    const u = unpackBundle(JSON.stringify(body.props))!;
    return u.events.map((e) => ({ event: e.event, at: e.at, properties: { ...u.head, ...e.props } }));
  });

function make(opts: { existing?: boolean; storage?: MemStorage; sink?: StatsSink; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: T0 };
  const sink = opts.sink ?? new MemorySink();
  const storage = opts.storage ?? new MemStorage();
  let removed = false;
  const stats = new Stats(sink, { existingPlayer: !!opts.existing, adsRemoved: () => removed }, storage, () => clock.t, () => 'id-1');
  return { stats, sink, storage, clock, setRemoved: (v: boolean) => (removed = v) };
}

describe('telemetry rules', () => {
  it('counts whole days since install and the UTC install day', () => {
    expect(dayN(T0, T0)).toBe(0);
    expect(dayN(T0, T0 + 23.9 * H)).toBe(0);
    expect(dayN(T0, T0 + 24 * H)).toBe(1);
    expect(dayN(T0, T0 + 7 * 24 * H + 1)).toBe(7);
    expect(dayN(T0, T0 - H)).toBe(0);
    expect(utcDay(T0)).toBe('2026-12-24');
  });

  it('a session starts on first open and after 30 minutes away, not before', () => {
    const s = freshState('a', T0, true);
    expect(isNewSession(s, T0)).toBe(true);
    expect(startSession(s, T0, 'cold')).toEqual({ launch: 'cold', first_open: true, minutes_away: null });
    expect(isNewSession(s, T0 + SESSION_GAP_MS - 1)).toBe(false);
    expect(isNewSession(s, T0 + SESSION_GAP_MS)).toBe(true);
    expect(startSession(s, T0 + 2 * H, 'resume')).toEqual({ launch: 'resume', first_open: false, minutes_away: 120 });
    expect(s.sessions).toBe(2);
  });

  it('drops the oldest events past the cap', () => {
    const s = freshState('a', T0, true);
    for (let i = 0; i < QUEUE_CAP + 5; i++) enqueue(s, 'match_start', { i }, T0 + i, {});
    expect(s.queue).toHaveLength(QUEUE_CAP);
    expect(s.queue[0].props.i).toBe(5);
  });

  it('reads back a saved state and rejects a broken one', () => {
    const s = freshState('abc', T0, false);
    expect(readState(JSON.stringify(s))).toEqual(s);
    expect(readState('{')).toBeNull();
    expect(readState(JSON.stringify({ id: '' }))).toBeNull();
    expect(readState(null)).toBeNull();
  });

  const head = { id: 'id-9', install_day: '2026-12-24', install_known: true, platform: 'iphone', lang: 'en-US', app_version: '1.1.3 (1)' };

  it('packs events into famiduel bundles that fit the endpoint and read back in order', () => {
    const evs = Array.from({ length: 60 }, (_, i) => ({ event: 'match_end', at: T0 + i, props: { game: 'airhockey', seats: 'duel', outcome: 'done', duration_s: 95, day_n: 0, session_n: 1, ads_removed: false } }));
    const bundles = packBundles(head, evs);
    expect(bundles.length).toBeGreaterThan(1);
    expect(bundles.reduce((n, b) => n + b.count, 0)).toBe(60);
    const back = bundles.flatMap((b) => {
      const body = JSON.parse(b.body);
      expect(body.event).toBe('famiduel');
      expect(JSON.stringify(body.props).length).toBeLessThanOrEqual(BUNDLE_CHARS);
      const u = unpackBundle(JSON.stringify(body.props))!;
      expect(u.head).toMatchObject(head);
      return u.events;
    });
    expect(back).toEqual(evs);
  });

  it('drops an event too big to ever fit, without blocking the rest', () => {
    const big = { event: 'match_end', at: T0, props: { game: 'x'.repeat(3000) } };
    const ok = { event: 'app_open', at: T0 + 1, props: {} };
    const b = packBundles(head, [big, ok]);
    expect(b.map((x) => [x.body === '', x.count])).toEqual([
      [true, 1],
      [false, 1],
    ]);
  });

  it('turns AdMob micros into currency units', () => {
    expect(fromMicros(4321)).toBe(0.004321);
    expect(fromMicros(1_000_000)).toBe(1);
  });
});

describe('Stats', () => {
  it('opens a session at start and stamps day, session and ads-removed on each event', async () => {
    const { stats, sink, clock, setRemoved } = make();
    stats.start();
    stats.stop();
    clock.t += 25 * H;
    setRemoved(true);
    stats.track('match_start', { game: 'airhockey' });
    await stats.flush();
    const [open, match] = events(sink);
    expect(open.event).toBe('app_open');
    expect(open.properties).toMatchObject({ id: 'id-1', first_open: true, day_n: 0, session_n: 1, install_day: '2026-12-24', install_known: true, ads_removed: false });
    expect(match.properties).toMatchObject({ game: 'airhockey', day_n: 1, ads_removed: true });
    expect(stats.state.queue).toHaveLength(0);
  });

  it('a phone that played before stats existed has an unknown install day', () => {
    const { stats } = make({ existing: true });
    expect(stats.state.installKnown).toBe(false);
  });

  it('keeps events when the send fails and sends them later; the id survives a relaunch', async () => {
    let up = false;
    const mem = new MemorySink();
    const flaky: StatsSink = { send: async (b) => (up ? mem.send(b) : false) };
    const storage = new MemStorage();
    const clock = { t: T0 };
    const a = make({ sink: flaky, storage, clock });
    a.stats.start();
    a.stats.stop();
    await a.stats.flush();
    expect(a.stats.state.queue).toHaveLength(1);
    // Relaunch the next day, now online.
    clock.t += 24 * H;
    up = true;
    const b = new Stats(flaky, { existingPlayer: true, adsRemoved: () => false }, storage, () => clock.t, () => 'other-id');
    expect(b.state.id).toBe('id-1');
    expect(b.state.installKnown).toBe(true);
    b.start();
    b.stop();
    await b.flush();
    const sent = events(mem);
    expect(sent.map((e) => [e.event, e.properties.session_n, e.properties.day_n])).toEqual([
      ['app_open', 1, 0],
      ['app_open', 2, 1],
    ]);
  });

  it('pause notes the session length once; a quick return is the same session, a long one a new session', async () => {
    const { stats, sink, clock } = make();
    stats.start();
    stats.stop();
    clock.t += 90_000;
    stats.pause();
    stats.pause();
    clock.t += 60_000;
    stats.resume();
    clock.t += 60_000;
    stats.pause();
    clock.t += 2 * H;
    stats.resume();
    await stats.flush();
    expect(events(sink).map((e) => `${e.event}:${e.properties.session_n}:${e.properties.session_s ?? ''}`)).toEqual([
      'app_open:1:',
      'app_pause:1:90',
      'app_pause:1:210',
      'app_open:2:',
    ]);
  });
});
