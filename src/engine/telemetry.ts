// Sends the anonymous play stats from core/telemetry.ts. Store build only: a plain browser
// (the web playable, tests) sends nothing. `?telemetry` swaps in a stand-in that keeps the
// request bodies in `window.__telemetry` instead of sending them (e2e tests read it).
//
// Where they go: VITE_STATS_URL in `.env.production` (scripts/ios-set-telemetry.sh), an endpoint
// that takes POST {event, props} like palworldcardsonline.com/api/telemetry. No URL = no stats.
// Requests go through Capacitor's native HTTP, so the web view's cross-origin rules don't apply.
import { App } from '@capacitor/app';
import { CapacitorHttp } from '@capacitor/core';
import {
  FLUSH_AT,
  commonProps,
  enqueue,
  freshState,
  isNewSession,
  packBundles,
  readState,
  startSession,
  utcDay,
  type EventName,
  type Props,
  type TelemetryState,
} from '../core/telemetry';
import { isNativeApp } from './native';

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
export const STATS_URL = env.VITE_STATS_URL || '';
const KEY = 'famiduel.stats.v1';
const FLUSH_EVERY_MS = 30_000;

/** Where batches go. True when the server took them (they leave the queue). */
export interface StatsSink {
  send(body: string): Promise<boolean>;
}

class HttpSink implements StatsSink {
  constructor(private readonly url: string) {}
  async send(body: string): Promise<boolean> {
    try {
      const r = await CapacitorHttp.post({ url: this.url, headers: { 'Content-Type': 'application/json' }, data: JSON.parse(body), connectTimeout: 10_000, readTimeout: 10_000 });
      // 429 (rate limited) and 5xx try again later; other 4xx will never succeed, so drop.
      return (r.status >= 200 && r.status < 300) || (r.status >= 400 && r.status < 500 && r.status !== 429);
    } catch {
      return false;
    }
  }
}

/** `?telemetry` stand-in: keeps every batch body in window.__telemetry. */
export class MemorySink implements StatsSink {
  readonly bodies: string[] = [];
  async send(body: string): Promise<boolean> {
    this.bodies.push(body);
    return true;
  }
}

export type StatsContext = {
  /** True when this phone already played before stats existed (its install day is unknown). */
  existingPlayer: boolean;
  /** Read at each event, so it is always current. */
  adsRemoved: () => boolean;
};

export class Stats {
  readonly state: TelemetryState;
  private flushing: Promise<void> | null = null;
  private timer = 0;
  private version = '';
  /** Off screen right now (the native pause and the page's visibilitychange can both fire). */
  private away = false;

  constructor(
    private readonly sink: StatsSink,
    private readonly ctx: StatsContext,
    private readonly storage: Storage | null,
    private readonly now: () => number = Date.now,
    newId: () => string = randomId,
  ) {
    let raw: string | null = null;
    try {
      raw = storage?.getItem(KEY) ?? null;
    } catch {
      raw = null;
    }
    this.state = readState(raw) ?? freshState(newId(), now(), !ctx.existingPlayer);
  }

  /** Call once at launch: opens the first session. */
  start(): void {
    this.open('cold');
    if (typeof window !== 'undefined') this.timer = window.setInterval(() => this.flush(), FLUSH_EVERY_MS);
  }

  /** The app's version (stamped on every batch when known). */
  setVersion(v: string): void {
    this.version = v;
  }

  /** The app left the screen: note how long the session ran so far, then send what's waiting. */
  pause(): void {
    if (this.away) return;
    this.away = true;
    const t = this.now();
    this.track('app_pause', { session_s: Math.round((t - this.state.sessionAt) / 1000) });
    this.state.lastActiveAt = t;
    this.save();
    this.flush();
  }

  /** The app came back: a new session if it was away long enough. */
  resume(): void {
    if (!this.away) return;
    this.away = false;
    if (isNewSession(this.state, this.now())) this.open('resume');
    else this.touch();
  }

  track(event: EventName, props: Props = {}): void {
    const t = this.now();
    enqueue(this.state, event, props, t, commonProps(this.state, t, { ads_removed: this.ctx.adsRemoved() }));
    this.state.lastActiveAt = t;
    this.save();
    if (this.state.queue.length >= FLUSH_AT) this.flush();
  }

  /** Send everything waiting, a batch at a time. Never throws; a failed batch stays queued. */
  flush(): Promise<void> {
    // One send at a time; a flush asked for meanwhile runs after it (it may have new events).
    if (this.flushing) return this.flushing.then(() => this.flush());
    if (!this.state.queue.length) return Promise.resolve();
    this.flushing = this.send().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async send(): Promise<void> {
    const s = this.state;
    const head = { id: s.id, install_day: utcDay(s.installedAt), install_known: s.installKnown, platform: platform(), lang: lang(), app_version: this.version };
    for (const b of packBundles(head, s.queue.slice())) {
      if (b.body && !(await this.sink.send(b.body))) break;
      s.queue.splice(0, b.count);
      this.save();
    }
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private open(launch: 'cold' | 'resume'): void {
    const props = startSession(this.state, this.now(), launch);
    this.track('app_open', props);
  }

  private touch(): void {
    this.state.lastActiveAt = this.now();
    this.save();
  }

  private save(): void {
    try {
      this.storage?.setItem(KEY, JSON.stringify(this.state));
    } catch {
      // Full or private storage: stats are best-effort.
    }
  }
}

function randomId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  }
}

function platform(): string {
  if (!isNativeApp()) return 'web';
  return /iPad/.test(navigator.userAgent) ? 'ipad' : /iPhone|iPod|Mac/.test(navigator.userAgent) ? 'iphone' : 'android';
}

/** The phone's language and region setting (e.g. "en-US"), never its location. */
function lang(): string {
  try {
    return navigator.language || '';
  } catch {
    return '';
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * The store build's stats, the `?telemetry` stand-in, or null: a plain browser, or a build
 * without VITE_STATS_URL, sends nothing.
 */
export function makeStats(ctx: StatsContext, search = typeof location !== 'undefined' ? location.search : ''): Stats | null {
  const q = new URLSearchParams(search);
  if (q.has('telemetry')) {
    const sink = new MemorySink();
    (globalThis as unknown as { __telemetry?: MemorySink }).__telemetry = sink;
    return new Stats(sink, ctx, safeStorage());
  }
  if (!isNativeApp() || !STATS_URL) return null;
  const stats = new Stats(new HttpSink(STATS_URL), ctx, safeStorage());
  App.getInfo()
    .then((i) => stats.setVersion(`${i.version} (${i.build})`))
    .catch(() => undefined);
  App.addListener('resume', () => stats.resume()).catch(() => undefined);
  return stats;
}
