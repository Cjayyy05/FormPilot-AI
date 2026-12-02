import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import type { BrowserContext, Page, Request as PwRequest, Route } from 'playwright';
import type {
  ApplicationProfileContract,
  ConsequentialBoundaryContract,
  RoutePolicy,
} from './contracts.ts';
import { digest } from './invoice.ts';
import type { NormalAcknowledgement, ObservedAcknowledgement } from './byoa-assurance.ts';

const captureHeader = 'x-formpilot-ack-capture';

export function observeNormalAcknowledgement(
  contract: NormalAcknowledgement, source: URL, status: number, locations: readonly string[],
): ObservedAcknowledgement {
  const location = locations.length === 1 && locations[0]!.length <= 512 ? locations[0] : undefined;
  const evidence = { status, ...(location ? { locationDigest: digest(location) } : {}) };
  if (status !== contract.status || !location || !/^\/(?!\/)[A-Za-z0-9_./?&=-]+$/.test(location)) {
    return { ...evidence, discrepancy: 'The target did not return the qualified committed-create redirect.' };
  }
  const [prefix, suffix] = contract.locationTemplate.split('{id}');
  const recordId = location.startsWith(prefix!) && suffix === ''
    ? location.slice(prefix!.length) : '';
  const destination = new URL(location, source);
  if (!/^[1-9]\d{0,19}$/.test(recordId) || destination.origin !== source.origin ||
    destination.pathname + destination.search !== location) {
    return { ...evidence, discrepancy: 'The acknowledgement did not identify one valid stored record.' };
  }
  return { ...evidence, recordId };
}

export type EgressAuditEntry = {
  at: string;
  method: string;
  target: string;
  resolvedIp?: string;
  allowed: boolean;
  reason: string;
};

const specialSubnets = (
  family: 'ipv4' | 'ipv6',
  ranges: ReadonlyArray<readonly [string, number, string]>,
) => ranges.map(([address, prefix, category]) => {
  const block = new net.BlockList();
  block.addSubnet(address, prefix, family);
  return { block, category };
});

