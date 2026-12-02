import { z } from 'zod';
import { digest } from './invoice.ts';
export const espoOrigin = 'http://127.0.0.1:8188';
export const leadUrl = espoOrigin + '/#Lead/create';
const text = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const leadSchema = z.strictObject({
  firstName: text,
  lastName: text,
  accountName: text,
  emailAddress: z.email().max(160),
  phoneNumber: z.string().regex(/^\+1[2-9]\d{9}$/),
  description: text,
});
export type Lead = z.infer<typeof leadSchema>;
export type LeadDraft = { id: string; version: number; hash: string; payload: Lead };
export const leadIdentity = (input: Lead) =>
  digest([input.firstName, input.lastName, input.accountName, input.emailAddress].map((v) => v.trim().toLowerCase()));
export function expectedEnvelope(input: Lead, operatorId: string) {
  return {
    ...input,
    name: input.firstName + ' ' + input.lastName,
    status: 'New',
    assignedUserId: operatorId,
    assignedUserName: 'FormPilot fp-lead-operator',
    salutationName: null,
    emailAddressData: [
      {
        emailAddress: input.emailAddress,
        primary: true,
        optOut: false,
        invalid: false,
        lower: input.emailAddress.toLowerCase(),
      },
    ],
    emailAddressIsOptedOut: false,
    emailAddressIsInvalid: false,
    phoneNumberData: [{ phoneNumber: input.phoneNumber, primary: true, type: 'Mobile', optOut: false, invalid: false }],
    phoneNumberIsOptedOut: false,
    phoneNumberIsInvalid: false,
    title: null,
    website: null,
    addressPostalCode: null,
    addressStreet: null,
    addressState: null,
    addressCity: null,
    addressCountry: null,
    source: null,
    opportunityAmount: null,
    opportunityAmountCurrency: null,
    campaignName: null,
    campaignId: null,
    industry: null,
    teamsIds: [],
    teamsNames: {},
  };
}
