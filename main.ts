// Launch Radar entrypoint (Node 22, standard library only, no network).
//
// Reads the sealed snapshot at /input/snapshot.json, scores every protocol that
// records no token with the peer-calibrated model in lib/model.ts, and writes:
//   /output/board.json    the ranked board (the gate reads this)
//   /output/data.js       the same board for the dashboard (single source of truth:
//                         the page displays these farm steps verbatim, it does
//                         not regenerate them, so screen and board cannot drift)
//   /output/dashboard/    copied from this repository's dashboard/
//   /output/screenshots/  copied from this repository's screenshots/
//   /output/dossier.json  buildDossier from vendor/makefun-board.ts, written last
//
// Deterministic: no clock, no randomness; two runs write identical bytes.
// Local run: mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`launch radar: no snapshot at ${inputFile}\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) {
  process.stderr.write(`launch radar: board refused by own gate check: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

function copyTree(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    const st = statSync(path);
    if (st.isDirectory()) {
      copied.push(...copyTree(path, join(to, name)).map((n) => `${name}/${n}`));
    } else if (st.isFile()) {
      copyFileSync(path, join(to, name));
      copied.push(name);
    }
  }
  return copied;
}

const dash = copyTree(join(here, 'dashboard'), join(out, 'dashboard'));
if (!dash.some((n) => n === 'index.html') || !dash.some((n) => n.endsWith('.css')) || !dash.some((n) => n.endsWith('.js'))) {
  process.stderr.write('launch radar: dashboard/ must hold index.html plus a .css and a .js file\n');
  process.exit(1);
}
const shots = copyTree(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3 || shots.length > 4) {
  process.stderr.write(`launch radar: screenshots/ holds ${shots.length} images, the gate wants 3 to 4\n`);
  process.exit(1);
}

writeFileSync(
  join(out, 'dossier.json'),
  buildDossier(out, {
    text_max_bytes: TEXT_MAX_BYTES,
    screenshots: { max: 4, max_bytes: 524_288 },
    dashboard: { max_files: 400, max_bytes: 4_194_304 },
  }),
);

process.stdout.write(
  `launch radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} watchlist, ` +
    `${board.length} board rows (${radar.early_size} early, ${radar.product_size} product-flagged), ` +
    `${radar.live_size} live calibration rows\n` +
    `launch radar: backtest n=${radar.backtest.n} median|log10 err|=${radar.backtest.median_log10_error} ` +
    `within3x=${radar.backtest.within_3x} (flat 0.25x: ${radar.backtest.flat_median_log10_error}/${radar.backtest.flat_within_3x})\n` +
    `launch radar: wrote board.json, data.js, dashboard (${dash.length} files), screenshots (${shots.length}), dossier.json to ${out}\n`,
);
