import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import type { ErrorRequestHandler, Express } from 'express';
import { z } from 'zod';
import type { Page } from 'playwright';
import { ErpAutomation, PostingRejected } from './automation.ts';
import { createErp } from './erp.ts';
import { benchmarkLayout } from './benchmark-layout.ts';
import type { BenchmarkLayout } from './benchmark-layout.ts';
import { liveAdviser, Stage3Meter } from './gemini.ts';
import type { Adviser } from './gemini.ts';
import { digest, editorFromExtraction, editorSchema, invoiceKeys, maxPdfBytes, pdfPages, rawExtractionSchema, validateEditor } from './invoice.ts';
import { layouts, now, RunStore, runWorkflow, transaction } from './store.ts';
import type { Approval, Run } from './store.ts';
import { paidVisualAdviser, VisualMeter } from './visual/adviser.ts';
import type { VisualAdviser } from './visual/adviser.ts';
import { VisualAutomation } from './visual/automation.ts';
import { company, extractionInstruction, parseVisualInvoice, visualInputSchema, workflow } from './visual/invoice.ts';
import { createVisualTarget, presetSchema } from './visual/target.ts';
import { SnipeAutomation, assetRunKey, snipeConfig } from './snipe.ts';
import { applyPresentation, presentationSchema } from '../benchmark/stage5j-presentation.ts';
import type { Presentation } from '../benchmark/stage5j-presentation.ts';
import { EspoAutomation, espoCredentials } from './espocrm.ts';
import { espoOrigin } from './lead-contract.ts';
import { assetInputSchema, snipeOrigin } from './snipe-contract.ts';
import { assetWorkflow, invoiceWorkflow, visualWorkflow } from './workflows.ts';
import { authoredTargets, draftFor, extractionNormalizations, inputFieldTypes, missingPolicies } from './authoring-model.ts';
import type { WorkflowDraft } from './authoring-model.ts';
import { definition, draftSchema, fieldKey, fieldSchema, inputSchema, instantiate, validateDraft } from './authoring-validation.ts';
import {
  buildExtractionRequest,
  buildInitialExtractionState,
  inspectPdfDocument,
  reviewExtractedInputs,
  validateExtractionResponse,
} from './extraction.ts';
import { WorkflowLibrary } from './workflow-library.ts';
import { BrowserRecorder } from './recording.ts';
import { CredentialVault } from './secrets.ts';
import { NotificationService, notificationKinds } from './notifications.ts';
import { MAX_BATCH_FILES, MAX_BATCH_TOTAL_BYTES, QueueManager, queueJobStates } from './queue.ts';
import { EmailTriggerService } from './email-triggers.ts';
import { SchedulerService, scheduleFrequencies } from './scheduler.ts';
import { applicationProfileSchema, byoaContextualFormSchema, defaultSemanticPolicyFor, verificationContractSchema, workflowProtectionStatus } from './contracts.ts';
import type { ByoaAuditedReadPost, DestinationCheckOptions } from './byoa-network.ts';
import type { AttendedHttpsFixture } from './attended-https.ts';
import { ByoaAutomation, byoaWorkflowKey, type ByoaNormalAuthorization, type ByoaOfflineAuthority } from './byoa-port.ts';
import { executionEnvironment, normalAcknowledgementSchema, reconciliationDisposition, uniquenessEvidenceSchema } from './byoa-assurance.ts';
import { ByoaRecorder } from './byoa-recorder.ts';
import { ByoaRegistry, ByoaSessionManager } from './byoa-registry.ts';
import { SemanticDriftError } from './semantic-guard.ts';
import { SemanticStore } from './semantic-store.ts';
import { InvestigationEvidence, type HistoryEvidence, type ScopedExecution } from './investigation-evidence.ts';
import { invoiceExtractionContract } from './gemini.ts';
import { investigationLimits, Investigations, proofModeLimits, type InvestigationPorts } from './investigation.ts';
import { extractDependenciesForExecution, GuidedInvestigationService } from './guided-investigation.ts';
import {
  GuidedRecoveryService,
  pausedGuidedRecoveryAdviser,
  type GuidedRecoveryAdviser,
} from './guided-recovery.ts';
import { pausedGuidedAdviser, type GuidedAuthoringAdviser } from './guided-adviser.ts';
import { guidedSteps, guidedTaskTemplates, guidedTriggerModes } from './guided-workflow-model.ts';
import { GuidedWorkflowService } from './guided-workflow.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const DIST = join(ROOT, 'app', 'dist');
const STAGE3_LEDGER = join(ROOT, 'evidence', 'stage3', 'request-ledger.sqlite');
const STAGE4_LEDGER = join(ROOT, 'evidence', 'stage4', 'request-ledger.sqlite');
const STAGE5_LEDGER = join(ROOT, 'evidence', 'stage5', 'request-ledger.sqlite');
const STAGE5F_LEDGER = join(ROOT, 'evidence', 'stage5f', 'request-ledger.sqlite');
const STAGE5I_LEDGER = join(ROOT, 'evidence', 'stage5i', 'request-ledger.sqlite');
const STAGE5J_LEDGER = join(ROOT, 'evidence', 'stage5j', 'request-ledger.sqlite');
const STAGE5K_LEDGER = join(ROOT, 'evidence', 'stage5k', 'request-ledger.sqlite');
const STAGE5_REQUEST_LIMIT = 24;
const STAGE5_COST_LIMIT_NANODOLLARS = 500_000_000; // US$0.50
const emptyEditor = editorSchema.parse(Object.fromEntries(invoiceKeys.map(field => [field, ''])));
const runOptions = z.strictObject({ layout: z.enum(layouts), mode: z.enum(['baseline', 'hybrid']), cache: z.boolean() });
const visualRunOptions = z.strictObject({ visualPreset: presetSchema, mode: z.enum(['baseline', 'hybrid']) });
const approveSchema = z.strictObject({ accept: z.literal(true), draftId: z.uuid(), version: z.int().positive(), hash: z.string().regex(/^[a-f0-9]{64}$/) });
const documentReviewSchema = z.strictObject({
  inputs: inputSchema,
  documentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  workflowVersion: z.int().positive().optional(),
  definitionHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
const pausedAdviser: Adviser = {
  paused: true,
  extract: async () => { throw new Error('Live Gemini is paused. Review the PDF and enter the invoice fields manually.'); },
  recommend: async () => { throw new Error('Live Gemini is paused. Review the unresolved control.'); },
  extractDocument: async () => { throw new Error('Live Gemini is paused. Review the uploaded document and complete the workflow fields manually.'); },
  assessSemantics: async () => { throw new Error('Live Gemini is paused. Review the semantic field change manually.'); },
};
function safeMessage(error: unknown) {
  return error instanceof z.ZodError ? 'The submitted data does not match the required workflow fields.' :
    error instanceof Error ? error.message.split('\n')[0].slice(0, 250) : 'Unexpected workflow failure.';
}

function listen(app: Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server)).once('error', reject);
  });
}
const address = (server: Server) => {
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('Local service is not listening.');
  return `http://127.0.0.1:${bound.port}`;
};
const stop = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));

