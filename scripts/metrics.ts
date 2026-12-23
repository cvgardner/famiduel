// FamiDuel business numbers from the anonymous stats: retention, stickiness, ARPU, LTV, CAC.
//
//   bash scripts/pull-stats.sh stats.json                 # on Chris's Mac: export from the server
//   npm run metrics -- --file stats.json                  # the report
//   npm run metrics -- --file stats.json --spend 250 --from 2026-12-24 --to 2026-12-31
//   options: --out report.md  --iap-share 0.85  --horizon 180  --now 2027-01-15
//
// The export is a JSON array of {ts, props} rows (the server's `events` table, name 'famiduel');
// each props is one bundle from engine/telemetry.ts. Formulas: docs/telemetry.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { computeMetrics, reportMarkdown, rowsFromExport } from '../src/core/metrics';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const file = arg('file');
if (!file) {
  console.error('usage: npm run metrics -- --file stats.json [--spend N --from YYYY-MM-DD --to YYYY-MM-DD] [--out report.md]');
  process.exit(1);
}
const rows = rowsFromExport(JSON.parse(readFileSync(file, 'utf8') || '[]'));
const spend = arg('spend');
const from = arg('from');
const to = arg('to');
if (spend && !(from && to)) {
  console.error('--spend needs --from and --to (the UTC install days the spend covers)');
  process.exit(1);
}
const now = arg('now') ? Date.parse(`${arg('now')}T00:00:00Z`) : Date.now();
const report = computeMetrics(rows, {
  now,
  iapShare: arg('iap-share') ? Number(arg('iap-share')) : undefined,
  horizon: arg('horizon') ? Number(arg('horizon')) : undefined,
  spend: spend ? { amount: Number(spend), from: from!, to: to! } : undefined,
});
const md = reportMarkdown(report, new Date(now).toISOString().slice(0, 10));
const out = arg('out');
if (out) writeFileSync(out, md);
console.log(md);
