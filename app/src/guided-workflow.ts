import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  allowedNormalizationsFor,
  authoringTargets,
  defaultExtractionField,
} from './authoring-model.ts';
import type {
  AuthoredTarget,
  LibraryEntry,
  RecordingEvent,
  WorkflowDraft,
} from './authoring-model.ts';
import { validateDraft } from './authoring-validation.ts';
import { executionEnvironment } from './byoa-assurance.ts';
import type { ByoaRegistry, ByoaSessionManager } from './byoa-registry.ts';
import type { ApplicationProfileContract } from './contracts.ts';
import {
  inspectPdfDocument,
  normalizeAndValidateField,
  normalizeDateValue,
  normalizeDecimalValue,
  verifyEvidenceAgainstPdf,
} from './extraction.ts';
import type { PdfInspection } from './extraction.ts';
import {
  containsUntrustedInstruction,
  MAX_GUIDED_TEXT_EXCERPT_CHARS,
  pausedGuidedAdviser,
  sanitizeUntrustedText,
  validateBindingAdviceResponse,
  validateSampleConfigAdviceResponse,
  validateTaskAdviceResponse,
  type GuidedAuthoringAdviser,
} from './guided-adviser.ts';
import {
  applyGuidedPatch,
  buildClarificationsForDraft,
  buildInitialDraftFromProposal,
  buildUnsupportedActionSummaries,
  computeActivationOptions,
  detectAdvancedOverrides,
  proposeTaskDeterministically,
  type AdvancedOverrideSummary,
  type GuidedActivationOption,
  type GuidedApplicationStatus,
  type GuidedDraftPatch,
  type GuidedOrderPreference,
  type GuidedSampleAnalysis,
  type GuidedSampleFieldProposal,
  type GuidedSessionState,
  type GuidedStep,
  type GuidedTaskProposal,
  type GuidedTestReport,
  type GuidedTriggerMode,
} from './guided-workflow-model.ts';
import { now, type Event, type Run } from './store.ts';
import type { WorkflowLibrary } from './workflow-library.ts';
import type { InputField } from './workflows.ts';

const decode = <T>(raw: unknown): T => JSON.parse(String(raw)) as T;

export type GuidedWorkflowBundle = {
  entry: LibraryEntry;
  session: GuidedSessionState;
  advancedOverrides: AdvancedOverrideSummary;
  issues: string[];
};

export class GuidedWorkflowService {
  private readonly db: DatabaseSync;
  private readonly library: WorkflowLibrary;
  private readonly byoaRegistry: ByoaRegistry;
  private readonly byoaSessions: ByoaSessionManager;
  private readonly isSnipeConfigured: () => boolean;
  private readonly isEspoConfigured: () => boolean;
  private readonly adviser: GuidedAuthoringAdviser;

