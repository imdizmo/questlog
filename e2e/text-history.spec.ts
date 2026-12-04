import { test, expect } from '@playwright/test';
import { ensureWorkspace, run, snapshot, SHOTS, unique } from './helpers';
import { cardCode } from '../shared/cards';

test('history shows what a text edit changed and restores the text before it', async ({ page }) => {
  await ensureWorkspace(page);
  const project = await run<{ id: string }>(page, 'projects', 'create', { name: unique('Mechanics') });
  const deck = await run<{ id: string }>(page, 'decks', 'create', { title: 'Rules', projectId: project.id });
  const before = 'Fog rules\n\nThe fog is thick at night.\nLanterns push it back.';
  const card = await run<{ id: string; accountSeq: number }>(page, 'cards', 'create', { deckId: deck.id, content: before });
  await run(page, 'cards', 'update', { id: card.id, content: 'Fog rules\n\nThe fog is thin at night.\nLanterns push it back.\nFires too.', contentVersion: 1 });

  await page.goto(`/card/${cardCode(card.accountSeq)}`);
  await page.getByRole('tab', { name: 'History' }).click();
  const panel = page.getByRole('tabpanel', { name: 'History' });
  await panel.getByRole('button', { name: 'Show changes' }).click();
  const diff = panel.getByTestId('text-diff');
  await expect(diff.locator('del')).toHaveText('thick');
  await expect(diff.locator('ins')).toHaveText('thin');
  await expect(diff.locator('.text-diff-add')).toHaveCount(2); // the changed line and the new "Fires too."
  await expect(diff).toContainText('Lanterns push it back.'); // an unchanged line beside the change
  await page.screenshot({ path: `${SHOTS}/text-history.png` });

  await panel.getByRole('button', { name: 'Restore the text before this edit' }).click();
  await expect.poll(async () => (await snapshot(page)).cards.find((c: any) => c.id === card.id).content).toBe(before);
  // The page shows the restored text without a reload.
  await expect(page.getByTestId('card-page')).toContainText('The fog is thick at night.');
  const text = await (await page.request.get(`/api/cards/${card.id}/history`)).json();
  expect(text[0]).toMatchObject({ hasText: true, changes: [{ kind: 'content' }] });
});

test('history shows what a lore field edit changed and restores the value before it', async ({ page }) => {
  await ensureWorkspace(page);
  const project = await run<{ id: string }>(page, 'projects', 'create', { name: unique('Lorebook') });
  const deck = await run<{ id: string }>(page, 'decks', 'create', { title: 'People', projectId: project.id });
  await run(page, 'decks', 'update', { id: deck.id, deckType: 'doc' });
  const card = await run<{ id: string; accountSeq: number }>(page, 'cards', 'create', { deckId: deck.id, content: 'Asdis', isDoc: true });
  await run(page, 'wiki', 'setEntry', { cardId: card.id, fields: { description: 'A smith.' } });
  await run(page, 'wiki', 'setEntry', { cardId: card.id, fields: { description: 'A smith of the fog.' } });

  await page.goto(`/card/${cardCode(card.accountSeq)}`);
  await page.getByRole('tab', { name: 'History' }).click();
  const panel = page.getByRole('tabpanel', { name: 'History' });
  await panel.getByRole('button', { name: 'Show changes' }).first().click();
  const field = panel.getByRole('region', { name: 'Field description' });
  await expect(field.locator('.text-diff-add')).toContainText('A smith of the fog.');
  await expect(field.locator('ins').filter({ hasText: 'fog' })).toHaveCount(1);
  await field.getByRole('button', { name: 'Restore the value before this edit' }).click();
  await expect.poll(async () => (await snapshot(page)).cards.find((c: any) => c.id === card.id).fields.description).toBe('A smith.');
});
