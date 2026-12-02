import type { Locator, Page } from 'playwright';
import type { ByoaContextualForm } from './contracts.ts';
import { fatalBlockedEvents, type ByoaPageGuardController } from './byoa-network.ts';

const waitOptions = { state: 'visible', timeout: 5000 } as const;
const dialogRoles = '[role=dialog], [role=alertdialog], dialog';

async function requireObserved(root: Page | Locator, expected: { selector: string; text: string }) {
  const match = root.locator(expected.selector).filter({ visible: true });
  await match.first().waitFor(waitOptions);
  if (await match.count() !== 1 || (await match.innerText()).replace(/\s+/g, ' ').trim() !== expected.text) {
    throw new Error(`The reviewed context “${expected.text}” is missing or ambiguous.`);
  }
}

export async function requireContextualForm(page: Page, context: ByoaContextualForm, formSelector: string, url: string) {
  if (page.url() !== url) throw new Error('The contextual form was reached on an unexpected page.');
  const dialog = page.locator(context.dialogSelector).filter({ visible: true });
  const openDialogs = page.locator(dialogRoles).filter({ visible: true });
  if (await dialog.count() !== 1 || await openDialogs.count() !== 1 || await dialog.and(openDialogs).count() !== 1) {
    throw new Error('The expected dialog must be the only visible dialog.');
  }
  await requireObserved(dialog, context.dialog.after);
  await requireObserved(page, context.parent.after);
  const form = page.locator(formSelector);
  if (await form.count() !== 1 || await dialog.locator('form').and(form).count() !== 1 || !await form.isVisible()) {
    throw new Error('The dialog does not contain the unique reviewed business form.');
  }
  return form;
}

export async function performContextStep(page: Page, guard: ByoaPageGuardController, context: ByoaContextualForm,
  phase: 'parent' | 'dialog', url: string, formSelector: string) {
  const step = context[phase];
  if (page.url() !== url || await page.locator(dialogRoles).filter({ visible: true }).count()) {
    throw new Error('The action requires the reviewed starting page with no open dialog.');
  }
  await requireObserved(page, step.before);
  if (phase === 'dialog') await requireObserved(page, context.parent.after);
  const target = page.locator(step.target.selector).filter({ visible: true });
  await target.first().waitFor(waitOptions);
  if (step.role === 'anchor' && phase !== 'parent') throw new Error('A creation dialog requires a button or a reviewed accessible control.');
  const named = step.role === 'anchor'
    ? page.locator('a:not([href]):not([role])').and(page.getByText(step.target.text, { exact:true }))
    : page.getByRole(step.role, { name: step.target.text, exact: true });
  if (await target.count() !== 1 || await target.and(named).count() !== 1 || !await target.isEnabled()) {
    throw new Error(`The reviewed ${step.role} “${step.target.text}” is missing or ambiguous.`);
  }
  await target.and(named).click({ timeout: 5000 });
  if (phase === 'parent') {
    await requireObserved(page, step.after);
    if (await page.locator(dialogRoles).filter({ visible: true }).count()) throw new Error('Parent selection opened an unexpected dialog.');
  } else {
    await page.locator(context.dialogSelector).filter({ visible: true }).waitFor(waitOptions);
    await requireContextualForm(page, context, formSelector, url);
  }
  if (page.url() !== url || fatalBlockedEvents(guard.blockedEvents).length) {
    throw new Error('The contextual action attempted an unexpected navigation or blocked request.');
  }
}
