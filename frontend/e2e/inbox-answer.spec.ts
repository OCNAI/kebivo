import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { signIn, submitGap } from './helpers';
import { loginApi } from './seed';

test('inbox shows the newest answer as safe one-line text on desktop and phone', async ({ page, baseURL }) => {
  const { admin, api } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', {
    name: 'Inbox answer QA', slug: `inbox-answer-${Date.now()}`,
  });
  const token = (await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, {
    name: 'Inbox answer QA token',
  })).token;
  const question = `Where is the answer displayed ${Date.now()}?`;
  const answerPrefix = 'שלום — <b>literal HTML</b>\n';
  const newestAnswer = answerPrefix + 'x'.repeat(10_000 - answerPrefix.length);

  await submitGap(api, token, question, []);
  await submitGap(api, token, question, ['thumbs-down'], { previous_answer: 'An older answer.' });
  await submitGap(api, token, question, ['thumbs-down'], { previous_answer: newestAnswer });

  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await page.goto('/inbox');
  const row = page.locator('.group-table tbody tr').filter({ hasText: question });
  const answerLine = row.locator('.bot-answer');
  await expect(row).toBeVisible();
  await expect(answerLine).toHaveCount(1);
  await expect(answerLine).toContainText('Bot said:');
  await expect(answerLine).toContainText('שלום — <b>literal HTML</b>');
  await expect(answerLine).not.toContainText('An older answer.');
  await expect(answerLine).toHaveAttribute('dir', 'auto');
  await expect(answerLine.locator('q')).toHaveAttribute('dir', 'auto');
  await expect(answerLine.locator('b')).toHaveCount(0);

  const desktop = await answerLine.locator('q').evaluate(element => ({
    overflow: getComputedStyle(element).overflow,
    textOverflow: getComputedStyle(element).textOverflow,
    whiteSpace: getComputedStyle(element).whiteSpace,
  }));
  expect(desktop).toEqual({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
  // The quote's box must stay inside the question cell, not run under the Project column.
  const fit = await answerLine.locator('q').evaluate(element => {
    const line = element.getBoundingClientRect();
    const cell = element.closest('td')!;
    const box = cell.getBoundingClientRect();
    const style = getComputedStyle(cell);
    return { left: line.left - (box.left + parseFloat(style.paddingLeft)), right: (box.right - parseFloat(style.paddingRight)) - line.right };
  });
  expect(fit.left).toBeGreaterThanOrEqual(-0.5);
  expect(fit.right).toBeGreaterThanOrEqual(-0.5);

  await page.setViewportSize({ width: 390, height: 844 });
  const card = page.locator('.group-card').filter({ hasText: question });
  const cardAnswerLine = card.locator('.bot-answer');
  await expect(card).toBeVisible();
  await expect(cardAnswerLine).toContainText('Bot said:');
  await expect(cardAnswerLine).toHaveAttribute('dir', 'auto');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect((await new AxeBuilder({ page }).analyze()).violations.filter(({ impact }) => impact === 'serious' || impact === 'critical')).toEqual([]);
  await api.dispose();
});
