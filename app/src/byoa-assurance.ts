import { z } from 'zod';
import type { ApplicationProfileContract } from './contracts.ts';

export const assuranceRequestSchema = z.strictObject({
  version: z.literal(1),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});
export type AssuranceRequest = z.infer<typeof assuranceRequestSchema>;
export type ExecutionEnvironment = 'trusted-local-attended' | 'trusted-attended-https' | 'hosted-unavailable';
export function executionEnvironment(profile: ApplicationProfileContract): ExecutionEnvironment {
  if (profile.deploymentMode === 'attended-https') return 'trusted-attended-https';
  return profile.deploymentMode === 'hosted-https' ||
    [...profile.origins, ...(profile.staticAssetOrigins ?? [])].some(origin => new URL(origin).protocol !== 'http:')
    ? 'hosted-unavailable' : 'trusted-local-attended';
}

// The administrator supplies this evidence after reviewing a specific native create handler.
// A redirect is observed at the broker. The browser never receives or follows it.
export const normalAcknowledgementSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('committed-record-redirect'),
  status: z.union([z.literal(302), z.literal(303)]),
  locationTemplate: z.string().regex(/^\/(?!\/)[a-zA-Z0-9_/.-]+\?(?:\w+=[a-zA-Z0-9_-]+&){0,4}\w+=[{]id[}]$/).max(200),
  detailPathTemplate: z.string().min(1).max(200),
  requiredInvariants: z.record(z.string().min(1).max(80), z.string().min(1).max(160))
    .refine(value => Object.keys(value).length > 0),
  expiresAt: z.iso.datetime(),
});
export type NormalAcknowledgement = z.infer<typeof normalAcknowledgementSchema>;

export const uniquenessEvidenceSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(['tenant-scoped-unique-index', 'tenant-exclusive-writer']),
  constraint: z.string().trim().min(1).max(200),
});
export type UniquenessEvidence = z.infer<typeof uniquenessEvidenceSchema>;

export type ObservedAcknowledgement = {
  status: number;
  recordId?: string;
  locationDigest?: string;
  discrepancy?: string;
};

export type ByoaAssurance = {
  version: 1;
  requested: AssuranceRequest['level'];
  demonstrated: AssuranceRequest['level'];
  qualificationDigest: string;
};

export type SubmissionOutcome = 'verified-normal' | 'verified-correlated';

export const reconciliationDisposition = z.enum(['matching-record-observed', 'no-match-observed', 'escalated']);
export type HumanReconciliation = {
  disposition: z.infer<typeof reconciliationDisposition>;
  explanation: string;
  actor: 'local-employee';
  at: string;
};
