import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { parseMimeMessage } from './mail-mime.ts';
import { now, sqlite, transaction } from './store.ts';

export type LocalMailServerOptions = {
  dbPath: string;
  smtpPort?: number;
  imapPort?: number;
  username?: string;
  password?: string;
};

export type StoredMailMessage = {
  mailbox: string;
  uid: number;
  uidValidity: number;
  messageId: string;
  sender: string;
  recipients: string;
  subject: string;
  receivedAt: string;
  raw: Buffer;
};

function unquoteImapArg(raw: string): string {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return t;
}

function splitImapArgs(rest: string): string[] {
  const args: string[] = [];
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let val = '"';
      i++;
      while (i < rest.length) {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          val += rest[i]! + rest[i + 1]!;
          i += 2;
          continue;
        }
        val += rest[i]!;
        if (rest[i] === '"') { i++; break; }
        i++;
      }
      args.push(val);
    } else {
      const start = i;
      while (i < rest.length && rest[i] !== ' ') i++;
      args.push(rest.slice(start, i));
    }
  }
  return args;
}

/**
 * Isolated loopback-only RFC 5321 SMTP + RFC 3501 IMAP4rev1 test server backed by SQLite.
 * Preserves mailboxes, UIDVALIDITY, and messages across process restarts.
 */
export class LocalMailServer {
  readonly db: DatabaseSync;
  readonly username: string;
  readonly password: string;
  private smtpServer?: net.Server;
  private imapServer?: net.Server;
  private readonly sockets = new Set<net.Socket>();
  smtpPort = 0;
  imapPort = 0;

