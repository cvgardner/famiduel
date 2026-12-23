// The app shell: home screen with the game grid and family scoreboard, player
// cards, the split-screen "pick your power" intro, the match and the results.
import { weeklyPowers, type PowerTable } from '../core/rotation';
import { BIG_TEXT, setTextScale } from '../engine/draw';
import { setBigHands } from '../engine/widgets';
import gamesJson from '../../content/games.json';
import powersJson from '../../content/powers.json';
import { effectiveAssist } from '../core/handicap';
import { hashSeed } from '../core/rng';
import { TOURNAMENT_LENGTH, WINS_NEEDED, champion, lineupSlots, nextGame, swapsLeft, tournamentPool, tournamentWins } from '../core/tournament';
import type { BotLevel, GameResult, PlayerIndex, PlayerInfo, PowerDef } from '../core/types';
import { Sfx } from '../engine/sfx';
import { energyOf } from '../engine/game';
import { HoldGate } from '../engine/hold';
import { Stage } from '../engine/stage';
import { GAMES } from '../games/registry';
import { dayKey } from '../games/minigolf/daily';
import { cardPicHtml } from './cardpic';
import { powerPicHtml, watchPowerPics } from './powerpic';
import { loserTitle, scoreLabels } from './resulttitle';
import { countdownDy, demoHelpHtml, demoHtml, firstMatchOf, goalHtml, HelpMemory, howToHalfHtml, howToText, isGesture, PLAY_DEMO_MS, playDemoHtml, seatCueHtml, showsDemo } from './demo';
import { shownGames } from './catalog';
import { Runner } from './runner';
import { StarterLog } from './starter';
import { homeGroups } from './homegroups';
import { BOT_LEVELS, BOT_NAME, botFace, PLAYER_COLORS, Store, botFor, easierOffer, ownBotLevel, seatName, textSizeOf, type TextSize, type ThemePref } from './store';
import { applyTheme, watchSystemTheme } from './theme';
import { DARK_INK, inkOn } from '../core/contrast';
import { cardInk } from './cardink';
import { READY_WORDS, readyLabel, type ReadyState } from './readylabel';
import { AD_RULES, adDue, type AdRules, type AdState } from '../core/adpolicy';
import { makeMoney, type Money } from '../engine/ads';
import { makeStats, type Stats } from '../engine/telemetry';
import type { Props } from '../core/telemetry';

export type GameMeta = (typeof gamesJson.games)[number];
export const META: GameMeta[] = gamesJson.games;
const SHOW_ALL = typeof location !== 'undefined' && new URLSearchParams(location.search).has('all');
const POWER_TABLE = powersJson as unknown as PowerTable;

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A bot's half of the intro: its level for this game, where a person's Ready button sits. */
function botRow(p: PlayerIndex, level: BotLevel): string {
  const name = (v: BotLevel) => v[0].toUpperCase() + v.slice(1);
  return `<div class="seg botlvl" data-p="${p}" role="group" aria-label="Bot level for this game">${BOT_LEVELS.map(
    (v) => `<button data-p="${p}" data-v="${v}" class="${v === level ? 'on' : ''}" aria-pressed="${v === level}"><span class="bface" aria-hidden="true">${botFace(v)}</span> ${name(v)}</button>`,
  ).join('')}</div>`;
}

/** How long the result screen ignores taps, so a tap meant for the game doesn't skip it. */
export const RESULT_SETTLE_MS = 800;

export class App {
  readonly store = new Store();
  readonly sfx = new Sfx();
  /** Store build: AdMob + StoreKit (or `?fakeads` stand-ins); null in a browser = no ads, no purchase row. */
  readonly money: Money | null = makeMoney();
  /** When the next ad may show (core/adpolicy.ts). */
  readonly adState: AdState = { removed: false, launches: 0, matchesSinceAd: 0, lastAdAt: Date.now() };
  adRules: AdRules = AD_RULES;
  /** Anonymous play stats (engine/telemetry.ts, docs/telemetry.md); null in a browser. */
  readonly stats: Stats | null;
  /** The match on screen: when it started and what match_start said about it. */
  private matchStats: { at: number; props: Props } | null = null;
  readonly stage: Stage;
  runner: Runner | null = null;
  private current: GameMeta | null = null;
  private picks: [PowerDef | null, PowerDef | null] = [null, null];
  /** Seats that tapped "?" get the finger again next time (see HelpMemory). */
  private readonly help = new HelpMemory();
  /** Seats whose finger came back by itself in this intro (who sat there). */
  private helpShown: { p: PlayerIndex; who: string }[] = [];
  /** Seed override from ?seed= (tests and the daily course). */
  private fixedSeed: number | null;
  private matchCount = 0;
  /** Starting takes turns: a rematch hands the first move to the other seat. */
  private readonly starters = new StarterLog();
  /** The match on screen was started from the tournament screen. */
  private tourneyMatch = false;
  /** Minigolf: play today's course (same 3 holes on every phone today) instead of random holes. */
  private dailyGolf = false;
  /** The day of the course being played (set at the match start, so midnight can't move it). */
  private dailyDay: string | null = null;
  private playDemoTimer = 0;

