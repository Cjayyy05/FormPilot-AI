import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { authoringTargets, draftFor } from '../src/authoring-model.ts';
import { validateDraft } from '../src/authoring-validation.ts';
import { ByoaRegistry, ByoaSessionManager } from '../src/byoa-registry.ts';
import { GUIDED_ADVISER_TIMEOUT_MS, type GuidedAuthoringAdviser } from '../src/guided-adviser.ts';
import { buildInitialDraftFromProposal, type GuidedTaskProposal } from '../src/guided-workflow-model.ts';
import { GuidedWorkflowService } from '../src/guided-workflow.ts';
import { DEFAULT_INVESTIGATION_TIMEOUT_MS } from '../src/investigation-gemini.ts';
import { RunStore } from '../src/store.ts';
import { WorkflowLibrary } from '../src/workflow-library.ts';
import { FROZEN_CASE_MATRIX, MATRIX_RECONCILIATION } from './guided-ai-live-validation/cases.ts';
import {
  CHECKOUT,
  RUN3_APPROVAL_PATH,
  RUN3_EVIDENCE_DIR,
  RUN3_FIRST_OUTCOMES_PATH,
  RUN3_FROZEN_FILES,
  RUN3_LEDGER_EXPORT_PATH,
  RUN3_LEDGER_PATH,
  RUN3_MANIFEST_PATH,
  RUN3_ORACLES_PATH,
  RUN3_RUNTIME_DIR,
} from './guided-ai-live-validation/run-3.ts';

