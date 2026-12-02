import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { GoogleGenAI, type GenerateContentParameters } from '@google/genai';
import type { InvestigationAdviser } from '../../src/investigation.ts';
import { digest } from '../../src/invoice.ts';
import { transaction } from '../../src/store.ts';

export const GUIDED_VALIDATION_MODEL = 'gemini-3.8-flash' as const;
export const GUIDED_VALIDATION_PRICING_VERSION = 'google-standard-usd-2026-12-02-until-2026-12-31' as const;
export const GUIDED_VALIDATION_PRICING_EXPIRES = '2027-01-01T00:00:00.000Z' as const;
export const GUIDED_VALIDATION_INPUT_RATE_NANO = 750; // US$0.75 / 1M input tokens
export const GUIDED_VALIDATION_OUTPUT_RATE_NANO = 3_750; // US$3.75 / 1M output + thinking tokens
export const GUIDED_VALIDATION_INPUT_BOUND = 6_000;
export const GUIDED_VALIDATION_OUTPUT_BOUND = 2_000;
export const GUIDED_VALIDATION_PER_REQUEST_RESERVE_NANO =
  GUIDED_VALIDATION_INPUT_BOUND * GUIDED_VALIDATION_INPUT_RATE_NANO +
  GUIDED_VALIDATION_OUTPUT_BOUND * GUIDED_VALIDATION_OUTPUT_RATE_NANO; // 12,000,000 nanodollars = US$0.012
export const GUIDED_VALIDATION_MAX_ATTEMPTS = 10;
export const GUIDED_VALIDATION_MAX_COST_NANO = 120_000_000; // US$0.12
export const GUIDED_VALIDATION_MAX_PER_CATEGORY = 2;

export const GUIDED_VALIDATION_CATEGORIES = [
  'A1-task',
  'A3-sample-pdf',
  'A4-bindings',
  'B2-investigation',
  'C-recovery',
] as const;
export type GuidedValidationCategory = (typeof GUIDED_VALIDATION_CATEGORIES)[number];

export type LedgerAttemptRow = {
  id: string;
  case_id: string;
  category: GuidedValidationCategory;
  model: string;
  pricing: string;
  started: string;
  ended: string | null;
  state: 'reserved' | 'metered' | 'uncertain' | 'overrun';
  reserved: number;
  request_hash: string;
  latency_ms: number | null;
  input_count: number | null;
  output_count: number | null;
  thinking_count: number | null;
  estimated: number | null;
  finish_reason: string | null;
  model_version: string | null;
  error_category: string | null;
};

export type LedgerSummary = {
  model: string;
  pricingVersion: string;
  maxAttempts: number;
  maxCostNanodollars: number;
  maxPerCategory: number;
  totalAttempts: number;
  meteredAttempts: number;
  uncertainAttempts: number;
  overrunAttempts: number;
  byCategory: Record<GuidedValidationCategory, number>;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  totalReservedNanodollars: number;
  totalEstimatedNanodollars: number;
  estimatedUsd: string;
  reservedUsd: string;
  unusedAttemptsClosed: number;
};

export class GuidedValidationLedger {
  readonly db: DatabaseSync;
  readonly maxAttempts: number;
  readonly maxCostNanodollars: number;
  readonly maxPerCategory: number;
  readonly maxConsecutive504Strikes: number;

