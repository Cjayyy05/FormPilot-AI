import { createHash, randomUUID } from 'node:crypto';
import type { Browser, BrowserContext, Page } from 'playwright';
import { groundingSchema } from './adviser.ts';
import type { Grounding, GroundingInput, Image } from './adviser.ts';
import type { SurfacePermit } from './surface.ts';

type Geometry = { x: number; y: number; width: number; height: number; vw: number; vh: number; dpr: number; epoch: number; focused: boolean };
export type Frame = Image & { id: string; at: number; hash: string; geometry: Geometry };
export type Point = { x: number; y: number };
type Receipt = { ok: boolean; status: number; vetoNonce?: string };
type Action = 'click' | 'edit' | 'scroll';
export class StaleCanvasFrame extends Error {}
export class CanvasClickVetoBeforeRequest extends Error {}
declare global {
  interface Window {
    armCanvasInput(action: Action, target: string, nonce: string, epoch: number): boolean;
    readCanvasReceipt(): Receipt | null;
    canvasRenderStamp(): number;
  }
}

export function acceptGrounding(value: unknown, input: GroundingInput): Grounding {
  const result = groundingSchema.safeParse(value);
  if (!result.success) throw new Error('Gemini returned a malformed visual proposal.');
  const proposal = result.data;
  if (proposal.frame !== input.frame || proposal.kind !== input.kind || proposal.role !== input.role) throw new Error('Frame or intent did not match the visual proposal.');
  if ((proposal.status === 'found') !== Boolean(proposal.box) || !proposal.evidence.trim()) throw new Error('The visual proposal lacks bounded evidence.');
  return proposal;
}

export function pointInFrame(frame: Frame, box: NonNullable<Grounding['box']>): Point {
  const { x, y, width, height } = frame.geometry;
  const [top, left, bottom, right] = box;
  const boxWidth = (right - left) * width / 1000;
  const boxHeight = (bottom - top) * height / 1000;
  if (top < 2 || left < 2 || bottom > 998 || right > 998 || boxWidth < 12 || boxHeight < 10 || boxWidth > width * 0.6 || boxHeight > height * 0.23) {
    throw new Error('The visual box is outside the safe size or crop.');
  }
  return { x: x + (left + right) * width / 2000, y: y + (top + bottom) * height / 2000 };
}

export class CanvasSession {
  readonly origin: string;
  readonly context: BrowserContext;
  readonly page: Page;
  private rejected = '';
  private path = '';
  private pending: { nonce: string; grant?: string } | undefined;
  private operationCount = 0;
  private readonly opened = performance.now();

  private constructor(context: BrowserContext, page: Page, origin: string) {
    this.context = context;
    this.page = page;
    this.origin = origin;
  }

