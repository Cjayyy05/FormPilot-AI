import { createServer } from 'node:http';
import { request } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import { Socket } from 'node:net';
import { connect, type TLSSocket } from 'node:tls';
import type { Browser, Route } from 'playwright';
import { authorizeByoaRedirect, validateEgressDestination, type ByoaPageGuardController, type EgressAuditEntry } from './byoa-network.ts';
import type { ApplicationProfileContract, RoutePolicy } from './contracts.ts';

type Purpose = 'operator' | 'reader' | 'recorder';
const fixtureHost = 'sandbox.formpilot.test';
const maxResponseBytes = 2 * 1024 * 1024;
const responseTimeoutMs = 10_000;
const securityPolicy = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; worker-src 'none'; connect-src 'none'";

/**
 * This runtime cap is supplied by the offline fixture launcher, never the dashboard.
 * Binding it to the actual listening server prevents this proof from authorizing an external target.
 */
export type AttendedHttpsFixture = Readonly<{
  profileId: string;
  server: HttpsServer;
  ca: string;
  tenant: string;
  operatorAccount: string;
  readerAccount: string;
  queryKeys: Readonly<Record<string, readonly string[]>>;
  audit?: (event: { phase: string; routeId: string; method: string; disposition: 'sent' | 'redirect' | 'denied'; status?: number }) => void;
}>;

export function allowsAttendedFixture(profile: ApplicationProfileContract, fixture?: AttendedHttpsFixture) {
  const bound = fixture?.server.address();
  return Boolean(fixture && fixture.profileId === profile.id && bound && typeof bound !== 'string' &&
    bound.address === '127.0.0.1' && profile.deploymentMode === 'attended-https' &&
    profile.origins.length === 1 && profile.origins[0] === `https://${fixtureHost}:${bound.port}` &&
    !profile.staticAssetOrigins?.length && profile.supportTier === 'preparation-only' &&
    profile.tenantMarker.selector && profile.readerRole?.canWrite === false &&
    profile.readerRole.accountMarkerSelector && profile.operatorRole.accountMarkerSelector &&
    profile.tenantMarker.expectedTenant === fixture.tenant &&
    profile.readerRole.expectedAccountText === fixture.readerAccount &&
    profile.operatorRole.expectedAccountText === fixture.operatorAccount && fixture.readerAccount !== fixture.operatorAccount);
}

export async function verifyAttendedSandbox(browser: Browser) {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const command = await cdp.send('Browser.getBrowserCommandLine');
    if (command.arguments.some(arg => /^--(?:no-sandbox|disable-setuid-sandbox|disable-seccomp-filter-sandbox|ignore-certificate-errors)(?:=|$)/.test(arg))) {
      throw new Error('Chromium security options do not meet attended HTTPS requirements.');
    }
  } finally { await cdp.detach(); }
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  try {
    const page = await context.newPage();
    await page.goto('chrome://sandbox', { timeout: 5_000 });
    const status = await page.locator('body').innerText({ timeout: 5_000 });
    const renderer = process.platform === 'win32' && /\bRenderer\s+(?:Renderer\s+)?Lockdown\s+S-1-16-0 Untrusted/.test(status);
    if (!renderer) throw new Error('Chromium renderer sandbox status could not be verified for this workstation.');
  } finally { await context.close(); }
}

function peerMatches(actual: string | undefined, expected: string) {
  const normal = (address: string) => address.startsWith('::ffff:') ? address.slice(7) : address;
  return Boolean(actual) && normal(actual!) === normal(expected);
}

async function authenticatedSocket(url: URL, ip: string, ca: string, signal: AbortSignal) {
  return new Promise<TLSSocket>((resolve, reject) => {
    const socket = connect({ host: ip, port: Number(url.port || 443), servername: url.hostname,
      ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'] });
    const abort = () => socket.destroy(new Error('HTTPS handshake deadline expired.'));
    signal.addEventListener('abort', abort, { once: true });
    socket.once('error', reject);
    socket.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('HTTPS handshake closed before peer verification.'));
    });
    socket.once('secureConnect', () => {
      if (!socket.authorized || !peerMatches(socket.remoteAddress, ip) || (socket.alpnProtocol && socket.alpnProtocol !== 'http/1.1')) {
        socket.destroy();
        reject(new Error('HTTPS peer or negotiated protocol failed verification.'));
        return;
      }
      resolve(socket);
    });
    if (signal.aborted) abort();
  });
}

function headerValues(raw: string[], name: string) {
  return raw.flatMap((key, i) => i % 2 === 0 && key.toLowerCase() === name ? [raw[i + 1]!] : []);
}

