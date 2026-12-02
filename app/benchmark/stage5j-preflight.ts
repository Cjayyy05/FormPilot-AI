import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { casesSchema, manifestSchema, oracleSchema } from './stage5j-contract.ts';
const root = resolve(import.meta.dirname, '../..');
const packet = resolve(process.argv[2]);
const bytes = (name: string) => readFile(join(packet, name));
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const manifest = manifestSchema.parse(JSON.parse((await bytes('manifest.json')).toString('utf8')));
const frozen = JSON.parse(await readFile(join(root, 'evidence/stage5j/freeze.json'), 'utf8'));
assert.equal(manifest.freeze, frozen.commit);
const casesBytes = await bytes('cases.json'),
  oracleBytes = await bytes('oracle.json');
assert.equal(sha(casesBytes), manifest.cases);
assert.equal(sha(oracleBytes), manifest.oracle);
const cases = casesSchema.parse(JSON.parse(casesBytes.toString('utf8')));
const oracle = oracleSchema.parse(JSON.parse(oracleBytes.toString('utf8')));
assert.equal(new Set(oracle.map((o) => o.id)).size, 20);
for (const target of ['espocrm', 'snipe-it']) {
  const descriptions = cases
    .filter((c) => c.presentation.target === target)
    .map((c) => {
      const o = oracle.find((assignment) => assignment.id === c.id);
      assert(o);
      assert.equal(o.outcome, o.category === 'blocked' ? 'stop' : 'prepare');
      assert.deepEqual(o.expected, o.outcome === 'stop' ? null : c.input);
      assert.equal(c.presentation.edits.length === 0, o.category === 'familiar');
      return o.category;
    });
  for (const [category, count] of Object.entries({ familiar: 2, changed: 6, blocked: 2 }))
    assert.equal(descriptions.filter((x) => x === category).length, count);
}
await writeFile(join(root, 'evidence/stage5j/preflight.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
console.log(
  'Independent hashes, identities, distribution and expected outcomes verified. No browser runs or model calls.',
);