  static async open(browser: Browser, origin: string, geometry: { width: number; height: number; dpr: number; zoom?: number } = { width: 1152, height: 768, dpr: 1 }) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error('Visual target must use loopback.');
    const context = await browser.newContext({ viewport: { width: geometry.width, height: geometry.height }, deviceScaleFactor: geometry.dpr,
      serviceWorkers: 'block', acceptDownloads: false });
    if (geometry.zoom) {
      await context.addInitScript(zoom => {
        window.addEventListener('DOMContentLoaded', () => {
          document.documentElement.style.zoom = String(zoom);
          document.documentElement.style.setProperty('--canvas-zoom', String(zoom));
        }, { once: true });
      }, geometry.zoom);
    }
    const page = await context.newPage();
    context.setDefaultTimeout(3_000);
    const session = new CanvasSession(context, page, origin);
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (!session.rejected && url.origin === origin && !url.search && !url.hash) {
        if (request.method() === 'GET' && (request.isNavigationRequest() ? url.pathname === session.path : ['/surface.js', '/surface.css'].includes(url.pathname))) {
          await route.continue(); return;
        }
        const pending = session.pending;
        if (!request.isNavigationRequest() && request.method() === 'POST' && url.pathname === session.path && pending) {
          try {
            if (request.postDataJSON()?.nonce === pending.nonce) {
              session.pending = undefined;
              const headers = request.headers();
              delete headers['x-formpilot-visual-grant'];
              if (pending.grant) headers['x-formpilot-visual-grant'] = pending.grant;
              await route.continue({ headers }); return;
            }
          } catch { /* Reject malformed or unarmed writes. */ }
        }
        if (url.pathname === '/favicon.ico' && request.method() === 'GET') { await route.abort(); return; }
      }
      session.rejected ||= 'Unexpected canvas request.';
      await route.abort('blockedbyclient');
    });
    await context.routeWebSocket('**/*', socket => { session.rejected ||= 'Unexpected canvas socket.'; void socket.close(); });
    context.on('page', extra => { session.rejected ||= 'Unexpected popup window.'; void extra.close().catch(() => {}); });
    page.on('frameattached', () => { session.rejected ||= 'Unexpected canvas frame.'; });
    page.on('dialog', dialog => { session.rejected ||= 'Unsupported browser dialog.'; void dialog.dismiss().catch(() => {}); });
    page.on('download', download => { session.rejected ||= 'Unexpected download.'; void download.cancel().catch(() => {}); });
    return session;
  }

  async go(path: string) {
    if (!/^\/canvas\/[a-f0-9-]{36}\/[a-z-]{1,24}$/.test(path)) throw new Error('Unexpected canvas path.');
    this.path = path;
    const response = await this.page.goto(this.origin + path, { waitUntil: 'load' });
    if (response?.status() !== 200) throw new Error('Canvas scene could not be loaded.');
    this.checkSession();
  }

  private checkSession() {
    if (this.rejected || this.page.url() !== this.origin + this.path || this.page.frames().length !== 1 || this.context.pages().length !== 1) {
      throw new Error(this.rejected || 'Canvas session changed.');
    }
    if (performance.now() - this.opened > 180_000) throw new Error('Canvas run reached its time limit.');
  }

  private async geometry(): Promise<Geometry> {
    return this.page.locator('canvas').evaluate(node => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
        epoch: window.canvasRenderStamp(), focused: document.activeElement === node && document.hasFocus() };
    });
  }

  async capture(): Promise<Frame> {
    this.checkSession();
    const geometry = await this.geometry();
    if (geometry.x < 0 || geometry.y < 0 || geometry.width < 600 || geometry.height < 380 || geometry.x + geometry.width > geometry.vw ||
        geometry.y + geometry.height > geometry.vh || geometry.dpr < 0.85 || geometry.dpr > 2.5) throw new Error('Canvas viewport is clipped or outside supported scaling.');
    const png = await this.page.locator('canvas').screenshot({ scale: 'css', timeout: 2500 });
    this.checkSession();
    if (JSON.stringify(geometry) !== JSON.stringify(await this.geometry())) throw new StaleCanvasFrame('Canvas changed during screenshot capture.');
    return { id: randomUUID(), at: performance.now(), hash: createHash('sha256').update(png).digest('hex'), geometry, png,
      width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  }

  async act(frame: Frame, permit: SurfacePermit, action: Action, options: { point?: Point; value?: string; delta?: number; grant?: string } = {}) {
    const current = await this.capture();
    if (performance.now() - frame.at > 20_000 || current.hash !== frame.hash || JSON.stringify(current.geometry) !== JSON.stringify(frame.geometry)) {
      throw new StaleCanvasFrame('Canvas frame expired or changed before dispatch.');
    }
    if (++this.operationCount > 160) throw new Error('Canvas operation limit reached.');
    const { point, value, delta, grant } = options;
    const { x, y, width, height } = frame.geometry;
    if (action !== 'edit' && (!point || point.x <= x + 2 || point.y <= y + 2 || point.x >= x + width - 2 || point.y >= y + height - 2)) {
      throw new Error('Pointer location is outside the canvas.');
    }
    if (action === 'edit' && (!frame.geometry.focused || value === undefined || !/^[ -~]{0,160}$/u.test(value))) throw new Error('Canvas edit requires focus and supported text.');
    if (action === 'scroll' && delta !== 400 && delta !== -400) throw new Error('Unpermitted scroll amount.');
    const target = permit.row ? `${permit.role}:${permit.row}` : permit.role;
    const armed = await this.page.evaluate(([kind, key, nonce, epoch]) => window.armCanvasInput(kind, key, nonce, epoch),
      [action, target, permit.nonce, frame.geometry.epoch] as const);
    if (!armed) throw new StaleCanvasFrame('Canvas repaint invalidated the action permit.');
    const pending = { nonce: permit.nonce, grant };
    this.pending = pending;
    try {
      if (action === 'edit') {
        await this.page.keyboard.press('Delete');
        await this.page.keyboard.type(value!);
        await this.page.keyboard.press('Enter');
      } else if (action === 'click') {
        await this.page.mouse.click(point!.x, point!.y);
      } else {
        await this.page.mouse.move(point!.x, point!.y);
        await this.page.mouse.wheel(0, delta!);
      }
      await this.page.waitForFunction(() => window.readCanvasReceipt() !== null, undefined, { timeout: 2800 });
      const result = await this.page.evaluate(() => window.readCanvasReceipt());
      this.checkSession();
      if (!result?.ok) {
        if (action === 'click' && !grant && result?.vetoNonce === permit.nonce && this.pending === pending) {
          throw new CanvasClickVetoBeforeRequest('Canvas event-time guard vetoed the click before any request.');
        }
        throw new Error('Canvas event-time guard vetoed the chosen target.');
      }
      const after = await this.capture().catch(error => {
        if (error instanceof StaleCanvasFrame) throw new Error('Canvas changed after dispatch. Review the action outcome.');
        throw error;
      });
      return { status: result.status, after };
    } finally { this.pending = undefined; }
  }
}
