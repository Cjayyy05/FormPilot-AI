// Browser-only renderer. The recognition code reads captured PNGs, never this control list.
const canvas = document.querySelector('canvas');
const screen = JSON.parse(document.querySelector('#scene').textContent);
const context = canvas.getContext('2d');
const width = 960;
const height = 620;
const appearance = screen.appearance;
const ink = appearance === 'dark' ? '#edf3ff' : '#223149';
const keyByRole = (item) => item.row ? `${item.role}:${item.row}` : item.role;
let viewport = null;
let focused = null;
let text = '';
let armed = null;
let receipt = null;
let offset = 0;
let epoch = 0;
const values = Object.assign(Object.create(null), screen.values);

function visible() {
  return screen.items.flatMap(item => {
    if (!item.row) return [item];
    const top = item.y - offset * 42;
    return top >= 314 && top + item.h <= 528 ? [{ ...item, y: top }] : [];
  });
}

function fill(x, y, w, h, color) {
  context.fillStyle = color;
  context.fillRect(x, y, w, h);
}

function caption(label, x, y, color = ink, font = '600 16px Arial') {
  context.fillStyle = color;
  context.font = font;
  context.textBaseline = 'top';
  context.fillText(label, x, y);
}

function paint() {
  epoch += 1;
  const scale = Math.min(window.devicePixelRatio, 2);
  if (canvas.width !== width * scale || canvas.height !== height * scale) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
  }
  context.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  fill(0, 0, width, height, appearance === 'dark' ? '#202b3e' : '#f1f5fa');
  fill(0, 0, width, 63, appearance === 'dark' ? '#172235' : '#dae7f3');
  caption('ACCOUNTS PAYABLE', 30, 17, ink, '700 23px Arial');
  caption('NORTHSTAR  •  SYNTHETIC COMPANY', 610, 23, ink, '600 14px Arial');
  caption(screen.title, 30, 83, ink, '700 28px Arial');
  for (const item of visible()) {
    const { x, y, w, h, title, kind } = item;
    if (kind === 'label') {
      if (item.row && /^#[1-8]$/.test(title)) {
        caption('#', x + 8, y + 10);
        const glyph = screen.rowGlyphs[Number(title.slice(1)) - 1];
        for (const [index, pixel] of Array.from(glyph).entries()) {
          if (pixel === '1') fill(x + 22 + (index % 3) * 4, y + 7 + Math.floor(index / 3) * 4, 4, 4, ink);
        }
      } else caption(title, x + 8, y + 7);
      continue;
    }
    if (kind === 'input') caption(title, x, y - 22);
    const active = focused && keyByRole(item) === keyByRole(focused);
    const border = active ? '#2379d2' : appearance === 'dark' ? '#8aa4cb' : '#758ca7';
    const background = kind === 'button' || kind === 'option' || kind === 'column' ? '#deeaf5' : '#ffffff';
    fill(x, y, w, h, border);
    fill(x + 2, y + 2, w - 4, h - 4, background);
    const shown = ['button', 'option', 'column'].includes(kind) ? title : active ? `${text}|` : (values[keyByRole(item)] ?? '');
    context.save();
    context.beginPath();
    context.rect(x + 4, y + 3, w - 8, h - 6);
    context.clip();
    caption(shown, x + 8, y + 8, '#223149');
    context.restore();
  }
  if (focused?.options) {
    const matches = Object.entries(focused.options).filter(([code, label]) => `${code} ${label}`.toUpperCase().includes(text.toUpperCase())).slice(0, 4);
    const size = Math.max(210, focused.w);
    const left = Math.min(focused.x, width - size - 10);
    const menuHeight = 30 * Math.max(matches.length, 1);
    const top = focused.y + focused.h + menuHeight < 558 ? focused.y + focused.h : focused.y - menuHeight;
    fill(left, top, size, menuHeight, '#deeaf5');
    matches.forEach(([code, label], index) => caption(`${code}  ${label}`, left + 8, top + 6 + index * 30, '#223149'));
    if (!matches.length) caption('No catalog matches', left + 8, top + 6, '#223149');
  }
  if (screen.note) caption(screen.note, 31, 574, ink, '400 15px Arial');
}

