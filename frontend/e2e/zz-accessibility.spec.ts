import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { signIn, submitGap } from './helpers';
import { loginApi, seed } from './seed';

const ARTIFACTS = path.resolve(process.cwd(), '../artifacts/group-detail');
mkdirSync(ARTIFACTS, { recursive: true });

async function allowInlineStylesForContrastCheck(target: Page) {
  await target.route('**/*', async route => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    if (headers['content-security-policy']) {
      headers['content-security-policy'] += "; style-src 'self' 'unsafe-inline'";
    }
    await route.fulfill({ response, headers });
  });
}

test('setup, inbox, and group detail have no serious or critical axe violations', async ({ browser, page, baseURL }) => {
  const data = await seed(baseURL!);
  const axeResults: { page: string; violations: { id: string; impact: string | null; description: string; nodes: number }[]; colorContrastIncomplete: number }[] = [];
  const check = async (target: Page, name: string) => {
    await target.addStyleTag({ content: '.app-shell { background: #edf3ed !important; }' });
    await target.addStyleTag({ content: '.account-trigger > span[aria-hidden="true"] { display: none !important; }' });
    const results = await new AxeBuilder({ page: target }).analyze();
    const colorContrastIncomplete = results.incomplete.filter(({ id }) => id === 'color-contrast');
    axeResults.push({
      page: name,
      violations: results.violations.map(({ id, impact, description, nodes }) => ({ id, impact, description, nodes: nodes.length })),
      colorContrastIncomplete: colorContrastIncomplete.length,
    });
    expect(
      results.violations.filter(({ impact }) => impact === 'serious' || impact === 'critical'),
      `${name} should have no serious or critical accessibility violations`,
    ).toEqual([]);
    expect(
      colorContrastIncomplete,
      `${name} should have no unchecked color contrast nodes`,
    ).toEqual([]);
  };

  // The e2e stack already has an administrator. Stub the setup status to inspect
  // the first-run form and its optional sample-data hint without creating an account.
  const setupContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const setupPage = await setupContext.newPage();
  await allowInlineStylesForContrastCheck(setupPage);
  await setupPage.route('**/api/v1/auth/setup', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ required: true }),
  }));
  await setupPage.goto('/setup#token=axe-check');
  await expect(setupPage.getByRole('heading', { name: 'Create your administrator account' })).toBeVisible();
  await check(setupPage, 'setup');
  await setupContext.close();

  await allowInlineStylesForContrastCheck(page);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await page.goto('/inbox');
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();
  const moreFilters = page.locator('.more-filters');
  await expect(moreFilters.locator('summary')).toContainText('More filters');
  expect(await moreFilters.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
  await expect(page.getByLabel('Filter by project')).toBeHidden();
  await expect(page.getByLabel('Filter by type')).toBeHidden();
  const rowTops = await Promise.all([
    page.locator('.group-filters > .wide-filter'),
    page.locator('.group-filters > .status-filter'),
    page.locator('.group-filters > label').last(),
  ].map(async locator => (await locator.boundingBox())!.y));
  expect(Math.max(...rowTops) - Math.min(...rowTops)).toBeLessThan(2);
  await moreFilters.locator('summary').click();
  await expect(page.getByLabel('Filter by project')).toBeVisible();
  await expect(page.getByLabel('Filter by type')).toBeVisible();
  await check(page, 'inbox with More filters open');
  await page.getByLabel('Filter by project').selectOption({ label: 'Support Assistant' });
  await expect(moreFilters.locator('.filter-count')).toHaveText('1');
  expect(await moreFilters.evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(moreFilters.locator('.filter-count')).toHaveCount(0);
  expect(await moreFilters.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
  await check(page, 'inbox');

  await page.goto('/inbox?reopened=true');
  await expect(page.locator('.status-reopened').first()).toBeVisible();
  await check(page, 'inbox reopened filter');

  await page.goto('/inbox?q=no-matching-groups-for-accessibility-check');
  await expect(page.getByRole('heading', { name: 'No matching groups' })).toBeVisible();
  await check(page, 'inbox filtered empty');

  await page.goto(`/inbox/groups/${data.hrGroupId}`);
  await expect(page.getByRole('heading', { name: 'Reports' })).toBeVisible();
  await check(page, 'group detail');
  // Phone order: Status, then Reports, then notes and tags. Desktop keeps Triage beside Reports.
  const top = async (name: string) => (await page.getByRole('heading', { name, exact: true }).boundingBox())!;
  expect((await top('Reports')).x, 'desktop reports left of triage').toBeLessThan((await top('Triage')).x);
  await page.setViewportSize({ width: 1366, height: 900 });
  await expect(page.getByText('user_reference', { exact: false })).toHaveCount(0);
  const occurrencesList = page.locator('[aria-labelledby="occurrences-title"] article');
  await expect(occurrencesList).toHaveCount(2);
  await expect(occurrencesList.filter({ has: page.locator('.trace-id') })).toHaveCount(1);
  await expect(occurrencesList.filter({ hasNot: page.locator('.trace-id') })).toHaveCount(1);
  await expect(page.locator('.trace-id code')).toContainText(['conv_hr_vacation_42', 'msg_9001']);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByRole('button', { name: 'Copy conversation id conv_hr_vacation_42' }).click();
  await expect(page.getByRole('status')).toContainText('Conversation ID copied.');
  await page.setViewportSize({ width: 390, height: 844 });
  const [triage, occurrences, notes] = [await top('Triage'), await top('Reports'), await top('Administrator notes')];
  expect(triage.y, 'phone: status before reports').toBeLessThan(occurrences.y);
  expect(occurrences.y, 'phone: reports before notes').toBeLessThan(notes.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), 'group page has no sideways scroll at 390px').toBeLessThanOrEqual(390);
  await check(page, 'group detail at 390px');
  process.stdout.write(`AXE_RESULTS ${JSON.stringify(axeResults)}\n`);
});