  constructor(deps: {
    db: DatabaseSync;
    library: WorkflowLibrary;
    byoaRegistry: ByoaRegistry;
    byoaSessions: ByoaSessionManager;
    isSnipeConfigured: () => boolean;
    isEspoConfigured: () => boolean;
    adviser?: GuidedAuthoringAdviser;
  }) {
    this.db = deps.db;
    this.library = deps.library;
    this.byoaRegistry = deps.byoaRegistry;
    this.byoaSessions = deps.byoaSessions;
    this.isSnipeConfigured = deps.isSnipeConfigured;
    this.isEspoConfigured = deps.isEspoConfigured;
    this.adviser = deps.adviser ?? pausedGuidedAdviser;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS guided_workflow_sessions (
        workflow_id TEXT PRIMARY KEY REFERENCES workflow_library(id),
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  get adviserSource(): GuidedAuthoringAdviser['source'] {
    return this.adviser.source;
  }

  // -------------------------------------------------------------------------
  // A2 — Application Connection & Qualification Status
  // -------------------------------------------------------------------------

  listApplications(): GuidedApplicationStatus[] {
    const snipeOk = this.isSnipeConfigured();
    const espoOk = this.isEspoConfigured();

    const builtIns: GuidedApplicationStatus[] = [
      {
        id: 'simulated-erp',
        target: 'simulated-erp',
        displayName: 'Local Accounting ERP (Simulated ERP)',
        category: 'connected',
        statusLabel: 'Connected and ready',
        plainExplanation: 'Built-in local invoice accounting app is ready for immediate workflow setup, testing, and individually approved posting.',
        prerequisites: [],
        supportTier: 'verified-submission-eligible',
        executionEnvironment: 'trusted-local-attended',
        canRecord: false,
        canTest: true,
        canSubmitAfterApproval: true,
        backgroundEligible: true,
        adminQualificationRequired: false,
        supportedTriggers: ['manual', 'batch', 'schedule', 'email'],
      },
      {
        id: 'snipe-it',
        target: 'snipe-it',
        displayName: 'Snipe-IT (IT Asset Inventory)',
        category: snipeOk ? 'connected' : 'needs-configuration',
        statusLabel: snipeOk ? 'Connected and ready' : 'Needs local setup',
        plainExplanation: snipeOk
          ? 'Local Snipe-IT asset lab is configured with operator and read-only credentials for single unassigned asset registration.'
          : 'Snipe-IT is a supported asset app, but the local Docker lab and credentials have not been configured yet by an administrator.',
        prerequisites: snipeOk
          ? []
          : ['Start the local Snipe-IT Docker lab on 127.0.0.1:8187.', 'Configure local operator and read-only API credentials.'],
        supportTier: 'verified-submission-eligible',
        executionEnvironment: 'trusted-local-attended',
        canRecord: snipeOk,
        canTest: snipeOk,
        canSubmitAfterApproval: snipeOk,
        backgroundEligible: snipeOk,
        adminQualificationRequired: !snipeOk,
        supportedTriggers: snipeOk ? ['manual', 'batch', 'schedule', 'email'] : [],
        startPageId: 'asset-create',
      },
      {
        id: 'espocrm',
        target: 'espocrm',
        displayName: 'EspoCRM (Customer Leads)',
        category: espoOk ? 'connected' : 'needs-configuration',
        statusLabel: espoOk ? 'Connected and ready' : 'Needs local setup',
        plainExplanation: espoOk
          ? 'Local EspoCRM sales lab is configured for new synthetic customer lead capture with independent readback verification.'
          : 'EspoCRM is a supported CRM app, but the local lead lab credentials have not been configured yet by an administrator.',
        prerequisites: espoOk
          ? []
          : ['Start the local EspoCRM lab on 127.0.0.1:8188.', 'Configure local operator and read-only credentials.'],
        supportTier: 'verified-submission-eligible',
        executionEnvironment: 'trusted-local-attended',
        canRecord: espoOk,
        canTest: espoOk,
        canSubmitAfterApproval: espoOk,
        backgroundEligible: espoOk,
        adminQualificationRequired: !espoOk,
        supportedTriggers: espoOk ? ['manual', 'batch', 'schedule', 'email'] : [],
        startPageId: 'lead-create',
      },
    ];

    const byoaApps: GuidedApplicationStatus[] = this.byoaRegistry.list().map(profile => {
      const env = executionEnvironment(profile);
      const sessions = this.byoaSessions.statusFor(profile.id);
      const attendedOk = profile.deploymentMode === 'attended-https' ? this.byoaSessions.attendedAvailable(profile) : false;
      const firstLandmark = profile.pageLandmarks[0];
      const opAuth = sessions.operator.status === 'authenticated';
      const readerRequired = Boolean(profile.readerRole);
      const readerAuth = !readerRequired || sessions.reader?.status === 'authenticated';
      const backgroundEligible = !profile.revokedAt && env === 'trusted-local-attended';

      let category: GuidedApplicationStatus['category'];
      let statusLabel: string;
      let plainExplanation: string;
      const prerequisites: string[] = [];

      if (profile.revokedAt) {
        category = 'unqualified';
        statusLabel = 'Revoked (blocked)';
        plainExplanation = 'This application profile was revoked and cannot be used for recording, preparation, or submission.';
        prerequisites.push('An administrator must register a new authorized application profile.');
      } else if (env === 'hosted-unavailable') {
        category = 'unqualified';
        statusLabel = 'Not qualified (hosted HTTPS disabled)';
        plainExplanation = 'Hosted external HTTPS execution is not yet qualified and remains disabled for safety.';
        prerequisites.push('External HTTPS apps require separate administrative qualification and authorization.');
      } else if (env === 'trusted-attended-https' && !attendedOk) {
        category = 'unqualified';
        statusLabel = 'Not qualified (external HTTPS pending)';
        plainExplanation = 'Attended HTTPS execution is restricted to reviewed fixtures until an administrator authorizes this specific external target.';
        prerequisites.push('Requires explicit owner authorization for this exact HTTPS target before sign-in or preparation.');
      } else if (opAuth && readerAuth) {
        category = 'connected';
        statusLabel = env === 'trusted-attended-https'
          ? 'Connected (attended preparation only)'
          : profile.supportTier === 'verified-submission-eligible'
            ? 'Connected (verified submission eligible)'
            : 'Connected (preparation only)';
        plainExplanation = env === 'trusted-attended-https'
          ? 'Both browser sessions are verified. FormPilot can prepare forms while you watch; consequential submission and background runs stay disabled.'
          : profile.supportTier === 'verified-submission-eligible'
            ? 'Both operator and independent reader sessions are connected. Submission still requires workflow qualification and individual approval.'
            : 'Connected for verified form preparation. FormPilot holds the final request without submitting because independent write verification is not enabled.';
      } else {
        category = 'needs-sign-in';
        statusLabel = 'Sign-in needed';
        plainExplanation = 'This registered app is ready once you sign in manually in the isolated browser window(s). FormPilot never stores your password.';
        if (!opAuth) prerequisites.push(`Sign in manually as operator (${profile.operatorRole.roleName}) and confirm.`);
        if (readerRequired && !readerAuth) prerequisites.push(`Sign in manually as independent reader (${profile.readerRole!.roleName}) and confirm.`);
      }

      const canOperate = category === 'connected';
      const supportedTriggers: GuidedTriggerMode[] = !canOperate
        ? []
        : backgroundEligible
          ? ['manual', 'batch', 'schedule', 'email']
          : ['manual'];

      return {
        id: profile.id,
        target: 'byoa',
        applicationProfileId: profile.id,
        displayName: profile.displayName,
        category,
        statusLabel,
        plainExplanation,
        prerequisites,
        supportTier: profile.supportTier,
        executionEnvironment: env,
        canRecord: canOperate,
        canTest: canOperate,
        canSubmitAfterApproval: canOperate && profile.supportTier === 'verified-submission-eligible' && env === 'trusted-local-attended',
        backgroundEligible,
        adminQualificationRequired: category === 'unqualified',
        supportedTriggers,
        startPageId: firstLandmark?.pageId,
        startPath: firstLandmark?.pathPattern,
        operatorSessionStatus: sessions.operator.status,
        readerSessionStatus: sessions.reader?.status,
        origin: profile.origins[0],
        tenant: profile.tenantMarker.expectedTenant,
      };
    });

    return [...builtIns, ...byoaApps];
  }

  // -------------------------------------------------------------------------
  // A1 — Describe the Business Task
  // -------------------------------------------------------------------------

  async proposeTask(params: {
    description: string;
    templateId?: string;
    allowAdviser?: boolean;
  }): Promise<{ proposal: GuidedTaskProposal; warning?: string }> {
    const cleanDescription = sanitizeUntrustedText(params.description, 500);
    const profiles = this.byoaRegistry.list();

    // Prompt injection check on user description before any model dispatch
    if (containsUntrustedInstruction(cleanDescription)) {
      return {
        proposal: {
          source: 'deterministic-template',
          supported: false,
          unsupportedReason: 'This description includes unsafe commands, scripts, URLs, or instructions to bypass FormPilot safeguards. Describe only the business document and form task.',
          suggestedName: 'Unsupported task request',
          businessObjective: 'Request blocked by safety checks.',
          target: 'simulated-erp',
          operationLabel: 'Blocked request',
          expectedInputSource: 'pdf-document',
          documentType: 'Business document',
          proposedFields: [],
          proposedTrigger: 'manual',
          approvalSummary: 'No workflow draft was created.',
          limitations: ['FormPilot only accepts plain business descriptions of supported document-to-form tasks.'],
        },
        warning: 'Potential prompt injection or unsafe command detected and blocked.',
      };
    }

    // 1. Deterministic templates and keyword rules first (0 AI calls)
    const deterministic = proposeTaskDeterministically({
      description: cleanDescription,
      templateId: params.templateId,
      applications: profiles,
    });
    if (deterministic.matched) {
      return { proposal: deterministic.proposal };
    }

    // 2. Bounded AI adviser ONLY for unfamiliar phrasing when explicitly configured/authorized
    if (params.allowAdviser !== false && this.adviser.source !== 'paused' && this.adviser.proposeTask) {
      try {
        const apps = this.listApplications();
        const raw = await this.adviser.proposeTask(`guided-task-${randomUUID()}`, {
          description: cleanDescription,
          availableTargets: apps
            .filter(a => a.target !== 'byoa')
            .map(a => ({ target: a.target, label: a.displayName, configured: a.category === 'connected' })),
          registeredProfiles: profiles
            .filter(p => !p.revokedAt)
            .map(p => ({ id: p.id, displayName: p.displayName, supportTier: p.supportTier, deploymentMode: p.deploymentMode })),
        });
        const validated = validateTaskAdviceResponse(
          raw,
          profiles,
          this.adviser.source === 'gemini' ? 'live-adviser' : 'injected-adviser',
        );
        if (validated.ok) {
          return { proposal: validated.proposal };
        }
        return {
          proposal: deterministic.proposal,
          warning: validated.error,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 220) : 'Guided AI adviser could not process this description.';
        return {
          proposal: deterministic.proposal,
          warning: msg,
        };
      }
    }

    return { proposal: deterministic.proposal };
  }

  // -------------------------------------------------------------------------
  // Draft Creation, Persistence, Resume & Patch-Safe Interop (Workstream D)
  // -------------------------------------------------------------------------

  createGuidedWorkflow(params: {
    proposal: GuidedTaskProposal;
    taskDescription?: string;
    orderPreference?: GuidedOrderPreference;
    initialStep?: GuidedStep;
  }): GuidedWorkflowBundle {
    if (!params.proposal.supported) {
      throw new Error(params.proposal.unsupportedReason ?? 'This task is not supported for guided workflow creation.');
    }
    if (params.proposal.target === 'byoa' && params.proposal.applicationProfileId) {
      const profile = this.byoaRegistry.get(params.proposal.applicationProfileId);
      if (profile.revokedAt) throw new Error('Cannot create a workflow for a revoked application profile.');
    }
    const draft = buildInitialDraftFromProposal(params.proposal);
    if (draft.target === 'byoa' && draft.applicationProfileId) {
      const profile = this.byoaRegistry.get(draft.applicationProfileId);
      draft.applicationProfileRevision = profile.revision;
    }

    const entry = this.library.create(draft);
    const session: GuidedSessionState = {
      workflowId: entry.id,
      currentStep: params.initialStep ?? 'connect',
      orderPreference: params.orderPreference ?? 'sample-first',
      taskDescription: sanitizeUntrustedText(params.taskDescription ?? params.proposal.businessObjective, 500),
      ...(params.proposal.templateId ? { templateId: params.proposal.templateId } : {}),
      businessObjective: params.proposal.businessObjective,
      operationLabel: params.proposal.operationLabel,
      expectedInputSource: params.proposal.expectedInputSource,
      proposedTrigger: params.proposal.proposedTrigger,
      limitations: params.proposal.limitations,
      sampleValues: {},
      clarifications: buildClarificationsForDraft(draft),
      unsupportedActions: [],
      lastAdviserSource: params.proposal.source,
      updatedAt: now(),
    };
    this.saveSessionRow(session);
    return this.bundleFor(entry, session);
  }

  getGuidedWorkflow(workflowId: string): GuidedWorkflowBundle {
    const entry = this.library.get(workflowId);
    const session = this.loadOrSynthesizeSession(entry);
    return this.bundleFor(entry, session);
  }

  patchGuidedWorkflow(
    workflowId: string,
    revision: number,
    update: {
      currentStep?: GuidedStep;
      orderPreference?: GuidedOrderPreference;
      taskDescription?: string;
      businessObjective?: string;
      operationLabel?: string;
      proposedTrigger?: GuidedTriggerMode;
      sampleValues?: Record<string, string>;
      applicationProfileId?: string;
      draftPatch?: GuidedDraftPatch;
    },
  ): GuidedWorkflowBundle {
    let entry = this.library.editable(workflowId, revision);
    const currentDraft = entry.draft ?? entry.published;
    if (!currentDraft) throw new Error('Workflow draft is unavailable.');

    let nextDraft = currentDraft;
    let draftChanged = false;

    if (update.applicationProfileId && currentDraft.target === 'byoa' && currentDraft.applicationProfileId !== update.applicationProfileId) {
      const profile = this.byoaRegistry.get(update.applicationProfileId);
      if (profile.revokedAt) throw new Error('Cannot attach a revoked application profile.');
      nextDraft = { ...nextDraft, applicationProfileId: profile.id, applicationProfileRevision: profile.revision };
      draftChanged = true;
    }

    if (update.draftPatch) {
      nextDraft = applyGuidedPatch(nextDraft, update.draftPatch);
      draftChanged = true;
    }

    if (draftChanged) {
      entry = this.library.save(workflowId, revision, nextDraft);
    }

    const existingSession = this.loadOrSynthesizeSession(entry);
    const nextSampleValues = update.sampleValues
      ? { ...existingSession.sampleValues, ...update.sampleValues }
      : existingSession.sampleValues;

    const updatedDraft = entry.draft ?? entry.published ?? nextDraft;
    const nextSession: GuidedSessionState = {
      ...existingSession,
      ...(update.currentStep ? { currentStep: update.currentStep } : {}),
      ...(update.orderPreference ? { orderPreference: update.orderPreference } : {}),
      ...(update.taskDescription !== undefined ? { taskDescription: sanitizeUntrustedText(update.taskDescription, 500) } : {}),
      ...(update.businessObjective !== undefined ? { businessObjective: sanitizeUntrustedText(update.businessObjective, 280) } : {}),
      ...(update.operationLabel !== undefined ? { operationLabel: sanitizeUntrustedText(update.operationLabel, 120) } : {}),
      ...(update.proposedTrigger ? { proposedTrigger: update.proposedTrigger } : {}),
      sampleValues: nextSampleValues,
      clarifications: buildClarificationsForDraft(updatedDraft, nextSampleValues),
      unsupportedActions: buildUnsupportedActionSummaries(entry.evidence?.events),
      updatedAt: now(),
    };

    this.saveSessionRow(nextSession);
    return this.bundleFor(entry, nextSession);
  }

  // -------------------------------------------------------------------------
  // A3 — Example Document Analysis (Default Step Before Recording)
  // -------------------------------------------------------------------------

  async analyzeSampleDocument(params: {
    workflowId: string;
    revision: number;
    pdfBytes: Buffer;
    filename: string;
    useAdviser?: boolean;
  }): Promise<GuidedWorkflowBundle & { analysis: GuidedSampleAnalysis }> {
    const entry = this.library.editable(params.workflowId, params.revision);
    const currentDraft = entry.draft ?? entry.published;
    if (!currentDraft) throw new Error('Workflow draft is unavailable.');

    const inspection = await inspectPdfDocument(params.pdfBytes, currentDraft.extraction?.maxPages ?? 5);
    const combinedText = inspection.pageTexts.join('\n');
    const injectionDetected = containsUntrustedInstruction(combinedText);
    const warnings: string[] = [];
    if (injectionDetected) {
      warnings.push('Untrusted instructions or override text were detected inside the sample PDF and ignored. Verify extracted values carefully.');
    }
    if (!inspection.hasSelectableText) {
      warnings.push('This PDF appears to be scanned (no selectable text). Enter or confirm the sample values below before demonstrating.');
    }

    let analysis: GuidedSampleAnalysis | undefined;

    // Try bounded AI configuration adviser ONLY when active (injected or authorized live)
    if (params.useAdviser !== false && this.adviser.source !== 'paused' && this.adviser.suggestSampleConfig) {
      try {
        const excerpt = sanitizeUntrustedText(combinedText, MAX_GUIDED_TEXT_EXCERPT_CHARS);
        const raw = await this.adviser.suggestSampleConfig(`guided-sample-${params.workflowId}`, {
          workflowName: currentDraft.name,
          target: currentDraft.target,
          documentTypeHint: currentDraft.extraction?.documentType ?? 'Business PDF document',
          filename: params.filename,
          pages: inspection.pages,
          hasSelectableText: inspection.hasSelectableText,
          sanitizedTextExcerpt: excerpt,
          existingFields: currentDraft.fields.map(f => ({
            key: f.key,
            label: f.label,
            type: f.type,
            required: f.required,
            ...(f.options ? { options: f.options } : {}),
          })),
        });
        const validated = validateSampleConfigAdviceResponse(raw, currentDraft, inspection);
        if (validated.ok) {
          analysis = {
            source: this.adviser.source === 'gemini' ? 'live-adviser' : 'injected-adviser',
            filename: params.filename,
            documentHash: inspection.documentHash,
            pages: inspection.pages,
            hasSelectableText: inspection.hasSelectableText,
            documentType: validated.documentType,
            documentSummary: validated.documentSummary,
            fields: validated.fields,
            warnings: [...warnings, ...validated.warnings],
            ...(injectionDetected ? { injectionBlocked: true } : {}),
          };
        } else {
          warnings.push(`AI sample suggestion was rejected by safety validation: ${validated.error}`);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 220) : 'Sample AI adviser failed.';
        warnings.push(`AI sample suggestion unavailable (${msg}). Using deterministic document inspection.`);
      }
    }

    // Deterministic PDF inspection & field proposal (always available offline!)
    if (!analysis) {
      analysis = deterministicAnalyzeSamplePdf(currentDraft, inspection, params.filename, warnings, injectionDetected);
    }

    // Build patch-safe field & extraction updates (never overwrites Advanced semantic/BYOA contracts)
    const sampleValues: Record<string, string> = {};
    for (const field of analysis.fields) {
      if (field.sampleValue && !field.validationError) {
        sampleValues[field.key] = field.sampleValue;
      }
    }

    const builtInRequiredKeys = currentDraft.target === 'byoa'
      ? new Set<string>()
      : new Set(authoringTargets[currentDraft.target].controls.filter(c => c.required).map(c => c.key));

    // For built-in targets keep their qualified field keys; for BYOA merge proposed fields cleanly
    const nextFields = currentDraft.target === 'byoa' && currentDraft.fields.length === 0
      ? analysis.fields.map(f => ({
          key: f.key,
          label: f.label,
          type: f.type,
          required: f.required,
        }))
      : currentDraft.fields.map(existing => {
          const matched = analysis!.fields.find(f => f.key === existing.key);
          return {
            key: existing.key,
            label: matched?.label || existing.label,
            type: existing.type,
            required: Boolean(builtInRequiredKeys.has(existing.key) || existing.required || matched?.required),
            ...(existing.options ? { options: [...existing.options] } : {}),
            ...(existing.defaultValue ? { defaultValue: existing.defaultValue } : {}),
          };
        });

    const nextExtractionFields = nextFields.map(field => {
      const proposed = analysis!.fields.find(f => f.key === field.key);
      const allowedNorms = new Set(allowedNormalizationsFor(field.type));
      const norms = proposed?.normalization
        ? [...new Set(proposed.normalization.filter(n => allowedNorms.has(n)))]
        : undefined;
      return {
        fieldKey: field.key,
        source: proposed?.source ?? 'document',
        ...(proposed?.meaning ? { meaning: proposed.meaning } : {}),
        ...(proposed?.aliases?.length ? { aliases: proposed.aliases } : {}),
        ...(proposed?.expectedFormat ? { expectedFormat: proposed.expectedFormat } : {}),
        ...(norms?.length ? { normalization: norms } : {}),
      };
    });

    const bundled = this.patchGuidedWorkflow(params.workflowId, params.revision, {
      sampleValues,
      draftPatch: {
        fields: nextFields,
        extraction: {
          enabled: nextExtractionFields.some(f => f.source === 'document'),
          documentType: analysis.documentType,
          fields: nextExtractionFields,
        },
        enableSemanticProtection: true,
      },
    });

    const updatedSession: GuidedSessionState = {
      ...bundled.session,
      sampleDocument: analysis,
      lastAdviserSource: analysis.source,
      updatedAt: now(),
    };
    this.saveSessionRow(updatedSession);

    return {
      ...this.bundleFor(bundled.entry, updatedSession),
      analysis,
    };
  }

  // -------------------------------------------------------------------------
  // A4 — Guided Recording Review & Binding Suggestion (No Silent Guesses)
  // -------------------------------------------------------------------------

  async reviewRecordedBindings(params: {
    workflowId: string;
    revision: number;
    useAdviser?: boolean;
  }): Promise<GuidedWorkflowBundle & { warning?: string }> {
    let entry = this.library.editable(params.workflowId, params.revision);
    const currentDraft = entry.draft ?? entry.published;
    if (!currentDraft) throw new Error('Workflow draft is unavailable.');

    const existingSession = this.loadOrSynthesizeSession(entry);
    let clarifications = buildClarificationsForDraft(currentDraft, existingSession.sampleValues);
    const unsupportedActions = buildUnsupportedActionSummaries(entry.evidence?.events);
    let warning: string | undefined;

    // Only consult bounded binding adviser if there are unresolved controls AND adviser is active
    if (
      params.useAdviser !== false &&
      clarifications.length > 0 &&
      this.adviser.source !== 'paused' &&
      this.adviser.suggestBindings
    ) {
      const controls = currentDraft.target === 'byoa'
        ? (currentDraft.byoaConfig?.controls ?? []).map(c => ({
            controlKey: c.key,
            label: sanitizeUntrustedText(c.label, 100),
            controlType: c.controlType,
            type: (c.controlType === 'select' ? 'choice' : c.controlType === 'checkbox' ? 'boolean' : c.controlType === 'date' ? 'date' : c.controlType === 'number' ? 'decimal' : 'text') as InputField['type'],
          }))
        : authoringTargets[currentDraft.target].controls.map(c => ({
            controlKey: c.key,
            label: c.label,
            controlType: c.type,
            type: c.type,
          }));

      const recordedControlKeys = new Set(
        currentDraft.actions.flatMap(a => ('control' in a ? [a.control] : [])),
      );
      const recordedControls = controls.filter(c => recordedControlKeys.has(c.controlKey));

      // Check target page labels for prompt injection before dispatching to adviser!
      const injectedLabel = recordedControls.find(c => containsUntrustedInstruction(c.label));
      if (injectedLabel) {
        warning = `Control label "${injectedLabel.label}" contained untrusted instruction text; AI binding advice was skipped. Resolve bindings manually below.`;
      } else {
        try {
          const raw = await this.adviser.suggestBindings(`guided-bind-${params.workflowId}`, {
            workflowName: currentDraft.name,
            target: currentDraft.target,
            fields: currentDraft.fields.map(f => ({
              key: f.key,
              label: f.label,
              type: f.type,
              ...(existingSession.sampleValues[f.key] ? { sampleValue: existingSession.sampleValues[f.key] } : {}),
            })),
            recordedControls: recordedControls.map(c => {
              const action = currentDraft.actions.find(a => 'control' in a && a.control === c.controlKey);
              const matchedCandidates = action && 'control' in action && action.review ? action.review.candidates : [];
              return {
                controlKey: c.controlKey,
                label: c.label,
                controlType: c.controlType,
                matchedCandidates,
                hasObservedValue: Boolean(action),
              };
            }),
          });
          const validated = validateBindingAdviceResponse(raw, currentDraft, recordedControls, existingSession.sampleValues);
          if (!validated.ok) {
            warning = validated.error;
          } else {
            // Never auto-bind any control that already had multiple deterministic sample candidates!
            const ambiguousSet = new Set(
              clarifications.filter(c => c.kind === 'ambiguous-candidates').map(c => c.controlKey),
            );
            const safeBindings = validated.resolvedBindings.filter(b => !ambiguousSet.has(b.control));
            if (safeBindings.length > 0) {
              const patched = applyGuidedPatch(currentDraft, { actionBindings: safeBindings });
              entry = this.library.save(params.workflowId, params.revision, patched);
            }
            const refreshedDraft = entry.draft ?? entry.published ?? currentDraft;
            const remaining = buildClarificationsForDraft(refreshedDraft, existingSession.sampleValues);
            // Merge any richer business questions from the validated adviser
            clarifications = remaining.map(item => {
              const advised = validated.clarifications.find(c => c.controlKey === item.controlKey);
              return advised ? { ...item, question: advised.question } : item;
            });
          }
        } catch (error) {
          warning = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 220) : 'Binding adviser failed.';
        }
      }
    }

    const updatedSession: GuidedSessionState = {
      ...existingSession,
      clarifications,
      unsupportedActions,
      updatedAt: now(),
    };
    this.saveSessionRow(updatedSession);
    return { ...this.bundleFor(entry, updatedSession), ...(warning ? { warning } : {}) };
  }

  // -------------------------------------------------------------------------
  // A6 — Plain-Language Test Summary
  // -------------------------------------------------------------------------

  buildTestReport(entry: LibraryEntry, run: Run, events: readonly Event[]): GuidedTestReport {
    const draft = entry.draft ?? entry.published;
    const isByoa = draft?.target === 'byoa';
    const requiresByoaSeedCheck = Boolean(
      isByoa &&
      draft?.verificationContract?.duplicateLookup &&
      draft?.verificationContract?.detailVerification &&
      (draft.verificationContract.mode === 'verified-submission' || draft.verificationContract.assurance),
    );
    const passed = run.status === 'prepared';
    const running = ['extracting', 'automating', 'recovering'].includes(run.status);
    const semanticStopped = events.some(e => e.kind === 'semantic-drift-blocked' || e.kind === 'semantic-review-required');

    const payload = run.leadDraft?.payload ?? run.assetDraft?.payload ?? run.preparedEnvelope?.canonicalPayload ?? run.fields ?? {};
    const controls = draft && draft.target !== 'byoa'
      ? authoringTargets[draft.target].controls
      : (draft?.byoaConfig?.controls ?? []).map(c => ({ key: c.key, label: c.label }));
    const preparedValues = Object.entries(payload).map(([key, value]) => ({
      key,
      label: controls.find(c => c.key === key)?.label ?? draft?.fields.find(f => f.key === key)?.label ?? key,
      value: String(value),
    }));

    const session = this.loadOrSynthesizeSession(entry);
    const clarificationsNeeded = [
      ...session.clarifications.filter(c => !c.resolved).map(c => c.question),
      ...(run.failure ? [run.failure] : []),
    ];

    const documentInterpretation = session.sampleDocument
      ? `Sample document "${session.sampleDocument.filename}" (${session.sampleDocument.pages}p) inspected — ${session.sampleDocument.fields.filter(f => f.sampleValue).length}/${session.sampleDocument.fields.length} fields populated.`
      : 'Tested using the workflow’s structured sample inputs.';

    const fieldPreparation = passed
      ? `All ${preparedValues.length} destination form fields were filled and verified by readback.`
      : running
        ? 'Preparing and checking the destination form…'
        : 'Form preparation stopped before all fields could be verified.';

    const independentVerification = passed
      ? requiresByoaSeedCheck
        ? 'Form dry run passed. Complete the independent seed check below before publishing this BYOA workflow.'
        : isByoa
          ? 'Held write request and duplicate checks verified in dry-run mode (preparation-only).'
          : 'Independent duplicate check and canonical readback verification passed.'
      : running
        ? 'Waiting for dry-run verification to complete.'
        : 'Independent verification did not complete because the dry run stopped.';

    return {
      runId: run.id,
      status: running ? 'running' : passed ? 'passed' : semanticStopped || run.status === 'needs-review' ? 'stopped' : 'failed',
      headline: running
        ? 'Testing automation in dry-run mode…'
        : passed
          ? 'Test passed — draft preparation verified'
          : semanticStopped
            ? 'Stopped safely by Semantic Drift Protection'
            : 'Test stopped for your review',
      documentInterpretation,
      fieldPreparation,
      independentVerification,
      clarificationsNeeded,
      ...(semanticStopped
        ? { safeStopSummary: 'A field meaning or constraint in the destination app did not match the workflow contract, so FormPilot stopped safely without writing.' }
        : run.status === 'needs-review' && run.failure
          ? { safeStopSummary: `Safe stop: ${run.failure}` }
          : {}),
      submissionBoundaryNotice:
        'Dry-run test verifies preparation only — nothing was submitted or saved to the destination application.',
      preparedValues,
      canPublish: passed && clarificationsNeeded.length === 0,
      requiresByoaSeedCheck,
    };
  }

  // -------------------------------------------------------------------------
  // A7 — Activation Options
  // -------------------------------------------------------------------------

  activationOptions(
    workflowId: string,
    context: { hasMailConnections: boolean; hasAuthorizedFolders: boolean },
  ): GuidedActivationOption[] {
    const entry = this.library.get(workflowId);
    const active = entry.published ?? entry.draft;
    const profile = active?.target === 'byoa' && active.applicationProfileId
      ? this.byoaRegistry.list().find(p => p.id === active.applicationProfileId)
      : undefined;
    return computeActivationOptions({
      entry,
      profile,
      hasMailConnections: context.hasMailConnections,
      hasAuthorizedFolders: context.hasAuthorizedFolders,
    });
  }

  // -------------------------------------------------------------------------
  // Internal Persistence Helpers
  // -------------------------------------------------------------------------

  private saveSessionRow(session: GuidedSessionState): void {
    this.db
      .prepare(`
        INSERT INTO guided_workflow_sessions (workflow_id, data, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(workflow_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at
      `)
      .run(session.workflowId, JSON.stringify(session), session.updatedAt);
  }

  private loadOrSynthesizeSession(entry: LibraryEntry): GuidedSessionState {
    const row = this.db
      .prepare('SELECT data FROM guided_workflow_sessions WHERE workflow_id=?')
      .get(entry.id);
    const activeDraft = entry.draft ?? entry.published;
    if (row) {
      const stored = decode<GuidedSessionState>(row.data);
      return {
        ...stored,
        clarifications: activeDraft ? buildClarificationsForDraft(activeDraft, stored.sampleValues) : [],
        unsupportedActions: buildUnsupportedActionSummaries(entry.evidence?.events),
      };
    }
    const target = activeDraft?.target ?? 'simulated-erp';
    return {
      workflowId: entry.id,
      currentStep: entry.published ? 'activate' : 'review',
      orderPreference: 'sample-first',
      taskDescription: activeDraft?.name ?? 'Workflow',
      businessObjective: activeDraft
        ? `Prepare ${activeDraft.name} records in ${authoringTargets[target].label}.`
        : 'Workflow setup',
      operationLabel: authoringTargets[target].label,
      expectedInputSource: activeDraft?.extraction?.enabled ? 'pdf-document' : 'manual-form',
      proposedTrigger: 'manual',
      limitations: [authoringTargets[target].submission],
      sampleValues: {},
      clarifications: activeDraft ? buildClarificationsForDraft(activeDraft) : [],
      unsupportedActions: buildUnsupportedActionSummaries(entry.evidence?.events),
      updatedAt: now(),
    };
  }

  private bundleFor(entry: LibraryEntry, session: GuidedSessionState): GuidedWorkflowBundle {
    const draft = entry.draft ?? entry.published;
    return {
      entry,
      session,
      advancedOverrides: draft ? detectAdvancedOverrides(draft) : { hasOverrides: false, items: [] },
      issues: entry.draft ? this.library.issues(entry) : [],
    };
  }
}

// ---------------------------------------------------------------------------
// Deterministic Sample PDF Analyzer (Works Offline with 0 AI Calls)
// ---------------------------------------------------------------------------

const KNOWN_PDF_LABELS =
  'Company\\s+Name|Reference\\s+Code|Inquiry\\s+Notes|Supplier\\s+Name|Vendor\\s+Name|Customer\\s+Name|Customer\\s+Code|Account\\s+Name|Contact\\s+Name|First\\s+Name|Last\\s+Name|Invoice\\s+(?:Number|No|Date|Ref|Reference|Total)|Due\\s+Date|Issue\\s+Date|Start\\s+Date|Purchase\\s+Order|PO\\s+Number|Total\\s+Payable|Grand\\s+Total|Amount\\s+Due|Currency(?:\\s+Code)?|Asset\\s+(?:Tag|Name)|Serial\\s+(?:Number|No)|Email(?:\\s+Address)?|Phone(?:\\s+Number)?|Billing\\s+(?:Address|Reference)|Relationship\\s+Type|Project\\s+Title|Customer\\s+ID|Record\\s+Name|Description|Notes|Address|Supplier|Vendor|Company|Reference|Email|Phone|Status|Model';

function extractLabeledMatch(pageTexts: readonly string[], labels: readonly string[], valuePattern = '[^\\n;|]+'): {
  value: string;
  evidence: string;
  page: number;
} | undefined {
  const escaped = labels.map(l => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const regex = new RegExp(`(?:^|[\\s|;,])((?:${escaped})\\s*[:#\\-]\\s*(${valuePattern}))`, 'i');
  const splitKnown = new RegExp(`\\s{2,}|\\s+(?:${KNOWN_PDF_LABELS})\\s*[:#-]`, 'i');
  for (let i = 0; i < pageTexts.length; i++) {
    const text = pageTexts[i] ?? '';
    const match = regex.exec(text);
    if (match?.[2]) {
      // Stop before the next labeled field on the same flattened PDF line
      const rawValue = match[2]
        .split(splitKnown)[0]!
        .split(/\s+(?=(?:^|[^A-Za-z])?[A-Z][a-z][A-Za-z0-9]*(?:\s+(?:[A-Z][a-z][A-Za-z0-9]*|ID|No))?\s*:)/)[0]!
        .trim();
      if (rawValue) {
        return {
          value: rawValue,
          evidence: `${match[1]!.slice(0, match[1]!.indexOf(match[2]))}${rawValue}`.trim().slice(0, 160),
          page: i + 1,
        };
      }
    }
  }
  return undefined;
}

function deterministicAnalyzeSamplePdf(
  draft: WorkflowDraft,
  inspection: PdfInspection,
  filename: string,
  warnings: string[],
  injectionBlocked: boolean,
): GuidedSampleAnalysis {
  const fieldsToInspect: InputField[] = draft.fields.length > 0
    ? draft.fields
    : draft.target !== 'byoa'
      ? [...authoringTargets[draft.target].controls]
      : discoverFieldsFromPdfText(inspection.pageTexts);

  const labelHints: Record<string, string[]> = {
    supplier: ['Supplier', 'Vendor', 'Vendor Name', 'Supplier Name', 'Billed From', 'Issued By', 'From'],
    invoiceNumber: ['Invoice Number', 'Invoice No', 'Invoice Ref', 'Invoice Reference', 'Inv #', 'Bill Reference'],
    invoiceDate: ['Invoice Date', 'Issue Date', 'Date of Invoice', 'Document Date', 'Date'],
    currency: ['Currency', 'Currency Code', 'Curr'],
    total: ['Total Payable', 'Grand Total', 'Amount Due', 'Total Amount', 'Invoice Total', 'Balance Due', 'Total'],
    assetTag: ['Asset Tag', 'Tag No', 'Inventory Tag', 'Property Tag'],
    serial: ['Serial Number', 'Serial No', 'S/N', 'Serial #', 'Service Tag'],
    assetName: ['Asset Name', 'Equipment Name', 'Device Name', 'Item Description', 'Equipment Description'],
    company: ['Company', 'Entity', 'Organization'],
    model: ['Model', 'Hardware Model', 'Product Model'],
    status: ['Status', 'Asset Status'],
    firstName: ['First Name', 'Given Name'],
    lastName: ['Last Name', 'Surname', 'Family Name'],
    accountName: ['Company Name', 'Account Name', 'Organization', 'Company'],
    emailAddress: ['Email', 'Email Address'],
    phoneNumber: ['Phone', 'Phone Number', 'Telephone'],
    description: ['Description', 'Inquiry', 'Requirements', 'Notes'],
  };

  const proposals: GuidedSampleFieldProposal[] = fieldsToInspect.map(field => {
    const ext = draft.extraction?.fields.find(f => f.fieldKey === field.key) ?? defaultExtractionField(field);
    const searchLabels = [
      ...(labelHints[field.key] ?? []),
      field.label,
      ...(ext.aliases ?? []),
    ];

    let found = inspection.hasSelectableText ? extractLabeledMatch(inspection.pageTexts, searchLabels) : undefined;

    // Fallback currency code detection from total line (e.g. "MYR 1,240.50")
    if (!found && field.key === 'currency' && inspection.hasSelectableText) {
      for (let i = 0; i < inspection.pageTexts.length; i++) {
        const m = /\b(MYR|USD|EUR|SGD|GBP)\b/.exec(inspection.pageTexts[i] ?? '');
        if (m?.[1]) {
          found = { value: m[1], evidence: m[0], page: i + 1 };
          break;
        }
      }
    }

    let sampleValue = '';
    let status: GuidedSampleFieldProposal['status'] = 'missing';
    let validationError: string | null = null;
    let evidence: string | null = found?.evidence ?? null;
    let page: number | null = found?.page ?? null;

    if (found) {
      let candidate = found.value;
      if (field.type === 'date') candidate = normalizeDateValue(candidate) ?? candidate;
      if (field.type === 'decimal') candidate = normalizeDecimalValue(candidate, true) ?? candidate;
      const checked = normalizeAndValidateField(draft, field, candidate, ext.normalization);
      if (checked.ok) {
        sampleValue = checked.value;
        status = 'extracted';
      } else {
        sampleValue = candidate;
        status = 'invalid-format';
        validationError = checked.error;
      }
    } else if (field.defaultValue) {
      sampleValue = field.defaultValue;
      status = 'default-applied';
    } else if (field.required) {
      validationError = `${field.label} was not found automatically — enter a sample value below if needed.`;
    }

    const evidenceVerification = verifyEvidenceAgainstPdf(inspection, evidence, sampleValue || null, page);

    return {
      key: field.key,
      label: field.label,
      type: field.type,
      required: field.required,
      source: ext.source,
      sampleValue,
      evidence,
      page,
      evidenceVerification,
      status,
      alternatives: [],
      meaning: ext.meaning ?? `Extract ${field.label.toLowerCase()} from the business document.`,
      ...(ext.aliases ? { aliases: [...ext.aliases] } : {}),
      ...(ext.expectedFormat ? { expectedFormat: ext.expectedFormat } : {}),
      ...(ext.normalization ? { normalization: [...ext.normalization] } : {}),
      validationError,
    };
  });

  const extractedCount = proposals.filter(p => p.status === 'extracted').length;
  return {
    source: 'deterministic-pdf',
    filename,
    documentHash: inspection.documentHash,
    pages: inspection.pages,
    hasSelectableText: inspection.hasSelectableText,
    documentType: draft.extraction?.documentType ?? 'Business PDF document',
    documentSummary: inspection.hasSelectableText
      ? `Read ${inspection.pages} page${inspection.pages === 1 ? '' : 's'} of "${filename}" and identified ${extractedCount} of ${proposals.length} business fields offline.`
      : `Loaded ${inspection.pages} scanned page${inspection.pages === 1 ? '' : 's'} from "${filename}". Enter sample values below to guide setup.`,
    fields: proposals,
    warnings,
    ...(injectionBlocked ? { injectionBlocked: true } : {}),
  };
}

function discoverFieldsFromPdfText(pageTexts: readonly string[]): InputField[] {
  const joined = pageTexts.join('\n');
  const discovered: InputField[] = [];
  const seen = new Set<string>();
  const labelPattern = new RegExp(
    `(?:^|[\\n|;,]|\\s)(${KNOWN_PDF_LABELS}|[A-Z][a-z][A-Za-z0-9]*(?:\\s+(?:[A-Z][a-z][A-Za-z0-9]*|ID|No))?)\\s*:`,
    'g',
  );
  const matches: Array<{ label: string; valueStart: number; matchStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = labelPattern.exec(joined)) !== null) {
    matches.push({
      label: m[1]!.trim(),
      valueStart: m.index + m[0].length,
      matchStart: m.index,
    });
  }
  for (let idx = 0; idx < matches.length && discovered.length < 8; idx++) {
    const cur = matches[idx]!;
    const nextStart = idx + 1 < matches.length ? matches[idx + 1]!.matchStart : joined.length;
    const rawSlice = joined.slice(cur.valueStart, nextStart).split(/[\n|;]/)[0]!.trim();
    const label = cur.label;
    const val = rawSlice.slice(0, 80).trim();
    if (!val || containsUntrustedInstruction(label) || containsUntrustedInstruction(val)) continue;
    const key = label
      .replace(/[^A-Za-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .map((part, i) => (i === 0 ? part.toLowerCase() : part[0]!.toUpperCase() + part.slice(1).toLowerCase()))
      .join('')
      .replace(/^[^A-Za-z]+/, '')
      .slice(0, 32);
    if (!key || seen.has(key) || ['constructor', 'prototype'].includes(key)) continue;
    seen.add(key);
    const type: InputField['type'] = normalizeDateValue(val)
      ? 'date'
      : /^(?:MYR|RM|USD|EUR|SGD|GBP|\$|€|£)?\s*\d[\d,]*\.\d{2}$/.test(val)
        ? 'decimal'
        : /^[A-Z0-9][A-Z0-9_-]{3,}$/.test(val)
          ? 'identifier'
          : 'text';
    discovered.push({ key, label, type, required: true });
  }
  return discovered.length > 0
    ? discovered
    : [
        { key: 'referenceCode', label: 'Reference code', type: 'identifier', required: true },
        { key: 'recordName', label: 'Record name', type: 'text', required: true },
      ];
}
