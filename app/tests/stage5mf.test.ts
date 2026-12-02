import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { Request } from 'playwright';
import { applicationProfileSchema, consequentialBoundaryContractSchema } from '../src/contracts.ts';
import { ByoaRegistry } from '../src/byoa-registry.ts';
import { authorizeByoaRedirect, isPrivateOrSpecialIp, parseHeldRequestPayload, validateEgressDestination, validateHeldPayload } from '../src/byoa-network.ts';

const profile = applicationProfileSchema.parse({
  id: 'synthetic-review', displayName: 'Synthetic review lab', deploymentMode: 'loopback-lab',
  origins: ['http://127.0.0.1:48131'],
  allowedRoutes: [
    { id: 'sign-in', pathPattern: '/sign-in', methods: ['POST'], requestClass: 'auth', allowRedirectTo: ['/ready', '/private'] },
    { id: 'ready', pathPattern: '/ready', methods: ['GET'], requestClass: 'read-navigation' },
    { id: 'write', pathPattern: '/create', methods: ['POST'], requestClass: 'consequential-write', allowRedirectTo: ['/ready'] },
    { id: 'private', pathPattern: '/private', methods: ['GET'], requestClass: 'read-navigation', purpose: 'operator' },
  ],
  tenantMarker: { expectedTenant: 'Synthetic lab' },
  pageLandmarks: [{ pageId: 'ready', label: 'Ready', pathPattern: '/ready' }],
  operatorRole: { roleName: 'Synthetic operator', canWrite: true },
  supportTier: 'verified-submission-eligible',
});

test('Stage 5M-F address normalization and injected resolver fail closed', async () => {
  for (const address of ['127.0.0.1', '0.0.0.0', '10.0.0.1', '192.0.2.1', '198.18.0.1',
    '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '3fff::1']) {
    assert.equal(isPrivateOrSpecialIp(address).restricted, true, address);
  }
  assert.equal(isPrivateOrSpecialIp('2606:4700::1111').restricted, false);
  const hosted = { ...profile, deploymentMode: 'hosted-https' as const, origins: ['https://review.test'] };
  const resolveHost = async () => [{ address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }];
  assert.equal((await validateEgressDestination(hosted, 'https', 'review.test', 443, { resolveHost })).allowed, false);
  assert.equal((await validateEgressDestination(hosted, 'https', 'review.test', 0, { resolveHost })).allowed, false);
  assert.equal((await validateEgressDestination(hosted, 'https', 'review.test', 443, {
    resolveHost: async () => [{ address: '93.184.216.34', family: 6 }],
  })).allowed, false);
  const checked = await validateEgressDestination(hosted, 'https', 'review.test', 443, {
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(checked.allowed && checked.connectIp, '93.184.216.34');
});

test('Stage 5M-F redirect policy authorizes only declared same-origin read destinations', () => {
  const login = new URL('/sign-in', profile.origins[0]);
  assert.equal(authorizeByoaRedirect(profile, 'reader', 'auth', login, 'POST', 303, '/ready'), true);
  for (const destination of ['/private', '/unlisted', '/ready?scope=other', 'http://127.0.0.1:48132/ready']) {
    assert.equal(authorizeByoaRedirect(profile, 'reader', 'auth', login, 'POST', 303, destination), false);
  }
  assert.equal(authorizeByoaRedirect(profile, 'operator', 'prepare', login, 'POST', 303, '/ready'), false);
  assert.equal(authorizeByoaRedirect(profile, 'operator', 'auth', login, 'POST', 307, '/ready'), false);
  assert.equal(authorizeByoaRedirect(profile, 'operator', 'submit', new URL('/create', login), 'POST', 303, '/ready'), false);
});

test('Stage 5M-F held payload rejects duplicate keys, extra empty fields and wrong media type', async () => {
  const boundary = consequentialBoundaryContractSchema.parse({
    actionName: 'Create', expectedMethod: 'POST', expectedPathPattern: '/create', triggerSelector: '#create',
    payloadFormat: 'json', fieldMappings: { reference: 'reference' }, fixedPayloadFields: { operation: 'create' },
  });
  const request = (raw: string, mediaType = 'application/json') => ({
    url: () => profile.origins[0] + '/create',
    headers: () => ({ 'content-type': mediaType }),
    postDataBuffer: () => Buffer.from(raw),
    method: () => 'POST',
  } as unknown as Request);
  const good = await parseHeldRequestPayload(request('{"reference":"synthetic","operation":"create"}'), boundary);
  assert.equal(validateHeldPayload(good, boundary, { reference: 'synthetic' }).ok, true);
  const duplicate = await parseHeldRequestPayload(request('{"reference":"synthetic","reference":"synthetic","operation":"create"}'), boundary);
  assert.deepEqual(duplicate.duplicateKeys, ['reference']);
  assert.equal(validateHeldPayload(duplicate, boundary, { reference: 'synthetic' }).ok, false);
  const emptyExtra = await parseHeldRequestPayload(request('{"reference":"synthetic","operation":"create","unexpected":""}'), boundary);
  assert.equal(validateHeldPayload(emptyExtra, boundary, { reference: 'synthetic' }).ok, false);
  await assert.rejects(parseHeldRequestPayload(request('{}', 'text/plain'), boundary), /content type/);
});

test('Stage 5M-F qualification evidence is required and invalidated by profile changes and revocation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const registry = new ByoaRegistry(db);
    const registered = registry.register({ ...profile, qualificationStatus: 'offline-qualified' });
    assert.equal(registered.qualificationStatus, 'unqualified');
    assert.equal(registry.qualification(registered, 'workflow', 1, 'definition'), undefined);
    registry.saveQualification(registered, 'workflow', 1, 'definition', {
      dryRunId: 'dry', heldPayloadHash: 'held', semanticPolicyHash: 'semantic', readerProofHash: 'reader', seedRecordId: 'seed',
    });
    assert.equal(registry.qualification(registered, 'workflow', 1, 'definition')?.dryRunId, 'dry');
    assert.equal(registry.qualification(registered, 'workflow', 1, 'edited-definition'), undefined);
    const updated = registry.update(registered.id, registered.revision, { ...registered, displayName: 'Updated review lab' });
    assert.equal(registry.qualification(registered, 'workflow', 1, 'definition'), undefined);
    registry.revoke(updated.id);
    assert.equal(registry.qualification(updated, 'workflow', 1, 'definition'), undefined);
  } finally {
    db.close();
  }
});
