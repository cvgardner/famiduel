// Anonymous play stats (Chris, 23 Dec 2026: "I'd need to know stickiness, retention, and
// hopefully be able to calculate LTV of a user or ARPU ... and enough to tweak those levers").
// Pure rules only: who this phone is (a random id, never a name), when a session starts,
// what each event carries and how events are bundled for the server. engine/telemetry.ts sends them.
// What is sent and why: docs/telemetry.md. Player names, scores and history never leave the phone.

export type Prop = string | number | boolean | null;
export type Props = Record<string, Prop>;
export type QueuedEvent = { event: string; at: number; props: Props };

export type TelemetryState = {
  /** A random id made on this phone. Not the advertising id, not the IDFV, not linked to anyone. */
  id: string;
  /** When this phone first opened a build with stats (the install, when `installKnown`). */
  installedAt: number;
  /** False for players who had the app before stats existed: their install day is unknown. */
  installKnown: boolean;
  /** Sessions started so far (1 = the first). */
  sessions: number;
  /** When the current session started. */
  sessionAt: number;
  /** Last time the app was on screen (a session ends after SESSION_GAP_MS away). */
  lastActiveAt: number;
  /** Events not yet accepted by the server (kept across launches, so offline play still counts). */
  queue: QueuedEvent[];
};

const DAY = 24 * 60 * 60 * 1000;
/** Away this long (app in the background or closed) and coming back is a new session. */
export const SESSION_GAP_MS = 30 * 60 * 1000;
/** Oldest events drop first past this many unsent (a phone offline for weeks). */
export const QUEUE_CAP = 400;
/** Send once this many events are waiting (otherwise on a timer and when the app leaves the screen). */
export const FLUSH_AT = 20;
/**
 * A bundle's events JSON stays under this many characters: the collecting endpoint
 * (palworldcardsonline.com's POST /api/telemetry) truncates a request's props past 2,048.
 */
export const BUNDLE_CHARS = 1800;

/** Every event name the app sends (docs/telemetry.md explains each). */
export const EVENTS = [
  'app_open',
  'app_pause',
  'match_start',
  'match_end',
  'ad_shown',
  'ad_impression',
  'ad_missed',
  'settings_open',
  'remove_ads_tap',
  'purchase',
  'restore',
] as const;
export type EventName = (typeof EVENTS)[number];

export function freshState(id: string, now: number, installKnown: boolean): TelemetryState {
  return { id, installedAt: now, installKnown, sessions: 0, sessionAt: now, lastActiveAt: now, queue: [] };
}

/** A saved state, or null when it is missing or broken (then a new id is made). */
export function readState(raw: string | null): TelemetryState | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<TelemetryState>;
    if (typeof s.id !== 'string' || !s.id || typeof s.installedAt !== 'number') return null;
    return {
      id: s.id,
      installedAt: s.installedAt,
      installKnown: s.installKnown !== false,
      sessions: Number(s.sessions) || 0,
      sessionAt: Number(s.sessionAt) || s.installedAt,
      lastActiveAt: Number(s.lastActiveAt) || s.installedAt,
      queue: Array.isArray(s.queue) ? s.queue.filter((e) => e && typeof e.event === 'string' && typeof e.at === 'number').slice(-QUEUE_CAP) : [],
    };
  } catch {
    return null;
  }
}

/** Whole days since install: 0 on the install day's first 24 hours, 1 the next, and so on. */
export function dayN(installedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - installedAt) / DAY));
}

/** The calendar day (UTC) of a time, as YYYY-MM-DD: the cohort an install belongs to. */
export function utcDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

/** Coming back after this long away starts a new session. */
export function isNewSession(s: TelemetryState, now: number): boolean {
  return s.sessions === 0 || now - s.lastActiveAt >= SESSION_GAP_MS;
}

/** Start a session: bumps the count. Returns the app_open properties. */
export function startSession(s: TelemetryState, now: number, launch: 'cold' | 'resume'): Props {
  const away = s.sessions === 0 ? null : Math.round((now - s.lastActiveAt) / 60000);
  s.sessions++;
  s.sessionAt = now;
  s.lastActiveAt = now;
  return { launch, first_open: s.sessions === 1, minutes_away: away };
}

/** Add an event; the oldest unsent ones drop past QUEUE_CAP. */
export function enqueue(s: TelemetryState, event: EventName, props: Props, now: number, common: Props): void {
  s.queue.push({ event, at: now, props: { ...common, ...props } });
  if (s.queue.length > QUEUE_CAP) s.queue.splice(0, s.queue.length - QUEUE_CAP);
}

/** Properties stamped on every event when it happens (so day_n is the day it happened). */
export function commonProps(s: TelemetryState, now: number, extra: Props = {}): Props {
  return {
    day_n: dayN(s.installedAt, now),
    session_n: s.sessions,
    ...extra,
  };
}

/** Ad revenue in whole currency units from AdMob's micros (1,000,000 micros = 1 unit). */
export function fromMicros(micros: number): number {
  return Math.round(micros) / 1e6;
}

/** The fields every bundle carries once: who and on what (never a name or a location). */
export type BundleHead = { id: string; install_day: string; install_known: boolean; platform: string; lang: string; app_version: string };

/**
 * Packs queued events into request bodies for POST /api/telemetry ({event, props}): each body
 * is one "famiduel" event whose props hold the head and a list of [name, time ms, props] under
 * BUNDLE_CHARS. Returns each body with how many queued events it covers (in order). An event
 * too big to fit even alone is dropped (counted, never sent).
 */
export function packBundles(head: BundleHead, events: readonly QueuedEvent[], max = BUNDLE_CHARS): { body: string; count: number }[] {
  const out: { body: string; count: number }[] = [];
  const headJson = JSON.stringify({ v: 1, ...head });
  let items: string[] = [];
  let count = 0;
  let size = headJson.length + 8;
  const close = () => {
    if (!count) return;
    out.push({ body: `{"event":"famiduel","props":${headJson.slice(0, -1)},"e":[${items.join(',')}]}}`, count });
    items = [];
    count = 0;
    size = headJson.length + 8;
  };
  for (const e of events) {
    const item = JSON.stringify([e.event, e.at, e.props]);
    if (headJson.length + 8 + item.length > max) {
      // Can never fit: skip it, but it still counts as handled so the queue moves on.
      if (count) close();
      out.push({ body: '', count: 1 });
      continue;
    }
    if (size + item.length + 1 > max) close();
    items.push(item);
    count++;
    size += item.length + 1;
  }
  close();
  return out;
}

/** Reads one bundle back (scripts/metrics.ts): the head and its events. */
export function unpackBundle(props: string): { head: BundleHead; events: QueuedEvent[] } | null {
  try {
    const p = JSON.parse(props) as Partial<BundleHead> & { e?: [string, number, Props][] };
    if (typeof p.id !== 'string' || !Array.isArray(p.e)) return null;
    const { e, ...head } = p;
    return { head: head as BundleHead, events: e.filter((x) => Array.isArray(x) && typeof x[0] === 'string').map(([event, at, props]) => ({ event, at: Number(at), props: props ?? {} })) };
  } catch {
    return null;
  }
}