  constructor(
    file: string,
    limits?: { maxAttempts?: number; maxCostNanodollars?: number; maxPerCategory?: number; maxConsecutive504Strikes?: number },
  ) {
    this.maxAttempts = limits?.maxAttempts ?? GUIDED_VALIDATION_MAX_ATTEMPTS;
    this.maxCostNanodollars = limits?.maxCostNanodollars ?? GUIDED_VALIDATION_MAX_COST_NANO;
    this.maxPerCategory = limits?.maxPerCategory ?? GUIDED_VALIDATION_MAX_PER_CATEGORY;
    const strikes = limits?.maxConsecutive504Strikes ?? 1;
    if (!Number.isSafeInteger(strikes) || strikes < 1) {
      throw new Error('maxConsecutive504Strikes must be a positive safe integer.');
    }
    this.maxConsecutive504Strikes = strikes;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS guided_attempts (
        id TEXT PRIMARY KEY,
        case_id TEXT NOT NULL UNIQUE,
        category TEXT NOT NULL,
        model TEXT NOT NULL,
        pricing TEXT NOT NULL,
        started TEXT NOT NULL,
        ended TEXT,
        state TEXT NOT NULL,
        reserved INTEGER NOT NULL,
        request_hash TEXT NOT NULL,
        latency_ms INTEGER,
        input_count INTEGER,
        output_count INTEGER,
        thinking_count INTEGER,
        estimated INTEGER,
        finish_reason TEXT,
        model_version TEXT,
        error_category TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS guided_one_flight ON guided_attempts ((1)) WHERE state='reserved';
      CREATE TABLE IF NOT EXISTS guided_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id TEXT NOT NULL,
        category TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      );
    `);
  }

  audit(caseId: string, category: GuidedValidationCategory, kind: string, data: unknown) {
    this.db
      .prepare('INSERT INTO guided_audit(case_id, category, at, kind, data) VALUES (?, ?, ?, ?, ?)')
      .run(caseId, category, new Date().toISOString(), kind, JSON.stringify(data));
  }

  reserve(
    caseId: string,
    category: GuidedValidationCategory,
    requestPayload: unknown,
    authorized: () => boolean,
  ): string {
    return transaction(this.db, () => {
      if (!authorized() || Date.now() >= Date.parse(GUIDED_VALIDATION_PRICING_EXPIRES)) {
        throw new Error('Guided AI validation authorization or verified pricing window is invalid.');
      }
      const stopStatus = this.getStopStatus();
      if (stopStatus.stopped) {
        throw new Error(`Experiment-wide stop active (${stopStatus.reason ?? 'uncertain or overrun usage'}).`);
      }
      const totals = this.db
        .prepare(
          `SELECT COUNT(*) AS attempts,
                  COALESCE(SUM(reserved), 0) AS reserved,
                  COALESCE(SUM(estimated), 0) AS estimated
           FROM guided_attempts`,
        )
        .get() as { attempts: number; reserved: number; estimated: number };
      if (Number(totals.attempts) >= this.maxAttempts) {
        throw new Error(`Hard attempt ceiling (${this.maxAttempts}) reached.`);
      }
      if (Number(totals.reserved) + GUIDED_VALIDATION_PER_REQUEST_RESERVE_NANO > this.maxCostNanodollars) {
        throw new Error('Hard estimated expenditure ceiling (US$0.12) would be exceeded by reservation.');
      }
      const catCount = this.db
        .prepare('SELECT COUNT(*) AS n FROM guided_attempts WHERE category=?')
        .get(category) as { n: number };
      if (Number(catCount.n) >= this.maxPerCategory) {
        throw new Error(`Category cap (${this.maxPerCategory}) exhausted for ${category}.`);
      }
      const existing = this.db
        .prepare('SELECT 1 FROM guided_attempts WHERE case_id=?')
        .get(caseId);
      if (existing) {
        throw new Error(`Case "${caseId}" already consumed its single allowed attempt (no automatic retries).`);
      }
      const id = randomUUID();
      this.db
        .prepare(
          `INSERT INTO guided_attempts (id, case_id, category, model, pricing, started, state, reserved, request_hash)
           VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
        )
        .run(
          id,
          caseId,
          category,
          GUIDED_VALIDATION_MODEL,
          GUIDED_VALIDATION_PRICING_VERSION,
          new Date().toISOString(),
          GUIDED_VALIDATION_PER_REQUEST_RESERVE_NANO,
          digest(requestPayload),
        );
      return id;
    });
  }

  settle(
    id: string,
    elapsedMs: number,
    usage?: {
      input?: number;
      output?: number;
      thinking?: number;
      total?: number;
      modelVersion?: string;
      finishReason?: string;
    },
    errorCategory?: string,
  ): 'metered' | 'uncertain' | 'overrun' {
    const input = usage?.input;
    const output = usage?.output;
    const thinking = usage?.thinking ?? 0;
    const total = usage?.total;
    const validNumbers =
      input !== undefined &&
      output !== undefined &&
      [input, output, thinking].every(n => Number.isSafeInteger(n) && n >= 0) &&
      (total === undefined || total === input + output + thinking);
    const versionMatches = !usage?.modelVersion || usage.modelVersion === GUIDED_VALIDATION_MODEL;
    const bounded =
      validNumbers &&
      versionMatches &&
      input <= GUIDED_VALIDATION_INPUT_BOUND &&
      output + thinking <= GUIDED_VALIDATION_OUTPUT_BOUND;
    const state: 'metered' | 'uncertain' | 'overrun' = bounded
      ? 'metered'
      : validNumbers && versionMatches
        ? 'overrun'
        : 'uncertain';
    const estimated =
      validNumbers
        ? input * GUIDED_VALIDATION_INPUT_RATE_NANO + (output + thinking) * GUIDED_VALIDATION_OUTPUT_RATE_NANO
        : null;
    this.db
      .prepare(
        `UPDATE guided_attempts
         SET ended=?, state=?, latency_ms=?, input_count=?, output_count=?, thinking_count=?,
             estimated=?, finish_reason=?, model_version=?, error_category=?
         WHERE id=? AND state='reserved'`,
      )
      .run(
        new Date().toISOString(),
        state,
        Math.max(0, Math.round(elapsedMs)),
        validNumbers ? input : null,
        validNumbers ? output : null,
        validNumbers ? thinking : null,
        estimated,
        usage?.finishReason ?? null,
        usage?.modelVersion ?? null,
        errorCategory ?? null,
        id,
      );
    return state;
  }

  getStopStatus(): { stopped: boolean; reason?: string; consecutive504Strikes: number } {
    const rows = this.db
      .prepare('SELECT state, error_category FROM guided_attempts ORDER BY rowid')
      .all() as Array<{ state: string; error_category: string | null }>;
    let consecutive504 = 0;
    for (const row of rows) {
      if (row.state === 'reserved') {
        return { stopped: true, reason: 'in-flight-or-interrupted-reservation', consecutive504Strikes: consecutive504 };
      }
      if (row.state === 'overrun') {
        return { stopped: true, reason: 'usage-overrun', consecutive504Strikes: consecutive504 };
      }
      if (row.state === 'uncertain') {
        if (row.error_category === 'http-504') {
          consecutive504 += 1;
          if (consecutive504 >= this.maxConsecutive504Strikes) {
            return {
              stopped: true,
              reason: `${consecutive504}-consecutive-http-504`,
              consecutive504Strikes: consecutive504,
            };
          }
        } else {
          return {
            stopped: true,
            reason: `uncertain-${row.error_category ?? 'unknown'}`,
            consecutive504Strikes: consecutive504,
          };
        }
      } else if (row.state === 'metered') {
        consecutive504 = 0;
      }
    }
    return { stopped: false, consecutive504Strikes: consecutive504 };
  }

  hasExperimentWideStop(): boolean {
    return this.getStopStatus().stopped;
  }

  /**
   * Wraps the real GoogleGenAI client with durable reservation, exact model/thinking/retry
   * verification, token settlement, and audit logging for Guided Authoring & Guided Recovery.
   */
  createMeteredClient(
    getSlot: () => { caseId: string; category: GuidedValidationCategory },
    apiKey: string,
    authorized: () => boolean,
    opts?: { forbidResponseJsonSchema?: boolean },
  ) {
    const realClient = new GoogleGenAI({ apiKey, vertexai: false });
    return {
      models: {
        generateContent: async (args: GenerateContentParameters) => {
          const { caseId, category } = getSlot();
          if (args.model !== GUIDED_VALIDATION_MODEL) {
            throw new Error(`Disallowed model "${String(args.model)}" — only ${GUIDED_VALIDATION_MODEL} is authorized.`);
          }
          const thinkingLevel = String(args.config?.thinkingConfig?.thinkingLevel ?? '');
          if (thinkingLevel.toUpperCase() !== 'LOW') {
            throw new Error(`Disallowed thinking level "${thinkingLevel}" — only LOW is authorized.`);
          }
          const retryAttempts = args.config?.httpOptions?.retryOptions?.attempts;
          if (retryAttempts !== 1) {
            throw new Error('Automatic retries are prohibited; retryOptions.attempts must equal 1.');
          }
          if (opts?.forbidResponseJsonSchema) {
            if (args.config?.responseMimeType !== 'application/json') {
              throw new Error('Guided validation requires responseMimeType="application/json".');
            }
            if (args.config?.responseJsonSchema !== undefined || args.config?.responseSchema !== undefined) {
              throw new Error('Server-side responseJsonSchema/responseSchema is prohibited in Run 4.');
            }
          }
          const id = this.reserve(caseId, category, { model: args.model, contents: args.contents }, authorized);
          const started = Date.now();
          let reply: Awaited<ReturnType<typeof realClient.models.generateContent>>;
          try {
            reply = await realClient.models.generateContent(args);
          } catch (error) {
            const elapsed = Date.now() - started;
            const errCat =
              error instanceof Error && /timeout|abort/i.test(error.name)
                ? 'timeout'
                : typeof error === 'object' && error && 'status' in error
                  ? `http-${String((error as { status?: unknown }).status)}`
                  : 'transport-error';
            this.settle(id, elapsed, undefined, errCat);
            const stopStatus = this.getStopStatus();
            this.audit(caseId, category, stopStatus.stopped ? 'transport-stop' : 'single-slot-http-504', {
              id,
              errorCategory: errCat,
              elapsedMs: elapsed,
              experimentWideStop: stopStatus.stopped,
              stopReason: stopStatus.reason ?? null,
              consecutive504Strikes: stopStatus.consecutive504Strikes,
            });
            if (stopStatus.stopped) {
              throw new Error(`Experiment-wide transport stop (${stopStatus.reason ?? errCat}); usage is uncertain.`);
            }
            throw new Error(`Single-slot upstream ${errCat}; slot marked uncertain ($0.012 reserved) and matrix may continue.`);
          }
          const elapsed = Date.now() - started;
          const finishReason = reply.candidates?.[0]?.finishReason;
          const meta = reply.usageMetadata;
          const settled = this.settle(id, elapsed, {
            input: meta?.promptTokenCount,
            output: meta?.candidatesTokenCount,
            thinking: meta?.thoughtsTokenCount ?? 0,
            total: meta?.totalTokenCount,
            modelVersion: reply.modelVersion,
            finishReason,
          });
          this.audit(caseId, category, 'model-response', {
            id,
            state: settled,
            elapsedMs: elapsed,
            finishReason,
            modelVersion: reply.modelVersion,
            usage: {
              input: meta?.promptTokenCount ?? null,
              output: meta?.candidatesTokenCount ?? null,
              thinking: meta?.thoughtsTokenCount ?? 0,
              total: meta?.totalTokenCount ?? null,
            },
            rawText: reply.text ?? '',
          });
          if (settled !== 'metered') {
            throw new Error(`Experiment-wide usage stop: attempt settled as "${settled}".`);
          }
          return reply;
        },
      },
    };
  }

  /**
   * Wraps createInvestigationGemini for B2-only investigation cases in the same unified ledger.
   */
  wrapB2InvestigationAdviser(
    caseId: string,
    inner: InvestigationAdviser,
    authorized: () => boolean,
  ): InvestigationAdviser {
    if (
      inner.model !== GUIDED_VALIDATION_MODEL ||
      inner.pricingVersion !== GUIDED_VALIDATION_PRICING_VERSION ||
      inner.inputNanoDollars !== GUIDED_VALIDATION_INPUT_RATE_NANO ||
      inner.outputNanoDollars !== GUIDED_VALIDATION_OUTPUT_RATE_NANO
    ) {
      throw new Error('B2 investigation adviser pricing/model mismatch.');
    }
    return {
      ...inner,
      decide: async input => {
        input.signal.throwIfAborted();
        if (input.mode !== 'B2') {
          throw new Error(`Disallowed investigation mode "${input.mode}" — B3 is strictly excluded.`);
        }
        const id = this.reserve(caseId, 'B2-investigation', input.context, authorized);
        const started = Date.now();
        let response: Awaited<ReturnType<InvestigationAdviser['decide']>>;
        try {
          response = await inner.decide(input);
        } catch (error) {
          const elapsed = Date.now() - started;
          const errCat = input.signal.aborted
            ? 'cancelled'
            : error instanceof Error && /timeout|abort/i.test(error.name)
              ? 'timeout'
              : typeof error === 'object' && error && 'status' in error
                ? `http-${String((error as { status?: unknown }).status)}`
                : 'provider-or-usage-unavailable';
          this.settle(id, elapsed, undefined, errCat);
          const stopStatus = this.getStopStatus();
          this.audit(caseId, 'B2-investigation', stopStatus.stopped ? 'transport-stop' : 'single-slot-http-504', {
            id,
            errorCategory: errCat,
            elapsedMs: elapsed,
            experimentWideStop: stopStatus.stopped,
            stopReason: stopStatus.reason ?? null,
            consecutive504Strikes: stopStatus.consecutive504Strikes,
          });
          if (stopStatus.stopped) {
            throw new Error(`Experiment-wide B2 transport stop (${stopStatus.reason ?? errCat}); usage is uncertain.`);
          }
          throw new Error(`Single-slot B2 upstream ${errCat}; slot marked uncertain ($0.012 reserved) and matrix may continue.`);
        }
        const elapsed = Date.now() - started;
        const settled = this.settle(id, elapsed, {
          input: response.usage.input,
          output: response.usage.output,
          thinking: response.usage.thinking,
          total: response.usage.input + response.usage.output + response.usage.thinking,
          modelVersion: GUIDED_VALIDATION_MODEL,
          finishReason: response.diagnostics?.finishReason,
        });
        this.audit(caseId, 'B2-investigation', 'model-decision', {
          id,
          state: settled,
          elapsedMs: elapsed,
          usage: response.usage,
          diagnostics: response.diagnostics,
          response: response.response,
        });
        if (settled !== 'metered') {
          throw new Error(`Experiment-wide B2 usage stop: attempt settled as "${settled}".`);
        }
        return response;
      },
    };
  }

  exportAll(): { summary: LedgerSummary; attempts: LedgerAttemptRow[]; audit: unknown[] } {
    const attempts = this.db
      .prepare('SELECT * FROM guided_attempts ORDER BY rowid')
      .all() as unknown as LedgerAttemptRow[];
    const audit = this.db.prepare('SELECT * FROM guided_audit ORDER BY seq').all();
    const byCategory: Record<GuidedValidationCategory, number> = {
      'A1-task': 0,
      'A3-sample-pdf': 0,
      'A4-bindings': 0,
      'B2-investigation': 0,
      'C-recovery': 0,
    };
    let meteredAttempts = 0;
    let uncertainAttempts = 0;
    let overrunAttempts = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let totalReservedNanodollars = 0;
    let totalEstimatedNanodollars = 0;
    for (const row of attempts) {
      byCategory[row.category] = (byCategory[row.category] ?? 0) + 1;
      if (row.state === 'metered') meteredAttempts += 1;
      else if (row.state === 'uncertain' || row.state === 'reserved') uncertainAttempts += 1;
      else if (row.state === 'overrun') overrunAttempts += 1;
      totalInputTokens += Number(row.input_count ?? 0);
      totalOutputTokens += Number(row.output_count ?? 0);
      totalThinkingTokens += Number(row.thinking_count ?? 0);
      totalReservedNanodollars += Number(row.reserved ?? 0);
      totalEstimatedNanodollars += Number(row.estimated ?? row.reserved ?? 0);
    }
    return {
      summary: {
        model: GUIDED_VALIDATION_MODEL,
        pricingVersion: GUIDED_VALIDATION_PRICING_VERSION,
        maxAttempts: this.maxAttempts,
        maxCostNanodollars: this.maxCostNanodollars,
        maxPerCategory: this.maxPerCategory,
        totalAttempts: attempts.length,
        meteredAttempts,
        uncertainAttempts,
        overrunAttempts,
        byCategory,
        totalInputTokens,
        totalOutputTokens,
        totalThinkingTokens,
        totalReservedNanodollars,
        totalEstimatedNanodollars,
        estimatedUsd: (totalEstimatedNanodollars / 1_000_000_000).toFixed(8),
        reservedUsd: (totalReservedNanodollars / 1_000_000_000).toFixed(8),
        unusedAttemptsClosed: Math.max(0, this.maxAttempts - attempts.length),
      },
      attempts,
      audit,
    };
  }

  close() {
    this.db.close();
  }
}
