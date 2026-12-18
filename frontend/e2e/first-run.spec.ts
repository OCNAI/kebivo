import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, signIn, submitGap } from './helpers';
import { loginApi } from './seed';

// Runs first in the default suite (scripts/e2e-ui.sh leaves the server without an administrator and
// passes the one-time setup link). It creates the administrator with the sample data, follows the
// first-run path to a test event, then removes the sample data so the later specs start clean.
test.skip(!process.env.E2E_SETUP_TOKEN || Boolean(process.env.E2E_SCREENSHOTS || process.env.E2E_DEMO), 'needs a fresh server and its setup link');

const ARTIFACTS = path.resolve(process.cwd(), '../artifacts/first-run');

async function starPromptLoaded(page: Page, url: string) {
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/admin/star-prompt') && response.request().method() === 'GET'),
    page.goto(url),
  ]);
}

async function noSeriousAxeViolations(page: Page, name: string) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.filter(({ impact }) => impact === 'serious' || impact === 'critical').map(({ id }) => id), name).toEqual([]);
}

async function noHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}

test('setup with sample data leads to a connected project; only a real report shows the star prompt', async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  mkdirSync(ARTIFACTS, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const externalRequests: string[] = [];
  const inboxApiRequests: string[] = [];
  const origin = new URL(baseURL!).origin;
  page.on('request', request => {
    const url = request.url();
    if (/^https?:/.test(url) && new URL(url).origin !== origin) externalRequests.push(url);
    if (new URL(url).origin === origin && new URL(page.url()).pathname === '/inbox' && /\/api\/v1\/admin\/groups(?:\/|\?|$)/.test(new URL(url).pathname + new URL(url).search)) inboxApiRequests.push(new URL(url).pathname + new URL(url).search);
  });

  await page.goto(`/setup#token=${process.env.E2E_SETUP_TOKEN}`);
  await page.getByLabel('Email address').fill(ADMIN_EMAIL);
  await page.getByLabel('Password', { exact: true }).fill(ADMIN_PASSWORD);
  await expect(page.getByRole('checkbox', { name: /Start with sample data/ })).toBeChecked();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();

  // The notice says what to do next and links both steps.
  const notice = page.locator('.sample-announcement');
  await expect(notice).toHaveText("Sample data loaded. Open Do you ship to Canada? to see seven reports collapse into one, then Connect your own app when you're ready. Also see a wrong answer and a reworded repeat.");
  await expect(notice.getByRole('link', { name: 'Do you ship to Canada?' })).toHaveAttribute('href', /^\/inbox\/groups\/[^/]+$/);
  // The extra links open the thumbs-down group and the reworded repeat, the same groups as their inbox rows.
  const rowHref = (question: string) => page.locator('.group-table tbody tr').filter({ hasText: question }).locator('a').first().getAttribute('href');
  await expect(notice.getByRole('link', { name: 'a wrong answer' })).toHaveAttribute('href', (await rowHref('Can I return sale items?'))!);
  await expect(notice.getByRole('link', { name: 'a reworded repeat' })).toHaveAttribute('href', (await rowHref('How do I update the address on an order I already placed?'))!);
  await expect(page.locator('.sample-banner')).toHaveText('Sample data.Connect your own appRemove');
  expect((await page.locator('.sample-banner').boundingBox())!.height).toBeLessThanOrEqual(48);
  // A resolved group with a possible reworded repeat says so, as its group page does; one without keeps "no exact repeats".
  const sampleRow = (question: string) => page.locator('.group-table tbody tr').filter({ hasText: question }).locator('.follow-up');
  await expect(sampleRow('Can I change my delivery address after ordering?')).toContainText(/^Resolved .+ · 1 similar question since/);
  await expect(sampleRow('Where is the OpenAPI schema published?')).toContainText(/^Resolved .+, no exact repeats since/);
  await expect.poll(() => inboxApiRequests.filter(url => new URL(url, baseURL!).pathname === '/api/v1/admin/groups' && new URL(url, baseURL!).searchParams.get('limit') === '50').length).toBe(1);
  expect(inboxApiRequests.some(url => url.includes('/similar'))).toBe(false);
  await page.screenshot({ path: path.join(ARTIFACTS, 'inbox-notice-1280.png') });
  await noSeriousAxeViolations(page, 'inbox with the setup notice');

  const deliveryGroupHref = await page.locator('.group-table tbody tr').filter({ hasText: 'Can I change my delivery address after ordering?' }).locator('a').first().getAttribute('href');
  expect(deliveryGroupHref).toMatch(/^\/inbox\/groups\//);
  for (const width of [1280, 390]) {
    if (width === 390) await page.locator('a[href="/inbox"]').first().click();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    const deliveryRow = width === 390
      ? page.locator('.group-card').filter({ hasText: 'Can I change my delivery address after ordering?' })
      : page.locator('.group-table tbody tr').filter({ hasText: 'Can I change my delivery address after ordering?' });
    await deliveryRow.locator('a').first().click();
    await expect(page.locator('.follow-up')).toContainText(/· 1 similar question since/);
    await expect(page.locator('.returned-suggestion')).toContainText('1 new question since you resolved this might be the same');
    await expect(page.locator('.returned-suggestion')).toContainText('How do I update the address on an order I already placed?');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await noSeriousAxeViolations(page, `delivery group detail at ${width}px`);
    await page.screenshot({ path: path.join(ARTIFACTS, `delivery-group-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('a[href="/inbox"]').first().click();
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();
  const saleGroup = page.locator('.group-table tbody tr').filter({ hasText: 'Can I return sale items?' });
  await saleGroup.locator('a').first().click();
  await expect(page.getByText("Customers gave this answer a thumbs-down. Check whether sale items are final sale, then fix the bot's answer.", { exact: true })).toBeVisible();
  await expect(page.locator('dt').filter({ hasText: /^Bot said$/ })).toBeVisible();
  await expect(page.getByText('Yes, all items can be returned within 30 days.', { exact: true })).toBeVisible();
  await page.locator('a[href="/inbox"]').first().click();
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Connect your own app' }).click();

  // A first project needs only a name; the rest waits under More options with the defaults.
  await expect(page.getByRole('heading', { name: 'Create a project' })).toBeVisible();
  await expect(page.getByLabel('Slug')).toBeHidden();
  await expect(page.getByLabel(/Description/)).toBeHidden();
  await expect(page.getByLabel('Enable correction feedback')).toBeHidden();
  await page.getByLabel('Name', { exact: true }).fill('My support bot');
  await expect(page.locator('#name-help')).toContainText('Slug: my-support-bot.');
  await page.screenshot({ path: path.join(ARTIFACTS, 'new-project-1280.png') });
  await noSeriousAxeViolations(page, 'new project form');
  // Closing More options while the slug is still needed must not block Create silently.
  await page.getByLabel('Name', { exact: true }).fill('!!!');
  await expect(page.getByLabel('Slug')).toBeVisible();
  await page.getByText('More options', { exact: true }).click();
  await expect(page.getByLabel('Slug')).toBeHidden();
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByLabel('Slug')).toBeFocused();
  await page.getByLabel('Name', { exact: true }).fill('My support bot');
  await expect(page.getByLabel('Slug')).toHaveValue('my-support-bot');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('heading', { name: /My support bot/, level: 2 })).toBeVisible();
  await expect(page.locator('.settings-summary')).toContainText('exact');

  // After the token, the connect steps come next and the configuration is folded.
  await page.getByLabel('Token name').fill('Production');
  await page.getByRole('button', { name: 'Create token' }).click();
  const tokenField = page.getByRole('textbox', { name: 'New token' });
  await expect(tokenField).toBeFocused();
  await expect(tokenField).toBeInViewport();
  await expect(page.getByRole('heading', { name: 'Connect an application' })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Send test event' })).toBeInViewport();
  await page.locator('.connect-panel .snippet-code').scrollIntoViewIfNeeded();
  await expect(page.locator('.connect-panel .snippet-code')).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Add rule' })).toBeHidden();
  await expect(page.locator('.configuration-disclosure')).not.toHaveAttribute('open');
  const token = await tokenField.inputValue();
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'project-connect-1280.png') });
  await noSeriousAxeViolations(page, 'project page after the token');

  // Keep the credential outside the evidence and verify the new report-status state directly.
  await page.setViewportSize({ width: 1366, height: 768 });
  const reportStatus = page.locator('.first-report [role="status"]');
  await expect(reportStatus).toContainText('Waiting for your first report.');
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-waiting-1366.png') });
  await noSeriousAxeViolations(page, 'project page while waiting for a report');

  const { api, admin } = await loginApi(baseURL!);
  const projects = await admin.call<{ items: { id: string; name: string; is_sample: boolean }[] }>('GET', '/projects?limit=100');
  const supportProject = projects.items.find(project => project.name === 'My support bot' && !project.is_sample)!;
  const projectUrl = `/?project=${encodeURIComponent(supportProject.id)}`;

  await page.getByRole('button', { name: 'Send test event' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Test event sent.' })).toBeVisible();
  await expect(reportStatus).toContainText('Waiting for your first report.');
  await expect(page.locator('.first-report')).toContainText('Test events don’t count.');
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-test-event-1366.png') });

  const projectGroups = () => admin.call<{ items: { id: string; representative: { question_excerpt: string }; tags: { slug: string }[] }[] }>(
    'GET', `/admin/groups?project_id=${supportProject.id}&limit=100`,
  );
  await expect.poll(async () => (await projectGroups()).items.some(
    group => group.representative.question_excerpt === 'Kebivo test event: Do you ship to Mexico?',
  )).toBe(true);
  const testGroup = (await projectGroups()).items.find(
    group => group.representative.question_excerpt === 'Kebivo test event: Do you ship to Mexico?',
  )!;
  expect(testGroup.tags.map(tag => tag.slug)).toEqual(expect.arrayContaining(['kebivo-test', 'shipping']));
  const shop = projects.items.find(project => project.name === 'Shop assistant' && project.is_sample)!;
  const sampleGroups = await admin.call<{ items: { id: string; representative: { question_excerpt: string } }[] }>(
    'GET', `/admin/groups?project_id=${shop.id}&limit=100`,
  );
  expect(sampleGroups.items.some(group => group.representative.question_excerpt === 'Do you ship to Canada?')).toBe(true);
  expect(sampleGroups.items.some(group => group.id === testGroup.id)).toBe(false);

  // Switching away and back must not carry the test-event notice into another project.
  await page.getByRole('button', { name: /Shop assistant/ }).click();
  await expect(page.getByRole('heading', { name: 'Shop assistant', level: 2 })).toBeVisible();
  await expect(page.locator('.first-report')).toHaveCount(0);
  await page.getByRole('button', { name: /My support bot/ }).click();
  await expect(page.getByRole('heading', { name: /My support bot/, level: 2 })).toBeVisible();
  await expect(reportStatus).toContainText('Waiting for your first report.');
  await expect(page.locator('.first-report')).not.toContainText('Test events don’t count.');

  expect(await admin.call<{ show: boolean }>('GET', '/admin/star-prompt')).toEqual({ show: false });
  await starPromptLoaded(page, '/inbox');
  await expect(page.getByText('Kebivo test event: Do you ship to Mexico?').first()).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Support Kebivo' })).toHaveCount(0);
  await page.goto(projectUrl);
  await expect(page.getByRole('heading', { name: /My support bot/, level: 2 })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await noHorizontalScroll(page);
  await expect(reportStatus).toContainText('Waiting for your first report.');
  await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-waiting-390.png') });
  await noSeriousAxeViolations(page, 'mobile project page while waiting for a report');

  await page.setViewportSize({ width: 1366, height: 768 });
  const realReport = await api.post('/api/v1/feedback', {
    headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': `first-report-${Date.now()}` },
    data: {
      event_type: 'knowledge_gap', question: 'Do you ship to Mexico?', tags: ['shipping'],
      previous_answer: 'We currently ship to the United States and Canada.',
      context: 'The customer is asking about international shipping availability.',
      metadata: { retrieval_top_score: 0.41 },
    },
  });
  expect(realReport.status(), await realReport.text()).toBe(202);
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(reportStatus).toContainText('Received 1 report, latest from token Production less than a minute ago.');
  const latest = page.getByRole('link', { name: 'View latest report' });
  await expect(latest).toHaveAttribute('href', /^\/inbox\/groups\//);
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-received-1366.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(reportStatus).toContainText('Received 1 report, latest from token Production less than a minute ago.');
  await noHorizontalScroll(page);
  await expect(page.getByRole('button', { name: 'Check again' })).toBeVisible();
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-received-390.png') });
  await noSeriousAxeViolations(page, 'mobile project page after a report arrives');

  await page.setViewportSize({ width: 1366, height: 768 });
  await latest.click();
  await expect(page.getByText('We currently ship to the United States and Canada.')).toBeVisible();
  await expect(page.getByText('The customer is asking about international shipping availability.')).toBeVisible();
  await page.getByText('Technical details', { exact: true }).click();
  await expect(page.getByText(/retrieval_top_score.*0\.41/)).toBeVisible();

  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await expect(page.locator('main')).toContainText('docker run -e');
  await expect(page.locator('main .dashboard-heading a[href="https://docs.kebivo.com/self-hosting/#configuration"]')).toHaveCount(1);
  await page.screenshot({ path: path.join(ARTIFACTS, 'settings-1366.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await noHorizontalScroll(page);
  await page.screenshot({ path: path.join(ARTIFACTS, 'settings-390.png'), fullPage: true });

  await page.goto('/');
  await page.getByRole('button', { name: /Shop assistant/ }).click();
  await expect(page.getByRole('heading', { name: 'Shop assistant', level: 2 })).toBeVisible();
  await expect(page.locator('.first-report')).toHaveCount(0);
  await expect(page.getByText("Sample projects can't have tokens or receive events.")).toBeVisible();

  // The same steps on a phone, with the sample data still loaded.
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const small = await phone.newPage();
  await signIn(small);
  await expect(small.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await small.goto('/inbox');
  await expect(small.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();
  await small.evaluate(() => window.dispatchEvent(new CustomEvent('first-run-notice', { detail: 'setup:sample-loaded' })));
  await expect(small.locator('.sample-announcement')).toContainText('seven reports collapse into one');
  const sampleCard = (question: string) => small.locator('.group-card').filter({ hasText: question }).locator('.follow-up');
  await expect(sampleCard('Can I change my delivery address after ordering?')).toContainText(/^Resolved .+ · 1 similar question since/);
  await expect(sampleCard('Where is the OpenAPI schema published?')).toContainText(/^Resolved .+, no exact repeats since/);
  await noHorizontalScroll(small);
  await small.screenshot({ path: path.join(ARTIFACTS, 'inbox-notice-390.png') });
  await noSeriousAxeViolations(small, 'sample inbox at 390px');
  await small.goto('/?create=1');
  await expect(small.getByRole('heading', { name: 'Create a project' })).toBeVisible();
  await small.getByLabel('Name', { exact: true }).fill('My phone bot');
  await noHorizontalScroll(small);
  await small.screenshot({ path: path.join(ARTIFACTS, 'new-project-390.png') });
  await small.getByRole('button', { name: 'Create project' }).click();
  await expect(small.getByRole('heading', { name: /My phone bot/, level: 2 })).toBeVisible();
  await small.getByLabel('Token name').fill('Phone');
  await small.getByRole('button', { name: 'Create token' }).click();
  await expect(small.getByRole('textbox', { name: 'New token' })).toBeInViewport();
  await expect(small.getByRole('heading', { name: 'Connect an application' })).toBeInViewport();
  await noHorizontalScroll(small);
  await small.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'project-connect-390.png') });
  await phone.close();

  // A real report through the REST API is what shows the star prompt.
  await submitGap(api, token, `Where is the first run guide ${Date.now()}?`, ['first-run-acceptance']);
  await expect.poll(async () => (await admin.call<{ show: boolean }>('GET', '/admin/star-prompt')).show).toBe(true);
  await starPromptLoaded(page, '/inbox');
  await expect(page.getByRole('complementary', { name: 'Support Kebivo' })).toBeVisible();
  expect(externalRequests).toEqual([]);

  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/admin/star-prompt/dismiss') && response.request().method() === 'POST'),
    page.getByRole('button', { name: 'Dismiss', exact: true }).click(),
  ]);
  await expect(page.getByRole('complementary', { name: 'Support Kebivo' })).toHaveCount(0);
  expect(await admin.call<{ show: boolean }>('GET', '/admin/star-prompt')).toEqual({ show: false });
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Group inbox', level: 1 })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Support Kebivo' })).toHaveCount(0);

  // Leave no sample data behind for the later specs.
  await page.getByRole('button', { name: 'Remove sample data' }).first().click();
  await page.getByRole('dialog', { name: 'Remove sample data?' }).getByRole('button', { name: 'Remove sample data' }).click();
  await expect(page.locator('.sample-banner')).toHaveCount(0);
  const remainingGroups = await admin.call<{ items: { representative: { question_excerpt: string } }[] }>('GET', '/admin/groups?limit=100');
  expect(remainingGroups.items.some(group => group.representative.question_excerpt === 'Can I return sale items?')).toBe(false);

  await context.close();
  await api.dispose();
});

test('connect panel receives a report sent outside the page while waiting', async ({ browser, baseURL, request }) => {
  const { api, admin } = await loginApi(baseURL!);
  const project = await admin.call<{ id: string }>('POST', '/projects', {
    name: 'Polling acceptance', slug: `polling-${Date.now()}`,
  });
  const token = (await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, {
    name: 'Polling acceptance token',
  })).token;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.clock.install();
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await page.goto('/');
  const projectChoice = page.getByRole('button', { name: /Polling acceptance/ });
  await expect(projectChoice).toBeVisible();
  await projectChoice.click();
  await expect(page.getByRole('heading', { name: 'Polling acceptance', level: 2 })).toBeVisible();
  const status = page.locator('.first-report [role="status"]');
  await expect(status).toContainText('Waiting for your first report.');
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-waiting-1280.png') });

  // The page says so when the two-minute window ends, and Check again starts a new one.
  await page.clock.fastForward(125_000);
  await expect(status).toHaveText('No report yet. Kebivo stopped checking. Press Check again after you send one.');
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-stopped-1280.png') });
  await noSeriousAxeViolations(page, 'project page after checking stopped');
  await page.setViewportSize({ width: 390, height: 844 });
  await noHorizontalScroll(page);
  expect(await page.locator('.snippet-code').evaluate((box) => box.scrollWidth - box.clientWidth), 'long snippet lines wrap at 390px').toBeLessThanOrEqual(0);
  await page.locator('.connect-panel').screenshot({ path: path.join(ARTIFACTS, 'connect-stopped-390.png') });
  await noSeriousAxeViolations(page, 'mobile project page after checking stopped');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(status).toHaveText('Waiting for your first report.');

  const response = await request.post(new URL('/api/v1/feedback', baseURL!).toString(), {
    headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': `polling-${Date.now()}` },
    data: { event_type: 'knowledge_gap', question: 'Does polling update the open panel?' },
  });
  expect(response.status(), await response.text()).toBe(202);
  await expect(status).toContainText('Received 1 report', { timeout: 15_000 });

  await context.close();
  await api.dispose();
});
