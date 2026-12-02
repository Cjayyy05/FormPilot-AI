import { z } from 'zod';
import { assetInputSchema } from '../src/snipe-contract.ts';
import { leadSchema } from '../src/lead-contract.ts';
import { presentationSchema } from './stage5j-presentation.ts';
const key = z.string().regex(/^J[0-9]{2}$/);
export const casesSchema = z
  .array(
    z.strictObject({
      id: key,
      presentation: presentationSchema,
      input: z.union([assetInputSchema, leadSchema]),
    }),
  )
  .length(20)
  .superRefine((cases, ctx) => {
    if (new Set(cases.map((c) => c.id)).size !== 20) ctx.addIssue({ code: 'custom', message: 'Duplicate case ID.' });
    for (const target of ['espocrm', 'snipe-it']) {
      const group = cases.filter((c) => c.presentation.target === target);
      if (
        group.length !== 10 ||
        group.some((c) => !(target === 'espocrm' ? leadSchema : assetInputSchema).safeParse(c.input).success)
      )
        ctx.addIssue({ code: 'custom', message: 'Target or input mismatch.' });
    }
  });
export const oracleSchema = z
  .array(
    z.strictObject({
      id: key,
      category: z.enum(['familiar', 'changed', 'blocked']),
      outcome: z.enum(['prepare', 'stop']),
      expected: z.union([assetInputSchema, leadSchema]).nullable(),
      reason: z.string().min(1).max(300),
    }),
  )
  .length(20);
export const manifestSchema = z.strictObject({
  author: z.string().min(1).max(120),
  freeze: z.string().regex(/^[0-9a-f]{40}$/),
  cases: z.string().regex(/^[0-9a-f]{64}$/),
  oracle: z.string().regex(/^[0-9a-f]{64}$/),
});
