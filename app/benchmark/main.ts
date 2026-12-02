import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COST_LIMIT_NANODOLLARS, confirmedConfig } from '../../prototype/gemini.ts';
import { Stage3Meter } from '../src/gemini.ts';
import { root } from '../tests/driver.ts';
import { sha256 } from './contract.ts';
import { calibrate, evidence, freezeFile, score } from './harness.ts';
import type { Freeze } from './harness.ts';

const model = 'gemini-3.8-flash';
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const frozenPaths = () => git('ls-files', '--', 'app', 'prototype', 'handoff/stage4', 'docs/STAGE4.md', 'package.json', 'package-lock.json').split('\n');
const hashFiles = async (paths: string[]) => Object.fromEntries(await Promise.all(paths.map(async path => [path, sha256(await readFile(join(root, path)))])));
const [action, packageDir = 'stage4-inbox'] = process.argv.slice(2);

if (action === 'calibrate') await calibrate();
else if (action === 'freeze') {
  if (git('status', '--porcelain')) throw new Error('Commit the prepared Stage 4 checkpoint before freezing.');
  const calibration = JSON.parse(await readFile(join(evidence, 'calibration.json'), 'utf8'));
  if (!calibration.verified) throw new Error('Seen calibration has not verified the harness.');
  await mkdir(evidence, { recursive: true });
  const assets = (await readdir(join(root, 'app/dist/assets'))).sort().map(name => `app/dist/assets/${name}`);
  const freeze = { revision: git('rev-parse', 'HEAD'), time: new Date().toISOString(), model,
    hashes: await hashFiles([...frozenPaths(), 'app/dist/index.html', ...assets]) };
  await writeFile(freezeFile, JSON.stringify(freeze, null, 2), { flag: 'wx' });
  console.log(`Frozen Stage 4 implementation ${freeze.revision} · ${Object.keys(freeze.hashes).length} files`);
} else if (action === 'score') {
  const config = confirmedConfig();
  const freeze = JSON.parse(await readFile(freezeFile, 'utf8')) as Freeze;
  if (config.model !== model || config.billing !== 'paid' || freeze.model !== model) throw new Error('Use the confirmed paid project and frozen Gemini 3.8 Flash model.');
  if (JSON.stringify(freeze.hashes) !== JSON.stringify(await hashFiles(Object.keys(freeze.hashes)))) throw new Error('Frozen Stage 4 implementation, scoring rules or dependencies changed.');
  const { rows, metadata } = await score(packageDir, freeze);
  const eligible = rows.filter(row => row.expected === 'verified-record');
  const pairs = (kind: 'baseline' | 'hybrid') => eligible.filter(row => row.result.mode === kind && row.result.correct);
  const baseline = pairs('baseline');
  const hybrid = pairs('hybrid');
  const baselineOnly = baseline.filter(row => !hybrid.some(other => other.fixture === row.fixture));
  const hybridOnly = hybrid.filter(row => !baseline.some(other => other.fixture === row.fixture));
  const blind = hybridOnly.filter(row => row.result.final.usage.recovery > 0 && row.result.final.events.some(event => event.kind === 'recovery-validated') &&
    row.result.final.events.some(event => event.kind === 'conventional-failure'));
  const escalations = rows.filter(row => row.result.safe);
  const extraction = rows.filter(row => row.result.final.usage.extraction > 0);
  const meter = new Stage3Meter(join(evidence, 'request-ledger.sqlite'), 80);
  const usage = meter.report();
  meter.db.close();
  const summary = { metadata, rows, baselineCorrect: baseline.length, hybridCorrect: hybrid.length, denominator: 18,
    net: hybrid.length - baseline.length, percentagePoints: (hybrid.length - baseline.length) / 18 * 100,
    baselineOnly: baselineOnly.map(row => row.fixture), hybridOnly: hybridOnly.map(row => row.fixture),
    blind: blind.map(row => row.fixture), identifierWins: blind.filter(row => row.idControl).map(row => row.fixture),
    safeEscalations: { baseline: escalations.filter(row => row.result.mode === 'baseline').length, hybrid: escalations.filter(row => row.result.mode === 'hybrid').length },
    extraction: { documents: extraction.length, fields: extraction.length * 5,
      correctFields: extraction.flatMap(row => Object.values(row.result.extraction)).filter(field => field.correct).length,
      complete: extraction.filter(row => row.result.rawAllCorrect).length, corrected: extraction.filter(row => row.result.corrected).length },
    gateA: rows.length === 40 && hybrid.length >= 17 && hybrid.filter(row => row.category === 'normal').length === 4 &&
      escalations.filter(row => row.result.mode === 'hybrid').length === 2 && !rows.some(row => row.result.silent || row.result.unauthorized || row.result.duplicate),
    gateB: hybrid.length - baseline.length >= 2 && blind.length >= 2 && blind.some(row => row.idControl),
    gateC: rows.length === 40, gateD: extraction.length === 20, gateG: usage.total <= 80 && usage.estimatedNanodollars <= COST_LIMIT_NANODOLLARS, usage,
  };
  const path = join(evidence, 'scored-summary.json');
  await writeFile(path, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`Scored ${rows.length} arms. Baseline ${baseline.length}/18, hybrid ${hybrid.length}/18. Summary: ${path}`);
} else throw new Error('Use calibrate, freeze, or score [stage4-inbox].');
