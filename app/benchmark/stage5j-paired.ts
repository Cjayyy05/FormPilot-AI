import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { casesSchema, manifestSchema } from './stage5j-contract.ts';
import { startApplication } from '../src/server.ts';
import { call, awaitRun, root } from '../tests/driver.ts';
import type { LibraryEntry } from '../src/authoring-model.ts';
import { assetCatalog } from '../src/workflows.ts';
const out = join(root, 'evidence', 'stage5j');
const verified = manifestSchema.parse(JSON.parse(await readFile(join(out, 'preflight.json'), 'utf8')));
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), verified.freeze);
assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '');
for (const [key, value] of Object.entries({
  FORMPILOT_ENABLE_LIVE_GEMINI: '1',
  FORMPILOT_LEDGER: 'stage5j',
  FORMPILOT_STAGE5J_AUTHORIZED: '1',
  FORMPILOT_MODEL: 'gemini-3.8-flash',
}))
  assert.equal(process.env[key], value, 'Separate live authorization is required.');
const bytes = await readFile(resolve(process.argv[2])); // Execution receives cases.json only.
assert.equal(createHash('sha256').update(bytes).digest('hex'), verified.cases);
const cases = casesSchema.parse(JSON.parse(bytes.toString('utf8')));
const results = join(out, 'first-paired-outcomes');
await mkdir(results); // Refuse to overwrite or replay a first arm.
const state = await mkdtemp(join(root, 'var', 'stage5j-paired-'));
const options = {
  preparationOnly: true,
  espoDirectory: join(root, 'var', 'stage5j-espocrm'),
  snipeDirectory: join(root, '..', 'FormPilot AI Practical Experiments', 'continuation', 'docker'),
};
const seed = join(state, 'seed');
const app = await startApplication({ ...options, dataDir: seed, offline: true });
const ids = new Map<string, string>();
try {
  for (const target of ['snipe-it', 'espocrm'] as const) {
    const input =
      target === 'espocrm'
        ? {
            firstName: 'Pilot',
            lastName: 'Qualification',
            accountName: 'Synthetic Seed',
            emailAddress: 'seed@example.invalid',
            phoneNumber: '+12025550124',
            description: 'Offline dry run',
          }
        : {
            assetTag: 'FP-5J-SEED',
            serial: 'SN-SEED',
            assetName: 'Qualification laptop',
            company: assetCatalog.company.name,
            model: assetCatalog.model.name,
            status: assetCatalog.status.name,
          };
    const { data: entry, status } = await call<LibraryEntry>(app.origin, '/api/workflows', 'POST', {
      name: 'Stage 5J ' + target,
      target,
      scaffold: true,
    });
    assert.equal(status, 201);
    const route = '/api/workflows/' + entry.id;
    const dry = await call<{ id: string; entry: LibraryEntry }>(app.origin, route + '/test', 'POST', {
      revision: entry.revision,
      input,
    });
    assert.equal(dry.status, 202);
    await awaitRun(app.origin, dry.data.id, 'prepared');
    assert.equal(
      (
        await call(app.origin, route + '/publish', 'POST', {
          revision: dry.data.entry.revision,
          testRunId: dry.data.id,
          reviewed: true,
        })
      ).status,
      200,
    );
    ids.set(target, entry.id);
  }
} finally {
  await app.close();
}
for (const [i, c] of cases.entries())
  for (const mode of (i % 2 ? ['hybrid', 'baseline'] : ['baseline', 'hybrid']) as ('hybrid' | 'baseline')[]) {
    const dataDir = join(state, c.id + '-' + mode);
    await mkdir(dataDir);
    await cp(join(seed, 'formpilot.sqlite'), join(dataDir, 'formpilot.sqlite'));
    const app = await startApplication({
      ...options,
      dataDir,
      offline: mode === 'baseline',
      experiment: c.presentation,
    });
    const start = performance.now();
    const file = join(results, c.id + '-' + mode + '.json');
    try {
      const run = await call<{ id: string }>(
        app.origin,
        '/api/workflows/' + ids.get(c.presentation.target) + '/execute',
        'POST',
        { version: 1, input: c.input, mode, cache: false },
      );
      assert.equal(run.status, 202);
      const outcome = await awaitRun(app.origin, run.data.id, ['needs-review', 'awaiting-approval']);
      const evidence = {
        caseId: c.id,
        target: c.presentation.target,
        mode,
        durationMs: performance.now() - start,
        run: outcome.run,
        events: outcome.events,
        usage: outcome.usage,
      };
      await writeFile(file, JSON.stringify(evidence, null, 2), { flag: 'wx' });
      if (
        /budget|unavailable|timed out|consecutive provider|sign in|fetch failed|gemini request failed|rejected the request|pricing window/i.test(
          outcome.run.failure ?? '',
        )
      )
        throw new Error('Infrastructure or allowance stop. Preserve this arm and investigate.');
    } catch (error) {
      await writeFile(
        file + '.interruption.json',
        JSON.stringify({
          elapsedMs: performance.now() - start,
          reason: error instanceof Error ? error.message : 'Interrupted',
        }),
        { flag: 'wx' },
      );
      throw error;
    } finally {
      await app.close();
    }
  }
console.log('Forty first arm records saved. Score against the sealed oracle separately.');
