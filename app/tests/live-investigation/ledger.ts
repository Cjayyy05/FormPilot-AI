import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { investigationLimits, proofModeLimits, type InvestigationAdviser } from '../../src/investigation.ts';
import { digest } from '../../src/invoice.ts';
import { transaction } from '../../src/store.ts';
import { model } from './provider-metadata.ts';

export const allocation = {
  model, pricingVersion: 'google-standard-usd-2026-12-02-until-2026-12-31', inputNanoDollars: 750, outputNanoDollars: 3_750,
  perRequest: 12_000_000, maxRequests: 30, maxCost: 360_000_000, maxCaseCost: 150_000_000,
  pricingExpires: '2027-01-01T00:00:00.000Z',
} as const;
type Mode = keyof typeof proofModeLimits;
type Usage = Awaited<ReturnType<InvestigationAdviser['decide']>>['usage'];
type Allocation = { [K in keyof typeof allocation]: (typeof allocation)[K] extends string ? string : number } &
  { modeTotals?: Record<Mode, number> };

export class ProofLedger {
  readonly db: DatabaseSync;
  private readonly budget: Allocation;
  constructor(file: string, budget: Allocation = allocation) {
    this.budget = budget;
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS proof_arms (
        scenario TEXT NOT NULL, mode TEXT NOT NULL, started TEXT NOT NULL,
        outcome TEXT, PRIMARY KEY (scenario, mode)
      );
      CREATE TABLE IF NOT EXISTS proof_attempts (
        id TEXT PRIMARY KEY, scenario TEXT NOT NULL, mode TEXT NOT NULL, model TEXT NOT NULL, pricing TEXT NOT NULL,
        started TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL, request_hash TEXT NOT NULL,
        latency_ms INTEGER, input_count INTEGER, output_count INTEGER, thinking_count INTEGER, estimated INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS proof_one_flight ON proof_attempts ((1)) WHERE state='reserved';
      CREATE TABLE IF NOT EXISTS proof_tool_audit (
        seq INTEGER PRIMARY KEY, scenario TEXT NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
      );`);
  }

  claim(scenario: string, mode: 'B1' | Mode) {
    this.db.prepare('INSERT INTO proof_arms(scenario,mode,started) VALUES(?,?,?)').run(scenario, mode, new Date().toISOString());
  }

  finish(scenario: string, mode: 'B1' | Mode, outcome: string) {
    this.db.prepare('UPDATE proof_arms SET outcome=? WHERE scenario=? AND mode=? AND outcome IS NULL').run(outcome, scenario, mode);
  }

  audit(scenario: string, kind: string, data: unknown) {
    this.db.prepare('INSERT INTO proof_tool_audit(scenario,at,kind,data) VALUES(?,?,?,?)')
      .run(scenario, new Date().toISOString(), kind, JSON.stringify(data));
  }

  reserve(scenario: string, mode: Mode, context: unknown, authorized: () => boolean) {
    const allocation = this.budget;
    return transaction(this.db, () => {
      if (!authorized() || Date.now() >= Date.parse(allocation.pricingExpires)) throw new Error('The approved proof authority or pricing expired.');
      if (!this.db.prepare('SELECT 1 FROM proof_arms WHERE scenario=? AND mode=? AND outcome IS NULL').get(scenario, mode)) {
        throw new Error('This proof arm has not been opened.');
      }
      const totals = this.db.prepare(`SELECT COUNT(*) AS attempts, COALESCE(SUM(reserved),0) AS reserved,
        COALESCE(SUM(state IN ('reserved','uncertain','overrun')),0) AS blocked FROM proof_attempts`).get()!;
      const arm = this.db.prepare('SELECT COUNT(*) AS attempts, COALESCE(SUM(reserved),0) AS reserved FROM proof_attempts WHERE scenario=? AND mode=?')
        .get(scenario, mode)!;
      const modeTotal = allocation.modeTotals && this.db.prepare('SELECT COUNT(*) AS attempts FROM proof_attempts WHERE mode=?').get(mode);
      if (Number(totals.blocked) || Number(totals.attempts) >= allocation.maxRequests ||
          Number(totals.reserved) + allocation.perRequest > allocation.maxCost || Number(arm.attempts) >= proofModeLimits[mode] ||
          Number(arm.reserved) + allocation.perRequest > allocation.maxCaseCost ||
          (modeTotal && Number(modeTotal.attempts) >= allocation.modeTotals![mode])) throw new Error('The isolated proof ledger denied dispatch.');
      const id = randomUUID();
      this.db.prepare(`INSERT INTO proof_attempts(id,scenario,mode,model,pricing,started,state,reserved,request_hash)
        VALUES(?,?,?,?,?,?,'reserved',?,?)`).run(id, scenario, mode, model, allocation.pricingVersion,
        new Date().toISOString(), allocation.perRequest, digest(context));
      return id;
    });
  }

  settle(id: string, elapsed: number, usage?: Usage) {
    const allocation = this.budget;
    const verified = usage && [usage.input, usage.output, usage.thinking].every(count => Number.isSafeInteger(count) && count >= 0);
    const bounded = verified && usage.input <= investigationLimits.inputTokens && usage.output + usage.thinking <= investigationLimits.outputTokens;
    const state = bounded ? 'metered' : verified ? 'overrun' : 'uncertain';
    const estimated = verified ? usage.input * allocation.inputNanoDollars + (usage.output + usage.thinking) * allocation.outputNanoDollars : null;
    this.db.prepare(`UPDATE proof_attempts SET state=?,latency_ms=?,input_count=?,output_count=?,thinking_count=?,estimated=?
      WHERE id=? AND state='reserved'`).run(state, elapsed, verified ? usage.input : null, verified ? usage.output : null,
      verified ? usage.thinking : null, estimated, id);
    return state;
  }

  adviser(scenario: string, mode: Mode, inner: InvestigationAdviser, authorized: () => boolean): InvestigationAdviser {
    const allocation = this.budget;
    if (inner.model !== model || inner.pricingVersion !== allocation.pricingVersion ||
        inner.inputNanoDollars !== allocation.inputNanoDollars || inner.outputNanoDollars !== allocation.outputNanoDollars) {
      throw new Error('The adviser does not match the priced proof configuration.');
    }
    return { ...inner, decide: async input => {
      input.signal.throwIfAborted();
      if (input.mode !== mode) throw new Error('The requested mode differs from the allocated arm.');
      const payload = input.conversation ?? input.context;
      const id = this.reserve(scenario, mode, payload, authorized);
      const start = Date.now();
      let response: Awaited<ReturnType<InvestigationAdviser['decide']>>;
      try { response = await inner.decide(input); }
      catch (error) {
        this.settle(id, Date.now() - start);
        this.audit(scenario, 'transport-stop', { id, mode,
          category: input.signal.aborted ? 'cancelled' : error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'provider-or-usage-unavailable' });
        throw new Error('The transport stopped and usage is uncertain.');
      }
      if (this.settle(id, Date.now() - start, response.usage) !== 'metered') throw new Error('Provider usage exceeded or did not match the reservation.');
      this.audit(scenario, 'model-decision', { id, mode, requestHash: digest(payload), response: response.response,
        ...(response.diagnostics ? { diagnostics: response.diagnostics } : {}) });
      return response;
    } };
  }
}
