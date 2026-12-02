import net from 'node:net';
import tls from 'node:tls';
import { isLoopbackHost } from './secrets.ts';

export type ImapSecurity = 'imaps' | 'starttls' | 'local-plain';

export type ImapConfig = {
  host: string;
  port: number;
  security: ImapSecurity;
  username: string;
  password: string;
  isLocalTest?: boolean;
  timeoutMs?: number;
};

export type ImapMailboxInfo = {
  folder: string;
  uidValidity: number;
  exists: number;
  uidNext: number;
};

function quoteImap(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error('IMAP parameter contains unsupported control characters.');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function assertImapTransportPolicy(config: ImapConfig) {
  const loopback = isLoopbackHost(config.host);
  if (!loopback) {
    if (process.env.FORMPILOT_ALLOW_EXTERNAL_MAIL !== '1') {
      throw new Error('External mailbox access requires separate owner authorization (FORMPILOT_ALLOW_EXTERNAL_MAIL=1).');
    }
    if (config.security === 'local-plain') {
      throw new Error('External mailbox connections require TLS (IMAPS or STARTTLS).');
    }
  } else if (config.security === 'local-plain' && !config.isLocalTest) {
    throw new Error('Unencrypted IMAP is restricted to explicitly configured isolated local test mailboxes.');
  }
}

/**
 * Standards-based RFC 3501 IMAP4rev1 client over Node.js TCP/TLS sockets.
 * Uses read-only EXAMINE and BODY.PEEK[] so messages are never marked seen, moved, or deleted.
 */
export class ImapClient {
  private readonly config: ImapConfig;
  private socket?: net.Socket | tls.TLSSocket;
  private buf: Buffer = Buffer.alloc(0);
  private tagCounter = 0;
  private closed = false;
  private waiters: (() => void)[] = [];
  private socketError?: Error;

  constructor(config: ImapConfig) {
    assertImapTransportPolicy(config);
    this.config = config;
  }

  private notify() {
    const list = this.waiters.splice(0, this.waiters.length);
    for (const fn of list) fn();
  }

  private waitMore(timeoutMs: number): Promise<void> {
    if (this.socketError) return Promise.reject(this.socketError);
    if (this.closed) return Promise.reject(new Error('IMAP connection closed unexpectedly.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onData);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error('IMAP operation timed out.'));
      }, timeoutMs);
      const onData = () => {
        clearTimeout(timer);
        if (this.socketError) reject(this.socketError);
        else resolve();
      };
      this.waiters.push(onData);
    });
  }

  private attachSocket(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.notify();
    });
    socket.on('error', (err: Error) => {
      this.socketError = err;
      this.notify();
    });
    socket.on('close', () => {
      this.closed = true;
      this.notify();
    });
  }

  private async readLine(timeoutMs: number): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf('\r\n');
      if (idx !== -1) {
        const line = this.buf.subarray(0, idx).toString('latin1');
        this.buf = this.buf.subarray(idx + 2);
        return line;
      }
      await this.waitMore(timeoutMs);
    }
  }

  private async readBytes(length: number, timeoutMs: number): Promise<Buffer> {
    while (this.buf.length < length) {
      await this.waitMore(timeoutMs);
    }
    const out = this.buf.subarray(0, length);
    this.buf = this.buf.subarray(length);
    return out;
  }

  private async readCommandResponse(tag: string, timeoutMs: number): Promise<{ lines: string[]; literals: Buffer[]; status: string }> {
    const lines: string[] = [];
    const literals: Buffer[] = [];
    while (true) {
      const line = await this.readLine(timeoutMs);
      const litMatch = /\{(\d+)\}$/.exec(line);
      if (litMatch) {
        const size = Number(litMatch[1]);
        lines.push(line);
        const literal = await this.readBytes(size, timeoutMs);
        literals.push(literal);
        const tail = await this.readLine(timeoutMs);
        if (tail) lines.push(tail);
        continue;
      }
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        const status = rest.split(' ')[0]?.toUpperCase() ?? '';
        if (status !== 'OK') {
          throw new Error(`IMAP command failed: ${rest.slice(0, 180)}`);
        }
        return { lines, literals, status };
      }
      lines.push(line);
    }
  }

  private async command(cmd: string): Promise<{ lines: string[]; literals: Buffer[]; status: string }> {
    if (!this.socket || this.closed) throw new Error('IMAP socket is not connected.');
    const tag = `A${++this.tagCounter}`;
    const timeoutMs = this.config.timeoutMs ?? 12_000;
    await new Promise<void>((resolve, reject) => {
      this.socket!.write(`${tag} ${cmd}\r\n`, err => (err ? reject(err) : resolve()));
    });
    return this.readCommandResponse(tag, timeoutMs);
  }

  async connect(): Promise<void> {
    const timeoutMs = this.config.timeoutMs ?? 12_000;
    const isLoopback = isLoopbackHost(this.config.host);
    const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const onErr = (err: Error) => reject(new Error(`IMAP connection failed: ${err.message}`));
      if (this.config.security === 'imaps') {
        const s = tls.connect({
          host: this.config.host,
          port: this.config.port,
          servername: this.config.host,
          rejectUnauthorized: !isLoopback,
          timeout: timeoutMs,
        }, () => {
          s.off('error', onErr);
          resolve(s);
        });
        s.once('error', onErr);
      } else {
        const s = net.connect({ host: this.config.host, port: this.config.port, timeout: timeoutMs }, () => {
          s.off('error', onErr);
          resolve(s);
        });
        s.once('error', onErr);
      }
    });

    this.attachSocket(socket);
    const greeting = await this.readLine(timeoutMs);
    if (!greeting.startsWith('* OK') && !greeting.startsWith('* PREAUTH')) {
      throw new Error(`Unexpected IMAP greeting: ${greeting.slice(0, 120)}`);
    }

    if (this.config.security === 'starttls') {
      await this.command('STARTTLS');
      const rawSocket = this.socket as net.Socket;
      rawSocket.removeAllListeners('data');
      rawSocket.removeAllListeners('error');
      rawSocket.removeAllListeners('close');
      const upgraded = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({
          socket: rawSocket,
          servername: this.config.host,
          rejectUnauthorized: !isLoopback,
        }, () => resolve(s));
        s.once('error', reject);
      });
      this.attachSocket(upgraded);
    }

    if (!greeting.startsWith('* PREAUTH')) {
      await this.command(`LOGIN ${quoteImap(this.config.username)} ${quoteImap(this.config.password)}`);
    }
  }

  async listFolders(): Promise<string[]> {
    const res = await this.command('LIST "" "*"');
    const folders: string[] = [];
    for (const line of res.lines) {
      const m = /^\* LIST \([^)]*\) (?:"[^"]*"|NIL) (?:"([^"]+)"|(\S+))$/i.exec(line);
      if (m) folders.push((m[1] ?? m[2] ?? '').trim());
    }
    return folders.length ? folders : ['INBOX'];
  }

  async examine(folder: string): Promise<ImapMailboxInfo> {
    const res = await this.command(`EXAMINE ${quoteImap(folder)}`);
    let uidValidity = 1;
    let exists = 0;
    let uidNext = 1;
    for (const line of res.lines) {
      const uv = /\[UIDVALIDITY (\d+)\]/i.exec(line);
      if (uv) uidValidity = Number(uv[1]);
      const ex = /^\* (\d+) EXISTS$/i.exec(line);
      if (ex) exists = Number(ex[1]);
      const un = /\[UIDNEXT (\d+)\]/i.exec(line);
      if (un) uidNext = Number(un[1]);
    }
    return { folder, uidValidity, exists, uidNext };
  }

  async uidSearchAll(): Promise<number[]> {
    const res = await this.command('UID SEARCH ALL');
    const uids: number[] = [];
    for (const line of res.lines) {
      if (line.toUpperCase().startsWith('* SEARCH')) {
        const parts = line.slice(8).trim().split(/\s+/).filter(Boolean);
        for (const p of parts) {
          const n = Number(p);
          if (Number.isInteger(n) && n > 0) uids.push(n);
        }
      }
    }
    return uids.sort((a, b) => a - b);
  }

  async uidSearchSince(afterUid: number): Promise<number[]> {
    const start = Math.max(1, Math.floor(afterUid) + 1);
    const res = await this.command(`UID SEARCH UID ${start}:*`);
    const uids: number[] = [];
    for (const line of res.lines) {
      if (line.toUpperCase().startsWith('* SEARCH')) {
        const parts = line.slice(8).trim().split(/\s+/).filter(Boolean);
        for (const p of parts) {
          const n = Number(p);
          if (Number.isInteger(n) && n > afterUid) uids.push(n);
        }
      }
    }
    return uids.sort((a, b) => a - b);
  }

  async uidFetchRaw(uid: number): Promise<Buffer> {
    const res = await this.command(`UID FETCH ${uid} (UID BODY.PEEK[])`);
    if (!res.literals.length) throw new Error(`IMAP server did not return body literal for UID ${uid}.`);
    return res.literals[0]!;
  }

  async close(): Promise<void> {
    if (!this.socket || this.closed) return;
    try {
      await this.command('LOGOUT');
    } catch {
      // Ignore logout errors on close
    } finally {
      this.socket.destroy();
      this.closed = true;
    }
  }
}
