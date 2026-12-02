import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { startApplication } from '../src/server.ts';
import { parseVisualInvoice, publicInvoice } from '../src/visual/invoice.ts';
import { CanvasSession } from '../src/visual/session.ts';
import { awaitRun } from './driver.ts';

test('headless API operator and headed canvas verify a three-line standard draft without Gemini or submission', { timeout: 120_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-stage5f-'));
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => { throw new Error('DOM extraction is outside this run'); }, recommend: async () => { throw new Error('DOM recovery is outside this run'); } },
    visualAdviser: { extract: async () => publicInvoice, locate: async () => { throw new Error('Conventional run cannot call Gemini'); } } });
  try {
    const pdf = await readFile(resolve(import.meta.dirname, '../../demo-invoices/01-normal-meranti.pdf'));
    const uploaded = await fetch(`${app.origin}/api/runs`, { method: 'POST', headers: {
      origin: app.origin, 'content-type': 'application/pdf', 'x-formpilot-target': 'visual', 'x-document-name': 'synthetic-visual-test.pdf',
    }, body: new Uint8Array(pdf) });
    assert.equal(uploaded.status, 202);
    const { id } = await uploaded.json() as { id: string };
    await awaitRun(app.origin, id, 'extraction-review');
    async function send(route: string, method: 'PUT' | 'POST', data: unknown) {
      return fetch(`${app.origin}/api/runs/${id}/${route}`, { method, headers: { origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(data) });
    }
    assert.equal((await send('review', 'PUT', publicInvoice)).status, 200);
    assert.equal((await send('start', 'POST', { mode: 'baseline', visualPreset: 'standard' })).status, 202);
    const result = await awaitRun(app.origin, id, ['needs-review', 'awaiting-approval']);
    assert.equal(result.run.status, 'awaiting-approval', result.run.failure);
    const draft = app.store.get(id).draft!;
    assert.deepEqual(draft.visual, parseVisualInvoice(publicInvoice));
    const visual = draft.visual!;
    assert.throws(() => app.visualTarget!.verifyDraft(draft.id, id, { ...visual, lines: [...visual.lines].reverse() }), /differs/);
    assert.throws(() => app.visualTarget!.verifyRecord(id, { ...draft, invoice: visual }, 'missing-attempt'), /unavailable/);
    assert.equal(app.visualMeter!.report().total, 0);
    assert.equal(app.visualTarget!.count(), 0);
    const denied = await fetch(`${app.visualOrigin}/canvas/${draft.id}/review`, { method: 'POST', headers: {
      origin: app.visualOrigin!, 'content-type': 'application/json',
    }, body: JSON.stringify({ role: 'post', nonce: 'unapproved' }) });
    assert.equal(denied.status, 403);
    assert.equal(app.visualTarget!.count(), 0);
  } finally { await app.close(); }
});

test('known notice, eight rows, reordered columns and supported scaling verify without Gemini', { timeout: 150_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-stage5f-scale-'));
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null } });
  try {
    const revised = { ...publicInvoice, total: '80.00', lines: Array.from({ length: 8 }, (_, i) => ({ item: 'AP-380',
      description: `Mounting kit series ${i + 1}`, price: '10.00', quantity: '1', tax: 'ZERO' })) };
    const reviewed = parseVisualInvoice(revised);
    const saved = app.store.create('eight-lines.pdf', 1, Buffer.alloc(0), 'visual');
    const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'baseline', visualInvoice: reviewed }, 'scale-test');
    const result = await app.visual!.enter(run, { layout: { notice: 'information', appearance: 'dark', shift: 17,
      columnOrder: ['tax', 'quantity', 'item', 'price', 'description'] }, geometry: { width: 1280, height: 900, dpr: 1.5, zoom: 1.25 } });
    assert.deepEqual(result.draft.visual, reviewed);
    assert.equal(app.store.events(run.id).filter(event => event.kind === 'visual-action' && (event.detail as { action?: string }).action === 'scroll').length, 3);
    assert.equal(app.visualMeter!.report().total, 0);
    assert.equal(app.visualTarget!.count(), 0);
  } finally { await app.close(); }
});

test('unsupported and ambiguous canvas scenes stop without an actionable draft', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-stage5f-stops-'));
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null },
    visualAdviser: { locate: async (_run, _purpose, input) => ({ frame: input.frame, role: input.role,
      kind: input.kind, status: input.role === 'dismiss' ? 'unsupported' : 'ambiguous', box: null, evidence: 'Injected deterministic stop' }) } });
  try {
    for (const [layout, reason] of [[{ notice: 'unsupported' }, /unsupported/], [{ ambiguous: 'reference' }, /ambiguous/], [{ ambiguous: 'row' }, /ambiguous/]] as const) {
      const saved = app.store.create('stopped.pdf', 1, Buffer.alloc(0), 'visual');
      const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'hybrid', visualInvoice: parseVisualInvoice(publicInvoice) }, 'stop-test');
      await assert.rejects(app.visual!.enter(run, { layout }), reason);
      assert.equal(app.store.get(run.id).draft, undefined);
      assert.equal(app.visualTarget!.count(), 0);
    }
    assert.equal(app.visualMeter!.report().total, 0);
  } finally { await app.close(); }
});