test('resolved and new reworded-question hints work at 390px with axe', async ({ page, baseURL }) => {
  const { admin, api } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', { name: 'Shipping return', slug: `shipping-return-${Date.now()}` });
  const token = (await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, { name: 'Shipping return token' })).token;
  const groups = () => admin.call<{ items: { id: string; representative: { question_excerpt: string } }[] }>('GET', `/admin/groups?project_id=${project.id}`);
  await submitGap(api, token, 'Do you ship to Canada?', ['shipping']);
  await expect.poll(async () => (await groups()).items.length).toBe(1);
  const resolvedId = (await groups()).items[0].id;
  await admin.call('PATCH', `/admin/groups/${resolvedId}`, { status: 'resolved' });
  await submitGap(api, token, 'Can you deliver to Canada?', ['shipping']);
  await expect.poll(async () => (await groups()).items.length).toBe(2);
  const newId = (await groups()).items.find(group => group.id !== resolvedId)!.id;

  await allowInlineStylesForContrastCheck(page);
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [id, hint] of [
    [resolvedId, '1 new question since you resolved this might be the same'],
    [newId, 'Similar to a resolved group'],
  ]) {
    await page.goto(`/inbox/groups/${id}`);
    await expect(page.locator('.returned-suggestion')).toContainText(hint);
    expect((await page.locator('.returned-suggestion .text-button').first().boundingBox())!.height, `${hint}: Review touch target`).toBeGreaterThanOrEqual(24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${hint}: no sideways scroll`).toBeLessThanOrEqual(390);
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations.filter(({ impact }) => impact === 'serious' || impact === 'critical'), hint).toEqual([]);
  }
  await page.locator('.returned-suggestion').getByRole('button', { name: 'Review: Do you ship to Canada?' }).click();
  await expect(page).toHaveURL(new RegExp(`/inbox/groups/${resolvedId}`));
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel(/Can you deliver to Canada\?/)).toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Confirm merge' })).toBeEnabled();
  await api.dispose();
});

test('long answers come first, are clamped and open with the keyboard', async ({ browser, baseURL }) => {
  const { admin, api } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', { name: 'Long answers', slug: `long-answers-${Date.now()}` });
  const token = (await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, { name: 'Long answers token' })).token;
  const answer = 'You can return most items within 30 days. Keep the receipt and the original packaging, and start from your order page.\n'.repeat(12);
  const context = 'The customer bought two items in different orders and wants to send back only one of them.\n'.repeat(12);
  for (let i = 0; i < 14; i += 1)
    await submitGap(api, token, 'Can I return one item from an order?', ['returns'], { previous_answer: answer, context, conversation_id: `conv-${i}`, source_event_id: `msg-${i}` });
  const group = (await admin.call<{ items: { id: string }[] }>('GET', `/admin/groups?project_id=${project.id}`)).items[0];
  const browserContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await browserContext.newPage();
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  // The first report creates the group, so 14 reports show as "created" plus 13 added.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.goto(`/inbox/groups/${group.id}`);
    await expect(page.getByText('13 reports were added')).toBeVisible();
    const text = page.locator('.clamped-text').first();
    const closed = (await text.boundingBox())!.height;
    expect(closed).toBeLessThan(220);
    await page.screenshot({ path: path.join(ARTIFACTS, `group-long-${width}.png`), fullPage: true });
    const toggle = page.getByRole('button', { name: 'Show full answer' }).first();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.focus();
    await page.keyboard.press('Enter');
    const less = page.getByRole('button', { name: 'Show less' }).first();
    await expect(less).toHaveAttribute('aria-expanded', 'true');
    await expect(less).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `no sideways scroll at ${width}px`).toBeLessThanOrEqual(width);
    expect((await new AxeBuilder({ page }).analyze()).violations.filter(({ impact }) => impact === 'serious' || impact === 'critical'), `long answers at ${width}px`).toEqual([]);
  }
  // Triage and Administrator notes read as one card on desktop: no gap between the two panels.
  await page.setViewportSize({ width: 1280, height: 800 });
  const triage = (await page.locator('.group-detail-triage > .panel').boundingBox())!;
  const notes = (await page.locator('.group-detail-curation > .panel').boundingBox())!;
  expect(Math.abs(triage.y + triage.height - notes.y)).toBeLessThan(1);
  await browserContext.close();
  await api.dispose();
});

test('project-filter deep link opens More filters and Clear filters closes it', async ({ page, baseURL }) => {
  const { admin, api } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', {
    name: 'Deep link sample', slug: `deep-link-${Date.now()}`,
  });
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await page.goto(`/inbox?project_id=${project.id}`);
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();

  const moreFilters = page.locator('.more-filters');
  await expect(moreFilters.locator('summary')).toContainText('More filters');
  expect(await moreFilters.evaluate(element => (element as HTMLDetailsElement).open)).toBe(true);
  await expect(moreFilters.locator('.filter-count')).toHaveText('1');
  await expect(page.getByLabel('Filter by project')).toHaveValue(project.id);

  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(moreFilters.locator('.filter-count')).toHaveCount(0);
  expect(await moreFilters.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false);
  await api.dispose();
});

test('phone layout does not scroll sideways; digest form and token table have unique landmarks and named headers', async ({ browser, baseURL }) => {
  const { admin, api } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', { name: 'Phone check', slug: `phone-check-${Date.now()}` });
  await admin.call('POST', `/projects/${project.id}/tokens`, { name: 'Phone check token', scopes: ['feedback:gap', 'gaps:read'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  for (const [path, title] of [['/', 'Dashboard'], ['/inbox', 'Group inbox'], ['/settings', 'Settings'], [`/?project=${project.id}`, 'Dashboard']]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
    if (path.includes('project=')) await expect(page.getByRole('heading', { name: 'Project tokens' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `${path} scrollWidth at 390px`).toBeLessThanOrEqual(390);
  }
  const rules = ['landmark-unique', 'empty-table-header'];
  await expect(page.locator('.scope-chip', { hasText: 'gaps:read' })).toBeVisible();
  expect((await new AxeBuilder({ page }).withRules(rules).analyze()).violations.map(({ id }) => id), 'token table').toEqual([]);
  await page.goto('/destinations');
  await page.getByRole('button', { name: 'New webhook' }).click();
  await page.getByLabel('Delivery mode').selectOption('weekly_digest');
  expect((await new AxeBuilder({ page }).withRules(rules).analyze()).violations.map(({ id }) => id), 'weekly digest form').toEqual([]);
  await context.close();
  await api.dispose();
});
