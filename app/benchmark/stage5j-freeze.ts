import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { root } from '../tests/driver.ts';

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '', 'Working tree must be clean before freezing.');

const commit = git('rev-parse', 'HEAD');
assert.match(commit, /^[0-9a-f]{40}$/);

const trackedFiles = [
  'app/src/workflow-recovery.ts',
  'app/src/snipe.ts',
  'app/src/snipe-contract.ts',
  'app/src/espocrm.ts',
  'app/src/lead-contract.ts',
  'app/src/gemini.ts',
  'app/src/workflows.ts',
  'app/src/authoring-model.ts',
  'app/src/authoring-validation.ts',
  'app/src/extraction.ts',
  'app/src/recording.ts',
  'app/src/store.ts',
  'app/src/server.ts',
  'app/benchmark/stage5j-contract.ts',
  'app/benchmark/stage5j-presentation.ts',
  'app/benchmark/stage5j-preflight.ts',
  'app/benchmark/stage5j-paired.ts',
  'app/benchmark/stage5j-score.ts',
  'docs/STAGE5J-INDEPENDENT.md',
  'docs/STAGE5J-LIVE-PROPOSAL.md',
];

const files: Record<string, string> = {};
for (const rel of trackedFiles) {
  const bytes = await readFile(join(root, rel));
  files[rel] = createHash('sha256').update(bytes).digest('hex');
}

const outDir = join(root, 'evidence', 'stage5j');
await mkdir(outDir, { recursive: true });
const outPath = join(outDir, 'freeze.json');
const payload = {
  stage: '5J',
  createdAt: new Date().toISOString(),
  branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
  commit,
  fileCount: trackedFiles.length,
  files,
};
await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx' });
console.log(`Frozen Stage 5J checkpoint ${commit} (${trackedFiles.length} files) at ${outPath}`);
