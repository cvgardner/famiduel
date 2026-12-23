# Anonymous play stats (since 1.1.3)

Chris, 23 Dec 2026, before the first paid campaign: "I'd need to know stickiness, retention, and
hopefully be able to calculate LTV of a user or ARPU ... the dream is to have ARPU > CAC but we
also need to know enough to be able to tweak those levers." Apple's own reports hide anything
under ~5 users, so the app counts for itself.

## What the app sends (src/core/telemetry.ts, src/engine/telemetry.ts)

Store build only, and only when `VITE_STATS_URL` is set (`scripts/ios-set-telemetry.sh`). A
plain browser sends nothing; `?telemetry` keeps the bodies in `window.__telemetry` for tests.

Every event carries: a random id made on the phone (not the IDFA or IDFV, never linked to a
person), the install day (UTC), whether the install day is known (phones that had the app
before 1.1.3 count as "unknown" and stay out of cohorts), days since install (`day_n`), the
session number, whether ads are removed, iPhone/iPad, the phone's language setting
(`en-US`), the app version. **Never** player names, scores, history or location.

| Event | When | Extra fields |
|---|---|---|
| `app_open` | launch, or back after 30+ min away (a new session) | `launch` cold/resume, `first_open`, `minutes_away` |
| `app_pause` | the app leaves the screen | `session_s` (session length so far) |
| `match_start` | a match starts | `game`, `seats` duel/solo/bots, `bot` level, `powers`, `tourney`, `daily`, `first_time` |
| `match_end` | finished, quit or restarted | the above + `outcome` done/quit/restart, `duration_s`, `result` win/loss/draw (solo) |
| `ad_shown` | an interstitial shows | |
| `ad_impression` | AdMob's paid event for that ad | `value` (USD), `currency`, `precision` |
| `ad_missed` | an ad was due but not loaded | |
| `settings_open`, `remove_ads_tap` | the Remove Ads funnel | |
| `purchase` | Remove Ads bought | `value`, `currency` (from StoreKit) |
| `restore` | Restore tapped | `owned` |

`ad_impression` needs **Impression-level ad revenue** on in AdMob (Settings > Account; on since
23 Dec 2026).

## Where it goes

Events wait in local storage (kept offline, oldest dropped past 400) and go out every 30 s, at
20 waiting, and when the app leaves the screen. They are bundled into requests to
**https://palworldcardsonline.com/api/telemetry** (Chris's Palworld server, chosen 23 Dec 2026
instead of PostHog): each request is `{"event":"famiduel","props":{v, id, install_day, ...,
"e":[[name, time ms, props], ...]}}`, kept under 1,800 characters because the endpoint cuts
props at 2,048 (and rate-limits 30 requests per IP, then one per 2 s). Requests use Capacitor's
native HTTP, so the web view's cross-origin rules don't apply. A 2xx or a 4xx (other than 429)
clears the bundle; anything else retries later.

Server side: rows land in the `events` table of `/var/lib/pcg/pcg_games.db` (name `famiduel`).
The server adds the country looked up from the IP (`cc`) to props on arrival. A database trigger
(`famiduel_no_ip`, installed 23 Dec 2026, backup /var/lib/pcg/backup-before-famiduel-trigger.db) blanks the IP on every FamiDuel row as it is written, and
the Palworld engagement digest skips these rows (Chris, 23 Dec 2026). The server deletes events
after 180 days: export before then (below) to keep long-term LTV.

## Reading the numbers

```
bash scripts/pull-stats.sh stats.json      # on Chris's Mac (SSH to the VM, read-only query)
npm run metrics -- --file stats.json       # retention, stickiness, ARPU, LTV
npm run metrics -- --file stats.json --spend 250 --from 2026-12-24 --to 2026-12-31 --out report.md
```

Formulas (src/core/metrics.ts):

- **Day N retention**: of installs at least N+1 days old, the share active on exactly day N.
- **Stickiness**: average daily actives over the last 30 full days ÷ monthly actives.
- **ARPDAU**: (ad revenue + Remove Ads × 0.85) ÷ active phone-days. `--iap-share` changes Apple's cut.
- **LTV by day N**: revenue from a cohort's first N days ÷ installs in it (only cohorts old enough).
- **Projected LTV**: retention fitted as R(d) = a·d^-b, summed over 180 days (`--horizon`) for
  expected active days, × ARPDAU.
- **CAC**: spend ÷ measured installs in the spend's install days. Organic installs were ~0.2 a
  day before the campaign, so a campaign window is nearly all paid. Meta can't tie a single
  install to an ad without tracking (Chris chose no tracking), so CAC is per install window.
- **LTV/CAC** above 1, and the payback day, say whether an install earns back what it cost.

## Levers it shows

Retention by day (first-time experience, which games bring people back), matches per session
and quit rates per game, solo vs two-player play and bot results (difficulty), ads per active
day and missed ads (ad pacing and fill: `src/core/adpolicy.ts`), eCPM, and the Remove Ads
funnel (settings opened → tapped → bought).
