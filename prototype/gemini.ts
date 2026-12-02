import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { GoogleGenAI, MediaResolution, ThinkingLevel } from '@google/genai';
import type { Part } from '@google/genai';
import { z } from 'zod';
import { recoveryInstruction, responseSchema } from './recovery.ts';
import type { Adviser } from './recovery.ts';

export const models = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] as const;
export type Model = (typeof models)[number];
export const RECOVERY_MS = 20_000;
export const PDF_MS = 30_000;
export const INPUT_RESERVE = 6_000;
export const OUTPUT_TOKENS = 2_000;
export const REQUEST_LIMIT = 40;
export const COST_LIMIT_NANODOLLARS = 1_000_000_000;
export const LEDGER_PATH = 'evidence/live/request-ledger.jsonl';
export const allocation = { qualification: 4, calibration: 8, pdf: 2, scored: 20, demo: 6 } as const;
export type Purpose = keyof typeof allocation;
const tokenCount = z.int().nonnegative();
const billingModes = ['free', 'paid'] as const;
type BillingMode = (typeof billingModes)[number];
const purposes = ['qualification', 'calibration', 'pdf', 'scored', 'demo'] as const;
const reservationSchema = z.strictObject({
  event: z.literal('reserved'), id: z.uuid(), time: z.iso.datetime(), purpose: z.enum(purposes), reason: z.string(),
  model: z.enum(models), billing: z.enum(billingModes), attempt: tokenCount, reserveNanodollars: tokenCount,
  inputRate: tokenCount, outputRate: tokenCount, totalRequests: tokenCount, cumulativeNanodollars: tokenCount,
});
const completionSchema = z.strictObject({
  event: z.literal('completed'), id: z.uuid(), time: z.iso.datetime(),
  status: z.enum(['success', 'failure', 'timeout']), modelVersion: z.string().nullable(),
  input: tokenCount.nullable(), output: tokenCount.nullable(), thinking: tokenCount.nullable(),
  estimateNanodollars: tokenCount, cumulativeNanodollars: tokenCount, durationMs: tokenCount,
});
const rowSchema = z.discriminatedUnion('event', [reservationSchema, completionSchema]);
type Reservation = z.infer<typeof reservationSchema>;
type Completion = z.infer<typeof completionSchema>;
type LedgerRow = z.infer<typeof rowSchema>;

export function confirmedConfig(environment: NodeJS.ProcessEnv = process.env) {
  const billing = z.enum(billingModes).safeParse(environment.GEMINI_BILLING_MODE);
  if (!billing.success) throw new Error('Live Gemini is paused. Confirm the existing project plan in Google AI Studio before setting GEMINI_BILLING_MODE.');
  const key = (environment.GEMINI_API_KEY ?? '').trim() || (environment.GOOGLE_API_KEY ?? '').trim();
  if (!key) throw new Error('No Gemini API key is available in the current local environment.');
  const model = z.enum(models).parse(environment.FORMPILOT_MODEL || models[0]);
  return { billing: billing.data, key, model };
}

export function unitRates(model: Model, time: string) {
  // Standard paid-equivalent rates documented on 2026-11-27, in nanodollars per token.
  if (model === 'gemini-3.5-flash-lite') return { inputRate: 300, outputRate: 2_500 };
  return time < '2027-01-01' ? { inputRate: 750, outputRate: 3_750 } : { inputRate: 1_500, outputRate: 7_500 };
}

export function readLedger(path = LEDGER_PATH) {
  if (!existsSync(path)) return [] as LedgerRow[];
  const text = readFileSync(path, 'utf8');
  if (text && !text.endsWith('\n')) throw new Error('Ledger has a partial row. Live requests remain blocked.');
  return text.split('\n').filter(Boolean).map(line => rowSchema.parse(JSON.parse(line)));
}

export function summarizeLedger(rows: LedgerRow[]) {
  const requests = new Map<string, Reservation>();
  const completions = new Map<string, Completion>();
  const byPurpose = { qualification: 0, calibration: 0, pdf: 0, scored: 0, demo: 0 };
  for (const row of rows) {
    if (row.event === 'reserved') {
      if (requests.has(row.id)) throw new Error('Duplicate ledger reservation');
      requests.set(row.id, row);
      byPurpose[row.purpose] += 1;
    } else {
      if (!requests.has(row.id) || completions.has(row.id)) throw new Error('Invalid ledger completion');
      completions.set(row.id, row);
    }
  }
  let estimatedNanodollars = 0;
  let input = 0;
  let output = 0;
  let thinking = 0;
  for (const [id, request] of requests) {
    const done = completions.get(id);
    estimatedNanodollars += done?.estimateNanodollars ?? request.reserveNanodollars;
    input += done?.input ?? 0;
    output += done?.output ?? 0;
    thinking += done?.thinking ?? 0;
  }
  return { totalRequests: requests.size, byPurpose, estimatedNanodollars, input, output, thinking,
    remainingRequests: Math.max(0, REQUEST_LIMIT - requests.size), remainingNanodollars: Math.max(0, COST_LIMIT_NANODOLLARS - estimatedNanodollars) };
}