test('changed public canvas confines mocked recovery to the unfamiliar header and first affected grid cell', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-stage5f-recovery-'));
  const requested: string[] = [];
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null },
    visualAdviser: { locate: async (_run, _purpose, request) => {
      requested.push(`${request.role}${request.row ? `:${request.row}` : ''}`);
      const known = request.role === 'invoice-reference' ? [577, 557, 632, 880] : request.role === 'description' && request.row === 1 ? [511, 539, 564, 792] : null;
      assert.ok(known, `Unexpected fallback for a public conventional control: ${request.role}`);
      return { frame: request.frame, role: request.role, kind: request.kind, status: 'found', box: known, evidence: 'Injected test proposal.' };
    } } });
  try {
    const saved = app.store.create('changed.pdf', 1, Buffer.alloc(0), 'visual');
    const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'hybrid', visualPreset: 'changed',
      visualInvoice: parseVisualInvoice(publicInvoice) }, 'changed-test');
    const result = await app.visual!.enter(run);
    assert.deepEqual(result.draft.visual, parseVisualInvoice(publicInvoice));
    assert.deepEqual(requested, ['invoice-reference', 'description:1']);
    assert.equal(app.store.events(run.id).filter(e => e.kind === 'visual-anchor-reused').length, 2);
  } finally { await app.close(); }
});

test('fractional dark canvas reads familiar full captions without model calls', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-5fr-fractional-'));
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null } });
  try {
    const saved = app.store.create('fractional.pdf', 1, Buffer.alloc(0), 'visual');
    const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'baseline', visualInvoice: parseVisualInvoice(publicInvoice) }, 'scale-test');
    const result = await app.visual!.enter(run, { layout: { appearance: 'dark', shift: 30 },
      geometry: { width: 1120, height: 780, dpr: 2, zoom: 0.9 } });
    assert.deepEqual(result.draft.visual, parseVisualInvoice(publicInvoice));
    assert.equal(app.visualMeter!.report().total, 0);
  } finally { await app.close(); }
});

test('full captions reject a grid prefix collision and classify a scaled notice before acting', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-5fr-notice-'));
  const requested: string[] = [];
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null },
    visualAdviser: { locate: async (_id, _purpose, request) => {
      requested.push(request.role);
      const box = request.role === 'dismiss' ? [468,224,523,505] : request.role === 'description' ? [510,278,565,532] : null;
      assert(box, `A familiar target consumed a recovery: ${request.role}`);
      return { frame: request.frame, role: request.role, kind: request.kind, status: 'found', box, evidence: 'Injected full caption' };
    } } });
  try {
    const invoice = parseVisualInvoice({ ...publicInvoice, total: '74.20', lines: [publicInvoice.lines[0]!] });
    const saved = app.store.create('notice.pdf', 1, Buffer.alloc(0), 'visual');
    const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'hybrid', visualInvoice: invoice }, 'notice-test');
    const result = await app.visual!.enter(run, { layout: { notice: 'information', captions: { dismiss: 'Resume entry', description: 'Item narrative' } },
      geometry: { width: 1366, height: 800, dpr: 1, zoom: 1.25 } });
    assert.deepEqual(result.draft.visual, invoice);
    assert.deepEqual(requested, ['dismiss', 'description']);
    assert.equal(app.store.events(run.id).filter(e => e.kind === 'visual-action-stopped').length, 0);
  } finally { await app.close(); }
});

test('one conventional Add line veto requires unchanged independent state before model recovery', { timeout: 110_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'formpilot-5fr-veto-'));
  const requests: string[] = [];
  const app = await startApplication({ dataDir: dir, testLedger: join(dir, 'test.sqlite'), visual: true,
    adviser: { extract: async () => null, recommend: async () => null },
    visualAdviser: { locate: async (_id, _purpose, request) => {
      requests.push(request.role);
      assert.equal(request.role, 'add');
      return { ...{ frame: request.frame, role: request.role, kind: request.kind }, status: 'found', box: [275,75,330,237], evidence: 'Test Add line button' };
    } } });
  const originalAct = CanvasSession.prototype.act;
  const target = app.visualTarget!;
  const originalCheckpoint = target.checkpoint;
  let injected = false;
  let changedState = false;
  let simulateMutation = false;
  try {
    CanvasSession.prototype.act = function (frame, permit, action, options) {
      if (!injected && permit.role === 'add' && action === 'click') {
        injected = true;
        changedState = simulateMutation;
        // Deliberately hit the review button using an Add line permit. The real guard decides.
        return originalAct.call(this, frame, permit, action, { point: { x: frame.geometry.x + frame.geometry.width * .70,
          y: frame.geometry.y + frame.geometry.height * .30 } });
      }
      return originalAct.call(this, frame, permit, action, options);
    };
    target.checkpoint = (id, run, role, row) => {
      const checkpoint = originalCheckpoint(id, run, role, row);
      return changedState ? { ...checkpoint, stateHash: 'changed after veto' } : checkpoint;
    };
    for (const mutation of [false, true]) {
      injected = false;
      changedState = false;
      simulateMutation = mutation;
      const saved = app.store.create('guard.pdf', 1, Buffer.alloc(0), 'visual');
      const run = app.store.update(saved.id, ['extracting'], { status: 'automating', mode: 'hybrid',
        visualInvoice: parseVisualInvoice(publicInvoice) }, 'guard-test');
      if (mutation) await assert.rejects(app.visual!.enter(run), /vetoed/);
      else assert.deepEqual((await app.visual!.enter(run)).draft.visual, parseVisualInvoice(publicInvoice));
      const events = app.store.events(run.id);
      assert.equal(events.filter(e => e.kind === 'visual-veto-recovery-authorized').length, mutation ? 0 : 1);
      assert.equal(events.filter(e => e.kind === 'visual-action-stopped' && (e.detail as { beforeRequest?: boolean }).beforeRequest).length, 1);
    }
    assert.deepEqual(requests, ['add']);
    assert.equal(app.visualTarget!.count(), 0);
  } finally { CanvasSession.prototype.act = originalAct; target.checkpoint = originalCheckpoint; await app.close(); }
});
