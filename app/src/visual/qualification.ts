import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { openBrowser } from '../../../prototype/browser.ts';
import { model, paidVisualAdviser, VisualMeter } from './adviser.ts';
import type { GroundingInput } from './adviser.ts';
import { acceptGrounding, CanvasSession, pointInFrame } from './session.ts';
import type { Frame } from './session.ts';
import { consumePermit, createSurface, mountScene, permitFor } from './surface.ts';
import type { Control, Scene, SurfacePermit } from './surface.ts';

const root = resolve(import.meta.dirname, '../../..', 'evidence/stage5f');
const run = randomUUID();
const live = process.argv.includes('--live');
const networkProbe = process.argv.includes('--probe');
const results: Array<Record<string, unknown>> = [];
const evidence = resolve(root, 'qualification', run);
const canvas = createSurface();
const committed = new Map<string, string>();
let permit: SurfacePermit | undefined;
const control = (role: string, title: string, x: number, y: number, w: number, kind: Control['kind'] = 'input', row?: number): Control =>
  ({ role, title, x, y, w, h: 34, kind, row });
const header: Scene = { title: 'New purchase invoice · Header', appearance: 'dark', items: [
  control('client-reference', 'Customer purchasing reference', 52, 174, 310),
  control('supplier', 'Supplier account', 52, 280, 310),
  control('invoice-reference', 'Issuer document folio', 540, 229, 345),
  control('date', 'Invoice date', 540, 330, 345),
], note: 'Enter the details printed on the supplier document.' };
const columns = [
  ['item', 'Stock item', 103, 150], ['price', 'Unit price', 253, 125], ['description', 'Line narrative', 378, 265],
  ['quantity', 'Quantity', 643, 115], ['tax', 'Tax code', 758, 130],
] as const;
const grid: Scene = { title: 'New purchase invoice · Line items', items: [
  ...columns.map(([role, title, x, w]) => control(role, title, x, 284, w, 'column')),
  ...[1, 2, 3].flatMap(row => [control(`row-${row}`, `#${row}`, 48, 318 + (row - 1) * 42, 45, 'label'),
    ...columns.map(([role, title, x, w]) => control(role, title, x, 318 + (row - 1) * 42, w, 'cell', row))]),
], values: { 'item:1': 'AP-210', 'item:2': 'AP-380', 'item:3': 'AP-470' }, note: 'Select and edit a cell in the correct line.' };

for (const [page, scene] of [['header', header], ['grid', grid]] as const) {
  mountScene(canvas, `/canvas/${run}/${page}`, () => scene, (request, grant) => {
    if (grant || !consumePermit(permit, request) || request.value === undefined) return 403;
    committed.set(`${request.role}:${request.row ?? 0}`, request.value);
    return 200;
  });
}

const server = canvas.listen(0, '127.0.0.1');
const port = await new Promise<number>((resolvePort, reject) => {
  server.once('error', reject);
  server.once('listening', () => {
    const address = server.address();
    if (!address || typeof address === 'string') reject(new Error('Loopback server could not start.'));
    else resolvePort(address.port);
  });
});
await mkdir(evidence, { recursive: true });
const meter = new VisualMeter(live ? resolve(root, 'request-ledger.sqlite') : ':memory:');
const persist = () => writeFile(resolve(evidence, 'result.json'), JSON.stringify({ run, live, model: live ? model : undefined,
  recordsCreated: 0, results, usage: meter.report(run) }, null, 2));
const browser = await openBrowser();
const session = await CanvasSession.open(browser, `http://127.0.0.1:${port}`);
const sources = [
  { step: 'header', role: 'invoice-reference', kind: 'input' as const, context: 'Issuer-assigned invoice identifier for this supplier invoice. Exclude the buyer purchasing reference.', value: 'VIS-511', box: [369, 562, 424, 922] },
  { step: 'grid', role: 'description', kind: 'cell' as const, context: 'Editable line item description, the narrative for the item. Find the cell in the requested displayed row, below the column heading.', row: 2, value: 'Replacement coupling', box: [581, 394, 635, 669] },
];

try {
  const adviser = live ? paidVisualAdviser(meter) : undefined;
  for (const item of sources) {
    await session.go(`/canvas/${run}/${item.step}`);
    const exposed = await session.page.locator('input,select,textarea,button,[contenteditable]').count();
    if (exposed !== 0) throw new Error('Business controls must be pixel-only.');
    const frame: Frame = await session.capture();
    const input: GroundingInput = { frame: frame.id, role: item.role, kind: item.kind, context: item.context, row: item.row };
    await writeFile(resolve(evidence, `${item.step}-before.png`), frame.png);
    if (adviser && networkProbe && item.step === 'header') {
      results.push({ qualification: 'model-availability', model: await adviser.available(run) });
      results.push({ qualification: 'image-token-probe', tokens: await adviser.tokens(run, input, frame) });
      await persist();
      Object.assign(frame, await session.capture());
      input.frame = frame.id;
      await writeFile(resolve(evidence, `${item.step}-before.png`), frame.png);
    }
    const rowEvidence: Record<string, unknown> = { step: item.step, input, hash: frame.hash, imageSource: session.page.url(), fieldDomControls: exposed };
    results.push(rowEvidence);
    const raw = adviser ? await adviser.locate(run, 'qualification', input, frame) :
      { role: item.role, kind: item.kind, frame: frame.id, status: 'found', evidence: 'Injected deterministic proposal', box: item.box };
    rowEvidence.proposal = raw;
    await persist();
    const proposal = acceptGrounding(raw, input);
    if (!proposal.box) throw new Error(`Visual adviser stopped on ${item.step}: ${proposal.status}.`);
    const point = pointInFrame(frame, proposal.box);
    if (!live) {
      permit = permitFor(item.role, item.row);
      try {
        await session.act(frame, permit, 'click', { point: { x: frame.geometry.x + 40, y: frame.geometry.y + 100 } });
        throw new Error('Wrong graphical target was accepted.');
      } catch (error) {
        if (!(error instanceof Error) || !/vetoed/.test(error.message)) throw error;
        rowEvidence.wrongTargetVetoed = true;
      }
    }
    permit = permitFor(item.role, item.row);
    const clicked = await session.act(frame, permit, 'click', { point });
    rowEvidence.clicked = point;
    if (clicked.after.hash === frame.hash || !clicked.after.geometry.focused) throw new Error('Expected focused control did not appear.');
    permit = permitFor(item.role, item.row);
    const typed = await session.act(clicked.after, permit, 'edit', { value: item.value });
    rowEvidence.keyboardExecuted = true;
    rowEvidence.verified = typed.status === 200 && committed.get(`${item.role}:${item.row ?? 0}`) === item.value;
    if (!rowEvidence.verified) throw new Error('Independent target store did not verify the entered value.');
    await writeFile(resolve(evidence, `${item.step}-after.png`), typed.after.png);
    await persist();
  }
  console.log(JSON.stringify({ run, live, verifiedFields: results.filter(row => row.verified === true).length, attempts: meter.report(run).total, evidence }));
} catch (error) {
  const failure = error instanceof Error ? error.message.split('\n')[0] : 'Canvas qualification failed.';
  results.push({ failure });
  await persist();
  console.error(`${failure} (local evidence ${evidence})`);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
  meter.db.close();
}