async function makeSimplePdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  let y = 780;
  for (const line of lines) {
    page.drawText(line, { x: 48, y, size: 11, font });
    y -= 20;
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

test('buildInitialDraftFromProposal preserves built-in required flags and safe missingPolicy against AI downgrades', () => {
  // Mirrors Run 2 Slot 1 Gemini response where accountName, phoneNumber, description were marked required: false + allow-empty
  const espoProposal: GuidedTaskProposal = {
    source: 'injected-adviser',
    supported: true,
    suggestedName: 'Exhibition Booth Lead Registration',
    businessObjective: 'Extract attendee details to create lead records in EspoCRM.',
    target: 'espocrm',
    operationLabel: 'Create Lead',
    expectedInputSource: 'pdf-document',
    documentType: 'Exhibition Booth Registration Dossier',
    proposedTrigger: 'manual',
    approvalSummary: 'Stop for individual approval.',
    limitations: ['Requires human approval.'],
    proposedFields: [
      {
        key: 'firstName',
        label: 'Given Name',
        type: 'text',
        required: true,
        source: 'document',
        meaning: 'Given name of representative',
        normalization: ['trim'],
        missingPolicy: 'manual-review',
      },
      {
        key: 'lastName',
        label: 'Family Name',
        type: 'text',
        required: true,
        source: 'document',
        meaning: 'Family name of representative',
        normalization: ['trim'],
        missingPolicy: 'manual-review',
      },
      {
        key: 'accountName',
        label: 'Employing Organization',
        type: 'text',
        required: false,
        source: 'document',
        meaning: 'Employing organization name',
        normalization: ['trim', 'trim'],
        missingPolicy: 'allow-empty',
      },
      {
        key: 'emailAddress',
        label: 'Work Electronic Mail',
        type: 'identifier',
        required: true,
        source: 'document',
        meaning: 'Work email address',
        normalization: ['trim', 'lowercase', 'preserve-identifier'],
        missingPolicy: 'manual-review',
      },
      {
        key: 'phoneNumber',
        label: 'US Callback Phone',
        type: 'text',
        required: false,
        source: 'document',
        meaning: 'US callback telephone number',
        normalization: ['trim'],
        missingPolicy: 'allow-empty',
      },
      {
        key: 'description',
        label: 'Engagement Overview',
        type: 'text',
        required: false,
        source: 'document',
        meaning: 'Summary of booth engagement',
        normalization: ['trim'],
        missingPolicy: 'allow-empty',
      },
    ],
  };

  const draft = buildInitialDraftFromProposal(espoProposal);
  assert.deepEqual(validateDraft(draft), [], 'EspoCRM draft should pass validateDraft even when AI downgraded optional flags');

  for (const key of ['accountName', 'phoneNumber', 'description']) {
    const field = draft.fields.find(f => f.key === key);
    assert.ok(field, `Missing built-in field ${key}`);
    assert.equal(field.required, true, `Built-in required flag on ${key} must not be downgraded to false`);
    const extField = draft.extraction?.fields.find(f => f.fieldKey === key);
    assert.equal(extField?.missingPolicy, 'manual-review', `Required field ${key} must coerce allow-empty to manual-review`);
  }

  const accExt = draft.extraction?.fields.find(f => f.fieldKey === 'accountName');
  assert.deepEqual(accExt?.normalization, ['trim'], 'Duplicate normalizations must be deduplicated');

  // Also verify Snipe-IT and Simulated ERP built-in required controls cannot be downgraded
  for (const target of ['snipe-it', 'simulated-erp'] as const) {
    const controls = authoringTargets[target].controls;
    const downgradeProposal: GuidedTaskProposal = {
      source: 'injected-adviser',
      supported: true,
      suggestedName: `${target} downgrade guard`,
      businessObjective: 'Verify built-in required preservation',
      target,
      operationLabel: 'Prepare',
      expectedInputSource: 'pdf-document',
      documentType: 'Test PDF',
      proposedTrigger: 'manual',
      approvalSummary: 'Approval required',
      limitations: [],
      proposedFields: controls.map(c => ({
        key: c.key,
        label: c.label,
        type: c.type,
        required: false,
        source: 'document',
        meaning: `Extract ${c.label}`,
        missingPolicy: 'allow-empty',
      })),
    };
    const built = buildInitialDraftFromProposal(downgradeProposal);
    assert.deepEqual(validateDraft(built), [], `${target} draft should pass validateDraft`);
    for (const c of controls) {
      const f = built.fields.find(item => item.key === c.key);
      assert.equal(f?.required, c.required, `${target}.${c.key} required flag must stay ${String(c.required)}`);
    }
  }
});

test('analyzeSampleDocument (A3) preserves built-in EspoCRM required flags even when AI adviser returns required:false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp-run3-a3-req-'));
  const store = new RunStore(join(dir, 'store.sqlite'));
  try {
    const library = new WorkflowLibrary(store.db);
    const byoaRegistry = new ByoaRegistry(store.db);
    const byoaSessions = new ByoaSessionManager(byoaRegistry);
    const adviser: GuidedAuthoringAdviser = {
      source: 'injected',
      suggestSampleConfig: async () => ({
        documentType: 'Exhibition Dossier',
        documentSummary: 'Synthetic exhibitor dossier.',
        fields: [
          {
            key: 'firstName',
            label: 'Given Name',
            type: 'text',
            required: true,
            source: 'document',
            meaning: 'Given name',
            status: 'extracted',
            sampleValue: 'Priya',
            evidence: 'Given Name: Priya',
            page: 1,
          },
          {
            key: 'lastName',
            label: 'Family Name',
            type: 'text',
            required: true,
            source: 'document',
            meaning: 'Family name',
            status: 'extracted',
            sampleValue: 'Ramanathan',
            evidence: 'Family Name: Ramanathan',
            page: 1,
          },
          {
            key: 'accountName',
            label: 'Employing Organization',
            type: 'text',
            required: false,
            source: 'document',
            meaning: 'Organization',
            status: 'extracted',
            sampleValue: 'Cascadia Lidar Works',
            evidence: 'Organization: Cascadia Lidar Works',
            page: 1,
          },
          {
            key: 'emailAddress',
            label: 'Email',
            type: 'text',
            required: true,
            source: 'document',
            meaning: 'Work email',
            status: 'extracted',
            sampleValue: 'priya@cascadia.invalid',
            evidence: 'Email: priya@cascadia.invalid',
            page: 1,
          },
          {
            key: 'phoneNumber',
            label: 'Callback Phone',
            type: 'text',
            required: false,
            source: 'document',
            meaning: 'US callback number',
            status: 'extracted',
            sampleValue: '+14155550142',
            evidence: 'Callback Phone: +14155550142',
            page: 1,
          },
          {
            key: 'description',
            label: 'Engagement Overview',
            type: 'text',
            required: false,
            source: 'document',
            meaning: 'Notes',
            status: 'extracted',
            sampleValue: 'Optical sensor evaluation',
            evidence: 'Overview: Optical sensor evaluation',
            page: 1,
          },
        ],
      }),
    };

    const service = new GuidedWorkflowService({
      db: store.db,
      library,
      byoaRegistry,
      byoaSessions,
      isSnipeConfigured: () => false,
      isEspoConfigured: () => false,
      adviser,
    });
    const entry = library.create(draftFor('EspoCRM A3 Preserve Required', 'espocrm', true));
    const pdfBytes = await makeSimplePdf([
      'Given Name: Priya',
      'Family Name: Ramanathan',
      'Organization: Cascadia Lidar Works',
      'Email: priya@cascadia.invalid',
      'Callback Phone: +14155550142',
      'Overview: Optical sensor evaluation',
    ]);
    const analyzed = await service.analyzeSampleDocument({
      workflowId: entry.id,
      revision: entry.revision,
      pdfBytes,
      filename: 'dossier.pdf',
      useAdviser: true,
    });

    for (const key of ['accountName', 'phoneNumber', 'description']) {
      assert.equal(
        analyzed.analysis.fields.find(f => f.key === key)?.required,
        true,
        `Sample analysis field ${key} must keep required:true`,
      );
      assert.equal(
        analyzed.entry.draft?.fields.find(f => f.key === key)?.required,
        true,
        `Draft field ${key} must keep required:true after A3 sample merge`,
      );
    }
    assert.deepEqual(validateDraft(analyzed.entry.draft!), []);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Run 3 harness isolates from Runs 1 & 2, sends Origin on all local POSTs, covers 10 oracles, and supports --offline-dry-run', () => {
  const run1Evidence = resolve(CHECKOUT, 'evidence/guided-ai-live-validation');
  const run1Runtime = resolve(CHECKOUT, 'var/guided-ai-live-validation');
  const run2Evidence = resolve(CHECKOUT, 'evidence/guided-ai-live-validation-run2');
  const run2Runtime = resolve(CHECKOUT, 'var/guided-ai-live-validation-run2');

  assert.notEqual(RUN3_EVIDENCE_DIR, run1Evidence);
  assert.notEqual(RUN3_EVIDENCE_DIR, run2Evidence);
  assert.notEqual(RUN3_RUNTIME_DIR, run1Runtime);
  assert.notEqual(RUN3_RUNTIME_DIR, run2Runtime);
  assert.ok(RUN3_LEDGER_PATH.endsWith('var\\guided-ai-live-validation-run3\\request-ledger.sqlite') || RUN3_LEDGER_PATH.endsWith('var/guided-ai-live-validation-run3/request-ledger.sqlite'));
  assert.ok(RUN3_APPROVAL_PATH.includes('guided-ai-live-validation-run3'));
  assert.ok(RUN3_MANIFEST_PATH.includes('guided-ai-live-validation-run3'));
  assert.ok(RUN3_FIRST_OUTCOMES_PATH.includes('guided-ai-live-validation-run3'));
  assert.ok(RUN3_LEDGER_EXPORT_PATH.includes('guided-ai-live-validation-run3'));

  assert.ok(RUN3_FROZEN_FILES.includes('app/tests/guided-ai-live-validation/run-3.ts'));
  assert.ok(RUN3_FROZEN_FILES.includes('evidence/guided-ai-live-validation-run3/oracles.json'));
  assert.equal(RUN3_FROZEN_FILES.some(f => f.includes('evidence/guided-ai-live-validation/') || f.includes('guided-ai-live-validation-run2')), false);

  const oracles = JSON.parse(readFileSync(RUN3_ORACLES_PATH, 'utf8')) as {
    run: number;
    reconciliation: typeof MATRIX_RECONCILIATION;
    cases: Record<string, { polarity: string; requireLiveGemini: boolean }>;
  };
  assert.equal(oracles.run, 3);
  assert.deepEqual(oracles.reconciliation, MATRIX_RECONCILIATION);
  assert.equal(Object.keys(oracles.cases).length, 10);
  for (const spec of FROZEN_CASE_MATRIX) {
    const entry = oracles.cases[spec.id];
    assert.ok(entry, `Missing Run 3 oracle entry for ${spec.id}`);
    assert.equal(entry.polarity, spec.polarity);
    assert.equal(entry.requireLiveGemini, true);
  }

  assert.equal(GUIDED_ADVISER_TIMEOUT_MS, 120_000);
  assert.equal(DEFAULT_INVESTIGATION_TIMEOUT_MS, 20_000);

  const run3Source = readFileSync(resolve(CHECKOUT, 'app/tests/guided-ai-live-validation/run-3.ts'), 'utf8');
  assert.match(run3Source, /createInvestigationGemini\(\{[\s\S]*?timeoutMs:\s*GUIDED_ADVISER_TIMEOUT_MS/);
  assert.match(run3Source, /--offline-dry-run/);
  assert.match(run3Source, /Origin:\s*origin/);
  assert.match(run3Source, /async function postLocal/);
  const directFetchMatches = run3Source.match(/\bfetch\s*\(/g) ?? [];
  // Only 2 raw fetch() calls allowed: probeModelEndpoint (GET) and postLocal() helper itself
  assert.equal(directFetchMatches.length, 2, `Expected exactly 2 raw fetch() calls (probe GET + postLocal), found ${directFetchMatches.length}`);
  assert.doesNotMatch(
    run3Source,
    /readEspoLeadSnapshot|docker compose|127\.0\.0\.1:8188|127\.0\.0\.1:8189/,
    'Run 3 harness must remain decoupled from Docker containers',
  );
});
