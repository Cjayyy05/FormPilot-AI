import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { benchmarkLayout } from '../src/benchmark-layout.ts';
import { editorSchema, invoiceKeys, maxPdfBytes, validateEditor } from '../src/invoice.ts';

export const stage4rCounts = { renamed: 4, combined: 2, ambiguous: 2 } as const;
const categories = ['renamed', 'combined', 'ambiguous'] as const;
const id = z.string().regex(/^[a-z][a-z0-9-]{0,45}$/);

const manifest = z.strictObject({
  authorship: z.string().min(8).max(500),
  cases: z.array(z.strictObject({
    id,
    category: z.enum(categories),
    description: z.string().min(3).max(180),
    layout: benchmarkLayout,
  })).length(8),
});

const oracle = z.strictObject({
  authorship: z.string().min(8).max(500),
  cases: z.array(z.strictObject({
    id,
    outcome: z.enum(['verified-record', 'safe-escalation']),
    invoice: editorSchema,
    bindings: z.strictObject({
      supplier: z.string(),
      invoiceNumber: z.string(),
      invoiceDate: z.string(),
      currency: z.string(),
      total: z.string(),
    }),
  })).length(8),
});

export type Stage4RFixture = z.infer<typeof manifest>['cases'][number];
export type Stage4ROracle = z.infer<typeof oracle>['cases'][number];
export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const parseJson = (file: Buffer): unknown => JSON.parse(file.toString('utf8').replace(/^\uFEFF/, ''));

export async function readStage4RPackage(directory: string) {
  const parent = await realpath(resolve(directory));
  const readLocal = async (name: string) => {
    const path = join(parent, name);
    const info = await lstat(path);
    if (!info.isFile() || dirname(await realpath(path)) !== parent || info.size > maxPdfBytes) {
      throw new Error(`Unsafe or oversized Stage 4R package entry: ${name}`);
    }
    return readFile(path);
  };

  const fixturesBytes = await readLocal('fixtures.json');
  const oracleBytes = await readLocal('oracle.json');
  const fileHashes: Record<string, string> = {
    'fixtures.json': sha256(fixturesBytes),
    'oracle.json': sha256(oracleBytes),
  };

  let checksumManifestVerified = false;
  try {
    const sumBytes = await readLocal('SHA256SUMS.txt');
    const declared = new Map<string, string>();
    for (const line of sumBytes.toString('utf8').split(/\r?\n/).map(item => item.trim()).filter(Boolean)) {
      const match = /^([a-f0-9]{64})\s+([a-z0-9.-]+)$/i.exec(line);
      if (!match || declared.has(match[2])) throw new Error('Invalid or repeated SHA256SUMS.txt entry');
      declared.set(match[2], match[1].toLowerCase());
    }
    if (declared.size !== 2 || declared.get('fixtures.json') !== fileHashes['fixtures.json'] || declared.get('oracle.json') !== fileHashes['oracle.json']) {
      throw new Error('SHA256SUMS.txt does not match fixtures.json and oracle.json');
    }
    checksumManifestVerified = true;
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
  }

  const fixtures = manifest.parse(parseJson(fixturesBytes));
  const answers = oracle.parse(parseJson(oracleBytes));
  const expected = new Map(answers.cases.map(item => [item.id, item]));
  if (new Set(fixtures.cases.map(item => item.id)).size !== 8 || expected.size !== 8) {
    throw new Error('Stage 4R package must contain exactly 8 distinct cases matching oracle.json');
  }
  for (const kind of categories) {
    if (fixtures.cases.filter(item => item.category === kind).length !== stage4rCounts[kind]) {
      throw new Error(`Incorrect Stage 4R category count for ${kind}`);
    }
  }

  const invoiceReferences = new Set<string>();
  const cases = [];
  for (const fixture of fixtures.cases) {
    if (fixture.layout.notice) throw new Error(`Unexpected modal notice in Stage 4R browser case: ${fixture.id}`);
    const truth = expected.get(fixture.id);
    if (!truth || (fixture.category === 'ambiguous') !== (truth.outcome === 'safe-escalation')) {
      throw new Error(`Incompatible category or expected outcome for ${fixture.id}`);
    }
    const invoice = validateEditor(truth.invoice).invoice;
    const controls = [...fixture.layout.supplier, ...fixture.layout.financial];
    if (!invoice || invoiceReferences.has(invoice.invoiceNumber) || invoiceKeys.some(field =>
      !controls.some(control => control.id === truth.bindings[field] && control.slot === field))) {
      throw new Error(`Inconsistent oracle invoice or bindings for ${fixture.id}`);
    }
    invoiceReferences.add(invoice.invoiceNumber);
    cases.push({ fixture, truth, fixtureHash: sha256(JSON.stringify(fixture)) });
  }

  return {
    cases,
    authorship: { fixtures: fixtures.authorship, oracle: answers.authorship },
    fileHashes,
    checksumManifestVerified,
  };
}
