import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { costLimit, requestLimit, VisualMeter } from '../src/visual/adviser.ts';
import { acceptGrounding, pointInFrame } from '../src/visual/session.ts';
import type { Frame } from '../src/visual/session.ts';
import { consumePermit, permitFor } from '../src/visual/surface.ts';
import { mayRequestVisualRecovery } from '../src/visual/automation.ts';

test('Stage 5F meter reserves failures and timeouts and enforces request, cost and one-flight bounds', async () => {
  assert.equal(requestLimit, 104);
  assert.equal(costLimit, 2_500_000_000);
  const meter = new VisualMeter(':memory:', 2);
  const expensive = new VisualMeter(':memory:', requestLimit, 1);
  try {
    await assert.rejects(expensive.send('test', 'qualification', 'image', async () => { throw new Error('should not send'); }), /budget exhausted/);
    assert.equal(expensive.report().total, 0);
    let release!: () => void;
    const first = meter.send('test', 'qualification', 'image', async () => {
      await new Promise<void>(resolve => { release = resolve; });
      throw new DOMException('timeout', 'TimeoutError');
    });
    await assert.rejects(meter.send('test', 'qualification', 'image', async () => ({ value: null })), /in flight/);
    release();
    await assert.rejects(first, /failed or timed out/);
    assert.equal(meter.report().rows[0]?.status, 'timeout');
    await assert.rejects(meter.send('test', 'qualification', 'image', async () => { throw Object.assign(new Error('failure'), { status: 503 }); }), /HTTP 503/);
    assert.equal(meter.report().rows[1]?.estimated, meter.report().rows[1]?.reserved);
    await assert.rejects(meter.send('test', 'qualification', 'image', async () => ({ value: null })), /budget exhausted/);
    assert.equal(meter.report().total, 2);
  } finally { meter.db.close(); expensive.db.close(); }
});

test('visual findings require current frame and valid box, and permits bind role and row', () => {
  const input = { frame: randomUUID(), role: 'price', kind: 'cell', context: 'row', row: 2 } as const;
  const result = { frame: input.frame, role: input.role, kind: input.kind, status: 'found', box: [300, 240, 350, 310], evidence: 'Unit price row 2' };
  assert.throws(() => acceptGrounding({ ...result, frame: randomUUID() }, input), /did not match/);
  assert.throws(() => acceptGrounding({ ...result, action: 'submit' }, input), /malformed/);
  assert.equal(acceptGrounding(result, input).status, 'found');
  const geometry = { x: 20, y: 10, width: 850, height: 550, vw: 1024, vh: 768, dpr: 1.5, epoch: 1, focused: false };
  const frame: Frame = { geometry, width: 850, height: 550, png: Buffer.alloc(0), id: input.frame, at: 0, hash: 'test' };
  assert.deepEqual(pointInFrame(frame, [300, 200, 400, 400]), { x: 275, y: 202.5 });
  assert.throws(() => pointInFrame(frame, [0, 200, 400, 400]), /safe size/);
  const permit = permitFor('price', 2);
  assert.equal(consumePermit(permit, { role: 'price', row: 3, nonce: permit.nonce }), false);
  assert.equal(consumePermit(permit, { role: 'tax', row: 2, nonce: permit.nonce }), false);
  assert.equal(consumePermit(permit, { role: 'price', row: 2, nonce: permit.nonce }), true);
  assert.equal(consumePermit(permit, { role: 'price', row: 2, nonce: permit.nonce }), false);
});

test('visual recovery extends past four only after independent progress with unchanged hard caps', () => {
  assert.equal(mayRequestVisualRecovery(3, 1, false), true);
  assert.equal(mayRequestVisualRecovery(4, 0, false), false);
  assert.equal(mayRequestVisualRecovery(4, 0, true), true);
  assert.equal(mayRequestVisualRecovery(7, 1, true), true);
  assert.equal(mayRequestVisualRecovery(4, 2, true), false);
  assert.equal(mayRequestVisualRecovery(8, 0, true), false);
});

test('Stage 5F-R regeneration and follow-up allowances are isolated from demo', async () => {
  const meter = new VisualMeter(':memory:');
  const send = async () => ({ value: null, usage: { input: 1, output: 1 } });
  try {
    for (let i = 0; i < 24; i += 1) await meter.send('regression', '5fr-regression', 'image', send);
    await assert.rejects(meter.send('regression', '5fr-regression', 'image', send), /budget exhausted/);
    for (let i = 0; i < 19; i += 1) await meter.send('followup', '5fr-followup', 'image', send);
    await assert.rejects(meter.send('followup', '5fr-followup', 'image', send), /budget exhausted/);
    assert.equal(meter.report().rows.filter(row => row.purpose === 'demo').length, 0);
  } finally { meter.db.close(); }
});
