import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Approval } from './store.ts';

export const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const distractors = ['customerReference', 'purchaseOrder', 'subtotal', 'remittance'] as const;

export function signApproval(key: Buffer, approval: Approval) {
  const payload = Buffer.from(JSON.stringify(approval)).toString('base64url');
  return `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
}

export function readApproval(key: Buffer, token: string): Approval | undefined {
  const parts = token.split('.');
  if (parts.length !== 2 || token.length > 2000) return;
  const [payload, signature] = parts;
  const expected = createHmac('sha256', key).update(payload).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return;
  try {
    const approval = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Approval;
    if (approval.actor === 'local-employee' && idPattern.test(approval.attempt)) return approval;
  } catch { /* Invalid grant. */ }
}