async function readResponse(socket: TLSSocket, url: URL, method: string, headers: Record<string, string>, body: Buffer | null, signal: AbortSignal) {
  return new Promise<{ status: number; headers: string[]; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: url.hostname, port: Number(url.port || 443),
      path: url.pathname + url.search, method, headers, signal, createConnection: () => socket,
      maxHeaderSize: 16_384 }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > maxResponseBytes) response.destroy(new Error('HTTPS response exceeds the fixture limit.'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('HTTPS response was interrupted.')));
      response.once('end', () => resolve({ status: response.statusCode ?? 0, headers: response.rawHeaders, body: Buffer.concat(chunks) }));
    });
    req.once('error', reject);
    req.end(body ?? undefined);
  });
}

export class AttendedHttpsTransport {
  private readonly fixture: AttendedHttpsFixture;
  private readonly profile: ApplicationProfileContract;
  private readonly purpose: Purpose;
  private readonly current: () => boolean;
  private readonly authExpired: () => void;
  private readonly proxy = createServer((_req, res) => {
    this.proxyDenials += 1;
    res.writeHead(403).end();
  });
  private readonly sockets = new Set<Socket>();
  private readonly stop = new AbortController();
  private inFlight = 0;
  private redirect?: { next: string; hops: number; expires: number };
  private cookie?: string;
  readonly audit: EgressAuditEntry[] = [];
  proxyDenials = 0;
  constructor(profile: ApplicationProfileContract, purpose: Purpose, fixture: AttendedHttpsFixture,
    current: () => boolean, authExpired: () => void) {
    if (!allowsAttendedFixture(profile, fixture)) throw new Error('Attended HTTPS is disabled outside the reviewed local fixture.');
    this.profile = profile;
    this.purpose = purpose;
    this.fixture = fixture;
    this.current = current;
    this.authExpired = authExpired;
    this.proxy.on('connect', (_req, socket) => { this.proxyDenials += 1; socket.destroy(); });
    this.proxy.on('upgrade', (_req, socket) => { this.proxyDenials += 1; socket.destroy(); });
    this.proxy.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      this.proxy.once('error', reject);
      this.proxy.listen(0, '127.0.0.1', resolve);
    });
    this.proxy.on('error', () => this.stop.abort());
    const address = this.proxy.address();
    if (!address || typeof address === 'string') throw new Error('The attended HTTPS deny proxy is unavailable.');
    return `http://127.0.0.1:${address.port}`;
  }

  async close() {
    this.stop.abort();
    this.cookie = undefined;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>(resolve => this.proxy.close(() => resolve()));
  }

  private validate(url: URL, rule: RoutePolicy, method: string, mode: ByoaPageGuardController['mode']) {
    if (!this.current() || !this.proxy.listening || this.stop.signal.aborted ||
      !allowsAttendedFixture(this.profile, this.fixture) || url.origin !== this.profile.origins[0] ||
      url.protocol !== 'https:' || url.hash || url.username || url.password ||
      !/^\/[A-Za-z0-9/_-]*[A-Za-z0-9/_.-]*$/.test(url.pathname) || url.href.length > 2048 ||
      (rule.requestClass === 'auth' && mode !== 'auth') ||
      !['auth', 'static-resource', 'read-navigation', 'read-query'].includes(rule.requestClass) ||
      (!['GET', 'HEAD'].includes(method) && !(mode === 'auth' && rule.requestClass === 'auth' && method === 'POST'))) {
      throw new Error('The attended HTTPS request is outside its reviewed phase or scope.');
    }
    const keys = this.fixture.queryKeys[rule.id] ?? [];
    if ([...url.searchParams].some(([key, value]) => !keys.includes(key) || url.searchParams.getAll(key).length !== 1 ||
      value.length > 200 || /[\p{Cc}\p{Cf}]/u.test(value))) {
      throw new Error('The attended HTTPS query is outside its reviewed keys and bounds.');
    }
  }

  async mediate(route: Route, url: URL, rule: RoutePolicy, mode: ByoaPageGuardController['mode']) {
    const browserRequest = route.request();
    const method = browserRequest.method().toUpperCase();
    const navigation = browserRequest.isNavigationRequest();
    const previous = this.redirect;
    const priorHops = navigation && previous && previous.next === url.href && Date.now() < previous.expires ? previous.hops : 0;
    if (navigation) this.redirect = undefined;
    let socket: TLSSocket | undefined;
    let acquired = false;
    try {
      this.validate(url, rule, method, mode);
      if (this.inFlight >= 4) throw new Error('Too many simultaneous attended HTTPS requests.');
      this.inFlight += 1;
      acquired = true;
      const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(responseTimeoutMs)]);
      const port = Number(url.port || 443);
      const checked = await validateEgressDestination(this.profile, 'https', url.hostname, port, {
        allowControlledFixtureLoopbackForHosts: [fixtureHost],
        resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      if (!checked.allowed || checked.connectIp !== '127.0.0.1') throw new Error('The fixture destination could not be pinned.');
      const body = browserRequest.postDataBuffer();
      const contentType = browserRequest.headers()['content-type'];
      if (method === 'POST' ? !body || body.length > 8192 || contentType !== 'application/x-www-form-urlencoded' ||
        !browserRequest.isNavigationRequest() : Boolean(body)) throw new Error('Unsupported attended HTTPS request body.');
      socket = await authenticatedSocket(url, checked.connectIp, this.fixture.ca, signal)
        .catch(() => { throw new Error('TLS certificate, hostname or connection peer verification failed.'); });
      this.validate(url, rule, method, mode);
      signal.throwIfAborted();
      const headers: Record<string, string> = { accept: '*/*', 'accept-encoding': 'identity', connection: 'close' };
      if (this.cookie && rule.requestClass !== 'static-resource') headers.cookie = this.cookie;
      if (body) Object.assign(headers, { 'content-type': contentType!, 'content-length': String(body.length), origin: url.origin });
      const reply = await readResponse(socket, url, method, headers, body, signal);
      if (this.audit.length < 200) this.audit.push({ at: new Date().toISOString(), method,
        target: url.origin + url.pathname, resolvedIp: checked.connectIp, allowed: true, reason: 'TLS peer verified.' });
      this.fixture.audit?.({ phase: mode, routeId: rule.id, method, disposition: 'sent', status: reply.status });
      this.validate(url, rule, method, mode);
      const cookies = headerValues(reply.headers, 'set-cookie');
      if (cookies.length) {
        const cookie = cookies.length === 1 && /^(__Host-[a-z0-9_-]{1,48}=[a-z0-9_-]{8,128}); Path=\/; Secure; HttpOnly; SameSite=Strict$/i.exec(cookies[0]!);
        if (!cookie || mode !== 'auth' || rule.requestClass !== 'auth' || method !== 'POST') {
          throw new Error('The fixture returned an unreviewed session cookie.');
        }
        this.cookie = cookie[1]!;
      }
      if (reply.status >= 300 && reply.status < 400 && reply.status !== 304) {
        const locations = headerValues(reply.headers, 'location');
        if (locations.length !== 1 || !navigation || priorHops >= 4 ||
          !authorizeByoaRedirect(this.profile, this.purpose, mode, url, method, reply.status, locations[0]!)) {
          if (mode === 'auth') this.cookie = undefined;
          throw new Error('The HTTPS redirect was denied before following it.');
        }
        const target = new URL(locations[0]!, url);
        if (target.hash || target.username || target.password) throw new Error('The HTTPS redirect contains unsupported URL components.');
        this.redirect = { next: target.href, hops: priorHops + 1, expires: Date.now() + responseTimeoutMs };
        this.fixture.audit?.({ phase: mode, routeId: rule.id, method, disposition: 'redirect' });
        // Start a new guarded GET navigation. Returning a raw 3xx can bypass a browser route handler on the next hop.
        const escaped = target.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8',
          headers: { 'content-security-policy': securityPolicy, 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' },
          body: `<!doctype html><meta http-equiv="refresh" content="0;url=${escaped}"><title>Continuing sign-in</title>` });
        return;
      }
      if (mode !== 'auth' && [401, 403].includes(reply.status)) {
        this.cookie = undefined;
        this.authExpired();
      }
      const contentTypes = headerValues(reply.headers, 'content-type');
      const policies = headerValues(reply.headers, 'content-security-policy');
      if (contentTypes.length > 1 || headerValues(reply.headers, 'content-encoding').some(value => value !== 'identity') ||
        headerValues(reply.headers, 'content-disposition').length || reply.status < 200 || reply.status > 599) {
        throw new Error('The HTTPS response uses an unsupported transfer or content type.');
      }
      const content = contentTypes[0] ?? 'text/plain';
      const mime = content.split(';')[0]!.trim().toLowerCase();
      const supported = browserRequest.resourceType() === 'document' ? ['text/html', 'text/plain'] :
        ['text/css', 'image/png', 'image/jpeg', 'image/webp', 'font/woff2'];
      if (!supported.includes(mime)) throw new Error('The HTTPS response MIME type is outside the supported surface.');
      await route.fulfill({ status: reply.status, contentType: content,
        headers: { 'content-security-policy': [...policies, securityPolicy].join(', '), 'cache-control': 'no-store',
          'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }, body: reply.body });
    } catch (error) {
      if (this.audit.length < 200) this.audit.push({ at: new Date().toISOString(), method,
        target: url.origin + url.pathname, allowed: false, reason: 'HTTPS mediation denied the operation.' });
      this.fixture.audit?.({ phase: mode, routeId: rule.id, method, disposition: 'denied' });
      throw error;
    } finally {
      socket?.destroy();
      if (acquired) this.inFlight -= 1;
    }
  }
}
