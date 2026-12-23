import { expect, test, type Page } from '@playwright/test';

// Anonymous play stats (engine/telemetry.ts, docs/telemetry.md), walked with the `?telemetry`
// stand-in that keeps batches in window.__telemetry instead of sending them.

type Hook = {
  store: { data: { profiles: { bot: string | null; name: string }[] }; save(): void };
  stats: { flush(): Promise<void> } | null;
  showHome(): void;
  openGame(id: string): void;
  runner: { fastForward(s: number): void } | null;
};
type Sent = { event: string; properties: Record<string, unknown> };

async function open(page: Page, query: string) {
  await page.goto(`/?seed=STATS${query}`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('.logo')).toContainText('Fami');
}

async function sent(page: Page): Promise<Sent[]> {
  return page.evaluate(async () => {
    await (window as unknown as { __famiduel: Hook }).__famiduel.stats?.flush();
    const sink = (window as unknown as { __telemetry?: { bodies: string[] } }).__telemetry;
    return (sink?.bodies ?? []).flatMap((b) => {
      const { props } = JSON.parse(b) as { props: { e: [string, number, Record<string, unknown>][] } & Record<string, unknown> };
      const { e, ...head } = props;
      return e.map(([event, , p]) => ({ event, properties: { ...head, ...p } }));
    });
  });
}

test('a plain browser sends no stats', async ({ page }) => {
  await open(page, '');
  expect(await page.evaluate(() => (window as unknown as { __famiduel: Hook }).__famiduel.stats)).toBeNull();
  expect(await sent(page)).toEqual([]);
});

test('a match, an ad and Remove ads each send one anonymous event, with no names', async ({ page }) => {
  await open(page, '&telemetry&fakeads=now');
  await page.evaluate(() => {
    const app = (window as unknown as { __famiduel: Hook }).__famiduel;
    app.store.data.profiles[0].bot = null;
    app.store.data.profiles[0].name = 'Zelda Secretname';
    app.store.data.profiles[1].bot = 'normal';
    app.store.save();
    app.showHome();
    app.openGame('airhockey');
  });
  // Start straight away (the intro's Ready flow is covered elsewhere).
  await page.evaluate(() => (window as unknown as { __famiduel: { startMatch(): void } }).__famiduel.startMatch());
  await expect(page.locator('#play')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __famiduel: Hook }).__famiduel.runner!.fastForward(900));
  await expect(page.locator('#result')).toBeVisible();
  await page.waitForTimeout(900);
  await page.click('#rematchBtn');
  await expect(page.locator('#fakeAd')).toBeVisible();
  await page.click('#fakeAdClose');
  await expect(page.locator('#intro')).toBeVisible();
  await page.evaluate(() => (window as unknown as { __famiduel: Hook }).__famiduel.showHome());
  await page.click('#settingsBtn');
  await page.click('#removeAds');
  await expect(page.locator('#adsGone')).toBeVisible();

  const ev = await sent(page);
  const names = ev.map((e) => e.event);
  expect(names[0]).toBe('app_open');
  for (const n of ['match_start', 'match_end', 'ad_shown', 'ad_impression', 'settings_open', 'remove_ads_tap', 'purchase']) expect(names, n).toContain(n);
  const end = ev.find((e) => e.event === 'match_end')!;
  expect(end.properties).toMatchObject({ game: 'airhockey', seats: 'solo', bot: 'normal', outcome: 'done', first_time: true, day_n: 0 });
  expect(['win', 'loss', 'draw']).toContain(end.properties.result);
  expect(ev.find((e) => e.event === 'ad_impression')!.properties).toMatchObject({ value: 0.004, currency: 'USD' });
  expect(ev.find((e) => e.event === 'purchase')!.properties).toMatchObject({ product: 'removeads', value: 4.99, currency: 'USD', ads_removed: false });
  const ids = new Set(ev.map((e) => e.properties.id));
  expect(ids.size).toBe(1);
  expect(JSON.stringify(ev)).not.toContain('Secretname');
});