export async function startApplication(options: { dataDir?: string; port?: number; erpPort?: number; adviser?: Adviser;
  testLedger?: string; erpFault?: Parameters<typeof createErp>[2]; signingKey?: Buffer;
  visual?: boolean; visualAdviser?: VisualAdviser; visualFault?: Parameters<typeof createVisualTarget>[2];
  offline?: boolean; snipeDirectory?: string;
  experiment?: Presentation;
  preparationOnly?: boolean;
  snipePresentation?: (page: Page) => Promise<void>;
  erpPresentation?: (page: Page, step: 'supplier' | 'financial' | 'review') => Promise<void>;
  byoaPresentation?: (page: Page, profileId: string) => Promise<void>;
  byoaNetworkOptions?: DestinationCheckOptions;
  byoaIgnoreHttpsErrorsForFixture?: boolean;
  byoaDisposableFixture?: { profileId: string; server: Server };
  byoaOfflineAuthority?: readonly ByoaOfflineAuthority[];
  byoaFixtureNormalAuthorization?: (run: Run) => ByoaNormalAuthorization | undefined;
  byoaAuditedReadPosts?: readonly ByoaAuditedReadPost[];
  byoaSuppressedBackgroundPosts?: readonly string[];
  attendedHttpsFixture?: AttendedHttpsFixture;
  investigationFixture?: InvestigationPorts;
  investigationProof?: InvestigationPorts;
  guidedAdviser?: GuidedAuthoringAdviser;
  guidedRecoveryAdviser?: GuidedRecoveryAdviser;
  onFieldWrite?: (info: { field: string; controlId: string; value: string }) => void;
  observeLeadRecording?: (page: Page) => void;
  espoDirectory?: string; espoPresentation?: (page: Page) => Promise<void>;
  ledgerPath?: string; requestLimit?: number; costLimitNanodollars?: number;
  observeSnipe?: (page: Page, phase: 'recording' | 'prepared') => void;
  clock?: () => Date;
  minFileStableAgeMs?: number;
  workerIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  disableBackgroundTimers?: boolean;
  benchmark?: { fixture?: BenchmarkLayout; extraction?: (extract: () => Promise<unknown>) => Promise<unknown> } } = {}) {
  const mode = options.adviser ? 'mock-adviser' : options.offline ? 'gemini-paused' : 'live-gemini';
  if (!options.adviser && (options.testLedger || options.erpFault || options.signingKey || options.visualAdviser || options.visualFault)) throw new Error('Test options need an injected test adviser.');
  if (options.observeSnipe && !options.offline && !options.adviser) throw new Error('Browser test observation requires paused or mocked Gemini.');
  const dataDir = resolve(options.dataDir ?? join(ROOT, 'var'));
  if (!options.offline && !options.adviser && process.env.FORMPILOT_LEDGER === 'stage5k') {
    throw new Error('Stage 5K live Gemini allocation is permanently closed.');
  }
  const stage5j = !options.offline && !options.adviser && process.env.FORMPILOT_LEDGER === 'stage5j';
  if (stage5j && (options.testLedger || options.benchmark || options.ledgerPath || options.requestLimit || options.costLimitNanodollars ||
    process.env.FORMPILOT_STAGE5J_AUTHORIZED !== '1' || process.env.FORMPILOT_MODEL !== 'gemini-3.8-flash' ||
    process.env.FORMPILOT_ENABLE_LIVE_GEMINI !== '1')) throw new Error('Stage 5J requires its separately authorized model, allowance and ledger.');
  const useStage5i = !options.testLedger && !options.benchmark && process.env.FORMPILOT_LEDGER === 'stage5i';
  const useStage5 = !options.testLedger && !options.benchmark && !useStage5i && process.env.FORMPILOT_LEDGER !== 'stage3';
  const ledgerPath = stage5j ? STAGE5J_LEDGER : options.testLedger ?? options.ledgerPath ?? (options.offline ? join(dataDir, 'paused-requests.sqlite')
    : options.benchmark ? STAGE4_LEDGER : useStage5i ? STAGE5I_LEDGER : useStage5 ? STAGE5_LEDGER : STAGE3_LEDGER);
  if (resolve(ledgerPath) === STAGE5K_LEDGER) throw new Error('The closed Stage 5K ledger is retained for read-only evidence.');
  await mkdir(dataDir, { recursive: true });
  await mkdir(dirname(ledgerPath), { recursive: true });
  const key = options.signingKey ?? randomBytes(32);
  const store = new RunStore(join(dataDir, 'formpilot.sqlite'));
  const semanticStore = new SemanticStore(store.db);
  const meter = stage5j ? new Stage3Meter(STAGE5J_LEDGER, 76, 750_000_000, 3) : options.requestLimit !== undefined || options.costLimitNanodollars !== undefined
    ? new Stage3Meter(ledgerPath, options.requestLimit, options.costLimitNanodollars)
    : options.benchmark
      ? new Stage3Meter(ledgerPath, 80)
      : useStage5
        ? new Stage3Meter(ledgerPath, STAGE5_REQUEST_LIMIT, STAGE5_COST_LIMIT_NANODOLLARS)
        : new Stage3Meter(ledgerPath);
  const configuredAdviser = options.adviser ?? (options.offline ? pausedAdviser
    : liveAdviser(meter, options.benchmark ? (id, response) => store.event(id, 'original-extraction-response', { response }) : undefined));
  const adviser: Adviser = stage5j ? { ...configuredAdviser, extract: pausedAdviser.extract, recommend: pausedAdviser.recommend } : configuredAdviser;
  const erp = createErp(join(dataDir, 'erp.sqlite'), key, options.erpFault,
    options.benchmark?.fixture && benchmarkLayout.parse(options.benchmark.fixture));
  const erpServer = await listen(erp.app, options.erpPort ?? 0);
  const erpOrigin = address(erpServer);
  const automation = new ErpAutomation(erpOrigin, store, adviser, key, {
    semanticStore,
    erpPresentation: options.erpPresentation,
    onFieldWrite: options.onFieldWrite,
  });
  const visualLedger = (options.offline || stage5j) ? join(dataDir, 'paused-visual-requests.sqlite')
    : options.adviser ? join(dataDir, 'visual-test-ledger.sqlite') : STAGE5F_LEDGER;
  if (options.visual) await mkdir(dirname(visualLedger), { recursive: true });
  const visualMeter = options.visual ? new VisualMeter(visualLedger) : undefined;
  const visualAdviser = options.visualAdviser ?? (visualMeter && !options.adviser && !options.offline && !stage5j
    ? paidVisualAdviser(visualMeter, z.toJSONSchema(visualInputSchema), extractionInstruction) : undefined);
  const visualTarget = options.visual ? createVisualTarget(join(dataDir, 'canvas-erp.sqlite'), key, options.visualFault) : undefined;
  const visualServer = visualTarget ? await listen(visualTarget.app, 0) : undefined;
  const visualOrigin = visualServer ? address(visualServer) : undefined;
  const visualEvidence = join(dataDir, 'visual-frames');
  const visual = visualTarget && visualOrigin ? new VisualAutomation({ origin: visualOrigin, target: visualTarget, store,
    adviser: visualAdviser, signingKey: key, evidenceRoot: visualEvidence }) : undefined;
  if ((options.snipePresentation || options.espoPresentation || options.erpPresentation) && !options.offline && !options.adviser) throw new Error('Presentation experiments require offline mode.');
  const settings = await snipeConfig(options.snipeDirectory);
  const experiment = options.experiment && presentationSchema.parse(options.experiment);
  if (experiment && !options.offline && !stage5j) throw new Error('Live experiments require an isolated recovery-validation allowance.');
  const presentation = (target: Presentation['target']) => experiment?.target === target
    ? (page: Page) => applyPresentation(page, experiment) : undefined;
  const recoveryOptions = { advise: stage5j ? adviser.recoverWorkflow : options.adviser?.recoverWorkflow,
    semanticAdvise: options.adviser?.assessSemantics, semanticStore,
    source: stage5j ? 'gemini' as const : 'injected' as const, presentation: options.snipePresentation ?? presentation('snipe-it') };
  const snipe = settings ? new SnipeAutomation(settings, store, options.observeSnipe && (page => options.observeSnipe?.(page, 'prepared')),
    recoveryOptions) : undefined;
  const credentials = await espoCredentials(options.espoDirectory);
  const espo = credentials && new EspoAutomation(credentials, store, recoveryOptions.advise, options.espoPresentation ?? presentation('espocrm'), recoveryOptions.source, {
    semanticStore,
    semanticAdvise: options.adviser?.assessSemantics,
  });
  const leadRun = (run: Run) => runWorkflow(run).target === 'espocrm';
  const byoaRun = (run: Run) => runWorkflow(run).target === 'byoa';
  const library = new WorkflowLibrary(store.db);
  const byoaRegistry = new ByoaRegistry(store.db);
  const byoaSessions = new ByoaSessionManager(byoaRegistry, {
    networkOptions: options.byoaNetworkOptions,
    ignoreHttpsErrorsForControlledFixture: options.byoaIgnoreHttpsErrorsForFixture,
    auditedReadPosts: options.offline ? options.byoaAuditedReadPosts : undefined,
    suppressedBackgroundPosts: options.offline ? options.byoaSuppressedBackgroundPosts : undefined,
    attendedFixture: options.offline && options.adviser && options.testLedger ? options.attendedHttpsFixture : undefined,
  });
  const byoaAutomation = new ByoaAutomation({
    registry: byoaRegistry,
    sessions: byoaSessions,
    store,
    semanticStore,
    recoveryAdvise: options.adviser?.recoverWorkflow,
    semanticAdvise: options.adviser?.assessSemantics,
    presentation: options.byoaPresentation,
    onFieldWrite: options.onFieldWrite,
    disposableFixture: options.adviser && options.testLedger ? options.byoaDisposableFixture : undefined,
    offlineAuthority: options.offline ? options.byoaOfflineAuthority : undefined,
    normalAuthorization: options.offline && options.adviser && options.testLedger ? options.byoaFixtureNormalAuthorization : undefined,
    isPublished: run => {
      const ref = run.workflowRef;
      return !!ref && !library.get(ref.id).archived && digest(library.version(ref.id, ref.version)) === run.authored?.definitionHash;
    },
  });
  const byoaRecorder = new ByoaRecorder(byoaRegistry, byoaSessions, library);
  const investigationEvidence = new InvestigationEvidence(store.db, byoaRegistry, library);
  const investigationFixture = options.offline && options.testLedger ? options.investigationFixture : undefined;
  const investigationProof = options.offline && options.preparationOnly && options.disableBackgroundTimers && options.testLedger &&
    !options.investigationFixture && options.investigationProof?.proof ? options.investigationProof : undefined;
  const investigationAdviser = investigationProof?.adviser?.source === 'gemini' ? investigationProof.adviser :
    investigationFixture?.adviser?.source === 'injected' ? investigationFixture.adviser : undefined;
  const investigations = new Investigations(store.db, investigationEvidence, {
    read: (run, recordId, approved, signal) => forRun(run).inspectHistoricalRecord(run, recordId, approved, signal),
    ...investigationFixture,
    ...investigationProof,
    adviser: investigationAdviser,
    authorizesLive: () => investigationProof?.authorizesLive?.() === true,
  });
  const isGuidedReadAvailable = (_run: Run, scope: ScopedExecution, saved: HistoryEvidence) => {
    const readerConfigured = Boolean(
      investigationProof?.read ||
      investigationFixture?.read ||
      (scope.target === 'snipe-it' ? snipe : scope.target === 'espocrm' ? espo : scope.target === 'simulated-canvas' ? visual : true),
    );
    if (!readerConfigured) return false;
    return Boolean(investigationProof?.read || saved.recordId || extractDependenciesForExecution(saved).length > 0);
  };
  const getGuidedInvestigationModelStatus = () => {
    if (!investigationAdviser) {
      return {
        available: false,
        source: null as 'injected' | 'gemini' | null,
        blockedReason: 'Plain-language AI interpretation (B2) is paused. Deterministic checks (B1) work offline with zero AI calls.',
      };
    }
    if (investigationAdviser.source === 'gemini' && !investigationProof?.authorizesLive?.()) {
      return {
        available: false,
        source: null as 'injected' | 'gemini' | null,
        blockedReason: 'Live Gemini interpretation (B2) is blocked without explicit authorization. Deterministic checks (B1) work offline.',
      };
    }
    return {
      available: true,
      source: investigationAdviser.source as 'injected' | 'gemini',
    };
  };
  const guidedInvestigations = new GuidedInvestigationService({
    store,
    evidence: investigationEvidence,
    investigations,
    isReadAvailable: isGuidedReadAvailable,
    getModelStatus: getGuidedInvestigationModelStatus,
  });
  const effectiveGuidedRecoveryAdviser: GuidedRecoveryAdviser =
    options.guidedRecoveryAdviser && (options.offline || options.testLedger)
      ? options.guidedRecoveryAdviser
      : pausedGuidedRecoveryAdviser;
  const guidedRecovery = new GuidedRecoveryService({
    db: store.db,
    store,
    library,
    evidence: investigationEvidence,
    investigations,
    adviser: effectiveGuidedRecoveryAdviser,
    authorizesLive: () => investigationProof?.authorizesLive?.() === true,
  });
  const byoaAdviser = options.adviser ?? pausedAdviser;
  const effectiveGuidedAdviser: GuidedAuthoringAdviser =
    options.guidedAdviser && (options.offline || options.adviser || options.testLedger)
      ? options.guidedAdviser
      : pausedGuidedAdviser;
  const guidedWorkflows = new GuidedWorkflowService({
    db: store.db,
    library,
    byoaRegistry,
    byoaSessions,
    isSnipeConfigured: () => Boolean(snipe),
    isEspoConfigured: () => Boolean(espo),
    adviser: effectiveGuidedAdviser,
  });
  const recorder = new BrowserRecorder(snipe, library, page => {
    if (page.url().startsWith(espoOrigin + '/')) options.observeLeadRecording?.(page);
    else options.observeSnipe?.(page, 'recording');
  }, espo);
  const snipeSetup = 'Start the qualified Snipe-IT Docker project and configure its local credentials using the run guide.';
  const assetRun = (run: Run) => runWorkflow(run).target === assetWorkflow.target;
  function forRun(run: Run) {
    if (byoaRun(run)) return byoaAutomation;
    if (leadRun(run)) {
      if (!espo) throw new Error('Start and configure the isolated EspoCRM lead lab.');
      return espo;
    }
    if (assetRun(run)) {
      if (!snipe) throw new Error(snipeSetup);
      return snipe;
    }
    if (!run.target) return automation;
    if (!visual) throw new Error('The visual target is disabled for this local session.');
    return visual;
  }
  store.recoverInterrupted(id => {
    const reservation = byoaRegistry.findReservationByRun(id);
    if (!reservation) return false;
    byoaRegistry.updateReservationStatus(reservation.attempt, 'uncertain');
    return true;
  });
  const clock = options.clock ?? (() => new Date());
  const vault = new CredentialVault(dataDir);
  const notifications = new NotificationService(store.db, vault, clock);
  let job: Promise<void> | undefined;
  const checkDraftStale = (run: Run): string | null => {
    if (run.draft && !run.target) {
      const meta = erp.draftMeta(run.draft.id);
      if (!meta) return 'Prepared ERP draft is no longer present on the target and must be re-prepared.';
      if (meta.version !== run.draft.version || meta.hash !== run.draft.hash) {
        return 'Prepared ERP draft changed since verification and is no longer eligible for approval.';
      }
    }
    return null;
  };
  const queue = new QueueManager({
    store,
    semanticStore,
    library,
    meter,
    adviser,
    byoaAdviser,
    notifications,
    resolveExecutor: run => forRun(run),
    isManualBusy: () => Boolean(job),
    checkDraftStale,
    clock,
    workerIntervalMs: options.workerIntervalMs,
    retryDelaysMs: options.retryDelaysMs,
    stage5jRestriction: stage5j,
  });
  queue.recoverInterruptedJobs();
  const emailTriggers = new EmailTriggerService({
    db: store.db,
    vault,
    queue,
    library,
    notifications,
    clock,
  });
  const scheduler = new SchedulerService({
    db: store.db,
    queue,
    library,
    emailTriggers,
    notifications,
    clock,
    minFileStableAgeMs: options.minFileStableAgeMs,
  });
  if (!options.disableBackgroundTimers) {
    queue.start();
    emailTriggers.start();
    scheduler.start();
  }
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const host = req.get('host') ?? '';
    if (!/^127\.0\.0\.1:\d+$/.test(host)) { res.sendStatus(403); return; }
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('origin') !== `http://${host}`) { res.sendStatus(403); return; }
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
    next();
  });
  app.use(express.json({ limit: '64kb', strict: true }));
  function available() { if (job) throw new Error('Another workflow action is in progress.'); }
  function launch(work: () => Promise<void>) {
    job = work().catch(error => console.error('Workflow could not save its result:', safeMessage(error))).finally(() => { job = undefined; });
  }
  const detail = (id: string) => {
    const run = store.get(id);
    const usage = (run.target ? visualMeter : meter)?.report(id);
    const queueJob = queue.findJobByRunId(id);
    const semanticReviews = semanticStore.reviewsForRun(id);
    const reservation = byoaRun(run) ? byoaRegistry.findReservationByRun(id) : undefined;
    const submissionEvidence = reservation && byoaRegistry.submissionEvidence(reservation.attempt);
    let qualificationCurrent: boolean | undefined;
    if (run.preparedEnvelope?.assurance && run.status !== 'verified-record') {
      try {
        qualificationCurrent = byoaAutomation.qualificationFor(run)?.evidenceDigest === run.preparedEnvelope.assurance.qualificationDigest;
      } catch {
        qualificationCurrent = false;
      }
    }
    return {
      run: { ...run, workflowRef: runWorkflow(run) },
      events: store.events(id),
      usage: usage ?? { extraction: 0, recovery: 0, semantic: 0, estimatedNanodollars: 0 },
      erpOrigin: leadRun(run) ? espoOrigin : assetRun(run) ? snipeOrigin : run.target ? (visualOrigin ?? '') : erpOrigin,
      mode,
      protectionStatus: workflowProtectionStatus(run.authored?.workflow.semanticPolicy),
      semanticReviews,
      qualificationCurrent,
      ...(reservation && submissionEvidence ? { byoaSubmission: { reservation, evidence: submissionEvidence } } : {}),
      ...(queueJob ? { queueJob } : {}),
    };
  };

  app.get('/api/runs', (_req, res) => {
    const runs = store.list();
    const queueSummary = queue.getQueueSummary();
    const notif = notifications.list(1);
    res.json({
      runs,
      busy: !!job || queue.isBusy(),
      erpOrigin,
      mode,
      snipeConfigured: Boolean(snipe), espoConfigured: Boolean(espo),
      ...(visual ? { visualAvailable: true } : {}),
      verifiedMappings: store.allMappings().filter(item => item.status === 'verified').length,
      queueSummary,
      unreadNotifications: notif.unreadCount,
      pendingApprovals: runs.filter(r => r.status === 'awaiting-approval').length,
    });
  });
  const builtins = [invoiceWorkflow, assetWorkflow, ...(visual ? [visualWorkflow] : [])];
  app.get('/api/workflows', (_req, res) => res.json({ workflows: builtins, library: library.list() }));
  app.post('/api/workflows', (req, res) => {
    const body = z.strictObject({ name: z.string().trim().min(1).max(100), target: z.enum(authoredTargets), scaffold: z.boolean() }).parse(req.body);
    res.status(201).json(library.create(draftFor(body.name, body.target, body.scaffold)));
  });
  app.post('/api/workflows/duplicate', (req, res) => {
    const body = z.strictObject({ id: z.string().max(80), version: z.int().nonnegative(), name: z.string().trim().min(1).max(100) }).parse(req.body);
    const builtIn = builtins.find(item => item.id === body.id && item.version === body.version);
    if (builtIn?.target === visualWorkflow.target) throw new Error('Visual invoices use the specialized adapter. Duplicate the DOM template for configurable invoice steps.');
    if (builtIn) { res.status(201).json(library.create(draftFor(body.name, z.enum(authoredTargets).parse(builtIn.target), true))); return; }
    const entry = library.get(body.id);
    if (body.version === 0 && entry.evidence?.events.some(event => event.kind === 'unsupported')) {
      throw new Error('An unsupported recording cannot be duplicated. Start a separate manual workflow.');
    }
    const source = body.version ? library.version(body.id, body.version) : entry.draft;
    if (!source) throw new Error('The selected workflow version is unavailable.');
    res.status(201).json(library.create({ ...source, name: body.name, actions: source.actions.map(({ recordedAt: _recordedAt, ...action }) => action) }));
  });
  app.get('/api/workflows/:id', (req, res) => res.json(library.get(req.params.id)));
  app.get('/api/workflows/:id/versions/:version', (req, res) => res.json(library.version(req.params.id, z.coerce.number().int().positive().parse(req.params.version))));
  app.get('/api/workflows/:id/frames/:frame', (req, res) => {
    const bytes = library.frame(req.params.id, req.params.frame);
    if (!bytes) { res.sendStatus(404); return; }
    res.type('png').end(Buffer.from(bytes));
  });
  const revision = z.int().positive();
  app.put('/api/workflows/:id', (req, res) => {
    const body = z.strictObject({ revision, draft: draftSchema }).parse(req.body);
    res.json(library.save(req.params.id, body.revision, body.draft));
  });
  app.post('/api/workflows/:id/validate', (req, res) => {
    const entry = library.get(req.params.id);
    const draft = draftSchema.parse(req.body);
    if ((entry.draft ?? entry.published)?.target !== draft.target) throw new Error('The workflow target is pinned.');
    res.json({ issues: validateDraft(draft, entry.evidence?.events.some(event => event.kind === 'unsupported')) });
  });
  app.post('/api/workflows/:id/archive', (req, res) => {
    res.json(library.archive(req.params.id, z.strictObject({ revision }).parse(req.body).revision));
  });
  app.post('/api/workflows/:id/publish', (req, res) => {
    const body = z.strictObject({ revision, reviewed: z.literal(true), testRunId: z.uuid() }).parse(req.body);
    res.json(library.publish(req.params.id, body.revision, (runId, version, hash) => {
      if (runId !== body.testRunId) return false;
      const run = store.get(runId);
      const verification = run.authored?.workflow.verificationContract;
      if (run.authored?.workflow.target === 'byoa' && (verification?.mode === 'verified-submission' || verification?.assurance) &&
        byoaAutomation.qualificationFor(run)?.dryRunId !== run.id) {
        throw new Error('Verified publication requires current qualification evidence for this exact dry run.');
      }
      return run.status === 'prepared' && run.authored?.dryRun === true && run.authored.definitionHash === hash &&
        run.workflowRef?.id === req.params.id && run.workflowRef.version === version;
    }));
  });
  app.post('/api/workflows/:id/qualify-byoa', async (req, res) => {
    available();
    const body = z.strictObject({
      revision, testRunId: z.uuid(), seedValues: inputSchema,
    }).parse(req.body);
    const entry = library.editable(req.params.id, body.revision);
    if (!entry.draft || !entry.draftVersion || entry.testRunId !== body.testRunId) throw new Error('Select the current tested draft.');
    const run = store.get(body.testRunId);
    if (run.workflowRef?.id !== entry.id || run.workflowRef.version !== entry.draftVersion ||
      run.authored?.definitionHash !== digest(entry.draft)) throw new Error('The dry run is stale.');
    const qualification = await byoaAutomation.qualifyDryRun(run, body.seedValues);
    const current = library.editable(req.params.id, body.revision);
    if (current.testRunId !== body.testRunId) throw new Error('A different dry run superseded this qualification.');
    res.json({ qualification });
  });
  function insertAuthored(id: string, version: number, draft: WorkflowDraft, input: Record<string, string>, dryRun: boolean, resolution?: Pick<Run, 'mode' | 'cache' | 'layout'>) {
    const { inputs, ...values } = instantiate(draft, input);
    if (draft.target === 'snipe-it' && !snipe) throw new Error(snipeSetup);
    if (draft.target === 'espocrm' && !espo) throw new Error('Configure the local CRM lead lab.');
    return store.insertAuthored({ workflow: definition(id, version, draft), inputs, dryRun, definitionHash: digest(draft) }, values, resolution);
  }
  function enterRun(run: Run, executor: ReturnType<typeof forRun>) {
    launch(async () => {
      try {
        const result = await executor.enter(run);
        const identity = 'leadDraft' in result ? result.leadDraft : 'assetDraft' in result ? result.assetDraft : 'preparedEnvelope' in result ? result.preparedEnvelope : result.draft;
        const prepared = 'leadDraft' in result
          ? { leadDraft: result.leadDraft }
          : 'assetDraft' in result
            ? { assetDraft: result.assetDraft }
            : 'preparedEnvelope' in result
              ? { preparedEnvelope: result.preparedEnvelope }
              : { draft: result.draft };
        const semanticFields = 'semanticEvidence' in result && result.semanticEvidence
          ? { semanticEvidence: result.semanticEvidence, semanticPolicyHash: result.semanticPolicyHash, semanticReviewId: undefined, semanticOutcome: undefined }
          : {};
        const dryRun = run.authored?.dryRun;
        const isPrepOnly = 'preparedEnvelope' in result && (result.preparedEnvelope.supportTier !== 'verified-submission-eligible' ||
          result.preparedEnvelope.approvalAvailable === false);
        store.update(run.id, ['automating'], { ...prepared, ...semanticFields, status: dryRun || isPrepOnly ? 'prepared' : 'awaiting-approval', failure: undefined },
          dryRun ? 'workflow-dry-run-verified' : isPrepOnly ? 'preparation-only-verified' : 'awaiting-employee-approval', { draftId: identity.id, version: identity.version,
            ...(run.authored ? { workflow: run.workflowRef, definitionHash: run.authored.definitionHash } : {}) });
        if (!dryRun) store.saveMappings(run.id, result.pending);
        queue.syncRunStatus(run.id);
      } catch (error) {
        const semanticExtra = error instanceof SemanticDriftError
          ? { semanticReviewId: error.reviewId, semanticOutcome: error.outcome, draft: undefined, assetDraft: undefined, leadDraft: undefined, preparedEnvelope: undefined }
          : {};
        store.update(run.id, ['automating', 'recovering', 'awaiting-approval', 'prepared'],
          { status: 'needs-review', failure: safeMessage(error), ...semanticExtra }, 'workflow-escalated');
        queue.syncRunStatus(run.id);
      }
    });
  }
  app.post('/api/workflows/:id/test', (req, res) => {
    available();
    const body = z.strictObject({ revision, input: inputSchema }).parse(req.body);
    const { entry, runId } = library.test(req.params.id, body.revision,
      (draft, version) => insertAuthored(req.params.id, version, draft, body.input, true).id);
    const run = store.get(runId);
    enterRun(run, forRun(run));
    res.status(202).json({ entry, id: runId });
  });
  app.post('/api/workflows/:id/execute', (req, res) => {
    available();
    const body = z.strictObject({ version: z.int().positive(), input: inputSchema, mode: z.enum(['baseline','hybrid']).optional(), cache: z.boolean().optional(), layout: z.enum(layouts).optional() }).parse(req.body);
    const run = transaction(store.db, () => {
      const entry = library.get(req.params.id);
      if (entry.archived || entry.latest !== body.version || !entry.published) throw new Error('Select the current published workflow version.');
      return insertAuthored(entry.id, body.version, entry.published, body.input, false, {
        mode: body.mode ?? 'hybrid',
        cache: body.cache ?? true,
        ...(body.layout ? { layout: body.layout } : {}),
      });
    });
    enterRun(run, forRun(run));
    res.status(202).json({ id: run.id });
  });
  app.post('/api/workflows/:id/extract', express.raw({ type: 'application/pdf', limit: maxPdfBytes }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new Error('Upload a business document as application/pdf.');
    const version = z.coerce.number().int().positive().parse(req.get('x-workflow-version'));
    const entry = library.get(req.params.id);
    if (entry.archived || entry.latest !== version || !entry.published) {
      throw new Error('Select the current published workflow version.');
    }
    const published = entry.published;
    if (stage5j && published.target === 'simulated-erp') throw new Error('The Stage 5J allowance covers asset and lead workflows.');
    if (published.target === 'espocrm' && !options.offline && !options.adviser && !stage5j) throw new Error('EspoCRM document extraction requires the separate Stage 5J allowance.');
    const config = published.extraction;
    if (!config?.enabled) {
      throw new Error('Document extraction is not enabled for this workflow version.');
    }
    const issues = validateDraft(published);
    if (issues.length) throw new Error(issues[0]);
    const pdf = req.body;
    const inspection = await inspectPdfDocument(pdf, config.maxPages ?? 3);
    available();
    const filename = (req.get('x-document-name') ?? 'document.pdf').split(/[\\/]/).at(-1)!.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 120) || 'document.pdf';
    const def = definition(entry.id, version, published);
    const initial = buildInitialExtractionState({
      workflowId: entry.id,
      workflowVersion: version,
      draft: published,
      config,
      filename,
      inspection,
    });
    const run = store.createAuthoredDocument({
      filename,
      pages: inspection.pages,
      pdf,
      authored: { workflow: def, definitionHash: digest(published), inputs: {}, dryRun: false },
      documentExtraction: initial,
    });
    launch(async () => {
      try {
        const request = buildExtractionRequest(published, config);
        const extractionAdviser = published.target === 'byoa' ? byoaAdviser : adviser;
        if (!extractionAdviser.extractDocument) {
          throw new Error('Configured adviser does not support generic document extraction.');
        }
        const extracted = await extractionAdviser.extractDocument(run.id, {
          instruction: request.instruction,
          schema: request.schema,
          prompt: request.prompt,
          bytes: pdf,
          pages: inspection.pages,
          maxPages: request.maxPages,
        });
        const validated = validateExtractionResponse({
          draft: published,
          config,
          inspection,
          raw: extracted.data,
          model: extracted.model,
          base: initial,
        });
        store.update(run.id, ['extracting'], {
          status: 'extraction-review',
          extraction: extracted.data,
          documentExtraction: validated.state,
          failure: validated.schemaValid ? undefined : validated.state.error,
        }, 'document-extraction-validated', {
          schemaValid: validated.schemaValid,
          model: extracted.model,
          documentHash: inspection.documentHash,
          hasSelectableText: inspection.hasSelectableText,
          extractionConfigHash: validated.state.extractionConfigHash,
          unresolvedFields: validated.state.fields.filter(f => Boolean(f.validationError)).map(f => f.key),
          usage: meter.report(run.id).extraction,
        });
      } catch (error) {
        const message = safeMessage(error);
        const failedState = {
          ...initial,
          status: 'failed' as const,
          error: message,
          fields: initial.fields.map(field => ({
            ...field,
            validationError: field.required && !field.currentValue ? `${field.label} requires manual entry.` : null,
          })),
        };
        store.update(run.id, ['extracting'], {
          status: 'extraction-review',
          documentExtraction: failedState,
          failure: message,
        }, 'document-extraction-failed', { error: message });
      }
    });
    res.status(202).json({ id: run.id });
  });
  app.get('/api/recording', (_req, res) => res.json(recorder.status()));
  app.post('/api/recording', (req, res) => {
    const body = z.strictObject({ name: z.string().trim().min(1).max(100), target: z.enum(['snipe-it','espocrm']), screen: z.enum(['asset-create','lead-create']),
      authorized: z.literal(true), fields: z.array(fieldSchema.omit({ defaultValue: true })).min(1).max(16), sample: inputSchema }).parse(req.body);
    if (new Set(body.fields.map(field => field.key)).size !== body.fields.length ||
      Object.keys(body.sample).some(key => !body.fields.some(field => field.key === key))) throw new Error('Give each sample input a unique key and matching field.');
    if (body.screen !== (body.target==='espocrm' ? 'lead-create' : 'asset-create')) throw new Error('Screen does not match the selected target.');
    res.status(202).json(recorder.start(body.name, body.fields, body.sample, body.target));
  });
  app.post('/api/recording/:command', async (req, res) => {
    const command = z.enum(['pause', 'resume', 'stop', 'cancel']).parse(req.params.command);
    res.json(await recorder.command(command));
  });
  app.get('/api/mappings', (_req, res) => res.json({
    mappings: store.allMappings(),
    semanticAttestations: semanticStore.listAttestations(),
  }));
  // ---- Stage 5L: Semantic Drift Protection reviews & attestations ----
  app.get('/api/semantic/reviews', (_req, res) => res.json({ reviews: semanticStore.pendingReviews() }));
  app.get('/api/semantic/attestations', (_req, res) => res.json({ attestations: semanticStore.listAttestations() }));
  app.post('/api/semantic/attestations/:id/quarantine', (req, res) => {
    const body = z.strictObject({ reason: z.string().trim().min(1).max(200).optional() }).parse(req.body ?? {});
    const updated = semanticStore.quarantineAttestation(req.params.id, body.reason ?? 'Quarantined by operator.');
    if (!updated) throw new Error('Semantic attestation was not found or is already inactive.');
    res.json({ attestation: updated });
  });
  app.post('/api/workflows/:id/adopt-semantics', (req, res) => {
    const body = z.strictObject({ revision }).parse(req.body);
    const entry = library.editable(req.params.id, body.revision);
    const source = entry.draft ?? entry.published;
    if (!source) throw new Error('Workflow draft or published version is unavailable.');
    const nextDraft: WorkflowDraft = {
      ...source,
      semanticPolicy: source.semanticPolicy?.enabled
        ? source.semanticPolicy
        : defaultSemanticPolicyFor(source.target, source.fields, source.actions),
    };
    res.json(library.save(req.params.id, body.revision, nextDraft));
  });
  app.post('/api/runs/:id/semantic-confirm', (req, res) => {
    const body = z.strictObject({
      reviewId: z.uuid(),
      confirmEquivalence: z.literal(true),
      reason: z.string().trim().max(240).optional(),
    }).parse(req.body);
    const run = store.get(req.params.id);
    const linkedJob = queue.findJobByRunId(run.id);
    if (!linkedJob) available();
    const review = semanticStore.getReview(body.reviewId);
    if (!review || review.runId !== run.id) throw new Error('Semantic review does not belong to this execution.');
    const { review: confirmed, attestation } = semanticStore.confirmReview(body.reviewId, 'local-employee', body.reason);
    store.event(run.id, 'semantic-equivalence-confirmed', {
      reviewId: confirmed.id,
      attestationId: attestation.id,
      field: confirmed.fieldKey,
      evidenceDigest: confirmed.evidenceDigest,
    });
    if (linkedJob) {
      // Resume queued job safely with preserved extracted inputs (0 extra extraction calls!)
      const resumed = queue.reprepareRun(run.id);
      res.status(202).json({ review: confirmed, attestation, job: resumed, detail: detail(run.id) });
      return;
    }
    const restarted = store.update(
      run.id,
      ['needs-review'],
      { status: 'automating', failure: undefined, semanticReviewId: undefined, semanticOutcome: undefined },
      'semantic-resumed-after-confirmation',
      { reviewId: confirmed.id, attestationId: attestation.id },
    );
    enterRun(restarted, forRun(restarted));
    res.status(202).json({ review: confirmed, attestation, detail: detail(run.id) });
  });
  app.post('/api/runs/:id/semantic-reject', (req, res) => {
    const body = z.strictObject({ reviewId: z.uuid() }).parse(req.body);
    const run = store.get(req.params.id);
    const review = semanticStore.getReview(body.reviewId);
    if (!review || review.runId !== run.id) throw new Error('Semantic review does not belong to this execution.');
    const rejected = semanticStore.rejectReview(body.reviewId, 'local-employee');
    store.event(run.id, 'semantic-equivalence-rejected', { reviewId: rejected.id, field: rejected.fieldKey });
    res.json({ review: rejected, detail: detail(run.id) });
  });
  app.get('/api/investigations', (_req, res) => res.json({
    cases: investigations.list(), limits: investigationProof ? { ...investigationLimits, ...proofModeLimits } : investigationLimits,
    modelSource: investigationAdviser?.source === 'gemini' && !investigationProof?.authorizesLive?.() ? null : investigationAdviser?.source ?? null,
    replayAvailable: Boolean(investigationFixture?.replay),
    b3Allowed: Boolean(investigationFixture?.adviser || (investigationProof?.adviser && investigationProof?.authorizesLive?.())),
  }));
  app.post('/api/guided-investigations/analyze', (req, res) => {
    res.json(guidedInvestigations.analyzeScope(req.body));
  });
  app.post('/api/guided-investigations', (req, res) => {
    const started = guidedInvestigations.startGuidedInvestigation(req.body);
    res.status(202).json({
      investigation: started,
      businessReport: guidedInvestigations.buildBusinessReport(started),
    });
  });
  app.get('/api/guided-investigations/:id', (req, res) => {
    const investigation = investigations.get(req.params.id);
    res.json({
      investigation,
      businessReport: guidedInvestigations.buildBusinessReport(investigation),
    });
  });
  app.get('/api/guided-recovery/:id/context', (req, res) => {
    res.json(guidedRecovery.getContext(req.params.id));
  });
  app.post('/api/guided-recovery/:id/suggest', async (req, res) => {
    const body = z.strictObject({ useAdviser: z.boolean().optional() }).parse(req.body ?? {});
    res.json({ suggestion: await guidedRecovery.suggestProposal(req.params.id, body) });
  });
  app.post('/api/guided-recovery/:id/validate', (req, res) => {
    res.json(guidedRecovery.validateProposal(req.params.id, req.body));
  });
  app.post('/api/guided-recovery/:id/replay/check', (req, res) => {
    res.json(guidedRecovery.checkReplayReadiness(req.params.id, req.body));
  });
  app.post('/api/guided-recovery/:id/replay', async (req, res) => {
    res.json(await guidedRecovery.runGuidedReplay(req.params.id, req.body));
  });
  app.get('/api/runs/:id/investigation-scope', (req, res) => {
    const run = store.get(z.uuid().parse(req.params.id));
    const scope = investigationEvidence.scope(run);
    const evidence = investigationEvidence.execution(run);
    const dependencies = [
      ...(evidence.definitionHash ? [{ kind: 'workflow', hash: evidence.definitionHash }] : []),
      ...(evidence.extractionConfigHash ? [{ kind: 'extraction', hash: evidence.extractionConfigHash }] : []),
      ...(evidence.semanticPolicyHash ? [{ kind: 'semantic', hash: evidence.semanticPolicyHash }] : []),
      ...evidence.applied.flatMap(entry => entry.data.scope && entry.data.field && entry.data.version ?
        [{ kind: 'mapping', scopeHash: digest(entry.data.scope), field: entry.data.field, version: entry.data.version }] : []),
    ];
    res.json({ scope, dependencies, evidence: evidence.quality,
      readAvailable: Boolean((investigationProof?.read || evidence.recordId) && (investigationProof?.read || investigationFixture?.read ||
        (scope.target === 'snipe-it' ? snipe : scope.target === 'espocrm' ? espo : scope.target === 'simulated-canvas' ? visual : true))) });
  });
  app.post('/api/investigations', (req, res) => res.status(201).json(investigations.create(req.body)));
  app.get('/api/investigations/:id', (req, res) => res.json(investigations.get(req.params.id)));
  app.post('/api/investigations/:id/start', (req, res) => {
    const { allowRead } = z.strictObject({ allowRead: z.boolean() }).parse(req.body);
    res.status(202).json(investigations.start(req.params.id, allowRead));
  });
  app.post('/api/investigations/:id/cancel', (req, res) => res.json(investigations.cancel(req.params.id)));
  app.post('/api/investigations/:id/validate-recovery', (req, res) => res.json(investigations.validate(req.params.id, req.body)));
  app.post('/api/investigations/:id/replay', async (req, res) => {
    const { suite } = z.strictObject({ authorized: z.literal(true), suite: z.unknown().optional() }).parse(req.body);
    res.json(await investigations.replay(req.params.id, suite));
  });

  app.get('/api/runs/:id', (req, res) => res.json(detail(req.params.id)));
  app.get('/api/runs/:id/document', (req, res) => {
    const run = store.get(req.params.id);
    if (!run.documentExtraction && (assetRun(run) || run.authored)) { res.sendStatus(404); return; }
    const bytes = store.pdf(req.params.id);
    if (!bytes.length) { res.sendStatus(404); return; }
    const safeName = (run.filename || 'document.pdf').replace(/[^a-zA-Z0-9_. -]/g, '_');
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${safeName}"`,
      'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'self'" });
    res.end(bytes);
  });
  app.post('/api/assets/runs', (req, res) => {
    available();
    if (!snipe) throw new Error(snipeSetup);
    const run = store.createAsset(assetInputSchema.parse(req.body));
    res.status(201).json({ id: run.id });
  });
  app.get('/api/runs/:id/evidence/:frame', (req, res) => {
    if (!z.uuid().safeParse(req.params.id).success || !z.uuid().safeParse(req.params.frame).success || store.get(req.params.id).target !== 'visual') {
      res.sendStatus(404); return;
    }
    res.sendFile(`${req.params.frame}.png`, { root: join(visualEvidence, req.params.id) });
  });
  app.post('/api/runs', express.raw({ type: 'application/pdf', limit: maxPdfBytes }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new Error('Send an invoice as application/pdf.');
    const pages = await pdfPages(req.body);
    available();
    const filename = (req.get('x-document-name') ?? 'invoice.pdf').split(/[\\/]/).at(-1)!.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 120) || 'invoice.pdf';
    const pdf = req.body;
    const target = req.get('x-formpilot-target');
    if (target !== undefined && (target !== 'visual' || !visual)) throw new Error('The requested automation target is disabled.');
    const run = store.create(filename, pages, pdf, target === 'visual' ? 'visual' : undefined);
    launch(async () => {
      try {
        if (run.target) {
          const extraction = await visualAdviser?.extract?.(run.id, 'demo', pdf, pages);
          if (visualAdviser?.extract) store.event(run.id, 'extraction-configuration-used', {
            extractionConfigHash: digest({ version: 1, instruction: extractionInstruction, schema: z.toJSONSchema(visualInputSchema) }),
            source: options.visualAdviser ? 'injected' : 'gemini', outcome: 'response-received',
          });
          const proposed = visualInputSchema.safeParse(extraction);
          store.update(run.id, ['extracting'], { status: 'extraction-review', extraction,
            visualInput: proposed.data, failure: proposed.success ? undefined : 'Review the PDF and complete the supplier and line fields.' },
          'visual-extraction-review', { schemaValid: proposed.success });
          return;
        }
        const extract = () => adviser.extract(run.id, pdf, pages);
        const extracted = await (options.benchmark?.extraction ? options.benchmark.extraction(extract) : extract());
        store.event(run.id, 'extraction-configuration-used', { extractionConfigHash: digest(invoiceExtractionContract),
          source: options.adviser || options.benchmark?.extraction ? 'injected' : 'gemini', outcome: 'response-received' });
        const parsed = rawExtractionSchema.safeParse(extracted);
        const fields = parsed.success ? editorFromExtraction(parsed.data) : emptyEditor;
        const { errors } = validateEditor(fields);
        store.update(run.id, ['extracting'], { status: 'extraction-review', extraction: extracted, fields, errors,
          failure: parsed.success ? undefined : 'Gemini returned a malformed extraction. Review the PDF and correct the fields.' },
        'extraction-reviewed-by-validator', { schemaValid: parsed.success, fieldsRequiringReview: Object.keys(errors), usage: meter.report(run.id).extraction });
      } catch (error) {
        store.update(run.id, ['extracting'], { status: 'extraction-review', ...(run.target ? {} : { fields: emptyEditor, errors: validateEditor(emptyEditor).errors }),
          failure: safeMessage(error) }, 'extraction-failed');
      }
    });
    res.status(202).json({ id: run.id });
  });

  app.put('/api/runs/:id/review', (req, res) => {
    const run = store.get(req.params.id);
    if (run.authored && run.documentExtraction) {
      const body = documentReviewSchema.parse(req.body);
      const doc = run.documentExtraction;
      if (body.documentHash && body.documentHash !== doc.documentHash) {
        throw new Error('This review belongs to a different document.');
      }
      if (body.workflowVersion && body.workflowVersion !== doc.workflowVersion) {
        throw new Error('This review belongs to a different workflow version.');
      }
      if (body.definitionHash && body.definitionHash !== doc.definitionHash) {
        throw new Error('This workflow definition changed; reopen the run before confirming.');
      }
      const published = library.version(doc.workflowId, doc.workflowVersion);
      if (digest(published) !== run.authored.definitionHash || !published.extraction?.enabled) {
        throw new Error('The pinned workflow definition is unavailable or no longer matches this extraction.');
      }
      const reviewed = reviewExtractedInputs({
        draft: published,
        config: published.extraction,
        current: doc,
        supplied: body.inputs,
        confirmedAt: now(),
      });
      const materialized = reviewed.ready ? instantiate(published, reviewed.inputs) : undefined;
      const changedFields = reviewed.state.fields.filter(f => f.userEdited).map(f => f.key);
      store.update(run.id, ['extraction-review', 'ready', 'needs-review', 'awaiting-approval'], {
        authored: { ...run.authored, inputs: reviewed.inputs },
        documentExtraction: reviewed.state,
        leadInput: materialized && 'leadInput' in materialized ? materialized.leadInput : undefined,
        leadDraft: undefined,
        assetInput: materialized && 'assetInput' in materialized ? materialized.assetInput : undefined,
        byoaInput: materialized && 'byoaInput' in materialized ? materialized.byoaInput : undefined,
        fields: materialized && 'fields' in materialized ? materialized.fields : undefined,
        invoice: materialized && 'invoice' in materialized ? materialized.invoice : undefined,
        draft: undefined,
        assetDraft: undefined,
        preparedEnvelope: undefined,
        approval: undefined,
        failure: reviewed.businessError,
        status: reviewed.ready ? 'ready' : 'extraction-review',
      }, 'document-inputs-reviewed', {
        ready: reviewed.ready,
        changedFields,
        confirmedHash: reviewed.state.confirmedHash,
      });
      queue.syncRunStatus(run.id);
      res.json(detail(run.id)); return;
    }
    if (run.authored) throw new Error('Start a new execution with corrected inputs from the workflow library.');
    if (assetRun(run)) {
      const assetInput = assetInputSchema.parse(req.body);
      store.update(run.id, ['ready', 'needs-review', 'awaiting-approval'], {
        assetInput, assetDraft: undefined, approval: undefined, failure: undefined, status: 'ready',
      }, 'asset-input-reviewed', { source: 'manual' });
      queue.syncRunStatus(run.id);
      res.json(detail(run.id)); return;
    }
    if (run.target) {
      const visualInput = visualInputSchema.parse(req.body);
      const visualInvoice = parseVisualInvoice(visualInput);
      store.update(run.id, ['extraction-review', 'ready', 'needs-review', 'awaiting-approval'], { visualInput, visualInvoice, invoice: visualInvoice,
        draft: undefined, approval: undefined, failure: undefined, status: 'ready' }, 'employee-visual-invoice-review', { rows: visualInvoice.lines.length });
      queue.syncRunStatus(run.id);
      res.json(detail(run.id)); return;
    }
    const fields = editorSchema.parse(req.body);
    const { invoice, errors } = validateEditor(fields);
    store.update(run.id, ['extraction-review', 'ready', 'needs-review', 'awaiting-approval'], {
      fields, errors, invoice, draft: undefined, approval: undefined, failure: undefined, status: invoice ? 'ready' : 'extraction-review',
    }, 'employee-extraction-review', { changedFields: invoiceKeys.filter(field => fields[field] !== run.fields?.[field]), accepted: !!invoice });
    queue.syncRunStatus(run.id);
    res.json(detail(run.id));
  });
  app.post('/api/runs/:id/start', (req, res) => {
    available();
    const run = store.get(req.params.id);
    if (run.authored && run.documentExtraction) {
      const doc = run.documentExtraction;
      const expectedHash = digest({ documentHash: doc.documentHash, definitionHash: run.authored.definitionHash, inputs: run.authored.inputs });
      if (doc.status !== 'ready' || !doc.confirmedHash || doc.confirmedHash !== expectedHash) {
        throw new Error('Confirm all required workflow inputs before starting automation.');
      }
      const asset = assetRun(run);
      const executor = forRun(run);
      if (byoaRun(run) ? !run.byoaInput : leadRun(run) ? !run.leadInput : asset ? !run.assetInput : !run.invoice) {
        throw new Error('Confirm all required workflow inputs before starting automation.');
      }
      const config = byoaRun(run) || leadRun(run) || asset ? z.strictObject({ mode: z.enum(['baseline','hybrid']).optional(), cache: z.boolean().optional() }).parse(req.body ?? {}) : { layout: 'normal' as const, mode: 'baseline' as const, cache: false };
      const started = store.update(run.id, ['ready'], { ...config, status: 'automating', failure: undefined }, 'automation-started', {
        ...config,
        workflow: run.workflowRef,
        definitionHash: run.authored.definitionHash,
        confirmedHash: doc.confirmedHash,
      });
      enterRun(started, executor);
      res.status(202).json(detail(run.id)); return;
    }
    if (run.authored) throw new Error('Start a new execution from the workflow library.');
    const asset = assetRun(run);
    const config = asset ? z.strictObject({}).parse(req.body) : run.target ? visualRunOptions.parse(req.body) : runOptions.parse(req.body);
    const executor = forRun(run);
    if (asset ? !run.assetInput : !run.invoice) throw new Error('Review and correct the required workflow fields before automation.');
    const started = store.update(run.id, ['ready'], { ...config, status: 'automating', failure: undefined }, 'automation-started', config);
    enterRun(started, executor);
    res.status(202).json(detail(run.id));
  });
  app.post('/api/runs/:id/reject', (req, res) => {
    store.update(req.params.id, ['awaiting-approval'], { status: 'needs-review', draft: undefined, assetDraft: undefined, leadDraft: undefined, approval: undefined, failure: 'Employee returned this draft for review.' }, 'employee-rejected-draft');
    queue.syncRunStatus(req.params.id);
    res.json(detail(req.params.id));
  });
  app.post('/api/runs/:id/reprepare', (req, res) => {
    const queued = queue.reprepareRun(req.params.id);
    res.status(202).json({ job: queued, detail: detail(req.params.id) });
  });
  app.post('/api/runs/:id/approve', (req, res) => {
    available();
    const body = approveSchema.parse(req.body);
    const run = store.get(req.params.id);
    if (options.preparationOnly || run.authored?.dryRun) throw new Error('This execution ends at verified preparation.');
    const asset = assetRun(run);
    const byoa = byoaRun(run);
    if (run.status !== 'awaiting-approval') throw new Error('This execution is no longer awaiting individual approval.');
    if (byoa) byoaAutomation.assertApprovalAllowed(run);
    const draft = byoa ? run.preparedEnvelope : leadRun(run) ? run.leadDraft : asset ? run.assetDraft : run.draft;
    if (!draft || draft.id !== body.draftId || draft.version !== body.version || draft.hash !== body.hash) {
      throw new Error('Approval must refer to the exact verified draft version.');
    }
    const approval: Approval = { runId: run.id, draftId: body.draftId, version: body.version, hash: body.hash,
      attempt: randomUUID(), at: now(), actor: 'local-employee',
      ...(byoa ? { target: 'byoa', workflow: byoaWorkflowKey(run) } : leadRun(run) ? { target: 'espocrm', workflow: assetRunKey(run) } : asset && run.assetInput ? { target: 'snipe-it', company: run.assetInput.company, workflow: assetRunKey(run) }
        : run.target ? { target: 'visual', company, workflow } : {}) };
    const executor = forRun(run);
    const approved = store.update(run.id, ['awaiting-approval'], { status: 'approved', approval }, 'employee-approved-draft', approval);
    launch(async () => {
      try {
        const recordId = await executor.post(approved, () => leadRun(run) ? store.beginLeadSubmission(run.id, approval.attempt) : asset ? store.beginAssetSubmission(run.id, approval.attempt)
          : store.update(run.id, ['approved'], { status: 'submitting' },
          'approval-consumed-for-posting', { attempt: approval.attempt }));
        store.update(run.id, ['submitting'], { status: 'verified-record', recordId, failure: undefined },
          byoa ? 'byoa-posted-and-verified' : leadRun(run) ? 'lead-posted-and-verified' : asset ? 'asset-posted-and-verified' : 'invoice-posted-and-verified', { recordId });
        queue.syncRunStatus(run.id);
      } catch (error) {
        const known = error instanceof PostingRejected || (byoa && !byoaRegistry.findReservationByRun(run.id));
        store.update(run.id, ['approved', 'submitting'], { status: known ? 'needs-review' : 'submission-unknown',
          failure: safeMessage(error), ...(known ? { approval: undefined, draft: undefined, assetDraft: undefined, leadDraft: undefined, preparedEnvelope: undefined } : {}) }, known ? 'posting-rejected' : 'submission-requires-reconciliation');
        queue.syncRunStatus(run.id);
      }
    });
    res.status(202).json(detail(run.id));
  });
  app.post('/api/runs/:id/reconcile', (req, res) => {
    available();
    const run = store.get(req.params.id);
    if (run.status !== 'submission-unknown' || !run.approval) throw new Error('No uncertain submission attempt is available for reconciliation.');
    launch(async () => {
      try {
        const recordId = await forRun(run).reconcile(run);
        store.update(run.id, ['submission-unknown'], { status: 'verified-record', recordId, failure: undefined },
          leadRun(run) ? 'lead-reconciled-and-verified' : assetRun(run) ? 'asset-reconciled-and-verified' : 'invoice-reconciled-and-verified', { recordId });
        queue.syncRunStatus(run.id);
      } catch (error) {
        store.update(run.id, ['submission-unknown'], { failure: safeMessage(error) }, 'reconciliation-unresolved');
        queue.syncRunStatus(run.id);
      }
    });
    res.status(202).json(detail(run.id));
  });
  app.post('/api/runs/:id/reconciliation-disposition', (req, res) => {
    available();
    const review = z.strictObject({
      attempt: z.uuid(), disposition: reconciliationDisposition, explanation: z.string().trim().min(1).max(1000),
    }).parse(req.body);
    const run = store.get(req.params.id);
    if (!byoaRun(run) || run.approval?.attempt !== review.attempt) {
      throw new Error('Select the exact uncertain BYOA attempt.');
    }
    byoaRegistry.recordHumanReconciliation(run.id, review.attempt, {
      disposition: review.disposition, explanation: review.explanation, actor: 'local-employee', at: now(),
    });
    res.json(detail(run.id));
  });

  // ---- Stage 5K: Batches & Persistent Queue ----
  const createBatchSchema = z.strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    workflowId: z.string().trim().min(1).max(80),
    workflowVersion: z.int().positive(),
    prepPolicy: z.enum(['manual-review', 'auto-prepare']).default('manual-review'),
    executionMode: z.enum(['hybrid', 'baseline']).optional(),
    cache: z.boolean().optional(),
    layout: z.enum(layouts).optional(),
  });
  const batchByteTotals = new Map<string, number>();

  app.get('/api/batches', (_req, res) => {
    res.json({
      batches: queue.listBatches(),
      queueSummary: queue.getQueueSummary(),
      limits: { maxFiles: MAX_BATCH_FILES, maxTotalBytes: MAX_BATCH_TOTAL_BYTES, maxFileBytes: maxPdfBytes },
    });
  });
  app.post('/api/batches', (req, res) => {
    const body = createBatchSchema.parse(req.body);
    const batch = queue.createBatch({
      name: body.name ?? 'Document batch',
      sourceType: 'batch-upload',
      workflowId: body.workflowId,
      workflowVersion: body.workflowVersion,
      prepPolicy: body.prepPolicy,
      executionMode: body.executionMode ?? 'hybrid',
      cache: body.cache ?? true,
      meta: body.layout ? { layout: body.layout } : undefined,
    });
    batchByteTotals.set(batch.id, 0);
    res.status(201).json({ batch });
  });
  app.post('/api/batches/:id/files', express.raw({ type: 'application/pdf', limit: maxPdfBytes }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new Error('Upload each batch document as application/pdf.');
    const batch = queue.getBatch(req.params.id);
    if (batch.counts.total >= MAX_BATCH_FILES) {
      throw new Error(`A batch can include at most ${MAX_BATCH_FILES} documents.`);
    }
    const priorBytes = batchByteTotals.get(batch.id) ?? 0;
    if (priorBytes + req.body.length > MAX_BATCH_TOTAL_BYTES) {
      throw new Error(`Total batch size exceeds the ${Math.round(MAX_BATCH_TOTAL_BYTES / (1024 * 1024))} MB limit.`);
    }
    batchByteTotals.set(batch.id, priorBytes + req.body.length);
    const filename = (req.get('x-document-name') ?? `document-${batch.counts.total + 1}.pdf`).split(/[\\/]/).at(-1)!.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 120) || 'document.pdf';
    const allowReprocess = req.get('x-allow-reprocess') === '1';
    const layoutHeader = req.get('x-erp-layout');
    const layout = layoutHeader && (layouts as readonly string[]).includes(layoutHeader) ? (layoutHeader as typeof layouts[number]) : undefined;
    const result = await queue.enqueueDocument({
      batchId: batch.id,
      sourceType: 'batch-upload',
      sourceId: `batch:${batch.id}:file:${batch.counts.total + 1}:${randomUUID().slice(0, 8)}`,
      sourceRef: { batchName: batch.name, fileIndex: batch.counts.total + 1 },
      filename,
      bytes: req.body,
      workflowId: batch.workflowId,
      workflowVersion: batch.workflowVersion,
      prepPolicy: batch.prepPolicy,
      prepPolicyProvenance: {
        configuredBy: 'batch-upload-operator',
        batchId: batch.id,
        policy: batch.prepPolicy,
        at: now(),
      },
      executionMode: batch.executionMode,
      cache: batch.cache,
      allowReprocess,
      layout,
    });
    res.status(202).json({ job: result.job, deduplicated: result.deduplicated, batch: queue.getBatch(batch.id) });
  });
  app.get('/api/batches/:id', (req, res) => res.json(queue.getBatchDetail(req.params.id)));
  app.post('/api/batches/:id/pause', (req, res) => res.json({ batch: queue.pauseBatch(req.params.id) }));
  app.post('/api/batches/:id/resume', (req, res) => res.json({ batch: queue.resumeBatch(req.params.id) }));
  app.post('/api/batches/:id/cancel', (req, res) => res.json({ batch: queue.cancelBatch(req.params.id) }));

  app.get('/api/queue', (req, res) => {
    const rawState = typeof req.query.state === 'string' ? req.query.state : undefined;
    const state = rawState && (queueJobStates as readonly string[]).includes(rawState) ? (rawState as typeof queueJobStates[number]) : undefined;
    res.json({ summary: queue.getQueueSummary(), jobs: queue.listJobs({ state }) });
  });
  app.post('/api/queue/jobs/:id/pause', (req, res) => res.json({ job: queue.pauseJob(req.params.id) }));
  app.post('/api/queue/jobs/:id/resume', (req, res) => res.json({ job: queue.resumeJob(req.params.id) }));
  app.post('/api/queue/jobs/:id/cancel', (req, res) => res.json({ job: queue.cancelJob(req.params.id) }));
  app.post('/api/queue/jobs/:id/reprocess', async (req, res) => res.status(202).json({ job: await queue.reprocessJob(req.params.id) }));

  // ---- Stage 5K: Centralized Approval Inbox ----
  app.get('/api/approvals', (_req, res) => res.json(queue.getApprovalInbox()));

  // ---- Stage 5K: Notifications ----
  const notifSettingsSchema = z.strictObject({
    inAppEnabled: z.boolean().optional(),
    emailEnabled: z.boolean().optional(),
    smtpHost: z.string().trim().min(1).max(160).optional(),
    smtpPort: z.int().min(1).max(65535).optional(),
    smtpSecurity: z.enum(['smtps', 'starttls', 'local-plain']).optional(),
    smtpUsername: z.string().max(160).optional(),
    smtpPassword: z.string().max(240).optional(),
    fromAddress: z.string().trim().max(160).optional(),
    toAddress: z.string().trim().max(160).optional(),
    isLocalTest: z.boolean().optional(),
    enabledKinds: z.array(z.enum(notificationKinds)).optional(),
  });
  app.get('/api/notifications', (_req, res) => res.json(notifications.list()));
  app.post('/api/notifications/:id/read', (req, res) => res.json({ notification: notifications.markRead(req.params.id) }));
  app.post('/api/notifications/read-all', (_req, res) => res.json({ marked: notifications.markAllRead() }));
  app.get('/api/notifications/settings', (_req, res) => res.json({ settings: notifications.getSettings() }));
  app.put('/api/notifications/settings', (req, res) => res.json({ settings: notifications.updateSettings(notifSettingsSchema.parse(req.body)) }));
  app.post('/api/notifications/test', async (_req, res) => res.json(await notifications.sendTestEmail()));

  // ---- Stage 5K: Mailbox Connections & Email Trigger Rules ----
  const mailConnSchema = z.strictObject({
    name: z.string().trim().min(1).max(100),
    host: z.string().trim().min(1).max(160),
    port: z.int().min(1).max(65535),
    security: z.enum(['imaps', 'starttls', 'local-plain']),
    username: z.string().trim().min(1).max(160),
    password: z.string().max(240),
    folder: z.string().trim().min(1).max(80).optional(),
    pollIntervalSec: z.int().min(5).max(3600).optional(),
    initialSyncMode: z.enum(['new-only', 'bounded-backfill']).optional(),
    backfillLimit: z.int().min(1).max(20).optional(),
    enabled: z.boolean().optional(),
    isLocalTest: z.boolean().optional(),
  });
  const mailRuleSchema = z.strictObject({
    name: z.string().trim().min(1).max(100),
    connectionId: z.uuid(),
    folder: z.string().trim().min(1).max(80).optional(),
    senderFilter: z.string().max(240).optional(),
    subjectFilter: z.string().max(200).optional(),
    workflowId: z.string().trim().min(1).max(80),
    workflowVersion: z.int().positive(),
    prepPolicy: z.enum(['manual-review', 'auto-prepare']),
    executionMode: z.enum(['hybrid', 'baseline']).optional(),
    enabled: z.boolean().optional(),
  });
  app.get('/api/mail/connections', (_req, res) => res.json({
    connections: emailTriggers.listConnections(),
    externalMailAuthorized: process.env.FORMPILOT_ALLOW_EXTERNAL_MAIL === '1',
  }));
  app.post('/api/mail/connections', (req, res) => res.status(201).json({ connection: emailTriggers.createConnection(mailConnSchema.parse(req.body)) }));
  app.put('/api/mail/connections/:id', (req, res) => res.json({ connection: emailTriggers.updateConnection(req.params.id, mailConnSchema.partial().parse(req.body)) }));
  app.delete('/api/mail/connections/:id', (req, res) => { emailTriggers.deleteConnection(req.params.id); res.json({ ok: true }); });
  app.post('/api/mail/connections/:id/test', async (req, res) => res.json(await emailTriggers.testConnection(req.params.id)));
  app.post('/api/mail/connections/:id/poll', async (req, res) => {
    const body = z.strictObject({ backfillLimit: z.int().min(1).max(20).optional() }).parse(req.body ?? {});
    res.json({ result: await emailTriggers.pollConnection(req.params.id, { forceBackfillLimit: body.backfillLimit }) });
  });
  app.get('/api/mail/triggers', (_req, res) => res.json({ triggers: emailTriggers.listRules() }));
  app.post('/api/mail/triggers', (req, res) => res.status(201).json({ trigger: emailTriggers.createRule(mailRuleSchema.parse(req.body)) }));
  app.put('/api/mail/triggers/:id', (req, res) => res.json({ trigger: emailTriggers.updateRule(req.params.id, mailRuleSchema.partial().parse(req.body)) }));
  app.delete('/api/mail/triggers/:id', (req, res) => { emailTriggers.deleteRule(req.params.id); res.json({ ok: true }); });
  app.get('/api/mail/ingestions', (_req, res) => res.json({ ingestions: emailTriggers.listIngestions() }));

  // ---- Stage 5K: Authorized Folders & Persistent Schedules ----
  const folderSchema = z.strictObject({ name: z.string().trim().min(1).max(100), path: z.string().trim().min(1).max(400) });
  const scheduleSchema = z.strictObject({
    name: z.string().trim().min(1).max(100),
    workflowId: z.string().trim().min(1).max(80),
    workflowVersion: z.int().positive(),
    sourceType: z.enum(['folder', 'mailbox']),
    sourceId: z.uuid(),
    frequency: z.enum(scheduleFrequencies),
    minute: z.int().min(0).max(59),
    hour: z.int().min(0).max(23).optional(),
    dayOfWeek: z.int().min(0).max(6).optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
    prepPolicy: z.enum(['manual-review', 'auto-prepare']),
    executionMode: z.enum(['hybrid', 'baseline']).optional(),
    enabled: z.boolean().optional(),
  });
  app.get('/api/folders', (_req, res) => res.json({ folders: scheduler.listFolders() }));
  app.post('/api/folders', (req, res) => {
    const body = folderSchema.parse(req.body);
    res.status(201).json({ folder: scheduler.addFolder(body.name, body.path) });
  });
  app.delete('/api/folders/:id', (req, res) => { scheduler.deleteFolder(req.params.id); res.json({ ok: true }); });
  app.get('/api/schedules', (_req, res) => res.json({ schedules: scheduler.listSchedules(), runs: scheduler.listScheduleRuns() }));
  app.post('/api/schedules', (req, res) => res.status(201).json({ schedule: scheduler.createSchedule(scheduleSchema.parse(req.body)) }));
  app.put('/api/schedules/:id', (req, res) => res.json({ schedule: scheduler.updateSchedule(req.params.id, scheduleSchema.partial().parse(req.body)) }));
  app.delete('/api/schedules/:id', (req, res) => { scheduler.deleteSchedule(req.params.id); res.json({ ok: true }); });
  app.post('/api/schedules/:id/run-now', async (req, res) => res.status(202).json({ run: await scheduler.runNow(req.params.id) }));
  app.get('/api/schedules/:id/runs', (req, res) => res.json({ runs: scheduler.listScheduleRuns(req.params.id) }));

  app.get('/api/automation/status', (_req, res) => {
    const usage = meter.report();
    res.json({
      queue: queue.getQueueSummary(),
      approvals: queue.getApprovalInbox().counts,
      unreadNotifications: notifications.list(1).unreadCount,
      mailConnections: emailTriggers.listConnections().length,
      emailTriggers: emailTriggers.listRules().length,
      schedules: scheduler.listSchedules().length,
      budget: {
        requestsUsed: usage.total,
        extractionCalls: usage.extraction,
        recoveryCalls: usage.recovery,
        requestLimit: meter.requestLimit,
        estimatedNanodollars: usage.estimatedNanodollars,
        costLimitNanodollars: meter.costLimitNanodollars,
        liveGeminiEnabled: mode === 'live-gemini',
      },
    });
  });

  // ---- Stage 5M: BYOA Application Registry, Manual Sessions, Generic Recorder & Seed Verification ----
  app.get('/api/applications', (_req, res) => {
    const profiles = byoaRegistry.list().map(profile => ({
      profile,
      executionEnvironment: executionEnvironment(profile),
      sessions: byoaSessions.statusFor(profile.id),
      ...(profile.deploymentMode === 'attended-https' ? { attendedAvailable: byoaSessions.attendedAvailable(profile) } : {}),
    }));
    res.json({ applications: profiles });
  });
  app.post('/api/applications', (req, res) => {
    const body = applicationProfileSchema.omit({ revision: true, policyHash: true }).extend({ id: z.string().trim().min(1).max(80).optional() }).parse(req.body);
    const profile = byoaRegistry.register(body);
    res.status(201).json({ profile, sessions: byoaSessions.statusFor(profile.id) });
  });
  app.put('/api/applications/:id', (req, res) => {
    const body = z.strictObject({
      revision: z.int().positive(),
      profile: applicationProfileSchema.omit({ id: true, revision: true, policyHash: true }),
    }).parse(req.body);
    const profile = byoaRegistry.update(req.params.id, body.revision, body.profile);
    res.json({ profile, sessions: byoaSessions.statusFor(profile.id) });
  });
  app.post('/api/applications/:id/revoke', async (req, res) => {
    const body = z.strictObject({ reason: z.string().trim().max(240).optional() }).parse(req.body ?? {});
    const profile = byoaRegistry.revoke(req.params.id, body.reason);
    await byoaSessions.disconnectAllForProfile(profile.id);
    res.json({ profile, sessions: byoaSessions.statusFor(profile.id) });
  });
  app.get('/api/applications/:id/sessions', (req, res) => {
    res.json({ sessions: byoaSessions.statusFor(req.params.id) });
  });
  app.post('/api/applications/:id/auth/start', async (req, res) => {
    const body = z.strictObject({ purpose: z.enum(['operator', 'reader']), authPath: z.string().trim().max(200).optional() }).parse(req.body);
    const live = await byoaSessions.startManualAuth(req.params.id, body.purpose, body.authPath);
    res.status(202).json({ session: live.identity });
  });
  app.post('/api/applications/:id/auth/confirm', async (req, res) => {
    const body = z.strictObject({ purpose: z.enum(['operator', 'reader']) }).parse(req.body);
    const session = await byoaSessions.confirmAuthenticated(req.params.id, body.purpose);
    res.json({ session });
  });
  app.post('/api/applications/:id/auth/disconnect', async (req, res) => {
    const body = z.strictObject({ purpose: z.enum(['operator', 'reader']) }).parse(req.body);
    await byoaSessions.disconnect(req.params.id, body.purpose);
    res.json({ sessions: byoaSessions.statusFor(req.params.id) });
  });
  app.post('/api/applications/:id/pick-element', async (req, res) => {
    const body = z.strictObject({ purpose: z.enum(['operator', 'reader']), kind: z.enum(['element', 'row', 'link']),
      scope: z.string().trim().min(1).max(160).optional() }).parse(req.body);
    res.json({ selector: await byoaSessions.pickElement(req.params.id, body.purpose, body.kind, body.scope) });
  });
  app.get('/api/byoa/recording', (_req, res) => res.json(byoaRecorder.status()));
  app.post('/api/byoa/recording', async (req, res) => {
    const body = z.strictObject({
      profileId: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(100),
      recordType: z.string().trim().min(1).max(80),
      startPageId: z.string().trim().min(1).max(60),
      startPath: z.string().trim().min(1).max(200),
      formSelector: z.string().trim().min(1).max(200).optional(),
      contextualForm: byoaContextualFormSchema.optional(),
      fields: z.array(fieldSchema).max(16),
      sample: inputSchema,
    }).parse(req.body);
    res.status(202).json(await byoaRecorder.start(body));
  });
  app.post('/api/byoa/recording/:command', async (req, res) => {
    const cmd = z.enum(['pause', 'resume', 'stop', 'cancel']).parse(req.params.command);
    res.json(await byoaRecorder.command(cmd));
  });
  app.post('/api/byoa/verify-seed', async (req, res) => {
    const body = z.strictObject({
      profileId: z.string().trim().min(1).max(80),
      verification: verificationContractSchema,
      seedValues: z.record(z.string(), z.string()),
    }).parse(req.body);
    const profile = byoaRegistry.get(body.profileId);
    res.json(await byoaAutomation.verifyAuthorizedSeed({ profile, verification: body.verification, seedValues: body.seedValues }));
  });

  // ---- Batch 1: AI-Guided Workflow Builder & Patch-Safe Interop ----
  const guidedProposedFieldSchema = z.strictObject({
    key: fieldKey,
    label: z.string().trim().min(1).max(80),
    type: z.enum(inputFieldTypes),
    required: z.boolean(),
    source: z.enum(['document', 'manual']),
    meaning: z.string().trim().min(1).max(240),
    aliases: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
    expectedFormat: z.string().trim().max(120).optional(),
    normalization: z.array(z.enum(extractionNormalizations)).max(6).optional(),
    options: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
    defaultValue: z.string().max(160).optional(),
    missingPolicy: z.enum(missingPolicies).optional(),
  });
  const guidedProposalSchema = z.strictObject({
    source: z.enum(['deterministic-template', 'deterministic-pdf', 'injected-adviser', 'live-adviser']),
    supported: z.boolean(),
    unsupportedReason: z.string().max(320).optional(),
    templateId: z.string().max(60).optional(),
    suggestedName: z.string().trim().min(1).max(100),
    businessObjective: z.string().trim().min(1).max(280),
    target: z.enum(authoredTargets),
    applicationProfileId: z.string().trim().min(1).max(80).optional(),
    operationLabel: z.string().trim().min(1).max(120),
    expectedInputSource: z.enum(['pdf-document', 'manual-form']),
    documentType: z.string().trim().min(1).max(100),
    proposedFields: z.array(guidedProposedFieldSchema).max(16),
    proposedTrigger: z.enum(guidedTriggerModes),
    approvalSummary: z.string().trim().min(1).max(280),
    limitations: z.array(z.string().trim().min(1).max(240)).max(8),
  });
  const guidedDraftPatchSchema = z.strictObject({
    name: z.string().trim().min(1).max(100).optional(),
    fields: z.array(z.strictObject({
      key: fieldKey,
      label: z.string().trim().min(1).max(80),
      type: z.enum(inputFieldTypes),
      required: z.boolean(),
      options: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
      defaultValue: z.string().max(160).optional(),
    })).max(16).optional(),
    extraction: z.strictObject({
      enabled: z.boolean(),
      documentType: z.string().trim().max(100).optional(),
      instructions: z.string().trim().max(600).optional(),
      maxPages: z.int().min(1).max(5).optional(),
      fields: z.array(z.strictObject({
        fieldKey,
        source: z.enum(['document', 'manual']),
        meaning: z.string().trim().max(240).optional(),
        aliases: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
        expectedFormat: z.string().trim().max(120).optional(),
        normalization: z.array(z.enum(extractionNormalizations)).max(6).optional(),
        missingPolicy: z.enum(missingPolicies).optional(),
      })).max(16).optional(),
    }).optional(),
    actionBindings: z.array(z.strictObject({
      control: z.string().trim().min(1).max(60),
      value: z.union([
        z.strictObject({ input: z.union([fieldKey, z.literal('')]) }),
        z.strictObject({ fixed: z.string().max(160) }),
      ]),
      label: z.string().trim().max(80).optional(),
    })).max(24).optional(),
    enableSemanticProtection: z.boolean().optional(),
  });
  const activationContext = () => ({
    hasMailConnections: emailTriggers.listConnections().length > 0,
    hasAuthorizedFolders: scheduler.listFolders().length > 0,
  });

  app.get('/api/guided-workflows/context', (_req, res) => {
    res.json({
      templates: guidedTaskTemplates,
      applications: guidedWorkflows.listApplications(),
      adviserSource: guidedWorkflows.adviserSource,
    });
  });

  app.post('/api/guided-workflows/propose', async (req, res) => {
    const body = z.strictObject({
      description: z.string().max(500),
      templateId: z.string().max(60).optional(),
      allowAdviser: z.boolean().optional(),
    }).parse(req.body);
    const result = await guidedWorkflows.proposeTask(body);
    res.json({ ...result, applications: guidedWorkflows.listApplications() });
  });

  app.post('/api/guided-workflows', (req, res) => {
    const body = z.strictObject({
      proposal: guidedProposalSchema,
      taskDescription: z.string().max(500).optional(),
      orderPreference: z.enum(['sample-first', 'record-first']).optional(),
      initialStep: z.enum(guidedSteps).optional(),
    }).parse(req.body);
    const bundle = guidedWorkflows.createGuidedWorkflow(body);
    res.status(201).json({
      ...bundle,
      applications: guidedWorkflows.listApplications(),
      activationOptions: guidedWorkflows.activationOptions(bundle.entry.id, activationContext()),
    });
  });

  app.get('/api/guided-workflows/:id', (req, res) => {
    const bundle = guidedWorkflows.getGuidedWorkflow(req.params.id);
    res.json({
      ...bundle,
      applications: guidedWorkflows.listApplications(),
      activationOptions: guidedWorkflows.activationOptions(bundle.entry.id, activationContext()),
    });
  });

  app.patch('/api/guided-workflows/:id', (req, res) => {
    const body = z.strictObject({
      revision,
      currentStep: z.enum(guidedSteps).optional(),
      orderPreference: z.enum(['sample-first', 'record-first']).optional(),
      taskDescription: z.string().max(500).optional(),
      businessObjective: z.string().max(280).optional(),
      operationLabel: z.string().max(120).optional(),
      proposedTrigger: z.enum(guidedTriggerModes).optional(),
      sampleValues: z.record(fieldKey, z.string().max(160)).optional(),
      applicationProfileId: z.string().trim().min(1).max(80).optional(),
      draftPatch: guidedDraftPatchSchema.optional(),
    }).parse(req.body);
    const { revision: rev, ...update } = body;
    const bundle = guidedWorkflows.patchGuidedWorkflow(req.params.id, rev, update);
    res.json({
      ...bundle,
      applications: guidedWorkflows.listApplications(),
      activationOptions: guidedWorkflows.activationOptions(bundle.entry.id, activationContext()),
    });
  });

  app.post('/api/guided-workflows/:id/sample-pdf', express.raw({ type: 'application/pdf', limit: maxPdfBytes }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new Error('Upload a sample business PDF as application/pdf.');
    const rev = z.coerce.number().int().positive().parse(req.get('x-workflow-revision'));
    const filename = (req.get('x-document-name') ?? 'sample.pdf').split(/[\\/]/).at(-1)!.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 120) || 'sample.pdf';
    const result = await guidedWorkflows.analyzeSampleDocument({
      workflowId: req.params.id,
      revision: rev,
      pdfBytes: req.body,
      filename,
    });
    res.json({
      ...result,
      applications: guidedWorkflows.listApplications(),
      activationOptions: guidedWorkflows.activationOptions(result.entry.id, activationContext()),
    });
  });

  app.post('/api/guided-workflows/:id/record/start', async (req, res) => {
    const body = z.strictObject({
      revision,
      authorized: z.literal(true),
      recordType: z.string().trim().min(1).max(80).optional(),
      startPageId: z.string().trim().min(1).max(60).optional(),
      startPath: z.string().trim().min(1).max(200).optional(),
      contextualForm: byoaContextualFormSchema.optional(),
    }).parse(req.body);
    const bundle = guidedWorkflows.getGuidedWorkflow(req.params.id);
    const entry = library.editable(req.params.id, body.revision);
    const draft = entry.draft ?? entry.published;
    if (!draft) throw new Error('Workflow draft is unavailable.');
    if (draft.target === 'simulated-erp') {
      throw new Error('Local Accounting ERP uses qualified built-in steps and does not require browser recording.');
    }
    if (draft.target === 'byoa') {
      if (!draft.applicationProfileId) throw new Error('Connect a registered application profile in Step 2 before recording.');
      const profile = byoaRegistry.get(draft.applicationProfileId);
      const firstLandmark = profile.pageLandmarks[0];
      const status = await byoaRecorder.start({
        profileId: profile.id,
        name: draft.name,
        recordType: body.recordType ?? draft.byoaConfig?.recordType ?? 'Record',
        startPageId: body.startPageId ?? draft.byoaConfig?.startPageId ?? firstLandmark?.pageId ?? 'create-form',
        startPath: body.startPath ?? draft.byoaConfig?.startPath ?? firstLandmark?.pathPattern ?? '/',
        contextualForm: body.contextualForm ?? draft.byoaConfig?.contextualForm,
        fields: draft.fields,
        sample: bundle.session.sampleValues,
        mergeInto: { workflowId: entry.id, revision: entry.revision },
      });
      res.status(202).json({ kind: 'byoa', status });
      return;
    }
    const status = recorder.start(
      draft.name,
      draft.fields.map(({ defaultValue: _d, ...f }) => f),
      bundle.session.sampleValues,
      draft.target,
      { workflowId: entry.id, revision: entry.revision },
    );
    res.status(202).json({ kind: draft.target, status });
  });

  app.post('/api/guided-workflows/:id/record/:command', async (req, res) => {
    const cmd = z.enum(['pause', 'resume', 'stop', 'cancel']).parse(req.params.command);
    const entry = library.get(req.params.id);
    const target = (entry.draft ?? entry.published)?.target;
    if (target === 'byoa') {
      const result = await byoaRecorder.command(cmd);
      if (result.entry) {
        const reviewed = await guidedWorkflows.reviewRecordedBindings({
          workflowId: result.entry.id,
          revision: result.entry.revision,
        });
        res.json({ kind: 'byoa', status: result.status, bundle: reviewed });
        return;
      }
      res.json({ kind: 'byoa', status: result.status });
      return;
    }
    const result = await recorder.command(cmd);
    if (result.entry) {
      const reviewed = await guidedWorkflows.reviewRecordedBindings({
        workflowId: result.entry.id,
        revision: result.entry.revision,
      });
      res.json({ kind: target, status: result.status, bundle: reviewed });
      return;
    }
    res.json({ kind: target, status: result.status });
  });

  app.post('/api/guided-workflows/:id/review-bindings', async (req, res) => {
    const body = z.strictObject({
      revision,
      useAdviser: z.boolean().optional(),
    }).parse(req.body);
    const result = await guidedWorkflows.reviewRecordedBindings({
      workflowId: req.params.id,
      revision: body.revision,
      useAdviser: body.useAdviser,
    });
    res.json({
      ...result,
      applications: guidedWorkflows.listApplications(),
      activationOptions: guidedWorkflows.activationOptions(result.entry.id, activationContext()),
    });
  });

  app.get('/api/guided-workflows/:id/test-report/:runId', (req, res) => {
    const entry = library.get(req.params.id);
    const run = store.get(z.uuid().parse(req.params.runId));
    const events = store.events(run.id);
    res.json({
      report: guidedWorkflows.buildTestReport(entry, run, events),
      detail: detail(run.id),
    });
  });

  app.use('/api', (_req, res) => { res.status(404).json({ error: 'Unknown workflow action.' }); });
  app.use(express.static(DIST));
  const apiError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error?.status === 413 ? 413 : error instanceof z.ZodError ? 400 : 409)
      .json({ error: error?.status === 413 ? 'Upload a PDF of at most 5 MB.' : safeMessage(error) });
  };
  app.use(apiError);
  let server: Server;
  try { server = await listen(app, options.port ?? 0); }
  catch (error) { scheduler.stop(); emailTriggers.stop(); await queue.stop(); if (visualServer) await stop(visualServer); visualTarget?.close(); visualMeter?.db.close(); await stop(erpServer); erp.close(); store.db.close(); meter.db.close(); throw error; }
  return { origin: address(server), erpOrigin, automation, store, semanticStore, byoaRegistry, byoaSessions, byoaAutomation, byoaRecorder, meter, erpRecordCount: erp.count, visual, visualOrigin, visualTarget, visualMeter,
    queue, emailTriggers, scheduler, notifications, library, investigations, guidedInvestigations, guidedRecovery, guidedWorkflows,
    close: async () => {
      scheduler.stop(); emailTriggers.stop();
      await stop(server); await queue.stop(); await recorder.close(); await byoaSessions.closeAll(); await investigations.close();
      await job; await automation.close(); await visual?.close(); await snipe?.close();
      if (visualServer) await stop(visualServer);
      visualTarget?.close(); visualMeter?.db.close();
      await stop(erpServer); erp.close(); store.db.close(); meter.db.close();
    } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const offline = process.env.FORMPILOT_ENABLE_LIVE_GEMINI !== '1';
    const auditFile = process.env.FORMPILOT_BYOA_OFFLINE_AUTHORITY;
    const readPostFile = process.env.FORMPILOT_BYOA_OFFLINE_READ_POSTS;
    if ((auditFile || readPostFile) && !offline) throw new Error('Local BYOA authority requires Gemini to remain paused.');
    const exactLocalEndpoint = z.string().regex(/^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_.\/-]+$/);
    const auditedReadPost = z.strictObject({url:exactLocalEndpoint, formField:z.string().min(1).max(60), equals:z.string().min(1).max(120)});
    const browserPostPolicy = readPostFile ? z.strictObject({read:z.array(auditedReadPost).max(24), suppress:z.array(exactLocalEndpoint).max(24)})
      .parse(JSON.parse(await readFile(resolve(readPostFile), 'utf8'))) : undefined;
    const byoaOfflineAuthority = auditFile ? z.array(z.strictObject({
      origin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),
      tenant: z.string().min(1).max(120), operatorRole: z.string().min(1).max(80), readerRole: z.string().min(1).max(80),
      operatorAccount: z.string().min(1).max(120), readerAccount: z.string().min(1).max(120), recordType: z.string().min(1).max(80),
      createPath: z.string().min(1).max(200), createMethod: z.enum(['POST', 'PUT']),
      createFields: z.record(z.string().min(1).max(80), z.string().max(200)),
      uniqueCreateKey: z.string().min(1).max(80), auditSha256: z.string().regex(/^[a-f0-9]{64}$/i),
      normalAcknowledgement: normalAcknowledgementSchema.optional(),
      uniquenessEvidence: uniquenessEvidenceSchema.optional(),
    })).max(8).parse(JSON.parse(await readFile(resolve(auditFile), 'utf8'))) : undefined;
    const app = await startApplication({ port: Number(process.env.FORMPILOT_PORT ?? 4174), erpPort: Number(process.env.FORMPILOT_ERP_PORT ?? 4175),
      dataDir: process.env.FORMPILOT_DATA_DIR, visual: process.env.FORMPILOT_VISUAL === '1',
      offline, byoaOfflineAuthority, byoaAuditedReadPosts: browserPostPolicy?.read,
      byoaSuppressedBackgroundPosts: browserPostPolicy?.suppress, snipeDirectory: process.env.FORMPILOT_SNIPEIT_CONFIG,
      espoDirectory: join(ROOT, 'var', 'stage5j-espocrm') });
    console.log(`FormPilot: ${app.origin}\nMock ERP records: ${app.erpOrigin}/records`);
    const shutdown = () => { void app.close().then(() => { if (process.connected) process.disconnect?.(); }).catch(error => { console.error(safeMessage(error)); process.exitCode = 1; }); };
    process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
    if (process.connected) process.on('message', message => { if (message === 'stop-formpilot') shutdown(); });
  } catch (error) { console.error(safeMessage(error)); process.exitCode = 1; }
}
