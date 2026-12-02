// Administrative setup only. Credentials stay in the ignored lab directory.
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { join } from 'node:path';
const dir = join(import.meta.dirname, '../var/stage5j-espocrm');
const secrets = parseEnv(await readFile(join(dir, '.env'), 'utf8'));
const origin = 'http://127.0.0.1:8188';
const title = await (await fetch(origin, { redirect: 'error' })).text();
if (!title.includes('<title>FormPilot Lead Lab</title>')) throw new Error('Unexpected target.');
const basic = (user: string, password: string) => 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
async function api(path: string, body?: object, auth = basic('fp-admin', secrets.FP_ESPO_ADMIN!)) {
  const response = await fetch(origin + '/api/v1/' + path, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    method: body ? 'POST' : 'GET',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error('Identity setup ' + path.split('?')[0] + ' HTTP ' + response.status);
  return response.json();
}
async function ensure(entity: 'Role' | 'User', key: string, name: string, payload: object) {
  const query = new URLSearchParams({
    'where[0][type]': 'equals',
    'where[0][attribute]': key,
    'where[0][value]': name,
  });
  const found = await api(entity + '?' + query);
  if (found.total === 1 && found.list[0][key] === name) return found.list[0];
  if (found.total !== 0) throw new Error('Conflicting lab identity.');
  return api(entity, { ...payload, [key]: name });
}
const credentials = join(dir, '.identities.env');
let local;
try {
  local = parseEnv(await readFile(credentials, 'utf8'));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  const values = 'OPERATOR=' + secrets.FP_ESPO_OPERATOR + '\nVERIFIER=' + randomBytes(32).toString('hex') + '\n';
  await writeFile(credentials, values, { flag: 'wx' });
  local = parseEnv(values);
}
for (const [account, password, create] of [
  ['fp-lead-operator', local.OPERATOR, 'yes'],
  ['fp-lead-reader', local.VERIFIER, 'no'],
] as const) {
  const role = await ensure('Role', 'name', account, {
    data: { Lead: { create, read: 'all', edit: 'no', delete: 'no', stream: 'no' } },
    exportPermission: 'no',
    massUpdatePermission: 'no',
  });
  await ensure('User', 'userName', account, {
    firstName: 'FormPilot',
    lastName: account,
    type: 'regular',
    isActive: true,
    password,
    passwordConfirm: password,
    rolesIds: [role.id],
    sendAccessInfo: false,
  });
  const auth = basic(account, password!);
  const me = await api('App/user', undefined, auth);
  if (me.user?.userName !== account || me.user.type !== 'regular') throw new Error('Unexpected CRM identity.');
  const acl = me.acl?.table?.Lead;
  if (!acl || acl.read !== 'all' || acl.create !== create || acl.edit !== 'no' || acl.delete !== 'no')
    throw new Error('Unexpected lead permissions: ' + JSON.stringify(acl));
  const leads = await api('Lead?maxSize=1&select=id', undefined, auth);
  console.log(account, 'qualified', JSON.stringify(acl), 'visible lead count', leads.total);
}