function append(path: string, row: LedgerRow) {
  const handle = openSync(path, 'a');
  try {
    writeFileSync(handle, `${JSON.stringify(row)}\n`, 'utf8');
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

class RequestFailure extends Error {
  status: number | undefined;
  constructor(status: number | undefined, timeout: boolean) {
    super(timeout ? 'Gemini request timed out' : `Gemini request failed${status ? ` (HTTP ${status})` : ''}`);
    this.status = status;
  }
}

type MeteredResponse = { text: string; modelVersion?: string; input?: number; output?: number; thinking?: number };

export async function meterRequest(options: {
  model: Model; billing: BillingMode; purpose: Purpose; reason: string; attempt: number;
  ledgerPath?: string; signal: AbortSignal;
}, transport: () => Promise<MeteredResponse>) {
  const path = options.ledgerPath ?? LEDGER_PATH;
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  const lock = openSync(lockPath, 'wx');
  try {
    const current = summarizeLedger(readLedger(path));
    const started = performance.now();
    const time = new Date().toISOString();
    const rates = unitRates(options.model, time);
    const reserve = rates.inputRate * INPUT_RESERVE + rates.outputRate * OUTPUT_TOKENS;
    if (!current.remainingRequests || reserve > current.remainingNanodollars) throw new Error('Stage 2 Gemini budget exhausted');
    if (current.byPurpose[options.purpose] >= allocation[options.purpose]) throw new Error(`Request allocation exhausted for ${options.purpose}`);
    const id = randomUUID();
    append(path, {
      event: 'reserved', id, time, purpose: options.purpose, reason: options.reason, model: options.model,
      billing: options.billing, attempt: options.attempt, reserveNanodollars: reserve, ...rates,
      totalRequests: current.totalRequests + 1, cumulativeNanodollars: current.estimatedNanodollars + reserve,
    });
    let response: MeteredResponse;
    try {
      response = await transport();
    } catch (error) {
      const timeout = options.signal.aborted;
      append(path, {
        event: 'completed', id, time: new Date().toISOString(), status: timeout ? 'timeout' : 'failure', modelVersion: null,
        input: null, output: null, thinking: null, estimateNanodollars: reserve,
        cumulativeNanodollars: current.estimatedNanodollars + reserve, durationMs: Math.round(performance.now() - started),
      });
      const status = typeof error === 'object' && error && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
      throw new RequestFailure(status, timeout);
    }
    // Missing usage is conservatively charged against the full reservation.
    const estimate = response.input === undefined || response.output === undefined ? reserve :
      response.input * rates.inputRate + (response.output + (response.thinking ?? 0)) * rates.outputRate;
    const usage: Completion = {
      event: 'completed', id, time: new Date().toISOString(), status: 'success', modelVersion: response.modelVersion ?? null,
      input: response.input ?? null, output: response.output ?? null, thinking: response.thinking ?? null,
      estimateNanodollars: estimate, cumulativeNanodollars: current.estimatedNanodollars + estimate,
      durationMs: Math.round(performance.now() - started),
    };
    append(path, usage);
    if (usage.cumulativeNanodollars > COST_LIMIT_NANODOLLARS) throw new Error('Reported usage exceeded the estimated budget. Further requests are blocked.');
    return { text: response.text, usage };
  } finally {
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

export function createLiveGemini(config = confirmedConfig(), log: (message: string) => void = console.log) {
  const client = new GoogleGenAI({ apiKey: config.key, vertexai: false });
  const generate = async (request: {
    purpose: Purpose; reason: string; instruction: string; schema: object; text: string; pdf?: Uint8Array;
  }) => {
    const { purpose, reason, instruction, schema, text, pdf } = request;
    const estimatedInput = Buffer.byteLength(instruction + text + JSON.stringify(schema), 'utf8') + 256 + (pdf ? 2_500 : 0);
    if (estimatedInput > INPUT_RESERVE || (pdf && pdf.byteLength > 5 * 1024 * 1024)) throw new Error('Gemini input exceeds the prototype request bound');
    const deadline = pdf ? PDF_MS : RECOVERY_MS;
    const signal = AbortSignal.timeout(deadline);
    const parts: Part[] = [{ text }];
    if (pdf) parts.push({ inlineData: { mimeType: 'application/pdf', data: Buffer.from(pdf).toString('base64') } });
    return meterRequest({ model: config.model, billing: config.billing, purpose, reason, attempt: 1, signal }, async () => {
      log(`Gemini API request started · ${config.model} · ${purpose}`);
      const response = await client.models.generateContent({
        model: config.model,
        contents: [{ role: 'user', parts }],
        config: {
          systemInstruction: instruction, responseMimeType: 'application/json', responseJsonSchema: schema,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }, maxOutputTokens: OUTPUT_TOKENS, candidateCount: 1,
          ...(pdf ? { mediaResolution: MediaResolution.MEDIA_RESOLUTION_MEDIUM } : {}),
          httpOptions: { timeout: deadline, retryOptions: { attempts: 1 } }, abortSignal: signal,
        },
      });
      const usage = response.usageMetadata;
      return { text: response.text ?? '', modelVersion: response.modelVersion,
        input: usage?.promptTokenCount, output: usage?.candidatesTokenCount, thinking: usage?.thoughtsTokenCount };
    });
  };
  const adviser = (purpose: Purpose, reason: string): Adviser => ({
    mode: 'live', async recommend(input) {
      const response = await generate({ purpose, reason, instruction: recoveryInstruction, schema: responseSchema, text: JSON.stringify(input) });
      try {
        return JSON.parse(response.text) as unknown;
      } catch {
        throw new Error('Gemini returned invalid JSON');
      }
    },
  });
  return { adviser, generate, model: config.model, billing: config.billing };
}

export type LiveGemini = ReturnType<typeof createLiveGemini>;