async function commit(item, permit, value) {
  const response = await fetch(window.location.pathname, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: item.role, row: item.row, value, nonce: permit.nonce }),
  });
  return response.status;
}

function geometry() {
  const bounds = canvas.getBoundingClientRect();
  return [bounds.x, bounds.y, bounds.width, bounds.height, innerWidth, innerHeight, devicePixelRatio, scrollX, scrollY].join('|');
}

function takePermit(action, item) {
  const permit = armed;
  armed = null;
  if (!permit || permit.action !== action || performance.now() > permit.until || permit.geometry !== geometry() ||
      (action !== 'edit' && permit.epoch !== epoch) ||
      !item || keyByRole(item) !== permit.target) {
    receipt = { ok: false, status: 0, vetoNonce: permit?.nonce };
    return null;
  }
  receipt = { ok: true, status: 0 };
  return permit;
}

// A single-use veto at event dispatch. The bridge publishes no hit region or field value.
window.armCanvasInput = (action, target, nonce, seenEpoch) => {
  if (seenEpoch !== epoch) return false;
  armed = { action, target, nonce, until: performance.now() + 2_000, geometry: geometry(), epoch };
  receipt = null;
  return true;
};
window.readCanvasReceipt = () => receipt;
window.canvasRenderStamp = () => epoch;
canvas.addEventListener('mousedown', event => event.preventDefault());

canvas.addEventListener('click', async event => {
  if (!event.isTrusted || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const bounds = canvas.getBoundingClientRect();
  const x = (event.clientX - bounds.x) * width / bounds.width;
  const y = (event.clientY - bounds.y) * height / bounds.height;
  const hits = visible().filter(item => item.kind !== 'label' && x >= item.x + 2 && x < item.x + item.w - 2 && y >= item.y + 2 && y < item.y + item.h - 2);
  const item = hits.length === 1 ? hits[0] : null;
  const permit = takePermit('click', item);
  if (!permit) return;
  if (['input', 'cell'].includes(item.kind)) {
    focused = item;
    canvas.focus();
    text = values[keyByRole(item)] ?? '';
    paint();
    return;
  }
  focused = null;
  receipt = null;
  try { receipt = { ok: true, status: await commit(item, permit) }; }
  catch { receipt = { ok: true, status: 0 }; }
});

canvas.addEventListener('keydown', async event => {
  if (!event.isTrusted || !focused || !armed || document.activeElement !== canvas || armed.geometry !== geometry() ||
      performance.now() > armed.until || armed.target !== keyByRole(focused) || armed.action !== 'edit' || event.metaKey || event.ctrlKey || event.altKey) return;
  event.preventDefault();
  if (event.key === 'Delete') text = '';
  else if (event.key === 'Backspace') text = text.slice(0, -1);
  else if (/^[ -~]$/u.test(event.key) && text.length < 160) text += event.key;
  else if (event.key === 'ArrowDown' && focused.options) {
    const matches = Object.keys(focused.options).filter(code => code.startsWith(text.toUpperCase()));
    if (matches.length === 1) text = matches[0];
  } else if (event.key === 'Enter') {
    const item = focused;
    const permit = takePermit('edit', item);
    if (!permit) return;
    receipt = null;
    try {
      const status = await commit(item, permit, text);
      if (status === 200) values[keyByRole(item)] = text;
      receipt = { ok: true, status };
    } catch { receipt = { ok: true, status: 0 }; }
    focused = null;
  }
  paint();
});

canvas.addEventListener('wheel', event => {
  if (!event.isTrusted || !screen.scroll) return;
  event.preventDefault();
  if (!takePermit('scroll', { role: 'scroll' })) return;
  offset = Math.max(0, Math.min(screen.scroll, offset + Math.sign(event.deltaY)));
  focused = null;
  paint();
}, { passive: false });

function resize() {
  const current = geometry();
  if (current !== viewport) armed = null;
  viewport = current;
  paint();
}
window.addEventListener('resize', resize);
window.addEventListener('blur', () => { armed = null; focused = null; paint(); });
resize();
