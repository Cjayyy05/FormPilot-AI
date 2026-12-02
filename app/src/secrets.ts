import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Local per-dataDir AES-256-GCM vault for mailbox/SMTP credentials.
 * Plaintext secrets are never stored in SQLite, logs, screenshots, or API responses.
 */
export class CredentialVault {
  private readonly key: Buffer;

  constructor(dataDir: string, explicitKey?: Buffer) {
    if (explicitKey) {
      if (explicitKey.length !== 32) throw new Error('Vault key must be 32 bytes.');
      this.key = explicitKey;
      return;
    }
    const keyPath = join(dataDir, '.vault.key');
    mkdirSync(dirname(keyPath), { recursive: true });
    if (existsSync(keyPath)) {
      const hex = readFileSync(keyPath, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length !== 32) throw new Error('Stored local vault key is invalid.');
      this.key = buf;
    } else {
      const generated = randomBytes(32);
      writeFileSync(keyPath, generated.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
      try {
        chmodSync(keyPath, 0o600);
      } catch {
        // Windows ACLs govern file access; ignore POSIX chmod failures.
      }
      this.key = generated;
    }
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decrypt(encoded: string): string {
    const parts = encoded.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Stored credential format is invalid.');
    const iv = Buffer.from(parts[1]!, 'base64');
    const tag = Buffer.from(parts[2]!, 'base64');
    const ciphertext = Buffer.from(parts[3]!, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}