  constructor(options: LocalMailServerOptions) {
    if (options.dbPath !== ':memory:') mkdirSync(dirname(options.dbPath), { recursive: true });
    this.db = sqlite(options.dbPath);
    this.username = options.username ?? 'fp-mail-user';
    this.password = options.password ?? 'fp-local-mail-pass';
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mailboxes (
        name TEXT PRIMARY KEY,
        uid_validity INTEGER NOT NULL,
        next_uid INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS messages (
        mailbox TEXT NOT NULL REFERENCES mailboxes(name),
        uid INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        recipients TEXT NOT NULL,
        subject TEXT NOT NULL,
        received_at TEXT NOT NULL,
        raw BLOB NOT NULL,
        PRIMARY KEY (mailbox, uid)
      );
    `);
    this.ensureMailbox('INBOX');
    this.ensureMailbox('Notifications');
    this.ensureMailbox('Archive');
  }

  private ensureMailboxRaw(name: string): { name: string; uidValidity: number; nextUid: number } {
    const existing = this.db.prepare('SELECT name, uid_validity, next_uid FROM mailboxes WHERE name=?').get(name);
    if (existing) {
      return {
        name: String(existing.name),
        uidValidity: Number(existing.uid_validity),
        nextUid: Number(existing.next_uid),
      };
    }
    const uidValidity = Math.floor(Date.now() / 1000);
    this.db.prepare('INSERT INTO mailboxes (name, uid_validity, next_uid) VALUES (?,?,1)').run(name, uidValidity);
    return { name, uidValidity, nextUid: 1 };
  }

  ensureMailbox(name: string): { name: string; uidValidity: number; nextUid: number } {
    return transaction(this.db, () => this.ensureMailboxRaw(name));
  }

  rotateUidValidity(mailbox = 'INBOX'): number {
    return transaction(this.db, () => {
      const current = this.ensureMailboxRaw(mailbox);
      const nextValidity = current.uidValidity + 1;
      this.db.prepare('UPDATE mailboxes SET uid_validity=? WHERE name=?').run(nextValidity, mailbox);
      return nextValidity;
    });
  }

  storeMessage(mailbox: string, sender: string, recipients: string[], raw: Buffer): StoredMailMessage {
    const parsed = parseMimeMessage(raw);
    return transaction(this.db, () => {
      const box = this.ensureMailboxRaw(mailbox);
      const uid = box.nextUid;
      const receivedAt = now();
      const recipientStr = recipients.join(', ');
      this.db.prepare(
        'INSERT INTO messages (mailbox, uid, message_id, sender, recipients, subject, received_at, raw) VALUES (?,?,?,?,?,?,?,?)',
      ).run(mailbox, uid, parsed.messageId, sender || parsed.fromAddress, recipientStr, parsed.subject, receivedAt, raw);
      this.db.prepare('UPDATE mailboxes SET next_uid=? WHERE name=?').run(uid + 1, mailbox);
      return {
        mailbox,
        uid,
        uidValidity: box.uidValidity,
        messageId: parsed.messageId,
        sender: sender || parsed.fromAddress,
        recipients: recipientStr,
        subject: parsed.subject,
        receivedAt,
        raw,
      };
    });
  }

  listMessages(mailbox = 'INBOX'): StoredMailMessage[] {
    const box = this.ensureMailbox(mailbox);
    return this.db.prepare('SELECT * FROM messages WHERE mailbox=? ORDER BY uid ASC').all(mailbox).map(row => ({
      mailbox: String(row.mailbox),
      uid: Number(row.uid),
      uidValidity: box.uidValidity,
      messageId: String(row.message_id),
      sender: String(row.sender),
      recipients: String(row.recipients),
      subject: String(row.subject),
      receivedAt: String(row.received_at),
      raw: Buffer.from(row.raw as Uint8Array),
    }));
  }

  private resolveTargetMailbox(recipients: string[]): string {
    const first = (recipients[0] ?? '').toLowerCase();
    if (first.startsWith('alerts@') || first.startsWith('notifications@') || first.startsWith('notify@')) {
      return 'Notifications';
    }
    return 'INBOX';
  }

  private trackSocket(socket: net.Socket) {
    this.sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => this.sockets.delete(socket));
  }

  private handleSmtp(socket: net.Socket) {
    this.trackSocket(socket);
    let buf = '';
    let inData = false;
    let dataLines: string[] = [];
    let mailFrom = '';
    let rcptTo: string[] = [];
    let authed = false;
    const write = (line: string) => { if (!socket.destroyed) socket.write(`${line}\r\n`); };

    write('220 formpilot.local ESMTP FormPilot Isolated Local Mail');

    socket.on('data', chunk => {
      buf += chunk.toString('latin1');
      while (true) {
        const idx = buf.indexOf('\r\n');
        const lfIdx = idx === -1 ? buf.indexOf('\n') : -1;
        const cut = idx !== -1 ? idx : lfIdx;
        if (cut === -1) break;
        const line = buf.slice(0, cut);
        buf = buf.slice(cut + (idx !== -1 ? 2 : 1));

        if (inData) {
          if (line === '.') {
            inData = false;
            const raw = Buffer.from(dataLines.join('\r\n') + '\r\n', 'latin1');
            const mailbox = this.resolveTargetMailbox(rcptTo);
            this.storeMessage(mailbox, mailFrom, rcptTo, raw);
            mailFrom = '';
            rcptTo = [];
            dataLines = [];
            write('250 2.0.0 Message accepted for local delivery');
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ') || upper === 'EHLO' || upper.startsWith('HELO ') || upper === 'HELO') {
          write('250-formpilot.local');
          write('250-SIZE 15728640');
          write('250-AUTH PLAIN');
          write('250 8BITMIME');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const b64 = line.slice('AUTH PLAIN '.length).trim();
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          const parts = decoded.split('\0');
          const user = parts[1] ?? '';
          const pass = parts[2] ?? '';
          if (user === this.username && pass === this.password) {
            authed = true;
            write('235 2.7.0 Authentication successful');
          } else {
            write('535 5.7.8 Authentication credentials invalid');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          const addr = line.slice('MAIL FROM:'.length).trim().replace(/^<|>$/g, '');
          mailFrom = addr;
          rcptTo = [];
          write('250 2.1.0 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          const addr = line.slice('RCPT TO:'.length).trim().replace(/^<|>$/g, '');
          rcptTo.push(addr);
          write('250 2.1.5 OK');
        } else if (upper === 'DATA') {
          if (!rcptTo.length) {
            write('503 5.5.1 Need RCPT command');
          } else {
            inData = true;
            dataLines = [];
            write('354 End data with <CR><LF>.<CR><LF>');
          }
        } else if (upper === 'RSET') {
          mailFrom = '';
          rcptTo = [];
          inData = false;
          dataLines = [];
          write('250 2.0.0 Reset OK');
        } else if (upper === 'NOOP') {
          write('250 2.0.0 OK');
        } else if (upper === 'QUIT') {
          write('221 2.0.0 Bye');
          socket.end();
        } else {
          void authed;
          write('502 5.5.1 Command not implemented');
        }
      }
    });
  }

  private handleImap(socket: net.Socket) {
    this.trackSocket(socket);
    let buf = '';
    let authed = false;
    let selectedMailbox: string | undefined;
    const write = (line: string) => { if (!socket.destroyed) socket.write(`${line}\r\n`); };

    write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] FormPilot Isolated Local IMAP4rev1 Ready');

    socket.on('data', chunk => {
      buf += chunk.toString('latin1');
      while (true) {
        const idx = buf.indexOf('\r\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const space = line.indexOf(' ');
        if (space <= 0) continue;
        const tag = line.slice(0, space);
        const rest = line.slice(space + 1).trim();
        const cmdEnd = rest.indexOf(' ');
        const cmd = (cmdEnd === -1 ? rest : rest.slice(0, cmdEnd)).toUpperCase();
        const argStr = cmdEnd === -1 ? '' : rest.slice(cmdEnd + 1).trim();

        if (cmd === 'CAPABILITY') {
          write('* CAPABILITY IMAP4rev1');
          write(`${tag} OK CAPABILITY completed`);
        } else if (cmd === 'NOOP') {
          write(`${tag} OK NOOP completed`);
        } else if (cmd === 'LOGOUT') {
          write('* BYE FormPilot Local IMAP closing');
          write(`${tag} OK LOGOUT completed`);
          socket.end();
        } else if (cmd === 'LOGIN') {
          const args = splitImapArgs(argStr);
          const user = unquoteImapArg(args[0] ?? '');
          const pass = unquoteImapArg(args[1] ?? '');
          if (user === this.username && pass === this.password) {
            authed = true;
            write(`${tag} OK LOGIN completed`);
          } else {
            write(`${tag} NO LOGIN failed: invalid credentials`);
          }
        } else if (!authed) {
          write(`${tag} NO Authenticate first`);
        } else if (cmd === 'LIST') {
          const boxes = this.db.prepare('SELECT name FROM mailboxes ORDER BY name').all();
          for (const box of boxes) {
            write(`* LIST (\\HasNoChildren) "/" "${String(box.name)}"`);
          }
          write(`${tag} OK LIST completed`);
        } else if (cmd === 'SELECT' || cmd === 'EXAMINE') {
          const folder = unquoteImapArg(argStr) || 'INBOX';
          const box = this.db.prepare('SELECT name, uid_validity, next_uid FROM mailboxes WHERE lower(name)=lower(?)').get(folder);
          if (!box) {
            write(`${tag} NO Mailbox does not exist`);
          } else {
            selectedMailbox = String(box.name);
            const countRow = this.db.prepare('SELECT count(*) AS c FROM messages WHERE mailbox=?').get(selectedMailbox);
            const count = Number(countRow?.c ?? 0);
            write(`* ${count} EXISTS`);
            write(`* OK [UIDVALIDITY ${Number(box.uid_validity)}] UIDs valid`);
            write(`* OK [UIDNEXT ${Number(box.next_uid)}] Predicted next UID`);
            write(`${tag} OK [${cmd === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] ${cmd} completed`);
          }
        } else if (cmd === 'UID') {
          if (!selectedMailbox) {
            write(`${tag} NO Select or examine a mailbox first`);
            continue;
          }
          const subEnd = argStr.indexOf(' ');
          const subCmd = (subEnd === -1 ? argStr : argStr.slice(0, subEnd)).toUpperCase();
          const subArgs = subEnd === -1 ? '' : argStr.slice(subEnd + 1).trim();
          if (subCmd === 'SEARCH') {
            let minUid = 1;
            let maxUid = Number.MAX_SAFE_INTEGER;
            const rangeMatch = /^UID\s+(\d+):(\d+|\*)$/i.exec(subArgs);
            if (rangeMatch) {
              minUid = Number(rangeMatch[1]);
              if (rangeMatch[2] !== '*') maxUid = Number(rangeMatch[2]);
            }
            const rows = this.db.prepare('SELECT uid FROM messages WHERE mailbox=? AND uid>=? AND uid<=? ORDER BY uid ASC')
              .all(selectedMailbox, minUid, maxUid);
            const uids = rows.map(r => Number(r.uid));
            write(uids.length ? `* SEARCH ${uids.join(' ')}` : '* SEARCH');
            write(`${tag} OK UID SEARCH completed`);
          } else if (subCmd === 'FETCH') {
            const m = /^(\d+)\s+/.exec(subArgs);
            if (!m) {
              write(`${tag} BAD Invalid UID FETCH syntax`);
              continue;
            }
            const uid = Number(m[1]);
            const row = this.db.prepare('SELECT uid, raw FROM messages WHERE mailbox=? AND uid=?').get(selectedMailbox, uid);
            if (row) {
              const raw = Buffer.from(row.raw as Uint8Array);
              const seqRow = this.db.prepare('SELECT count(*) AS seq FROM messages WHERE mailbox=? AND uid<=?').get(selectedMailbox, uid);
              const seq = Number(seqRow?.seq ?? 1);
              socket.write(`* ${seq} FETCH (UID ${uid} BODY[] {${raw.length}}\r\n`);
              socket.write(raw);
              socket.write(')\r\n');
            }
            write(`${tag} OK UID FETCH completed`);
          } else {
            write(`${tag} BAD Unsupported UID subcommand`);
          }
        } else {
          write(`${tag} BAD Unsupported command`);
        }
      }
    });
  }

  async start(smtpPort = 0, imapPort = 0): Promise<{ smtpPort: number; imapPort: number }> {
    this.smtpServer = net.createServer(socket => this.handleSmtp(socket));
    this.imapServer = net.createServer(socket => this.handleImap(socket));

    await new Promise<void>((resolve, reject) => {
      this.smtpServer!.once('error', reject).listen(smtpPort, '127.0.0.1', () => {
        const addr = this.smtpServer!.address();
        this.smtpPort = typeof addr === 'object' && addr ? addr.port : smtpPort;
        resolve();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.imapServer!.once('error', reject).listen(imapPort, '127.0.0.1', () => {
        const addr = this.imapServer!.address();
        this.imapPort = typeof addr === 'object' && addr ? addr.port : imapPort;
        resolve();
      });
    });

    return { smtpPort: this.smtpPort, imapPort: this.imapPort };
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await Promise.all([
      this.smtpServer ? new Promise<void>(r => this.smtpServer!.close(() => r())) : Promise.resolve(),
      this.imapServer ? new Promise<void>(r => this.imapServer!.close(() => r())) : Promise.resolve(),
    ]);
    this.db.close();
  }
}

export function loadOrCreateLocalMailCredentials(dataDir: string): { username: string; password: string } {
  mkdirSync(dataDir, { recursive: true });
  const envPath = join(dataDir, '.local-mail.env');
  if (existsSync(envPath)) {
    const parsed = parseEnv(readFileSync(envPath, 'utf8'));
    if (parsed.LOCAL_MAIL_USER && parsed.LOCAL_MAIL_PASSWORD) {
      return { username: parsed.LOCAL_MAIL_USER, password: parsed.LOCAL_MAIL_PASSWORD };
    }
  }
  const username = 'fp-local-mail';
  const password = randomBytes(16).toString('hex');
  writeFileSync(envPath, `LOCAL_MAIL_USER=${username}\nLOCAL_MAIL_PASSWORD=${password}\n`, 'utf8');
  return { username, password };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dataDir = resolve(process.env.FORMPILOT_DATA_DIR ?? join(resolve(import.meta.dirname, '../..'), 'var', 'local-mail'));
  const creds = loadOrCreateLocalMailCredentials(dataDir);
  const smtpPort = Number(process.env.FORMPILOT_LOCAL_SMTP_PORT ?? 3025);
  const imapPort = Number(process.env.FORMPILOT_LOCAL_IMAP_PORT ?? 3143);
  const server = new LocalMailServer({
    dbPath: join(dataDir, 'local-mail.sqlite'),
    username: creds.username,
    password: creds.password,
  });
  const bound = await server.start(smtpPort, imapPort);
  console.log(`FormPilot Isolated Local Mail Server listening on 127.0.0.1 (SMTP:${bound.smtpPort}, IMAP:${bound.imapPort})`);
  const stop = () => { void server.close().finally(() => process.exit(0)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
