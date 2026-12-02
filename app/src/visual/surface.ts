import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express } from 'express';
import { rowGlyphs } from './glyphs.ts';

export type Control = { role: string; row?: number; kind: 'input' | 'cell' | 'button' | 'label' | 'column' | 'option'; title: string;
  x: number; y: number; w: number; h: number; options?: Record<string, string> };
export type Scene = { title: string; appearance?: 'dark' | 'light'; note?: string; scroll?: number;
  items: Control[]; values?: Record<string, string> };
export type Interaction = { role: string; row?: number; value?: string; nonce: string };
const script = readFileSync(new URL('./surface.js', import.meta.url), 'utf8');
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
const style = 'html,body{margin:0;background:#182235;height:100%;overflow:hidden}canvas{display:block;margin:auto;width:min(960px,calc(96vw / var(--canvas-zoom,1)),calc(96vh * 960 / 620 / var(--canvas-zoom,1)));height:auto;aspect-ratio:960/620;outline:0}';
const html = (scene: Scene) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Simulated Accounts Payable Desktop</title><link rel="stylesheet" href="/surface.css"><canvas width="960" height="620" tabindex="0" aria-label="Simulated accounts payable desktop"></canvas><script type="application/json" id="scene">${JSON.stringify({ ...scene, rowGlyphs }).replaceAll('<', '\\u003c')}</script><script src="/surface.js" defer></script></html>`;

export function createSurface() {
  const app = express();
  app.disable('x-powered-by');
  app.use((request, response, next) => {
    const host = request.get('host') ?? '';
    if (!/^127\.0\.0\.1:\d+$/.test(host) || (request.method === 'POST' && request.get('origin') !== `http://${host}`)) {
      response.sendStatus(403); return;
    }
    response.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': csp });
    next();
  });
  app.use(express.json({ limit: '2kb', strict: true }));
  app.get('/surface.js', (_request, response) => response.type('text/javascript').send(script));
  app.get('/surface.css', (_request, response) => response.type('text/css').send(style));
  return app;
}

type SceneParams = Record<string, string | string[]>;
export function mountScene(app: Express, path: string, scene: (params: SceneParams) => Scene | undefined,
  submit: (interaction: Interaction, grant: string | undefined, params: SceneParams) => number) {
  app.get(path, (request, response) => {
    const current = scene(request.params);
    if (!current) { response.sendStatus(404); return; }
    response.type('html').send(html(current));
  });
  app.post(path, (request, response) => {
    const body = request.body as Interaction | undefined;
    if (!body || typeof body.role !== 'string' || body.role.length > 48 || typeof body.nonce !== 'string' ||
        (body.value !== undefined && (typeof body.value !== 'string' || body.value.length > 160)) ||
        (body.row !== undefined && (!Number.isInteger(body.row) || body.row < 1 || body.row > 8))) { response.sendStatus(400); return; }
    response.sendStatus(submit(body, request.get('x-formpilot-visual-grant'), request.params));
  });
}

export type SurfacePermit = { nonce: string; role: string; row?: number; used: boolean };
export const permitFor = (role: string, row?: number): SurfacePermit => ({ nonce: randomUUID(), role, row, used: false });
export function consumePermit(permit: SurfacePermit | undefined, request: Interaction) {
  if (!permit || permit.used || request.nonce !== permit.nonce || request.role !== permit.role || request.row !== permit.row) return false;
  permit.used = true;
  return true;
}