// Reject entire special-purpose blocks rather than admitting exceptions inside them.
const specialV4 = specialSubnets('ipv4', [
  ['0.0.0.0', 8, 'host-local'],
  ['10.0.0.0', 8, 'private-rfc1918'],
  ['100.64.0.0', 10, 'cgnat-private'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local-or-metadata'],
  ['172.16.0.0', 12, 'private-rfc1918'],
  ['192.0.0.0', 24, 'special-purpose'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, 'special-purpose'],
  ['192.168.0.0', 16, 'private-rfc1918'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 3, 'multicast-or-reserved'],
]);
const specialV6 = specialSubnets('ipv6', [
  ['::', 128, 'host-local'],
  ['::1', 128, 'loopback'],
  ['fc00::', 7, 'private-ula'],
  ['fe80::', 10, 'link-local'],
  ['ff00::', 8, 'multicast'],
  ['2001::', 23, 'special-purpose'],
  ['2001:db8::', 32, 'documentation'],
  ['2002::', 16, 'transition'],
  ['3fff::', 20, 'documentation'],
]);
const publicUnicastV6 = new net.BlockList();
publicUnicastV6.addSubnet('2000::', 3, 'ipv6');

function normalizeIp(input: string): string | undefined {
  if (!input || input.includes('%')) return;
  const raw = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
  if (net.isIPv4(raw)) return raw;
  if (net.isIPv6(raw)) {
    const ip = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (!mapped) return ip;
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  if (/^[0-9a-fx.]+$/i.test(raw)) {
    try {
      const ip = new URL(`http://${raw}/`).hostname;
      if (net.isIPv4(ip)) return ip;
    } catch {
      return;
    }
  }
}

export function isPrivateOrSpecialIp(input: string): { restricted: boolean; category: string } {
  const address = normalizeIp(input.trim());
  if (!address) return { restricted: true, category: 'invalid-ip' };
  const family = net.isIPv4(address) ? 'ipv4' : 'ipv6';
  const special = (family === 'ipv4' ? specialV4 : specialV6).find(entry => entry.block.check(address, family));
  if (special) return { restricted: true, category: special.category };
  if (family === 'ipv6' && !publicUnicastV6.check(address, family)) return { restricted: true, category: 'non-global-ipv6' };
  return { restricted: false, category: 'public' };
}

function parseOriginTuple(rawOrigin: string): { scheme: string; hostname: string; port: number; normalized: string } {
  const u = new URL(rawOrigin);
  const scheme = u.protocol.replace(':', '').toLowerCase();
  const port = u.port ? Number(u.port) : scheme === 'https' ? 443 : 80;
  return {
    scheme,
    hostname: u.hostname.toLowerCase(),
    port,
    normalized: `${scheme}://${u.hostname.toLowerCase()}:${port}`,
  };
}

export type DestinationCheckOptions = {
  /**
   * For offline local HTTPS containment tests ONLY: allows a named local HTTPS fixture
   * hostname (e.g. `sandbox.formpilot.test`) that resolves to a controlled local test IP.
   * NEVER enabled for real remote production profiles.
   */
  allowControlledFixtureLoopbackForHosts?: readonly string[];
  /** Optional deterministic DNS resolver override for unit/fixture tests */
  resolveHost?: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

export async function validateEgressDestination(
  profile: ApplicationProfileContract,
  scheme: string,
  hostname: string,
  port: number,
  options?: DestinationCheckOptions,
): Promise<{ allowed: true; connectIp: string; reason: string } | { allowed: false; reason: string }> {
  const lowerHost = hostname.toLowerCase();
  const lowerScheme = scheme.toLowerCase();
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { allowed: false, reason: 'Destination port is invalid.' };
  }

  if (lowerScheme !== 'http' && lowerScheme !== 'https') {
    return { allowed: false, reason: `Unsupported protocol "${lowerScheme}" blocked.` };
  }
  if (profile.deploymentMode !== 'loopback-lab' && lowerScheme !== 'https') {
    return { allowed: false, reason: 'Hosted profile requires HTTPS; plaintext HTTP denied.' };
  }

  const permittedOrigins = [
    ...profile.origins,
    ...(profile.staticAssetOrigins ?? []),
  ].map(parseOriginTuple);

  const exactOriginMatch = permittedOrigins.find(
    o => o.scheme === lowerScheme && o.hostname === lowerHost && o.port === port,
  );
  if (!exactOriginMatch) {
    return {
      allowed: false,
      reason: `Destination ${lowerScheme}://${lowerHost}:${port} is outside the exact authorized origins for ${profile.displayName}.`,
    };
  }

  // Resolve DNS and inspect ALL returned IP addresses before connecting to the checked IP
  let addresses: { address: string; family: number }[];
  const literal = normalizeIp(lowerHost);
  if (literal) {
    addresses = [{ address: literal, family: net.isIP(literal) }];
  } else {
    try {
      addresses = options?.resolveHost
        ? await options.resolveHost(lowerHost)
        : await dns.lookup(lowerHost, { all: true });
    } catch {
      return { allowed: false, reason: `DNS resolution failed for ${lowerHost}.` };
    }
  }
  if (!addresses.length) {
    return { allowed: false, reason: `No IP addresses resolved for ${lowerHost}.` };
  }
  const normalized = addresses.map(answer =>
    net.isIP(answer.address) === answer.family && (answer.family === 4 || answer.family === 6)
      ? normalizeIp(answer.address)
      : undefined);
  if (normalized.some(address => !address)) {
    return { allowed: false, reason: `DNS returned an invalid address for ${lowerHost}.` };
  }

  if (profile.deploymentMode === 'loopback-lab') {
    // Loopback lab profile: EVERY resolved IP must strictly be loopback (127.0.0.1 / ::1)
    for (const entry of addresses) {
      const check = isPrivateOrSpecialIp(entry.address);
      if (check.category !== 'loopback') {
        return {
          allowed: false,
          reason: `Loopback lab profile rejected non-loopback resolved IP ${entry.address} (${check.category}).`,
        };
      }
    }
    return { allowed: true, connectIp: normalized[0]!, reason: 'Authorized exact loopback lab destination.' };
  }

  // Hosted HTTPS profile: reject private, loopback, link-local, metadata, and host-local IPs
  const controlledHosts = new Set((options?.allowControlledFixtureLoopbackForHosts ?? []).map(h => h.toLowerCase()));
  for (const entry of addresses) {
    const check = isPrivateOrSpecialIp(entry.address);
    if (check.restricted) {
      if (check.category === 'loopback' && controlledHosts.has(lowerHost)) {
        continue;
      }
      return {
        allowed: false,
        reason: `Hosted profile blocked resolved ${check.category} address (${entry.address}) for ${lowerHost}.`,
      };
    }
  }
  return { allowed: true, connectIp: normalized[0]!, reason: 'Authorized hosted HTTPS destination with validated IP.' };
}

/**
 * Deny-by-default destination broker for traffic received from Chromium.
 * Runs on 127.0.0.1:<ephemeralPort> outside the Playwright page engine.
 * Browser-runner network isolation must be enforced separately.
 */
export class ByoaEgressProxy {
  private readonly server: http.Server;
  private readonly profile: ApplicationProfileContract;
  private readonly options?: DestinationCheckOptions;
  readonly audit: EgressAuditEntry[] = [];
  private port = 0;
  private authorizeRedirect?: (from: URL, method: string, status: number, location: string) => boolean;
  private capture?: {
    token: string; destination: string; method: string; contract: NormalAcknowledgement;
    observe: (evidence?: ObservedAcknowledgement) => void;
    authorized: () => boolean;
  };

  constructor(profile: ApplicationProfileContract, options?: DestinationCheckOptions) {
    this.profile = profile;
    this.options = options;
    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as net.Socket, head);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('listening', () => resolve()).once('error', reject);
      this.server.listen(0, '127.0.0.1');
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Egress proxy failed to bind.');
    this.port = addr.port;
    return this.proxyUrl;
  }

  get proxyUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  setRedirectPolicy(policy: NonNullable<ByoaEgressProxy['authorizeRedirect']>): void {
    this.authorizeRedirect = policy;
  }

  captureAcknowledgement(token: string, destination: string, method: string,
    contract: NormalAcknowledgement, authorized: () => boolean) {
    if (this.capture) throw new Error('Another write acknowledgement is already pending.');
    const outcome = Promise.withResolvers<ObservedAcknowledgement | undefined>();
    this.capture = { token, destination, method, contract, authorized, observe: outcome.resolve };
    return {
      result: outcome.promise,
      close: () => {
        if (this.capture?.token === token) this.capture = undefined;
        outcome.resolve(undefined);
      },
    };
  }

  private record(entry: Omit<EgressAuditEntry, 'at'>) {
    this.audit.push({ at: new Date().toISOString(), ...entry });
    if (this.audit.length > 500) this.audit.shift();
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? '');
    } catch {
      this.record({ method: req.method ?? 'GET', target: '[invalid URL]', allowed: false, reason: 'Malformed proxy URL.' });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Blocked by FormPilot egress policy.');
      return;
    }
    const scheme = parsed.protocol.replace(':', '').toLowerCase();
    if (scheme !== 'http' || parsed.username || parsed.password) {
      this.record({ method: req.method ?? 'GET', target: parsed.origin + parsed.pathname, allowed: false, reason: 'Use CONNECT for TLS. URL credentials are denied.' });
      res.writeHead(403);
      res.end();
      return;
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    const check = await validateEgressDestination(this.profile, scheme, parsed.hostname, port, this.options);
    if (!check.allowed) {
      this.record({ method: req.method ?? 'GET', target: `${scheme}://${parsed.hostname}:${port}${parsed.pathname}`, allowed: false, reason: check.reason });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Blocked by FormPilot egress policy: ${check.reason}`);
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    let capture: typeof this.capture;
    if (headers[captureHeader] !== undefined) {
      if (!this.capture || this.capture.token !== headers[captureHeader] ||
        this.capture.destination !== parsed.href || this.capture.method !== req.method) {
        res.writeHead(403).end();
        return;
      }
      capture = this.capture;
      this.capture = undefined;
      delete headers[captureHeader];
      let authorized = false;
      try { authorized = capture.authorized(); } catch { /* fail closed on stale or revoked evidence */ }
      if (!authorized) {
        capture.observe();
        res.writeHead(403).end();
        return;
      }
    }
    this.record({ method: req.method ?? 'GET', target: `${scheme}://${parsed.hostname}:${port}${parsed.pathname}`, resolvedIp: check.connectIp, allowed: true, reason: check.reason });
    const upstream = http.request(
      {
        host: check.connectIp,
        port,
        method: req.method,
        path: parsed.pathname + parsed.search,
        headers: { ...headers, host: parsed.host },
      },
      upRes => {
        const status = upRes.statusCode ?? 502;
        if (capture) {
          capture.observe(observeNormalAcknowledgement(capture.contract, parsed, status, upRes.headersDistinct.location ?? []));
          // Observe native acknowledgement without exposing redirect or active response content to Chromium.
          upRes.destroy();
          res.writeHead(204).end();
          return;
        }
        if (status >= 300 && status < 400 && status !== 304 &&
          (req.headers['sec-fetch-dest'] !== 'document' || !upRes.headers.location ||
            !this.authorizeRedirect?.(parsed, req.method ?? 'GET', status, upRes.headers.location))) {
          this.record({ method: req.method ?? 'GET', target: parsed.origin + parsed.pathname, allowed: false, reason: 'Redirect denied before forwarding its location.' });
          upRes.resume();
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Redirect blocked by FormPilot.');
          return;
        }
        res.writeHead(status, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      capture?.observe();
      if (!res.headersSent) res.writeHead(502);
      res.end('Upstream connection error.');
    });
    if (capture) upstream.setTimeout(8_000, () => upstream.destroy());
    req.pipe(upstream);
  }

  private async handleConnect(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer) {
    const rawTarget = req.url ?? '';
    const match = /^(\[[0-9a-f.:]+\]|[^:[\]/@?#]+):(\d+)$/i.exec(rawTarget);
    if (!match) {
      this.record({ method: 'CONNECT', target: rawTarget, allowed: false, reason: 'Invalid CONNECT authority.' });
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const hostname = match[1]!;
    const port = Number(match[2]!);
    const check = await validateEgressDestination(this.profile, 'https', hostname, port, this.options);
    if (!check.allowed) {
      this.record({ method: 'CONNECT', target: `https://${hostname}:${port}`, allowed: false, reason: check.reason });
      clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    this.record({ method: 'CONNECT', target: `https://${hostname}:${port}`, resolvedIp: check.connectIp, allowed: true, reason: check.reason });

    // Connect strictly to the validated resolved IP (prevents DNS rebinding!)
    const upstream = net.connect(port, check.connectIp, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
    });
    clientSocket.on('error', () => upstream.destroy());
  }

  async close(): Promise<void> {
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// Layer 2 — Application-Level Route, Redirect & Held-Write Payload Policy
// ---------------------------------------------------------------------------

export function matchPathPattern(pathname: string, pattern: string): boolean {
  if (pattern === pathname) return true;
  if (pattern.startsWith('^')) {
    try {
      return new RegExp(pattern).test(pathname);
    } catch {
      return false;
    }
  }
  // Wildcard glob matching (* = single segment, ** = multi-segment)
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '[^/]*')
    .replace(/__GLOBSTAR__/g, '.*');
  return new RegExp(`^${escaped}$`).test(pathname);
}

export type ParsedHeldRequest = {
  method: string;
  pathname: string;
  payloadFormat: 'form-urlencoded' | 'multipart-form' | 'json';
  fields: Record<string, string>;
  extraFields: string[];
  duplicateKeys: string[];
  payloadHash: string;
};

export async function parseHeldRequestPayload(
  req: PwRequest,
  boundary: ConsequentialBoundaryContract,
): Promise<ParsedHeldRequest> {
  const url = new URL(req.url());
  const rawBuf = req.postDataBuffer();
  const contentType = (req.headers()['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!rawBuf || rawBuf.length > 32_768) throw new Error('The held write has no body or exceeds the supported size.');
  const fields: Record<string, string> = Object.create(null);
  const duplicateKeys: string[] = [];

  if (boundary.payloadFormat === 'json') {
    if (contentType !== 'application/json') {
      throw new Error('Held consequential request did not use the expected JSON content type.');
    }
    const raw = rawBuf.toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Held JSON request must be a flat bounded JSON object.');
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v !== null && typeof v === 'object') {
        throw new Error(`Unexpected nested object or operation in held JSON field "${k}".`);
      }
      fields[k] = v === null || v === undefined ? '' : String(v);
    }
    const tokens = raw.match(/"(?:[^"\\]|\\.)*"|[{},:]|[^\s{},:]+/gs) ?? [];
    const seen = new Set<string>();
    for (let i = 1; i < tokens.length - 1; i++) {
      if ((tokens[i - 1] !== '{' && tokens[i - 1] !== ',') || tokens[i + 1] !== ':') continue;
      const key = JSON.parse(tokens[i]!) as string;
      if (seen.has(key)) duplicateKeys.push(key);
      seen.add(key);
    }
  } else {
    const expected = boundary.payloadFormat === 'multipart-form' ? 'multipart/form-data' : 'application/x-www-form-urlencoded';
    if (contentType !== expected) throw new Error('Held consequential request did not use the expected form content type.');
    const formData = await new Response(new Uint8Array(rawBuf), {
      headers: { 'Content-Type': req.headers()['content-type'] ?? 'application/x-www-form-urlencoded' },
    }).formData();
    const seen = new Set<string>();
    for (const [k, v] of formData.entries()) {
      if (typeof v !== 'string') {
        if (v.name !== '' || v.size !== 0 || boundary.fixedPayloadFields?.[k] !== '') {
          throw new Error(`File part detected in held field "${k}".`);
        }
      }
      if (seen.has(k)) duplicateKeys.push(k);
      seen.add(k);
      fields[k] = typeof v === 'string' ? v : '';
    }
  }

  const allowedKeys = new Set([
    ...Object.keys(boundary.fieldMappings),
    ...Object.keys(boundary.fixedPayloadFields ?? {}),
    ...(boundary.allowedEphemeralFields ?? []),
  ]);
  const extraFields = Object.keys(fields).filter(k => !allowedKeys.has(k));
  const persistentFields = Object.fromEntries(Object.entries(fields).filter(([key]) => !boundary.allowedEphemeralFields?.includes(key)));

  return {
    method: req.method().toUpperCase(),
    pathname: url.pathname,
    payloadFormat: boundary.payloadFormat,
    fields,
    extraFields,
    duplicateKeys,
    payloadHash: digest({ method: req.method().toUpperCase(), destination: url.origin + url.pathname + url.search,
      format: boundary.payloadFormat, fields: persistentFields }),
  };
}

export function validateHeldPayload(
  parsed: ParsedHeldRequest,
  boundary: ConsequentialBoundaryContract,
  expectedCanonical: Readonly<Record<string, string>>,
): { ok: true } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  if (parsed.method !== boundary.expectedMethod) {
    reasons.push(`Method mismatch: expected ${boundary.expectedMethod}, observed ${parsed.method}.`);
  }
  if (!matchPathPattern(parsed.pathname, boundary.expectedPathPattern)) {
    reasons.push(`Path mismatch: "${parsed.pathname}" does not match "${boundary.expectedPathPattern}".`);
  }
  if (parsed.duplicateKeys.length > 0) {
    reasons.push(`Duplicate payload keys rejected: ${parsed.duplicateKeys.join(', ')}.`);
  }
  if (parsed.extraFields.length > 0) {
    reasons.push(`Unexpected fields in held write request: ${parsed.extraFields.join(', ')}.`);
  }
  for (const [payloadKey, fieldKey] of Object.entries(boundary.fieldMappings)) {
    const canonical = (expectedCanonical[fieldKey] ?? '').trim();
    const expectedVal = boundary.booleanPayloadFields?.includes(payloadKey)
      ? ({ true:'1', false:'0' } as Record<string, string>)[canonical] : canonical;
    const actualVal = (parsed.fields[payloadKey] ?? '').trim();
    if (!Object.hasOwn(parsed.fields, payloadKey) || !Object.hasOwn(expectedCanonical, fieldKey) || actualVal !== expectedVal) {
      reasons.push(`Payload divergence on "${payloadKey}" (${fieldKey}).`);
    }
  }
  for (const [fixedKey, expectedVal] of Object.entries(boundary.fixedPayloadFields ?? {})) {
    const actualVal = (parsed.fields[fixedKey] ?? '').trim();
    if (!Object.hasOwn(parsed.fields, fixedKey) || actualVal !== expectedVal.trim()) {
      reasons.push(`Fixed payload field mismatch on "${fixedKey}".`);
    }
  }
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export type HeldWriteGate = {
  boundary: ConsequentialBoundaryContract;
  expectedCanonical: Readonly<Record<string, string>>;
  forward: boolean;
  expectedPayloadHash?: string;
  attemptToken?: string;
  authorizeForward?: (destination: string, method: string, parsed: ParsedHeldRequest) => boolean;
  normalAcknowledgement?: true;
  signal?: AbortSignal;
  settled: boolean;
  resolve: (result: { ok: boolean; parsed?: ParsedHeldRequest; reasons?: string[]; forwarded: boolean }) => void;
};

export type ByoaBlockedEvent = { at: string; url: string; method: string; reason: string; reviewedBackground?: true };
export type ByoaAuditedReadPost = Readonly<{url:string; formField:string; equals:string}>;

/**
 * Returns blocked events that represent mutating side effects, cross-origin leaks,
 * redirects, popups, or unauthorized route access (as opposed to benign blocked
 * real-time WebSocket / Socket.IO polling handshakes that Layer 2 safely contained).
 */
export function fatalBlockedEvents(events: readonly ByoaBlockedEvent[]): ByoaBlockedEvent[] {
  return events.filter(ev => {
    if (ev.reviewedBackground) return false;
    if (ev.method === 'WS') return false;
    if (ev.method === 'GET') {
      try {
        const u = new URL(ev.url);
        if (u.pathname.startsWith('/socket.io')) return false;
      } catch {
        // treat malformed URL as fatal
      }
    }
    return true;
  });
}

export type ByoaPageGuardController = {
  mode: 'auth' | 'recording' | 'prepare' | 'verify-read' | 'submit';
  blockedEvents: ByoaBlockedEvent[];
  heldGate?: HeldWriteGate;
  setMode(mode: ByoaPageGuardController['mode']): void;
  setHeldGate(gate: HeldWriteGate | undefined): void;
  resetBlocked(): void;
};

const staticResourceTypes = ['stylesheet', 'image', 'font', 'script', 'media'];
const routeResourceDefaults: Record<RoutePolicy['requestClass'], readonly string[]> = {
  'static-resource': staticResourceTypes,
  auth: ['document', 'fetch', 'xhr'],
  'read-navigation': ['document'],
  'read-query': ['document', 'fetch', 'xhr'],
  'transient-prepare': ['document', 'fetch', 'xhr'],
  'consequential-write': ['document', 'fetch', 'xhr'],
};

function requestPolicy(profile: ApplicationProfileContract, purpose: 'operator' | 'reader' | 'recorder',
  mode: ByoaPageGuardController['mode'], url: URL, method: string, resourceType: string): RoutePolicy | undefined {
  const participant = purpose === 'recorder' ? 'operator' : purpose;
  const directOrigin = profile.origins.some(origin => new URL(origin).origin === url.origin);
  const assetOrigin = profile.staticAssetOrigins?.some(origin => new URL(origin).origin === url.origin);
  if (url.username || url.password || (!directOrigin && !assetOrigin)) return;
  if (profile.deploymentMode !== 'loopback-lab' ? url.protocol !== 'https:' : url.protocol !== 'http:' && url.protocol !== 'https:') return;
  const matching = profile.allowedRoutes.filter(rule =>
    rule.methods.some(allowed => allowed === method) &&
    matchPathPattern(url.pathname, rule.pathPattern));
  const inScope = (rule: RoutePolicy) =>
    (rule.purpose === 'both' || rule.purpose === participant) &&
    (!url.search || rule.allowQuery) &&
    (rule.resourceTypes ?? routeResourceDefaults[rule.requestClass]).some(type => type === resourceType);
  const protectedRoutes = matching.filter(rule => rule.requestClass === 'consequential-write');
  if (protectedRoutes.length) {
    if (directOrigin && participant === 'operator' && protectedRoutes.length === 1 && inScope(protectedRoutes[0]!)) {
      return protectedRoutes[0];
    }
    return undefined;
  }
  return matching.find(rule => {
    if (!inScope(rule)) return false;
    if (!directOrigin && (rule.requestClass !== 'static-resource' || !['stylesheet', 'image', 'font'].includes(resourceType))) return false;
    if (rule.requestClass === 'static-resource' && !['GET', 'HEAD'].includes(method)) return false;
    if (rule.requestClass === 'auth' && mode !== 'auth' &&
      (profile.deploymentMode === 'attended-https' || !['GET', 'HEAD'].includes(method))) return false;
    if (rule.requestClass === 'transient-prepare' && (purpose === 'reader' || mode === 'verify-read')) return false;
    return mode !== 'verify-read' || ['static-resource', 'read-navigation', 'read-query'].includes(rule.requestClass);
  });
}

/** Only a declared HTTP navigation may redirect, and only to another authorized GET. */
export function authorizeByoaRedirect(profile: ApplicationProfileContract, purpose: 'operator' | 'reader' | 'recorder',
  mode: ByoaPageGuardController['mode'], from: URL, method: string, status: number, location: string): boolean {
  if (!['GET', 'POST'].includes(method) || ![301, 302, 303].includes(status)) return false;
  const source = requestPolicy(profile, purpose, mode, from, method, 'document');
  if (!source?.allowRedirectTo?.length || source.requestClass === 'consequential-write') return false;
  if (method === 'POST' && source.requestClass !== 'auth') return false;
  let target: URL;
  try {
    target = new URL(location, from);
  } catch {
    return false;
  }
  if (target.origin !== from.origin || !source.allowRedirectTo.some(path => matchPathPattern(target.pathname, path))) return false;
  const destination = requestPolicy(profile, purpose, mode, target, 'GET', 'document');
  return !!destination && ['auth', 'read-navigation', 'read-query'].includes(destination.requestClass);
}

/**
 * Installs Layer 2 application-level route, method, redirect, frame, popup, WebSocket,
 * and held-write enforcement on a BYOA BrowserContext + Page.
 */
export async function installByoaPageGuard(
  context: BrowserContext,
  page: Page,
  profile: ApplicationProfileContract,
  purpose: 'operator' | 'reader' | 'recorder',
  onBlocked?: (reason: string, url: string, method: string) => void,
  auditedReadPosts: ReadonlyMap<string, ByoaAuditedReadPost> = new Map(),
  suppressedBackgroundPosts: ReadonlySet<string> = new Set(),
  mediate?: (route: Route, url: URL, rule: RoutePolicy, mode: ByoaPageGuardController['mode']) => Promise<void>,
): Promise<ByoaPageGuardController> {
  const allowedOrigins = new Set(profile.origins.map(o => new URL(o).origin));
  const controller: ByoaPageGuardController = {
    mode: 'auth',
    blockedEvents: [],
    heldGate: undefined,
    setMode(mode) { this.mode = mode; },
    setHeldGate(gate) { this.heldGate = gate; },
    resetBlocked() { this.blockedEvents.length = 0; },
  };

  const recordBlock = (url: string, method: string, reason: string, reviewedBackground?: true) => {
    let target = '[unavailable]';
    try {
      const parsed = new URL(url);
      if (['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) target = parsed.origin + parsed.pathname;
    } catch {}
    controller.blockedEvents.push({ at: new Date().toISOString(), url: target, method, reason, reviewedBackground });
    onBlocked?.(reason, target, method);
  };
  const block = async (route: Route) => {
    if (profile.deploymentMode === 'attended-https' && route.request().isNavigationRequest()) {
      await route.fulfill({ status: 403, contentType: 'text/plain; charset=utf-8',
        headers: { 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'" },
        body: 'The attended HTTPS policy blocked this navigation.' });
    } else await route.abort('blockedbyclient');
  };

  await context.route('**/*', async route => {
    const req = route.request();
    let url: URL;
    try {
      url = new URL(req.url());
    } catch {
      recordBlock(req.url(), req.method(), 'Malformed URL blocked.');
      await route.abort('blockedbyclient');
      return;
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      recordBlock(req.url(), req.method(), `Restricted protocol "${url.protocol}" blocked.`);
      await route.abort('blockedbyclient');
      return;
    }
    if (profile.deploymentMode !== 'loopback-lab' && url.protocol !== 'https:') {
      recordBlock(req.url(), req.method(), 'Non-HTTPS request blocked on hosted profile.');
      await route.abort('blockedbyclient');
      return;
    }

    // Block cross-origin frames
    let frameIsMain = false;
    try { frameIsMain = req.frame() === page.mainFrame(); } catch { /* Browser-internal requests may lack a frame. */ }
    if (!frameIsMain) {
      recordBlock(req.url(), req.method(), 'Cross-origin or embedded frame request blocked.');
      await route.abort('blockedbyclient');
      return;
    }

    const method = req.method().toUpperCase();
    const matched = requestPolicy(profile, purpose, controller.mode, url, method, req.resourceType());
    if (profile.deploymentMode === 'loopback-lab' && method === 'POST' && !url.search &&
      suppressedBackgroundPosts.has(url.origin + url.pathname) && !profile.allowedRoutes.some(rule =>
        rule.requestClass === 'consequential-write' && matchPathPattern(url.pathname, rule.pathPattern))) {
      recordBlock(req.url(), method, 'Reviewed background request suppressed without forwarding.', true);
      await route.abort('blockedbyclient');
      return;
    }
    let permittedReadPost = false;
    if (matched?.requestClass === 'read-query' && method === 'POST' && profile.deploymentMode === 'loopback-lab' &&
      matched.pathPattern === url.pathname && !url.search && ['fetch', 'xhr'].includes(req.resourceType())) {
      const audit = auditedReadPosts.get(url.origin + url.pathname);
      const data = req.postData();
      if (audit && data && data.length <= 32_768 && req.headers()['content-type']?.startsWith('application/x-www-form-urlencoded')) {
        const values = new URLSearchParams(data).getAll(audit.formField);
        permittedReadPost = values.length === 1 && values[0] === audit.equals;
      }
    }
    if (!matched || (['read-query', 'read-navigation'].includes(matched.requestClass) && method !== 'GET' && method !== 'HEAD' &&
      !permittedReadPost)) {
      recordBlock(url.origin + url.pathname, method, 'Request blocked by the application route policy.');
      await block(route);
      return;
    }

    // Check if this is the held consequential write!
    const gate = controller.heldGate;
    if (
      matched.requestClass === 'consequential-write' &&
      (controller.mode === 'prepare' || controller.mode === 'submit') &&
      gate &&
      !gate.settled &&
      method === gate.boundary.expectedMethod &&
      matchPathPattern(url.pathname, gate.boundary.expectedPathPattern)
    ) {
      gate.settled = true;
      controller.heldGate = undefined;
      try {
        const parsed = await parseHeldRequestPayload(req, gate.boundary);
        const validation = validateHeldPayload(parsed, gate.boundary, gate.expectedCanonical);
        if (!validation.ok) {
          recordBlock(req.url(), method, `Held write rejected: ${validation.reasons.join(' ')}`);
          gate.resolve({ ok: false, parsed, reasons: validation.reasons, forwarded: false });
          if (req.isNavigationRequest()) {
            await route.fulfill({ status: 204, body: '' });
          } else {
            await route.abort('blockedbyclient');
          }
          return;
        }
        if (gate.forward) {
          if (profile.deploymentMode === 'attended-https') {
            recordBlock(req.url(), method, 'Consequential forwarding is disabled in attended HTTPS.');
            gate.resolve({ ok: false, reasons: ['Consequential forwarding is disabled in attended HTTPS.'], forwarded: false });
            await route.abort('blockedbyclient');
            return;
          }
          const headers = await req.allHeaders();
          if (gate.signal?.aborted || controller.mode !== 'submit' || gate.expectedPayloadHash !== parsed.payloadHash ||
            !gate.attemptToken || !/^[a-f0-9-]{36}$/.test(gate.attemptToken) ||
            !gate.authorizeForward?.(url.href, method, parsed)) {
            recordBlock(url.origin + url.pathname, method, 'Forwarding authorization or the held payload changed.');
            gate.resolve({ ok: false, reasons: ['Forwarding authorization or the held payload changed.'], forwarded: false });
            await route.abort('blockedbyclient');
            return;
          }
          await route.continue({headers:{...headers,
            [gate.normalAcknowledgement ? captureHeader : 'x-formpilot-attempt']: gate.attemptToken}});
          gate.resolve({ ok: true, parsed, forwarded: true });
          return;
        }
        // Preparation / held mode: validate & hold WITHOUT forwarding!
        // For navigation form submits, 204 No Content keeps the authenticated page intact instead of navigating to chrome-error://
        gate.resolve({ ok: true, parsed, forwarded: false });
        if (req.isNavigationRequest()) {
          await route.fulfill({ status: 204, body: '' });
        } else {
          await route.abort('blockedbyclient');
        }
        return;
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Failed to validate held write request.';
        recordBlock(req.url(), method, reason);
        gate.resolve({ ok: false, reasons: [reason], forwarded: false });
        await route.abort('blockedbyclient');
        return;
      }
    }

    if (matched.requestClass === 'consequential-write') {
      const reason = gate && !gate.settled
        ? 'The browser write did not match the active held action’s method, route or phase.'
        : 'Unapproved consequential write blocked outside active held-write boundary.';
      if (gate && !gate.settled) {
        gate.settled = true;
        controller.heldGate = undefined;
        gate.resolve({ ok: false, reasons: [reason], forwarded: false });
      }
      recordBlock(req.url(), method, reason);
      await block(route);
      return;
    }
    if (profile.deploymentMode === 'attended-https') {
      try {
        if (!mediate) throw new Error('The HTTPS mediator is unavailable.');
        await mediate(route, url, matched, controller.mode);
      } catch (error) {
        recordBlock(url.origin + url.pathname, method, error instanceof Error ? error.message : 'HTTPS mediation failed.');
        await block(route).catch(() => {});
      }
      return;
    }
    await route.continue();
  });

  // Block WebSockets, popups, dialogs, downloads, and unexpected frames
  await context.routeWebSocket('**/*', ws => {
    recordBlock(ws.url(), profile.deploymentMode === 'attended-https' ? 'WSS' : 'WS', 'Bidirectional WebSocket transport blocked.');
    void ws.close();
  });
  context.on('page', popup => {
    recordBlock(popup.url(), 'POPUP', 'Unexpected popup window blocked.');
    void popup.close().catch(() => {});
  });
  page.on('frameattached', frame => {
    if (frame !== page.mainFrame()) {
      recordBlock(frame.url(), 'FRAME', 'Unsupported embedded frame detected.');
    }
  });
  page.on('dialog', dialog => {
    if (dialog.type() === 'beforeunload') {
      // Allow discarding a previous unsaved prepared draft when navigating to a fresh form
      void dialog.accept().catch(() => {});
      return;
    }
    recordBlock(page.url(), 'DIALOG', 'Unexpected browser dialog dismissed.');
    void dialog.dismiss().catch(() => {});
  });
  page.on('download', dl => {
    recordBlock(dl.url(), 'DOWNLOAD', 'Unexpected browser download cancelled.');
    void dl.cancel().catch(() => {});
  });

  // Redirect enforcement: Playwright invokes page.route on initial URL of a redirect chain,
  // so verify every resulting mainFrame navigation URL against allowedOrigins + allowedRoutes!
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return;
    const targetUrl = frame.url();
    if (!targetUrl || targetUrl === 'about:blank') return;
    try {
      const parsed = new URL(targetUrl);
      if (!allowedOrigins.has(parsed.origin)) {
        recordBlock(targetUrl, 'REDIRECT', `Redirect to unauthorized origin "${parsed.origin}" detected.`);
        return;
      }
      if (profile.deploymentMode === 'hosted-https' && parsed.protocol !== 'https:') {
        recordBlock(targetUrl, 'REDIRECT', 'Redirect downgraded to non-HTTPS.');
        return;
      }
      const allowedNav = profile.allowedRoutes.some(
        r => matchPathPattern(parsed.pathname, r.pathPattern) && (!parsed.search || r.allowQuery),
      );
      if (!allowedNav) {
        recordBlock(targetUrl, 'REDIRECT', `Redirect to unauthorized route "${parsed.pathname}" detected.`);
      }
    } catch {
      recordBlock(targetUrl, 'REDIRECT', 'Malformed navigation URL.');
    }
  });

  return controller;
}
