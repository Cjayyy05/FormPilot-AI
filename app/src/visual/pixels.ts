import type { Page } from 'playwright';
import type { Frame, Point } from './session.ts';
import { rowGlyphs } from './glyphs.ts';

type Bounds = { x: number; y: number; w: number; h: number };
export type OpticalTarget = { bounds: Bounds; point: Point; stamp?: string; matchedAnchor?: boolean };
type Search = { labels: readonly string[]; kind: 'input' | 'button' | 'cell' | 'column' | 'title' | 'grid'; row?: number; stamp?: string; all?: boolean };

// Public pixel recipes. This code decodes the captured PNG into a scratch canvas.
// It does not query the target canvas, its scene graph, labels or backing state.
export async function opticalRead(page: Page, frame: Frame, search: Search) {
  const result = await page.evaluate(async ({ source, labels, kind, row, stamp, all, scaled, glyphs }) => {
    const width = 960;
    const height = 620;
    const bytes = Uint8Array.from(atob(source), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const scratch = new OffscreenCanvas(width, height);
    const raster = scratch.getContext('2d', { willReadFrequently: true })!;
    raster.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const pixels = raster.getImageData(0, 0, width, height).data;
    const borders = [[117, 140, 167], [138, 164, 203], [35, 121, 210]];
    const dark = [34, 49, 73];
    const light = [237, 243, 255];
    const distance = (x: number, y: number, color: number[]) => {
      const index = (y * width + x) * 4;
      return Math.abs(pixels[index]! - color[0]!) + Math.abs(pixels[index + 1]! - color[1]!) + Math.abs(pixels[index + 2]! - color[2]!);
    };
    const border = (x: number, y: number) => borders.some(color => distance(x, y, color) < (scaled ? 66 : 45));
    const boxes: Bounds[] = [];
    for (let y = 125; y < 548; y += 1) {
      for (let x = 20; x < 935;) {
        if (!border(x, y)) { x += 1; continue; }
        const start = x;
        while (x < 935 && border(x, y)) x += 1;
        if (x - start < 49) continue;
        const mid = Math.floor((start + x) / 2);
        const left = scaled ? [start, start - 1, start + 1, start - 2, start + 2].find(a => border(a, y + 11) && border(a, y + 20)) : start + 1;
        const right = scaled ? [x - 1, x - 2, x, x - 3, x + 1].find(a => border(a, y + 11) && border(a, y + 20)) : x - 2;
        if (border(mid, y - 1) || left === undefined || right === undefined || !border(left, y + 11) || !border(right, y + 11)) continue;
        const bottom = Array.from({ length: 9 }, (_, i) => y + 29 + i).find(candidate => border(mid, candidate) && border(mid + 12, candidate));
        if (!bottom) continue;
        const edge = scaled && left < start ? left : start;
        boxes.push({ x: edge, y, w: Math.max(right + 1, x) - edge, h: bottom - y + 1 });
      }
    }

    const textCanvas = new OffscreenCanvas(420, 36);
    const textContext = textCanvas.getContext('2d', { willReadFrequently: true })!;
    const title = kind === 'title';
    const textHeight = title ? 33 : 19;
    textContext.font = title ? '700 28px Arial' : '600 16px Arial';
    textContext.textBaseline = 'top';
    const templates = new Map<string, { w: number; opacity: Uint8ClampedArray }>();
    function template(label: string) {
      const cached = templates.get(label);
      if (cached) return cached;
      textContext.clearRect(0, 0, 420, 36);
      const w = Math.min(420, Math.ceil(textContext.measureText(label).width) + 5);
      textContext.fillText(label, 0, 0);
      const result = { w, opacity: textContext.getImageData(0, 0, w, textHeight).data };
      templates.set(label, result);
      return result;
    }
    function matches(label: string, x: number, y: number, colors: number[][], end: number) {
      const { w, opacity } = template(label);
      for (const color of colors) {
        for (const dx of [0, -1, 1, -2, 2]) for (const dy of [0, -1, 1, -2, 2]) {
          let expected = 0;
          let found = 0;
          let overlap = 0;
          let suffixExpected = 0;
          let suffixFound = 0;
          let suffixOverlap = 0;
          const origin = x + dx;
          if (origin + w - 5 > end) continue;
          for (let py = 2; py < textHeight - 1; py += 1) for (let px = 0; px < w; px += 1) {
            const target = opacity[(py * w + px) * 4 + 3]! >= 174;
            const seen = distance(x + dx + px, y + dy + py, color) < 180;
            expected += Number(target);
            found += Number(seen);
            overlap += Number(target && seen);
            if (px >= w * 0.50) {
              suffixExpected += Number(target);
              suffixFound += Number(seen);
              suffixOverlap += Number(target && seen);
            }
          }
          const totalScore = 2 * overlap / (expected + found);
          const suffixScore = 2 * suffixOverlap / (suffixExpected + suffixFound);
          if (!(totalScore >= (scaled ? 0.69 : 0.84) && suffixScore >= (scaled ? 0.66 : 0.72))) continue;
          // Require the remainder of the same caption to be empty. A short
          // alias must not win by matching only the beginning of another field.
          let continuation = 0;
          for (let py = 3; py < textHeight - 2; py += 1) {
            for (let px = origin + w; px < end; px += 1) continuation += Number(distance(px, y + dy + py, color) < 95);
          }
          if (continuation < 6) return true;
        }
      }
      return false;
    }

    if (title) return labels.some(label => matches(label, 30, 83, [dark, light], 700)) ? [{ bounds: { x: 30, y: 83, w: 1, h: 1 } }] : [];
    const headings = boxes.filter(box => box.y >= 258 && box.y <= 273);
    const stampFor = (box: Bounds) => {
      let signature = '';
      for (let y = box.y + 8; y < box.y + 24; y += 1) {
        for (let x = box.x + 7; x < Math.min(box.x + box.w - 4, box.x + 137); x += 1) signature += distance(x, y, dark) < 105 ? '1' : '0';
      }
      return signature;
    };
    const matchesStamp = (box: Bounds) => {
      if (!stamp) return false;
      const actual = stampFor(box);
      if (actual.length !== stamp.length) return false;
      let common = 0;
      let ink = 0;
      for (let i = 0; i < actual.length; i += 1) {
        common += Number(actual[i] === '1' && stamp[i] === '1');
        ink += Number(actual[i] === '1') + Number(stamp[i] === '1');
      }
      return ink > 0 && 2 * common / ink >= 0.90;
    };
    const headingCandidates = () => headings.filter(box => all || matchesStamp(box) ||
      labels.some(label => matches(label, box.x + 8, box.y + 8, [dark], box.x + box.w - 4)));
    if (kind === 'column') return headingCandidates().map(bounds => ({ bounds, stamp: stampFor(bounds) }));
    if (kind === 'cell' || kind === 'grid') {
      const heading = headingCandidates();
      const grid = boxes.filter(box => box.y >= 310 && box.y < 530 && headings.some(column => Math.abs(column.x - box.x) < 4));
      const rowMatches = new Map<number, boolean>();
      const rowMatchesAt = (y: number) => {
        const remembered = rowMatches.get(y);
        if (remembered !== undefined) return remembered;
        const gutter = Math.min(...headings.map(box => box.x)) - 28;
        const backgroundIsDark = distance(gutter + 17, y + 12, dark) < distance(gutter + 17, y + 12, light);
        const ink = backgroundIsDark ? light : dark;
        let sample = '';
        for (let index = 0; index < 15; index += 1) {
          sample += distance(gutter + (index % 3) * 4 + 2, y + 9 + Math.floor(index / 3) * 4, ink) < 160 ? '1' : '0';
        }
        const matched = row ? sample === glyphs[row - 1] : glyphs.some(glyph => glyph === sample);
        rowMatches.set(y, matched);
        return matched;
      };
      if (kind === 'grid') {
        return headings.length === 5 && grid.some(cell => rowMatchesAt(cell.y) &&
          grid.filter(peer => Math.abs(peer.y - cell.y) <= 2).length === headings.length) ? [{ bounds: headings[0]! }] : [];
      }
      return grid.flatMap(bounds => {
        const column = heading.find(candidate => Math.abs(candidate.x - bounds.x) < 4);
        return column && rowMatchesAt(bounds.y) ? [{ bounds, stamp: stampFor(column), matchedAnchor: matchesStamp(column) }] : [];
      });
    }
    return boxes.filter(box => labels.some(label => kind === 'input' ? matches(label, box.x, box.y - 22, [dark, light], box.x + box.w) :
      matches(label, box.x + 8, box.y + 8, [dark], box.x + box.w - 4))).map(bounds => ({ bounds, stamp: undefined }));
  }, { source: frame.png.toString('base64'), scaled: frame.width !== 960 || frame.geometry.dpr !== 1, glyphs: rowGlyphs, ...search });
  return result.map((target): OpticalTarget => ({ ...target, point: {
    x: frame.geometry.x + (target.bounds.x + target.bounds.w / 2) * frame.geometry.width / 960,
    y: frame.geometry.y + (target.bounds.y + target.bounds.h / 2) * frame.geometry.height / 620,
  } }));
}
