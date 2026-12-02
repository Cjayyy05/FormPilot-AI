import { z } from 'zod';
import type { Page } from 'playwright';
import { readyPath, textIds } from '../src/snipe.ts';
import { snipeOrigin } from '../src/snipe-contract.ts';
import { leadUrl } from '../src/lead-contract.ts';
const targets = {
  'snipe-it': ['assetTag', 'serial', 'assetName'],
  espocrm: ['firstName', 'lastName', 'accountName', 'description'],
};
const mutation = z.strictObject({
  field: z.string(),
  id: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)
    .optional(),
  label: z.string().trim().min(1).max(75).optional(),
  component: z.boolean().optional(),
  move: z.enum(['first', 'last']).optional(),
  hide: z.boolean().optional(),
});
export const presentationSchema = z
  .strictObject({
    target: z.enum(['snipe-it', 'espocrm']),
    edits: z.array(mutation).max(4),
  })
  .superRefine(({ target, edits }, ctx) => {
    if (
      new Set(edits.map((e) => e.field)).size !== edits.length ||
      edits.some((e) => !targets[target].includes(e.field) || Object.keys(e).length < 2)
    )
      ctx.addIssue({ code: 'custom', message: 'Invalid changes for the qualified surface.' });
  });
export type Presentation = z.infer<typeof presentationSchema>;

// This target-side layer receives presentation changes only. No fixtures, field bindings or oracle
// are passed to the resolver. Each edited component disappears when its browser context closes.
export async function applyPresentation(page: Page, specification: Presentation) {
  const { target, edits } = presentationSchema.parse(specification);
  if (page.url() !== (target === 'espocrm' ? leadUrl : snipeOrigin + readyPath))
    throw new Error('Experimental target mismatch.');
  for (const edit of edits) {
    const selector =
      target === 'snipe-it'
        ? '#' + textIds[edit.field as keyof typeof textIds]
        : '#main :is(input,textarea)[data-name="' + edit.field + '"]';
    await page.locator(selector).evaluate(
      (element, config) => {
        const original = element as HTMLInputElement | HTMLTextAreaElement;
        let visible = original;
        const linked = [...(original.labels ?? [])];
        const group = original.closest(config.target === 'espocrm' ? '.cell' : '.form-group');
        if (!group) throw new Error('Qualified presentation group missing.');
        const singleField = !(config.target === 'espocrm' && ['firstName', 'lastName'].includes(config.edit.field));
        const groupLabel = singleField ? group.querySelector('label') : null;
        if (config.edit.component) {
          // As in a component-backed editor, the application retains its canonical input binding.
          visible = original.cloneNode(false) as typeof original;
          visible.removeAttribute('name');
          visible.removeAttribute('data-name');
          visible.removeAttribute('id');
          if (!config.edit.label && singleField && groupLabel?.textContent?.trim()) {
            visible.removeAttribute('aria-label');
          }
          original.style.display = 'none';
          original.after(visible);
          for (const kind of ['input', 'change'])
            visible.addEventListener(kind, () => {
              original.value = visible.value;
              original.dispatchEvent(new Event(kind, { bubbles: true }));
            });
        }
        if (config.edit.id) {
          if (document.getElementById(config.edit.id))
            throw new Error('Changed identifier collides with an existing element.');
          visible.id = config.edit.id;
          for (const label of linked) label.htmlFor = visible.id;
        }
        if (config.edit.label) {
          visible.setAttribute('aria-label', config.edit.label);
          visible.placeholder = config.edit.label;
          for (const label of linked) label.textContent = config.edit.label;
          if (groupLabel && !linked.includes(groupLabel)) {
            const textSpan = groupLabel.querySelector('.label-text');
            if (textSpan) textSpan.textContent = config.edit.label;
            else groupLabel.textContent = config.edit.label;
          }
        }
        if (config.edit.move) {
          const peers = Array.from(group.parentElement!.children).filter(
            (el) => el !== group && el.matches(config.target === 'espocrm' ? '.cell' : '.form-group'),
          );
          if (peers.length) {
            if (config.edit.move === 'first') peers[0].before(group);
            else peers[peers.length - 1].after(group);
          } else if (config.target === 'espocrm' && ['firstName', 'lastName'].includes(config.edit.field)) {
            const row = visible.parentElement!;
            if (config.edit.move === 'first') row.parentElement!.prepend(row);
            else row.parentElement!.append(row);
          } else if (config.target === 'espocrm' && group.parentElement?.matches('.row') && group.parentElement.parentElement) {
            const row = group.parentElement;
            const panel = row.parentElement!;
            if (config.edit.move === 'first') panel.prepend(row);
            else panel.append(row);
          } else throw new Error('No supported peer group for relocation.');
        }
        if (config.edit.hide) visible.style.display = 'none';
      },
      { target, edit },
    );
  }
}
