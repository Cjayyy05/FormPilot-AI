import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

export const model = 'gemini-3.8-flash';

export function proofProject() {
  const local = resolve(import.meta.dirname, '../../../../../.env');
  const profile = existsSync(local) ? parseEnv(readFileSync(local, 'utf8')) : {};
  const key = (profile.GEMINI_API_KEY || profile.GOOGLE_API_KEY || '').trim();
  return { key, billing: profile.GEMINI_BILLING_MODE === 'paid' ? 'paid-configured' : 'unverified' };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const project = proofProject();
  const common = { model, billing: project.billing, credentialPresent: Boolean(project.key), generativeAttempts: 0 };
  if (!project.key) console.log(JSON.stringify(common));
  else {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}`, {
        method: 'GET', headers: { 'x-goog-api-key': project.key }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      const meta = response.ok ? await response.json() : {};
      console.log(JSON.stringify({ ...common, httpStatus: response.status, exactModel: meta.name === `models/${model}`,
        generationAdvertised: Array.isArray(meta.supportedGenerationMethods) && meta.supportedGenerationMethods.includes('generateContent'),
        version: typeof meta.version === 'string' && /^[\w.-]{1,30}$/.test(meta.version) ? meta.version : undefined,
        inputTokenLimit: Number.isSafeInteger(meta.inputTokenLimit) ? meta.inputTokenLimit : undefined,
        outputTokenLimit: Number.isSafeInteger(meta.outputTokenLimit) ? meta.outputTokenLimit : undefined }));
    } catch {
      console.log(JSON.stringify({ ...common, transportUnavailable: true }));
    }
  }
}
