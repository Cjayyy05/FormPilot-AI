import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { openBrowser, runBrowser } from './browser.ts';
import { freezeImplementation, LIVE_DIR, scoreHoldout } from './evaluate.ts';
import { calibration } from './fixtures.ts';
import type { Fixture } from './fixtures.ts';
import { confirmedConfig, createLiveGemini, readLedger, summarizeLedger } from './gemini.ts';
import type { Purpose } from './gemini.ts';
import { generatePdfFixtures, smokePdf } from './pdf-smoke.ts';
import { startPortal } from './portal.ts';

const privateDir = 'evidence/private';
const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
const log = (kind: string, detail?: unknown) => {
  if (kind === 'candidate-snapshot') {
    const snapshot = detail as { id: string; scope: string; candidates: unknown[] };
    console.log(`candidate-snapshot · ${snapshot.id} · ${snapshot.scope} · ${snapshot.candidates.length} candidates`);
    return;
  }
  console.log(kind, detail === undefined ? '' : JSON.stringify(detail));
};
const save = async (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);

function lookup(name: string | undefined): Fixture {
  if (name && Object.hasOwn(calibration, name)) return calibration[name as keyof typeof calibration];
  throw new Error(`Choose a local fixture: ${Object.keys(calibration).join(', ')}`);
}

async function runLocal(fixture: Fixture, options: Parameters<typeof runBrowser>[3], port?: number) {
  const portal = port === undefined ? await startPortal(fixture) : undefined;
  try {
    const browser = await openBrowser();
    try {
      return await runBrowser(browser, portal?.origin ?? `http://127.0.0.1:${port}`, fixture.invoice, options);
    } finally { await browser.close(); }
  } finally { await portal?.close(); }
}

async function liveAction(action: string | undefined) {
  const gemini = createLiveGemini();
  await mkdir(LIVE_DIR, { recursive: true });
  if (action === 'qualify') {
    const fixture = calibration.renamed;
    const result = await runLocal(fixture, { adviser: gemini.adviser('qualification', fixture.id), log });
    const time = new Date().toISOString().replace(/[:.]/g, '-');
    await save(`${LIVE_DIR}/qualification-${gemini.model}-${time}.json`, result);
    await save(`${LIVE_DIR}/qualification-${gemini.model}.json`, result);
    if (!result.validatedAiAction || result.outcome !== 'verified-draft') process.exitCode = 1;
    return;
  }
  if (action !== 'calibrate' && action !== 'pdf') throw new Error('Use live qualify, live calibrate, or live pdf');
  const qualified = JSON.parse(await readFile(`${LIVE_DIR}/qualification-${gemini.model}.json`, 'utf8').catch(() => 'null'));
  if (qualified?.outcome !== 'verified-draft' || !qualified.validatedAiAction) throw new Error('Qualify the selected Gemini model first');
  if (action === 'calibrate') {
    const results = [];
    for (const fixture of [calibration['popup-changed'], calibration.ambiguous]) {
      const result = await runLocal(fixture, { adviser: gemini.adviser('calibration', fixture.id), log });
      results.push({ fixture: fixture.id, result });
      await save(`${LIVE_DIR}/calibration-${gemini.model}.json`, results);
      if (/Gemini request (failed|timed out)|budget exhausted|allocation exhausted/.test(result.reason ?? '')) {
        process.exitCode = 1;
        break;
      }
    }
    return;
  }
  const browser = await openBrowser();
  try {
    const results = await smokePdf(browser, gemini);
    await writeFile(`${LIVE_DIR}/pdf-smoke-${gemini.model}.json`, `${JSON.stringify(results, null, 2)}\n`, { flag: 'wx' });
    output(results);
    if (!results.every(result => result.ok)) process.exitCode = 1;
  } finally { await browser.close(); }
}

async function main([command, name, mode, ...flags]: string[]) {
  if (command === 'portal') {
    const fixture = lookup(name ?? 'normal');
    const portal = await startPortal(fixture, 4173);
    console.log(`${portal.origin}/invoice · ${fixture.id}`);
    process.once('SIGINT', () => { void portal.close(); });
    return;
  }
  if (command === 'demo') {
    const fixture = lookup(name);
    if (mode !== 'baseline' && mode !== 'hybrid') throw new Error('Choose baseline or hybrid');
    const gemini = mode === 'hybrid' ? createLiveGemini() : undefined;
    const purpose: Purpose = 'demo';
    const holdFlag = flags.find(flag => flag.startsWith('--hold-ms='));
    const holdMs = holdFlag ? Number(holdFlag.split('=')[1]) : 2_000;
    const portFlag = flags.find(flag => flag.startsWith('--port='));
    const port = portFlag ? Number(portFlag.split('=')[1]) : undefined;
    if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 30_000 || (port !== undefined && port !== 4173)) throw new Error('Invalid demo timeout or loopback port');
    await mkdir(privateDir, { recursive: true });
    const time = new Date().toISOString().replace(/[:.]/g, '-');
    const base = `${privateDir}/${fixture.id}-${mode}-${time}`;
    const result = await runLocal(fixture, { adviser: gemini?.adviser(purpose, fixture.id), holdMs, log,
      screenshot: flags.includes('--capture') ? `${base}.png` : undefined }, port);
    await save(`${base}.json`, result);
    console.log(`Evidence: ${base}.json`);
    if (gemini) output(summarizeLedger(readLedger()));
    if (result.outcome === 'escalated') process.exitCode = 2;
    return;
  }
  if (command === 'pdf-fixtures') {
    const browser = await openBrowser();
    try { output(Object.fromEntries(Object.entries(await generatePdfFixtures(browser)).map(([kind, bytes]) => [kind, bytes.length]))); }
    finally { await browser.close(); }
    return;
  }
  if (command === 'budget') { output(summarizeLedger(readLedger())); return; }
  if (command === 'live') {
    try { await liveAction(name); }
    finally { output(summarizeLedger(readLedger())); }
    return;
  }
  if (command === 'freeze') { output(await freezeImplementation(confirmedConfig().model)); return; }
  if (command === 'score') { output(await scoreHoldout(createLiveGemini(), name)); return; }
  throw new Error('Commands: portal, demo, pdf-fixtures, live, budget, freeze, score');
}

main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : 'Stage 2 command failed');
  process.exitCode = 1;
});
