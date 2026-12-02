import net from 'node:net';
import tls from 'node:tls';
import { isLoopbackHost } from './secrets.ts';

export type SmtpSecurity = 'smtps' | 'starttls' | 'local-plain';

export type SmtpConfig = {
  host: string;
  port: number;
  security: SmtpSecurity;
  username?: string;
  password?: string;
  isLocalTest?: boolean;
  timeoutMs?: number;
};

export function assertSmtpTransportPolicy(config: SmtpConfig) {
  const loopback = isLoopbackHost(config.host);
  if (!loopback) {
    if (process.env.FORMPILOT_ALLOW_EXTERNAL_SMTP !== '1') {
      throw new Error('External SMTP delivery requires separate owner authorization (FORMPILOT_ALLOW_EXTERNAL_SMTP=1).');
    }
    if (config.security === 'local-plain') {
      throw new Error('External SMTP connections require TLS (SMTPS or STARTTLS).');
    }
  } else if (config.security === 'local-plain' && !config.isLocalTest) {
    throw new Error('Unencrypted SMTP is restricted to explicitly configured isolated local test servers.');
  }
}

function sanitizeAddress(addr: string): string {
  const trimmed = addr.trim();
  if (!trimmed || /[\r\n<>]/.test(trimmed) || !trimmed.includes('@')) {
    throw new Error('Invalid email address for SMTP delivery.');
  }
  return trimmed;
}

/**
 * Standards-based RFC 5321 SMTP client over Node.js TCP/TLS sockets.
 */
export class SmtpClient {
  private readonly config: SmtpConfig;

  constructor(config: SmtpConfig) {
    assertSmtpTransportPolicy(config);
    this.config = config;
  }

  async sendRaw(params: { from: string; to: string; raw: Buffer }): Promise<{ deliveryScope: 'local' | 'external' }> {
    const from = sanitizeAddress(params.from);
    const to = sanitizeAddress(params.to);
    const timeoutMs = this.config.timeoutMs ?? 12_000;
    const isLoopback = isLoopbackHost(this.config.host);

    let socket: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
      const onErr = (err: Error) => reject(new Error(`SMTP connection failed: ${err.message}`));
      if (this.config.security === 'smtps') {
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

    let buf = '';
    let socketErr: Error | undefined;
    let closed = false;
    const waiters: (() => void)[] = [];
    const notify = () => { for (const fn of waiters.splice(0)) fn(); };
    const attach = (s: net.Socket | tls.TLSSocket) => {
      s.on('data', chunk => { buf += chunk.toString('latin1'); notify(); });
      s.on('error', err => { socketErr = err; notify(); });
      s.on('close', () => { closed = true; notify(); });
    };
    attach(socket);

    const readResponse = async (): Promise<{ code: number; lines: string[] }> => {
      const lines: string[] = [];
      while (true) {
        const idx = buf.indexOf('\r\n');
        if (idx === -1) {
          if (socketErr) throw socketErr;
          if (closed) throw new Error('SMTP connection closed unexpectedly.');
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('SMTP response timed out.')), timeoutMs);
            waiters.push(() => { clearTimeout(timer); resolve(); });
          });
          continue;
        }
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        lines.push(line);
        if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
          return { code: Number(line.slice(0, 3)), lines };
        }
      }
    };

    const writeLine = (line: string) =>
      new Promise<void>((resolve, reject) => socket.write(`${line}\r\n`, err => (err ? reject(err) : resolve())));

    const expect = async (allowed: number[], cmd?: string) => {
      if (cmd !== undefined) await writeLine(cmd);
      const res = await readResponse();
      if (!allowed.includes(res.code)) {
        throw new Error(`SMTP error (${res.code}): ${(res.lines.at(-1) ?? '').slice(0, 180)}`);
      }
      return res;
    };

    try {
      await expect([220]);
      await expect([250], 'EHLO formpilot.local');

      if (this.config.security === 'starttls') {
        await expect([220], 'STARTTLS');
        const rawSocket = socket as net.Socket;
        rawSocket.removeAllListeners('data');
        rawSocket.removeAllListeners('error');
        rawSocket.removeAllListeners('close');
        socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
          const s = tls.connect({
            socket: rawSocket,
            servername: this.config.host,
            rejectUnauthorized: !isLoopback,
          }, () => resolve(s));
          s.once('error', reject);
        });
        attach(socket);
        await expect([250], 'EHLO formpilot.local');
      }

      if (this.config.username && this.config.password) {
        const token = Buffer.from(`\0${this.config.username}\0${this.config.password}`, 'utf8').toString('base64');
        await expect([235], `AUTH PLAIN ${token}`);
      }

      await expect([250], `MAIL FROM:<${from}>`);
      await expect([250, 251], `RCPT TO:<${to}>`);
      await expect([354], 'DATA');

      // RFC 5321 dot-stuffing and CRLF normalization
      const normalized = params.raw.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
      const payload = normalized.endsWith('\r\n') ? `${normalized}.\r\n` : `${normalized}\r\n.\r\n`;
      await new Promise<void>((resolve, reject) => socket.write(payload, 'latin1', err => (err ? reject(err) : resolve())));
      await expect([250]);
      await expect([221], 'QUIT').catch(() => {});
      return { deliveryScope: isLoopback ? 'local' : 'external' };
    } finally {
      socket.destroy();
    }
  }
}