  constructor(private readonly root: HTMLElement) {
    root.innerHTML = `
      <section id="home" class="screen"></section>
      <section id="tourney" class="screen hidden"></section>
      <section id="settings" class="screen hidden" aria-label="Settings"></section>
      <section id="intro" class="screen arena hidden"></section>
      <section id="play" class="screen arena hidden">
        <canvas id="stage" aria-label="Game"></canvas>
        <button id="pauseBtn" class="pause-btn" aria-label="Pause (press and hold)">II</button>
        <div id="pauseHint" class="pause-hint hidden" aria-hidden="true"><span class="p1">Hold to pause</span><span class="p0">Hold to pause</span></div>
      </section>
      <section id="result" class="screen arena hidden"></section>
      <div id="modal" class="modal hidden" role="dialog" aria-modal="true"></div>`;
    this.stage = new Stage($<HTMLCanvasElement>('#stage', root));
    this.sfx.muted = !this.store.data.settings.sound;
    // Before startMoney counts this launch: a phone that already played has an unknown install day.
    this.stats = makeStats({
      existingPlayer: this.store.data.history.length > 0 || (this.store.data.ads?.launches ?? 0) > 0,
      adsRemoved: () => this.adState.removed,
    });
    this.stats?.start();
    document.addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? this.stats?.pause() : this.stats?.resume()));
    this.sfx.haptics.enabled = this.store.data.settings.haptics;
    const seedParam = new URLSearchParams(location.search).get('seed');
    this.fixedSeed = seedParam ? hashSeed(seedParam) : null;
    root.addEventListener('pointerdown', () => this.sfx.unlock(), { capture: true });
    $('#play', root).addEventListener('pointerdown', (e) => this.clearPlayDemo(e), { capture: true });
    this.wirePauseButton($<HTMLButtonElement>('#pauseBtn', root), $('#pauseHint', root));
    applyTheme(this.store.data.settings.theme);
    this.applyBigText();
    watchPowerPics(root);
    watchSystemTheme(() => this.store.data.settings.theme);
    this.startMoney();
    this.showHome();
  }

  // ---------- Fair ads and "Remove ads" (store build only) ----------

  private startMoney(): void {
    const money = this.money;
    if (!money) return;
    this.adState.launches = this.store.countLaunch();
    this.adState.removed = !!this.store.data.ads?.removed;
    // `?fakeads=now` (tests): no free first launch and no wait, so an ad comes after one match.
    if (money.fake && new URLSearchParams(location.search).get('fakeads') === 'now') this.adRules = { minMatches: 1, minGapMs: 0, freeLaunches: 0 };
    money.ads.onRevenue = (r) => this.stats?.track('ad_impression', { value: r.value, currency: r.currency, precision: r.precision });
    if (!this.adState.removed) money.ads.preload();
    // StoreKit is the truth (a refund brings ads back); offline, the saved answer stands.
    money.purchases.owned().then((o) => {
      if (o !== null) this.setAdsRemoved(o);
    });
  }

  private setAdsRemoved(removed: boolean): void {
    this.adState.removed = removed;
    this.store.setAdsRemoved(removed);
    if (!removed) this.money?.ads.preload();
  }

  /**
   * Leaving a result screen: show an ad first when one is due and already loaded (nobody
   * ever waits for an ad to load), then go on. The only place an ad can appear.
   */
  private betweenMatches(next: () => void): void {
    const ads = this.money?.ads;
    if (!ads || !adDue(this.adState, Date.now(), this.adRules)) return next();
    if (!ads.ready()) {
      this.stats?.track('ad_missed');
      return next();
    }
    this.stats?.track('ad_shown');
    for (const b of document.querySelectorAll<HTMLButtonElement>('#result button')) b.disabled = true;
    const wasMuted = this.sfx.muted;
    this.sfx.muted = true;
    ads.show().then(() => {
      this.sfx.muted = wasMuted;
      this.adState.matchesSinceAd = 0;
      this.adState.lastAdAt = Date.now();
      next();
    });
  }

  /** Settings rows: buy or restore "Remove ads". Apple's own purchase sheet confirms with Face ID or a password. */
  private adsRows(): string {
    if (!this.money) return '';
    if (this.adState.removed) return `<div class="set-row" id="adsGone"><span class="set-ico" aria-hidden="true">💛</span><span class="set-txt"><b>Ads removed</b><small>Thank you for supporting FamiDuel!</small></span></div>`;
    return `<button class="set-row set-link" id="removeAds"><span class="set-ico" aria-hidden="true">🚫</span><span class="set-txt"><b>Remove ads <span id="adsPrice"></span></b><small>One purchase, every game stays free</small></span><span class="set-go" aria-hidden="true">›</span></button>
      <button class="set-row set-link" id="restoreAds"><span class="set-ico" aria-hidden="true">🔄</span><span class="set-txt"><b>Restore purchase</b><small>Bought it before? Get it back here</small></span><span class="set-go" aria-hidden="true">›</span></button>`;
  }

  private wireAdsRows(): void {
    const money = this.money;
    if (!money) return;
    const price = document.getElementById('adsPrice');
    if (price) money.purchases.price().then((p) => p && price.isConnected && (price.textContent = `· ${p}`));
    const act = (id: string, run: () => Promise<boolean>) =>
      document.getElementById(id)?.addEventListener('click', () => {
        this.sfx.play('tap');
        const had = this.adState.removed;
        if (id === 'removeAds') this.stats?.track('remove_ads_tap');
        run().then(async (owned) => {
          if (id === 'restoreAds') this.stats?.track('restore', { owned });
          else if (owned && !had) {
            const a = await money.purchases.amount();
            this.stats?.track('purchase', { product: 'removeads', value: a?.value ?? null, currency: a?.currency ?? null });
          }
          if (owned) this.setAdsRemoved(true);
          if ($('#settings').classList.contains('hidden')) return;
          this.showSettings();
          if (!owned) {
            const note = document.getElementById(id === 'restoreAds' ? 'restoreAds' : 'removeAds');
            note?.querySelector('small')?.replaceChildren(id === 'restoreAds' ? 'Nothing to restore on this Apple ID' : 'Not bought. Nothing was charged.');
          }
        });
      });
    act('removeAds', () => money.purchases.buy());
    act('restoreAds', () => money.purchases.restore());
  }

  private show(id: string): void {
    for (const el of this.root.querySelectorAll('.screen')) el.classList.toggle('hidden', el.id !== id);
    if (id !== 'play') this.stage.stop();
  }

  // ---------- Home ----------
  showHome(): void {
    this.show('home');
    const { profiles } = this.store.data;
    const night = this.store.night;
    const solo = this.store.solo;
    const played = night.games.length;
    const score = (p: PlayerIndex) => {
      const c = profiles[p].color;
      return `<b class="score" style="--c:${c};--ink:${inkOn(c)}">${night.wins[p]}</b>`;
    };
    $('#home').innerHTML = `
      <header class="brand">
        <button id="settingsBtn" class="icon-btn" aria-label="Settings"><span aria-hidden="true">⚙️</span></button>
        <h1 class="logo"><span class="l0">Fami</span><span class="l1">Duel</span></h1>
        <p class="tag">Two players · One phone · Super powers</p>
        <p class="offline">No Wi-Fi needed</p>
      </header>
      <div class="seg mode" id="modeSeg" role="group" aria-label="Who is playing">
        <button data-v="together" class="${solo ? '' : 'on'}" aria-pressed="${!solo}">👫 Play together</button>
        <button data-v="solo" class="${solo ? 'on' : ''}" aria-pressed="${solo}">🤖 Play the bot</button>
      </div>
      <section class="versus" aria-label="Players">
        <div class="players">
          ${[0, 1].map((i) => this.playerChip(i as PlayerIndex)).join('<div class="vs" aria-hidden="true">VS</div>')}
        </div>
        <div class="night" aria-label="${solo ? 'You vs the bot' : 'Match night'}">
          <div class="night-score">${score(0)}<span><i class="nl">${solo ? 'You vs the bot' : 'Match night'} · </i><i class="nw">${played} game${played === 1 ? '' : 's'}</i></span>${score(1)}</div>
          ${played ? `<button id="newNightBtn" class="link">${solo ? 'Start over' : 'New night'}</button>` : ''}
        </div>
      </section>
      ${this.tourneyButton()}
      <div class="games">
        ${homeGroups(shownGames(SHOW_ALL)).map((g) => `<section class="group" data-group="${g.id}" aria-labelledby="grp-${g.id}">
          <h2 class="group-title" id="grp-${g.id}">${g.title}</h2>
          <div class="grid">${g.games.map((m) => this.card(m)).join('')}</div>
        </section>`).join('')}
      </div>
`;
    for (const el of document.querySelectorAll<HTMLElement>('.game-card[data-ready="1"]')) {
      el.addEventListener('click', () => {
        this.tourneyMatch = false;
        this.openGame(el.dataset.id!);
      });
    }
    $('#tourneyBtn')?.addEventListener('click', () => {
      this.sfx.play('tap');
      this.showTournament();
    });
    for (const el of document.querySelectorAll<HTMLElement>('#modeSeg button')) {
      el.addEventListener('click', () => {
        const on = el.dataset.v === 'solo';
        if (on === this.store.solo) return;
        this.store.setSolo(on);
        this.sfx.play('tap');
        this.showHome();
      });
    }
    for (const el of document.querySelectorAll<HTMLElement>('.player-chip')) {
      el.addEventListener('click', () => this.editPlayer(Number(el.dataset.p) as PlayerIndex));
    }
    $('#settingsBtn').addEventListener('click', () => {
      this.stats?.track('settings_open');
      this.sfx.play('tap');
      this.showSettings();
    });
    document.querySelector('#newNightBtn')?.addEventListener('click', () => {
      this.store.newNight();
      this.showHome();
    });
  }

  /**
   * Text size: Bigger draws canvas words through the text scale and menus through
   * <html data-bigtext> (1.2x). Largest adds <html data-largesttext>: home and settings at 2x
   * (Apple's Larger Text label asks for 200%); split game screens, sheets and canvas words keep
   * Bigger, as each player has under half the phone there.
   * Little hands: <html data-bighands> makes the intro's Ready and power buttons taller, and
   * the in-game power buttons are drawn bigger (setBigHands).
   */
  applyBigText(): void {
    const { bigText, bigButtons } = this.store.data.settings;
    setTextScale(bigText ? BIG_TEXT : 1);
    const root = document.documentElement.dataset;
    if (bigText) root.bigtext = '1';
    else delete root.bigtext;
    if (bigText && this.store.data.settings.largestText) root.largesttext = '1';
    else delete root.largesttext;
    setBigHands(!!bigButtons);
    if (bigButtons) root.bighands = '1';
    else delete root.bighands;
  }

  // ---------- Settings: its own screen, behind the gear on home ----------
  showSettings(): void {
    this.show('settings');
    const { settings } = this.store.data;
    const theme = settings.theme ?? 'auto';
    const textSize = textSizeOf(settings);
    const group = (title: string, rows: string, note = '') =>
      `<section class="set-group"><h2 class="group-title">${title}</h2><div class="settings">${rows}</div>${note ? `<p class="set-note">${note}</p>` : ''}</section>`;
    $('#settings').innerHTML = `
      <header class="set-head">
        <button id="settingsBack" class="icon-btn back" aria-label="Back to games"><span aria-hidden="true">‹</span></button>
        <h1 class="set-title">Settings</h1>
        <span class="icon-btn-spacer" aria-hidden="true"></span>
      </header>
      ${group('Game rules',
        this.toggle('powers', '⚡', 'Super powers', 'Pick a power before each game', settings.powers) +
        this.toggle('autoHandicap', '⚖️', 'Auto handicap', 'Helps whoever keeps losing', settings.autoHandicap),
        'Off is classic rules. Head starts for younger players are on each player card.')}
      ${group('Sound & feel',
        this.toggle('sound', '🔊', 'Sound', '', settings.sound) +
        (this.sfx.haptics.supported ? this.toggle('haptics', '📳', 'Vibration', '', settings.haptics) : ''))}
      ${group('Look', `<div class="set-row theme-row"><span class="set-ico" aria-hidden="true">🌗</span><span class="set-txt"><b>Theme</b></span>
            <div class="seg theme-seg" id="themeSeg" role="group" aria-label="Light or dark look">${(['auto', 'light', 'dark'] as const)
              .map((v) => `<button data-v="${v}" class="${theme === v ? 'on' : ''}" aria-pressed="${theme === v}">${v === 'auto' ? 'Auto' : v === 'light' ? '☀️' : '🌙'}</button>`)
              .join('')}</div>
          </div>` + this.textSizeRow(textSize) +
          this.toggle('bigButtons', '🖐️', 'Little hands', 'Bigger Ready and power buttons, in games too', !!settings.bigButtons), 'Auto follows your phone\'s light or dark mode. Largest text doubles menu words; game screens use Bigger.')}
      ${group('More', this.adsRows() + `<button class="set-row set-link" id="stayIn"><span class="set-ico" aria-hidden="true">📌</span><span class="set-txt"><b>Lock to FamiDuel</b><small>Keep a little one in the game</small></span><span class="set-go" aria-hidden="true">›</span></button>`)}
      <footer class="foot">${this.money ? 'FamiDuel · no accounts, no chat · ads only between matches' : 'FamiDuel · no ads, no accounts · everything stays on this device'}</footer>`;
    this.wireAdsRows();
    $('#stayIn').addEventListener('click', () => {
      this.sfx.play('tap');
      this.showStayIn();
    });
    $('#settingsBack').addEventListener('click', () => {
      this.sfx.play('tap');
      this.showHome();
    });
    for (const el of document.querySelectorAll<HTMLElement>('#themeSeg button')) {
      el.addEventListener('click', () => {
        settings.theme = el.dataset.v as ThemePref;
        this.store.save();
        applyTheme(settings.theme);
        this.sfx.play('tap');
        this.showSettings();
      });
    }
    for (const el of document.querySelectorAll<HTMLElement>('#textSeg button')) {
      el.addEventListener('click', () => {
        const v = el.dataset.v as TextSize;
        settings.bigText = v !== 'usual';
        settings.largestText = v === 'largest';
        this.store.save();
        this.applyBigText();
        this.sfx.play('tap');
        this.showSettings();
        document.querySelector<HTMLElement>(`#textSeg button[data-v="${v}"]`)?.focus();
      });
    }
    for (const el of document.querySelectorAll<HTMLInputElement>('.settings input')) {
      el.addEventListener('change', () => {
        const k = el.dataset.k as 'powers' | 'autoHandicap' | 'sound' | 'haptics' | 'bigButtons';
        settings[k] = el.checked;
        this.applyBigText();
        this.sfx.muted = !settings.sound;
        this.sfx.haptics.enabled = settings.haptics;
        this.store.save();
      });
    }
  }

  /**
   * Settings > Look > Text size: three "A"s drawn at their own fixed sizes (they show the step,
   * and don't grow with it), named for screen readers.
   */
  private textSizeRow(on: TextSize): string {
    const steps: [TextSize, string][] = [['usual', 'Usual text'], ['bigger', 'Bigger text'], ['largest', 'Largest text']];
    return `<div class="set-row theme-row text-row"><span class="set-ico" aria-hidden="true">🔠</span><span class="set-txt"><b>Text size</b></span>
            <div class="seg theme-seg text-seg" id="textSeg" role="group" aria-label="Text size">${steps
              .map(([v, name]) => `<button data-v="${v}" class="${on === v ? 'on' : ''}" aria-pressed="${on === v}" aria-label="${name}"><span aria-hidden="true">A</span></button>`)
              .join('')}</div>
          </div>`;
  }

  /** OS-level ways to keep a small kid in the app (Guided Access, app pinning). */
  private showStayIn(): void {
    const modal = $('#modal');
    modal.classList.remove('hidden', 'help');
    modal.classList.add('one');
    modal.innerHTML = `<div class="sheet stayin">
      <h2>Keep a little one in the game</h2>
      <p class="gu-lead">Your phone can lock itself to FamiDuel, so a small kid can't swipe out to other apps while you play.</p>
      <h3>iPhone and iPad: Guided Access</h3>
      <ol>
        <li>Open Settings › Accessibility › Guided Access and turn it on (set a passcode).</li>
        <li>Back in FamiDuel, triple-click the side button (or the Home button) and tap Start.</li>
        <li>To leave, triple-click again and type your passcode.</li>
      </ol>
      <h3>Android: App pinning</h3>
      <ol>
        <li>Open Settings › Security (on some phones Security &amp; privacy › More security settings) and turn on App pinning.</li>
        <li>Open the recent apps, tap FamiDuel's icon at the top of its window and tap Pin.</li>
        <li>To unpin, swipe up and hold, or hold Back and Overview together.</li>
      </ol>
      <p class="gu-note">Names on the menus differ a little between phones. FamiDuel never sees or changes these settings.</p>
      <button id="guDone" class="btn primary">Done</button>
    </div>`;
    $('#guDone', modal).addEventListener('click', () => {
      this.sfx.play('tap');
      modal.classList.add('hidden');
      modal.innerHTML = '';
    });
  }

  // ---------- Tournament: best of 7 across different games ----------
  /** Games the tournament can pick: shown action and aim games that are built. */
  tournamentPool(): string[] {
    return tournamentPool(shownGames(SHOW_ALL), (id) => id in GAMES);
  }

  private tourneyButton(): string {
    const t = this.store.data.tournament;
    const live = t && champion(t) === null && t.played.length > 0;
    const w = t ? tournamentWins(t) : [0, 0];
    const label = live ? `Tournament ${w[0]} – ${w[1]} · Continue` : `7-game tournament`;
    return `<button id="tourneyBtn" class="btn tourney-btn"><span class="t-ico" aria-hidden="true">🏆</span><span class="t-txt"><b>${label}</b><small>${live ? `Game ${t!.played.length + 1}` : `Best of ${TOURNAMENT_LENGTH} across different games`}</small></span><span class="t-go" aria-hidden="true">›</span></button>`;
  }

  showTournament(): void {
    let t = this.store.data.tournament;
    if (!t || (champion(t) !== null && !this.tourneyMatch)) {
      const seed = this.fixedSeed !== null ? (this.fixedSeed ^ 0x7e57) >>> 0 : (Date.now() ^ (Math.random() * 1e9)) >>> 0;
      t = this.store.startTournament(this.tournamentPool(), seed);
    }
    this.tourneyMatch = false;
    this.show('tourney');
    const { profiles } = this.store.data;
    const w = tournamentWins(t);
    const champ = champion(t);
    const next = nextGame(t);
    const nextMeta = META.find((m) => m.id === next);
    const name = (p: PlayerIndex) => esc(seatName(profiles, p));
    const swaps = champ === null ? swapsLeft(t) : 0;
    const slots = lineupSlots(t)
      .map((s, i) => {
        const m = META.find((x) => x.id === s.game)!;
        const color = s.winner === null ? '' : `style="--w:${profiles[s.winner].color}"`;
        const tag = s.state === 'done' ? (s.winner === null ? 'Draw' : name(s.winner)) : s.state === 'next' ? 'Next' : `Game ${i + 1}`;
        const inner = `<span class="gicon">${m.icon}</span><span class="sname">${m.name}</span><span class="stag">${tag}</span>`;
        // F113: before game 1 each of the 7 is a button that swaps it for a game not in the lineup.
        const body = swaps > 0 && i < TOURNAMENT_LENGTH ? `<button class="slot-swap" data-i="${i}" aria-label="Swap ${m.name} for another game">${inner}<span class="sswap" aria-hidden="true">↻</span></button>` : inner;
        return `<li class="slot ${s.state}${s.state === 'done' && s.winner !== null ? ' won' : ''}${body === inner ? '' : ' swappable'}" ${color}>${body}</li>`;
      })
      .join('');
    const head = champ !== null
      ? `<h2 class="tourney-title">🏆 ${name(champ)} wins the tournament!</h2>`
      : `<h2 class="tourney-title">Tournament</h2><p class="tourney-sub">First to ${WINS_NEEDED} wins. A draw adds a game.</p>${
          swaps > 0 ? `<p class="tourney-sub tourney-swaps">Don't fancy one? Tap it to swap it (${swaps} ${swaps === 1 ? 'swap' : 'swaps'} left).</p>` : ''
        }`;
    $('#tourney').innerHTML = `
      <div class="tourney">
        ${head}
        <div class="night-score tourney-score">${[0, 1].map((p) => `<b class="score" style="--c:${profiles[p].color};--ink:${inkOn(profiles[p].color)}">${w[p]}</b>`).join(`<span>${name(0)} vs ${name(1)}</span>`)}</div>
        <ol class="lineup" aria-label="Tournament games">${slots}</ol>
        ${nextMeta ? `<button id="tourneyPlay" class="btn primary">Play ${nextMeta.icon} ${nextMeta.name}</button>` : `<button id="tourneyAgain" class="btn primary">New tournament</button>`}
        <div class="tourney-foot">
          <button id="tourneyHome" class="link">← Games</button>
          ${nextMeta && t.played.length ? `<button id="tourneyEnd" class="link">End tournament</button>` : ''}
        </div>
      </div>`;
    $('#tourneyHome').addEventListener('click', () => this.showHome());
    for (const b of $('#tourney').querySelectorAll<HTMLButtonElement>('.slot-swap'))
      b.addEventListener('click', () => {
        if (this.store.swapTournamentGame(Number(b.dataset.i), this.tournamentPool())) this.sfx.play('tap');
        this.showTournament();
      });
    $('#tourneyPlay')?.addEventListener('click', () => {
      this.tourneyMatch = true;
      this.openGame(next!);
    });
    $('#tourneyAgain')?.addEventListener('click', () => {
      this.store.endTournament();
      this.showTournament();
    });
    $('#tourneyEnd')?.addEventListener('click', () => {
      this.store.endTournament();
      this.showHome();
    });
  }

  private playerChip(p: PlayerIndex): string {
    const pr = this.store.data.profiles[p];
    const stars = pr.headStart ? `<small>${'★'.repeat(pr.headStart)}</small>` : '';
    const bot = pr.bot ? `<small class="botlbl">🤖 ${botFace(pr.bot)} ${pr.bot}</small>` : '';
    const name = seatName(this.store.data.profiles, p);
    const face = pr.bot ? botFace(pr.bot) : /^Player \d$/.test(name) ? String(p + 1) : esc([...name.trim()][0]?.toUpperCase() ?? '?');
    return `<button class="player-chip" data-p="${p}" style="--c:${pr.color};--ink:${inkOn(pr.color)}" aria-label="${esc(name)}: edit player"><span class="dot">${face}</span><span class="pinfo"><span class="pname">${esc(name)}</span>${stars}${bot}${stars || bot ? '' : '<small class="edit">Tap to edit</small>'}</span></button>`;
  }

  private card(m: GameMeta): string {
    const ready = m.id in GAMES;
    const own = ready ? ownBotLevel(this.store.data.profiles, m.id) : null;
    // Minigolf wears a 📅 until someone on this phone has played today's course.
    const daily = ready && m.id === 'minigolf' && !this.store.dailyBest(dayKey());
    // The game's own picture in place of its emoji, the players drawn in their seat colours.
    const pic = cardPicHtml(m.id);
    const [y, t] = this.store.data.profiles.map((pr) => pr.color);
    return `<button class="game-card${ready ? '' : ' soon'}${cardInk(m.color) === DARK_INK ? ' light-card' : ''}" data-id="${m.id}" data-ready="${ready ? 1 : 0}" style="--c:${m.color};--ink:${cardInk(m.color)};--y:${y};--t:${t}" ${ready ? '' : 'aria-disabled="true"'}>
      <span class="gicon${pic ? ' gpic' : ''}" aria-hidden="true">${pic || m.icon}${own ? `<span class="gbot" data-v="${own}">🤖</span>` : ''}${daily ? '<span class="gday">📅</span>' : ''}</span>
      <span class="gname">${m.name}</span>
      <span class="gkind">${ready ? m.kind : 'Coming soon'}</span>
      ${own ? `<span class="sr-only">Bot level here: ${own}</span>` : ''}${daily ? `<span class="sr-only">Today's course not played yet</span>` : ''}
    </button>`;
  }

  private toggle(k: string, icon: string, label: string, hint: string, on: boolean): string {
    return `<label class="toggle set-row"><span class="set-ico" aria-hidden="true">${icon}</span><span class="set-txt"><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" role="switch" data-k="${k}" ${on ? 'checked' : ''}/></label>`;
  }

  private editPlayer(p: PlayerIndex): void {
    const pr = this.store.data.profiles[p];
    const other = this.store.data.profiles[p === 0 ? 1 : 0];
    const modal = $('#modal');
    modal.classList.remove('hidden', 'help');
    // F359: one person's sheet, so Text size > Largest puts it at 2x like home and settings.
    modal.classList.add('one');
    modal.innerHTML = `<div class="sheet">
      <h2>Player ${p + 1}</h2>
      <label class="field">Name<input id="pName" maxlength="12" value="${esc(seatName(this.store.data.profiles, p))}"/></label>
      <div class="field">Colour <small>easy to tell apart, colour-blind eyes too</small><div class="swatches">${PLAYER_COLORS.map((c) => {
        const taken = c.hex === other.color;
        return `<button class="swatch${c.hex === pr.color ? ' on' : ''}${taken ? ' taken' : ''}" data-c="${c.hex}" style="--sw:${c.hex}" aria-label="${taken ? `${c.name}, taken by ${esc(seatName(this.store.data.profiles, p === 0 ? 1 : 0))}` : c.name}" ${taken ? 'disabled' : ''}></button>`;
      }).join('')}</div></div>
      <div class="field">Head start <small>help for younger players</small>
        <div class="seg" id="pHead">${[0, 1, 2, 3].map((n) => `<button data-v="${n}" class="${n === pr.headStart ? 'on' : ''}">${n ? '★'.repeat(n) : 'None'}</button>`).join('')}</div></div>
      <div class="field">Hand <small>swaps the stick and FIRE in Tank Duel</small>
        <div class="seg" id="pHand">${(['right', 'left'] as const).map((v) => `<button data-v="${v}" class="${(pr.lefty ? 'left' : 'right') === v ? 'on' : ''}">${v === 'right' ? 'Right-handed' : 'Left-handed'}</button>`).join('')}</div></div>
      <div class="field">Who plays
        <div class="seg" id="pBot">${(['human', 'easy', 'normal', 'hard'] as const).map((v) => `<button data-v="${v}" class="${(pr.bot ?? 'human') === v ? 'on' : ''}">${v === 'human' ? '🙂 Person' : `🤖 ${botFace(v)} ${v}`}</button>`).join('')}</div></div>
      <button id="pDone" class="btn primary" aria-label="Done"><span class="btn-ico" aria-hidden="true">✅</span>Done</button>
    </div>`;
    let color = pr.color;
    let head = pr.headStart;
    let lefty = !!pr.lefty;
    let bot: BotLevel | null = pr.bot;
    for (const b of modal.querySelectorAll<HTMLElement>('.swatch')) b.addEventListener('click', () => {
      color = b.dataset.c!;
      modal.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === b));
    });
    const seg = (id: string, fn: (v: string) => void) => {
      for (const b of modal.querySelectorAll<HTMLElement>(`#${id} button`)) b.addEventListener('click', () => {
        fn(b.dataset.v!);
        modal.querySelectorAll(`#${id} button`).forEach((x) => x.classList.toggle('on', x === b));
      });
    };
    seg('pHead', (v) => (head = Number(v)));
    seg('pHand', (v) => (lefty = v === 'left'));
    // Switching between a person and a bot swaps the name field to that one's name,
    // unless it was just typed.
    const nameOf = (b: BotLevel | null) => (b ? pr.botName || BOT_NAME : pr.name);
    seg('pBot', (v) => {
      const next = v === 'human' ? null : (v as BotLevel);
      const field = $<HTMLInputElement>('#pName', modal);
      if (!!next !== !!bot && field.value.trim() === nameOf(bot)) field.value = nameOf(next);
      bot = next;
    });
    $('#pDone', modal).addEventListener('click', () => {
      const typed = $<HTMLInputElement>('#pName', modal).value.trim().slice(0, 12);
      if (!bot) pr.name = typed || `Player ${p + 1}`;
      else if (typed && typed !== BOT_NAME) pr.botName = typed;
      else delete pr.botName;
      pr.color = color;
      pr.headStart = head;
      if (lefty) pr.lefty = true;
      else delete pr.lefty;
      this.store.setBot(p, bot);
      this.store.save();
      modal.classList.add('hidden');
      this.showHome();
    });
  }

  // ---------- Intro: how to play + pick a power, one half per player ----------
  openGame(id: string): void {
    const meta = META.find((m) => m.id === id);
    if (!meta || !GAMES[id]) return;
    this.current = meta;
    this.picks = [null, null];
    const powers = this.store.data.settings.powers ? this.powersFor(id) : [];
    const ready: [boolean, boolean] = [false, false];
    const intro = $('#intro');
    this.show('intro');
    // Ghost finger for the first few matches of this game on this phone.
    // After that, a person's half gets a "?" that brings it back.
    const gesture = isGesture(meta.gesture) ? meta.gesture : null;
    const firstMatches = showsDemo(this.store.data.history, id);
    this.helpShown = [];
    // F278: playing the bot, no phone is passed: the how-to says so (Sea Battle, RPS).
    const solo = [0, 1].some((q) => !!botFor(this.store.data.profiles[q], id));
    const half = (p: PlayerIndex) => {
      const pr = this.store.data.profiles[p];
      const assist = this.assistFor(p);
      const bot = botFor(pr, id);
      const again = !!gesture && !firstMatches && !bot && this.help.wants(id, p, pr.name);
      if (again) this.helpShown.push({ p, who: pr.name });
      // F117: nobody sits behind a bot, so its half faces the one person at the table.
      const faces = !!bot && !botFor(this.store.data.profiles[(p === 0 ? 1 : 0)], id);
      return `<div class="half p${p}${bot ? ' bot' : ''}${faces ? ' faces' : ''}" style="--c:${pr.color};--ink:${inkOn(pr.color)}">
        <div class="half-inner">
          <div class="intro-head"><div class="intro-title">${meta.icon} ${meta.name}</div>${!gesture ? '' : firstMatches || again ? demoHtml(gesture, !!pr.lefty && !bot) : bot ? '' : demoHelpHtml(p)}</div>
          <p class="howto">${goalHtml(meta.blurb)}${howToText(meta, solo)}</p>
          ${assist ? `<p class="assist">⚖️ Handicap help ${'★'.repeat(assist)}: ${meta.handicap.toLowerCase()}</p>` : ''}
          ${powers.length ? `<div class="powers">${powers.map((pw) => `<button class="power-card" data-p="${p}" data-id="${pw.id}"><span class="picon">${pw.icon}</span>${powerPicHtml(id, pw.id)}<b>${pw.name}</b><small>${pw.desc}</small></button>`).join('')}</div>${bot ? '' : '<p class="pick-desc"></p>'}` : ''}
          ${bot ? botRow(p, bot) : `<button class="btn ready" id="ready${p}" data-p="${p}" aria-label="${powers.length ? 'Pick a power' : 'Ready!'}">${readyLabel(powers.length ? 'pick' : 'ready')}</button>`}
          <div class="who">${esc(seatName(this.store.data.profiles, p))}${bot ? ` 🤖<span class="botface" data-p="${p}">${botFace(bot)}</span>` : 'seatRing' in meta && meta.seatRing ? seatCueHtml(p) : ''}</div>
        </div>
      </div>`;
    };
    const t = this.tourneyMatch ? this.store.data.tournament : null;
    const tag = t ? `<b class="tourney-tag">🏆 Game ${t.played.length + 1}</b> ` : '';
    // Minigolf (not in a tournament) offers today's course: the same 3 holes for everyone today.
    const daily = id === 'minigolf' && !this.tourneyMatch;
    // F222: the goal ("First to 5 goals.") sits in each half, upright for its reader; the middle
    // line only carries what isn't per seat (Back, the tournament tag, Minigolf's daily switch).
    const blurb = () => {
      if (!daily || !this.dailyGolf) return '';
      const best = this.store.dailyBest(dayKey());
      return best ? `📅 Today's best: ${best.strokes} by ${esc(best.name)}` : "📅 Today's course: same holes all day";
    };
    intro.innerHTML = `${half(1)}<div class="intro-mid"><button id="introBack" class="link">← Back</button><span id="introBlurb">${tag}${blurb()}</span>${
      daily ? `<button id="dailyBtn" class="link daily${this.dailyGolf ? ' on' : ''}" aria-pressed="${this.dailyGolf}">${this.dailyGolf ? '📅 Today ✓' : '📅 Today'}</button>` : ''
    }</div>${half(0)}`;
    const dailyBtn = intro.querySelector<HTMLButtonElement>('#dailyBtn');
    dailyBtn?.addEventListener('click', () => {
      this.dailyGolf = !this.dailyGolf;
      dailyBtn.classList.toggle('on', this.dailyGolf);
      dailyBtn.setAttribute('aria-pressed', String(this.dailyGolf));
      dailyBtn.textContent = this.dailyGolf ? '📅 Today ✓' : '📅 Today';
      $('#introBlurb', intro).innerHTML = blurb();
      this.sfx.play('tap');
    });
    $('#introBack', intro).addEventListener('click', () => (this.tourneyMatch ? this.showTournament() : this.showHome()));
    for (const b of intro.querySelectorAll<HTMLElement>('.demo-help')) {
      b.addEventListener('click', () => {
        if (!gesture) return;
        const p = Number(b.dataset.p) as PlayerIndex;
        b.outerHTML = demoHtml(gesture, !!this.store.data.profiles[p].lefty);
        this.help.mark(id, p, this.store.data.profiles[p].name);
        this.sfx.play('tap');
      });
    }
    const refresh = () => {
      for (const p of [0, 1] as PlayerIndex[]) {
        const btn = intro.querySelector<HTMLButtonElement>(`#ready${p}`);
        if (!btn) continue; // a bot's half has its level row instead
        btn.classList.toggle('on', ready[p]);
        // Where descriptions show for the picked card only (short phones, Bigger text), the
        // button tells a person who hasn't picked that a tap shows what a power does.
        const hidden = !!powers.length && getComputedStyle(intro.querySelector<HTMLElement>(`.power-card[data-p="${p}"] small`)!).display === 'none';
        const state: ReadyState = ready[p] ? 'done' : powers.length && !this.picks[p] ? (hidden ? 'peek' : 'pick') : 'ready';
        btn.innerHTML = readyLabel(state);
        btn.setAttribute('aria-label', READY_WORDS[state][1]);
        btn.disabled = !!powers.length && !this.picks[p];
      }
      if (ready[0] && ready[1]) setTimeout(() => this.startMatch(), 250);
    };
    for (const card of intro.querySelectorAll<HTMLElement>('.power-card')) {
      card.addEventListener('click', () => {
        const p = Number(card.dataset.p) as PlayerIndex;
        if (ready[p]) return;
        this.picks[p] = powers.find((pw) => pw.id === card.dataset.id) ?? null;
        intro.querySelectorAll<HTMLElement>(`.power-card[data-p="${p}"]`).forEach((c) => c.classList.toggle('on', c === card));
        // Short layouts show the picked power's description in the how-to's place (below).
        const half = card.closest('.half');
        half?.classList.add('picked');
        const desc = half?.querySelector<HTMLElement>('.pick-desc');
        if (desc && this.picks[p]) {
          // Shown where the cards have no room for words (short phones, Bigger text), with
          // the power's looping picture when it has one.
          const pw = this.picks[p]!;
          desc.innerHTML = `${powerPicHtml(id, pw.id)}<span class="pick-words">${esc(`${pw.icon} ${pw.name}: ${pw.desc}`)}</span>`;
        }
        this.sfx.play('tap');
        refresh();
      });
    }
    // A bot's level for this game can be changed right here, and is remembered.
    for (const b of intro.querySelectorAll<HTMLElement>('.botlvl button')) {
      b.addEventListener('click', () => {
        const p = Number(b.dataset.p) as PlayerIndex;
        this.store.setBotLevel(p, id, b.dataset.v as BotLevel);
        const face = intro.querySelector<HTMLElement>(`.botface[data-p="${p}"]`);
        if (face) face.textContent = botFace(b.dataset.v as BotLevel);
        intro.querySelectorAll<HTMLElement>(`.botlvl[data-p="${p}"] button`).forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', String(x === b));
        });
        this.sfx.play('tap');
      });
    }
    for (const p of [0, 1] as PlayerIndex[]) {
      intro.querySelector(`#ready${p}`)?.addEventListener('click', () => {
        if (powers.length && !this.picks[p]) return;
        ready[p] = true;
        this.sfx.play('click');
        refresh();
      });
      // Bots pick at random and are ready at once.
      if (this.store.data.profiles[p].bot) {
        if (powers.length) this.picks[p] = powers[Math.floor(Math.random() * powers.length)];
        ready[p] = true;
        const chosen = this.picks[p];
        if (chosen) intro.querySelector<HTMLElement>(`.power-card[data-p="${p}"][data-id="${chosen.id}"]`)?.classList.add('on');
      }
    }
    refresh();
  }

  /** The day the weekly powers are read for: today, unless a test or the console sets it. */
  powerDate: Date | null = null;

  /**
   * This week's 3 powers for a game (src/core/rotation.ts). A tournament keeps the week it
   * started in, so its games offer the same powers even when it runs past Sunday night.
   */
  powersFor(id: string): PowerDef[] {
    const t = this.tourneyMatch ? this.store.data.tournament : null;
    return weeklyPowers(POWER_TABLE, id, this.powerDate ?? (t ? new Date(t.started) : new Date()));
  }

  private assistFor(p: PlayerIndex): number {
    const { profiles, settings } = this.store.data;
    const night = this.store.night;
    return effectiveAssist([profiles[0].headStart, profiles[1].headStart], night.wins, settings.autoHandicap, p);
  }

  // ---------- Match ----------
  startMatch(): void {
    const meta = this.current;
    if (!meta || $('#intro').classList.contains('hidden')) return;
    const def = GAMES[meta.id];
    const players = ([0, 1] as PlayerIndex[]).map((p): PlayerInfo => {
      const pr = this.store.data.profiles[p];
      return { name: seatName(this.store.data.profiles, p), color: pr.color, assist: this.assistFor(p), power: this.picks[p], bot: botFor(pr, meta.id), lefty: !!pr.lefty };
    }) as [PlayerInfo, PlayerInfo];
    const seed = this.fixedSeed !== null ? (this.fixedSeed + this.matchCount++) >>> 0 : (Date.now() ^ (Math.random() * 1e9)) >>> 0;
    const powersOn = this.store.data.settings.powers && !!this.picks[0] && !!this.picks[1];
    this.startMatchStats(meta.id, players, powersOn);
    this.show('play');
    // F236: in Snake the arena runs under the pause dot (left wall, centre line), so a head or
    // trail there vanished under it; that game gets a see-through ring instead of the dot.
    // F301: Sumo's ring runs under it too (a wrestler teetering on the left rope at the round
    // end), but on pale sand the bare "II" wouldn't read, so there the ring keeps a small dark
    // core behind the glyph ("pauseRing": "core") and the wrestler shows round it.
    const ring = 'pauseRing' in meta ? (meta.pauseRing as boolean | string) : false;
    $('#pauseBtn').classList.toggle('ring', !!ring);
    $('#pauseBtn').classList.toggle('core', ring === 'core');
    this.dailyDay = meta.id === 'minigolf' && this.dailyGolf && !this.tourneyMatch ? dayKey() : null;
    this.runner = new Runner(this.stage, def, seed, players, powersOn, this.sfx, (r) => this.finish(r), false, this.starters.next(meta.id), this.dailyDay ?? undefined);
    // F159: a match that opens on the pass-the-phone cover gets no in-play finger (it tapped
    // over "look away!", in the half of the person who should not be looking).
    // F274: nor one that opens on a setup screen (Sea Battle's fleet: the firing tap looped
    // over the Ready button); the intro's finger has already shown the gesture.
    // F322: two people who both walk away from a real-time game find it paused, not played out.
    if (!/turns|Extra/.test(String(meta.kind))) this.runner.onIdle = () => this.pause(true);
    const g = this.runner.game;
    const gesture = g.opensOnCover?.() || g.opensOnSetup?.() ? null : meta.gesture;
    this.playDemo(meta.id, gesture, 'demoAt' in meta ? Number(meta.demoAt) : undefined, this.runner.game.firstMover?.() ?? null, countdownDy(g));
    this.stage.start();
  }

  /** match_start: which game, who is playing (two people, one and a bot, two bots), first time on this phone. */
  private startMatchStats(game: string, players: [PlayerInfo, PlayerInfo], powers: boolean): void {
    if (!this.stats) return;
    const bots = players.filter((p) => !!p.bot);
    const props: Props = {
      game,
      seats: bots.length === 0 ? 'duel' : bots.length === 1 ? 'solo' : 'bots',
      bot: bots.length === 1 ? bots[0].bot : null,
      powers,
      tourney: this.tourneyMatch,
      daily: game === 'minigolf' && this.dailyGolf && !this.tourneyMatch,
      first_time: firstMatchOf(this.store.data.history, game),
    };
    this.matchStats = { at: Date.now(), props };
    this.stats.track('match_start', props);
  }

  /** match_end: how the match on screen ended (finished, quit or restarted) and how long it ran. */
  private endMatchStats(outcome: 'done' | 'quit' | 'restart', result?: GameResult): void {
    const m = this.matchStats;
    this.matchStats = null;
    if (!m || !this.stats) return;
    const props: Props = { ...m.props, outcome, duration_s: Math.round((Date.now() - m.at) / 1000) };
    if (result && m.props.seats === 'solo') {
      const person = this.runner?.players.findIndex((p) => !p.bot) ?? -1;
      props.result = result.winner === null ? 'draw' : result.winner === person ? 'win' : 'loss';
    }
    this.stats.track('match_end', props);
  }

  /**
   * First match of a game on this phone: the ghost finger loops over each person's
   * own half through the countdown and the first moments of play, then fades. A
   * seat's own first touch clears its copy at once. Bots get none.
   */
  private playDemo(id: string, gesture: unknown, at?: number, first: PlayerIndex | null = null, dy?: number): void {
    const play = $('#play', this.root);
    for (const el of play.querySelectorAll('.play-demo')) el.remove();
    clearTimeout(this.playDemoTimer);
    if (!isGesture(gesture) || !firstMatchOf(this.store.data.history, id)) return;
    for (const p of [0, 1] as PlayerIndex[]) {
      const pr = this.store.data.profiles[p];
      if (botFor(pr, id)) continue;
      // F138: Penalty's loop shows two roles; the seat that keeps goal first starts on the dive.
      const keeper = gesture === 'kick' && first !== null && first !== p;
      play.insertAdjacentHTML('beforeend', playDemoHtml(gesture, p, !!pr.lefty, at, keeper, dy));
    }
    this.playDemoTimer = window.setTimeout(() => {
      for (const el of play.querySelectorAll('.play-demo')) el.remove();
    }, PLAY_DEMO_MS);
  }

  /** A touch in a seat's half clears that seat's in-play finger (it has the idea). */
  private clearPlayDemo(e: PointerEvent): void {
    const play = $('#play', this.root);
    const r = play.getBoundingClientRect();
    const p = e.clientY > r.top + r.height / 2 ? 0 : 1;
    play.querySelector(`.play-demo[data-p="${p}"]`)?.classList.add('gone');
  }

  /**
   * The pause button sits on the centre line, where both players' hands rest,
   * so a finger has to stay on it for HOLD_MS (a ring fills) before the game
   * pauses. A quick tap only shows "Hold to pause". Keyboard activation and
   * Escape pause at once: they can't happen by accident.
   */
  private wirePauseButton(btn: HTMLButtonElement, hint: HTMLElement): void {
    const gate = new HoldGate();
    let raf = 0;
    let hintTimer = 0;
    const paint = () => btn.style.setProperty('--hold', String(gate.progress(performance.now())));
    const stop = () => {
      cancelAnimationFrame(raf);
      btn.style.setProperty('--hold', '0');
    };
    const fire = () => {
      stop();
      hint.classList.add('hidden');
      this.pause();
    };
    const tick = () => {
      if (gate.update(performance.now()) === 'fired') return fire();
      paint();
      if (gate.holding) raf = requestAnimationFrame(tick);
    };
    btn.addEventListener('pointerdown', (e) => {
      if (!this.runner || this.runner.paused) return;
      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic pointer (tests): no capture needed */
      }
      gate.press(performance.now());
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tick);
    });
    btn.addEventListener('pointerup', () => {
      const ev = gate.release(performance.now());
      if (ev === 'fired') return fire();
      stop();
      if (ev === 'tooShort') {
        this.pauseTaps++;
        hint.classList.remove('hidden');
        clearTimeout(hintTimer);
        hintTimer = window.setTimeout(() => hint.classList.add('hidden'), 1400);
      }
    });
    for (const t of ['pointercancel', 'lostpointercapture'] as const)
      btn.addEventListener(t, () => {
        gate.cancel();
        stop();
      });
    btn.addEventListener('contextmenu', (e) => e.preventDefault()); // long-press menu on Android
    btn.addEventListener('click', (e) => {
      if (e.detail === 0) this.pause(); // Enter / Space from a keyboard or switch control
    });
    const inPlay = () => !$('#play', this.root).classList.contains('hidden') && $('#modal').classList.contains('hidden');
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && inPlay()) this.pause();
    });
    // A call, a notification or switching apps pauses the match, so coming back
    // shows the pause sheet (and Resume's 3-2-1) instead of a puck already moving.
    this.interrupt = () => {
      if (inPlay() && !this.runner?.result) this.pause();
    };
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.interrupt();
    });
  }

  /** Pauses a running match because the app left the screen (also the iOS app's pause event, see main.ts). */
  interrupt: () => void = () => undefined;

  /** Quick taps on the pause button that did not pause (playtest counts them). */
  pauseTaps = 0;

  /** `idle`: the match paused itself (F322), so the sheet says why (F323). */
  private pause(idle = false): void {
    if (!this.runner || this.runner.paused) return;
    this.runner.paused = true;
    const modal = $('#modal');
    modal.classList.remove('hidden', 'one');
    modal.classList.remove('help');
    modal.innerHTML = `<div class="sheet"><h2>Paused</h2>${idle ? '<p class="why">Nobody was playing, so we paused.</p>' : ''}
      <button id="resumeBtn" class="btn primary" aria-label="Resume"><span class="btn-ico" aria-hidden="true">▶️</span>Resume</button>
      <button id="howBtn" class="btn">❓ How to play</button>
      <button id="restartBtn" class="btn">Restart</button>
      <button id="quitBtn" class="btn ghost">Quit to games</button></div>`;
    const close = () => modal.classList.add('hidden');
    $('#howBtn', modal).addEventListener('click', () => {
      this.sfx.play('tap');
      this.showHowTo();
    });
    $('#resumeBtn', modal).addEventListener('click', () => {
      close();
      this.runner?.resume();
    });
    $('#restartBtn', modal).addEventListener('click', () => {
      close();
      this.endMatchStats('restart');
      this.runner = null;
      this.startMatch2();
    });
    $('#quitBtn', modal).addEventListener('click', () => {
      close();
      this.endMatchStats('quit');
      this.runner = null;
      // A quit tournament game counts for nobody; the tournament waits on that game.
      if (this.tourneyMatch) this.showTournament();
      else this.showHome();
    });
  }

  /**
   * "How to play" from the pause menu: each player's half (facing them) shows the
   * ghost finger, the how-to line and the power they picked. The match stays paused.
   */
  private showHowTo(): void {
    const meta = this.current;
    if (!meta || !this.runner) return;
    const modal = $('#modal');
    const players = this.runner.players;
    const seat = (p: PlayerIndex) => {
      const pl = players[p];
      const e = energyOf(this.runner!.game, p);
      const charge = pl.power && e ? { value: e.value, active: e.active } : null;
      return howToHalfHtml({ p, name: pl.name, color: pl.color, bot: !!pl.bot, solo: players.some((q) => !!q.bot), lefty: !!pl.lefty, power: pl.power, charge }, meta);
    };
    modal.classList.remove('one');
    modal.classList.add('help');
    modal.innerHTML = `<div class="pause-help">${seat(1)}<div class="intro-mid"><button id="helpBack" class="link">← Menu</button><button id="helpResume" class="btn primary" aria-label="Resume"><span class="btn-ico" aria-hidden="true">▶️</span>Resume</button></div>${seat(0)}</div>`;
    $('#helpBack', modal).addEventListener('click', () => {
      // Back to the pause sheet: still paused (pause() needs it unpaused to open).
      if (this.runner) this.runner.paused = false;
      this.pause();
    });
    $('#helpResume', modal).addEventListener('click', () => {
      modal.classList.add('hidden');
      modal.classList.remove('help');
      this.runner?.resume();
    });
  }

  /** Restart from the pause menu: same picks, new seed. */
  private startMatch2(): void {
    this.show('intro');
    this.startMatch();
  }

  private finish(r: GameResult): void {
    const meta = this.current!;
    const seats = this.runner?.players;
    this.starters.record(meta.id, this.runner?.game.firstMover?.());
    for (const h of this.helpShown) this.help.played(meta.id, h.p, h.who);
    this.helpShown = [];
    this.adState.matchesSinceAd++;
    this.endMatchStats('done', r);
    this.store.record(
      meta.id,
      r,
      [this.picks[0]?.id ?? null, this.picks[1]?.id ?? null],
      seats ? [seats[0].bot, seats[1].bot] : undefined,
    );
    // Today's course: people's totals (not a bot's) can set the day's best on this phone.
    const daily = this.dailyDay && seats ? this.store.recordDaily(this.dailyDay, ([0, 1] as PlayerIndex[]).filter((p) => !seats[p].bot).map((p) => ({ name: seats[p].name, strokes: r.score[p] }))) : null;
    const dailyLine = (p: PlayerIndex) => {
      if (!daily?.best) return '';
      // F146: playing the bot, the day's best shows once, in the person's half (the bot's half
      // repeated it, "Today's best: 9 by Mia" above Mia's own "New best today: 9!").
      if (seats?.[p].bot && !seats?.[p === 0 ? 1 : 0].bot) return '';
      const mine = daily.newBest && daily.best.name === seats![p].name && daily.best.strokes === r.score[p];
      return `<div class="res-daily">📅 ${mine ? `New best today: ${daily.best.strokes}!` : `Today's best: ${daily.best.strokes} by ${esc(daily.best.name)}`}</div>`;
    };
    this.dailyDay = null;
    const inTourney = this.tourneyMatch && !!this.store.data.tournament && nextGame(this.store.data.tournament) === meta.id;
    if (inTourney) this.store.recordTournament(meta.id, r.winner);
    const tourney = inTourney ? this.store.data.tournament! : null;
    const tw = tourney ? tournamentWins(tourney) : null;
    const champ = tourney ? champion(tourney) : null;
    this.stage.stop();
    this.sfx.play('win');
    const { profiles, history } = this.store.data;
    const night = this.store.night;
    const solo = this.store.solo;
    // Lost twice in a row to this bot: offer an easier one, on the person's half.
    const offer = easierOffer(history, meta.id, profiles);
    const level = (v: string) => v[0].toUpperCase() + v.slice(1);
    const half = (p: PlayerIndex) => {
      const won = r.winner === p;
      const draw = r.winner === null;
      // In solo play the bot's half speaks about the bot, not to it.
      const botHalf = solo && !!seats?.[p].bot;
      const title = draw ? 'Draw!' : botHalf ? (won ? 'Bot wins' : 'Bot lost') : won ? 'You win!' : loserTitle(r.score[p], r.score[p === 0 ? 1 : 0]);
      const faces = !!seats?.[p].bot && !seats?.[(p === 0 ? 1 : 0)].bot;
      // F229: that bot half faces the person, so its score ("1 – 0") and record ("Bot: 2 – 0")
      // read back to front right above the person's own ("0 – 1", "You vs the bot: 0 – 2").
      // It keeps its headline and name line; the numbers show once, in the person's half.
      return `<div class="half p${p} ${won ? 'won' : ''}${faces ? ' faces' : ''}" style="--c:${profiles[p].color};--ink:${inkOn(profiles[p].color)}"><div class="half-inner">
        <div class="res-title">${title}</div>
        ${faces ? '' : scoreHtml(r.score[p], r.score[p === 0 ? 1 : 0], scoreLabels([seatName(profiles, 0), seatName(profiles, 1)], [!!seats?.[0].bot, !!seats?.[1].bot], p))}
        ${r.unit && !faces ? `<div class="res-unit">${esc(r.unit)}</div>` : ''}
        ${r.summary && !faces ? `<div class="res-how">${esc(r.summary)}</div>` : ''}
        <div class="who">${esc(seatName(profiles, p))}${seats?.[p].bot ? ` 🤖${botFace(seats[p].bot!)}` : ''}${won ? ' 🏆' : ''}</div>
        ${dailyLine(p)}
        ${faces ? '' : `<div class="res-night">${tw ? `🏆 ${champ === p ? 'Tournament champion!' : 'Tournament:'} ${tw[p]} – ${tw[p === 0 ? 1 : 0]}` : `${solo ? (botHalf ? 'Bot' : 'You vs the bot') : 'Match night'}: ${night.wins[p]} – ${night.wins[p === 0 ? 1 : 0]}`}</div>`}
        ${
          offer?.person === p
            ? offer.headStart
              ? `<button class="btn easier" id="easierBtn" data-head="${offer.headStart}" aria-label="Give yourself a head start: ${offer.headStart} of 3 stars">⭐ Want a head start?</button>`
              : `<button class="btn easier" id="easierBtn" data-v="${offer.to}" aria-label="Make the bot easier: ${level(offer.from)} to ${level(offer.to)}">🤖 Make the bot easier?</button>`
            : ''
        }
      </div></div>`;
    };
    const res = $('#result');
    // F231: the middle buttons read upright only for the bottom seat; an icon on each lets
    // the top player (and a kid who can't read yet) tell Games from Rematch.
    res.innerHTML = `${half(1)}<div class="intro-mid">
        <button id="homeBtn" class="btn ghost" aria-label="Games"><span class="btn-ico" aria-hidden="true">🏠</span>Games</button>
        ${tourney ? `<button id="tourneyNextBtn" class="btn primary">${champ !== null ? '🏆 Champion' : '<span class="btn-ico" aria-hidden="true">▶️</span>Next game'}</button>` : `<button id="rematchBtn" class="btn primary" aria-label="Rematch"><span class="btn-ico" aria-hidden="true">🔁</span>Rematch</button>`}
      </div>${half(0)}`;
    this.show('result');
    // A tap meant for the game (a last swing, a mashed button) must not skip the result
    // before both players have seen it: the buttons wake up a moment after it appears.
    const settle = [...res.querySelectorAll<HTMLButtonElement>('button')];
    for (const b of settle) b.disabled = true;
    res.classList.add('settling');
    window.setTimeout(() => {
      for (const b of settle) if (!b.classList.contains('on')) b.disabled = false;
      res.classList.remove('settling');
    }, RESULT_SETTLE_MS);
    $('#homeBtn', res).addEventListener('click', () =>
      this.betweenMatches(() => {
        this.tourneyMatch = false;
        this.showHome();
      }),
    );
    res.querySelector('#rematchBtn')?.addEventListener('click', () => this.betweenMatches(() => this.openGame(meta.id)));
    res.querySelector('#tourneyNextBtn')?.addEventListener('click', () => this.betweenMatches(() => this.showTournament()));
    const easier = res.querySelector<HTMLButtonElement>('#easierBtn');
    if (offer && easier) {
      easier.addEventListener('click', () => {
        if (offer.headStart) {
          this.store.setHeadStart(offer.person, offer.headStart);
          easier.textContent = `⭐ Head start ${'★'.repeat(offer.headStart)} ✓`;
        } else {
          this.store.setBotLevel(offer.bot, meta.id, offer.to);
          easier.textContent = `🤖 Bot is ${botFace(offer.to)} ${level(offer.to)} now ✓`;
        }
        easier.removeAttribute('aria-label');
        easier.disabled = true;
        easier.classList.add('on');
        this.sfx.play('tap');
      });
    }
  }
}

/**
 * F311: the result half's score with a small name under each number ("2 – 3" over "You" and
 * "Bot"), so each player reads which number is theirs. Long names are cut with an ellipsis.
 */
function scoreHtml(mine: number, theirs: number, [me, them]: [string, string]): string {
  const side = (n: number, who: string) => `<span class="rs-side"><span class="rs-n">${n}</span><span class="rs-who">${esc(who)}</span></span>`;
  return `<div class="res-score">${side(mine, me)}<span class="rs-dash">–</span>${side(theirs, them)}</div>`;
}
