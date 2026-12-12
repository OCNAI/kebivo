import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { INTERNAL_RECEIVER, signIn, submitGap } from './helpers';
import { loginApi } from './seed';

const screenshotDir = resolve(process.cwd(), '../artifacts/unused-destination');

test('route project reports to a new destination and see its delivery', async ({ page }) => {
  const { api, admin } = await loginApi(process.env.E2E_BASE_URL ?? 'http://127.0.0.1:18000');
  await mkdir(screenshotDir, { recursive: true });
  const suffix = Math.random().toString(36).slice(2, 8);
  const project = await admin.call<{ id: string; name: string }>('POST', '/projects', {
    name: `Routing project ${suffix}`, slug: `routing-project-${suffix}`,
  });
  const destination = await admin.call<{ id: string; name: string }>('POST', '/destinations', {
    name: `Routing webhook ${suffix}`, type: 'webhook', allow_private_network: true,
    config: { url: `${INTERNAL_RECEIVER}/unused-${suffix}`, signing: false, auth: { type: 'none' } },
  });
  const token = await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, { name: 'Routing test' });

  try {
    await signIn(page);
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await page.goto('/destinations');
    await page.getByRole('row').filter({ hasText: destination.name }).getByRole('button', { name: 'View' }).click();
    await expect(page.getByRole('heading', { name: 'Nothing is sent here yet' })).toBeVisible();
    await page.screenshot({ path: resolve(screenshotDir, 'unused-1280.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: resolve(screenshotDir, 'unused-390.png'), fullPage: true });

    await page.getByRole('button', { name: "Send a project's reports here" }).click();
    await page.getByLabel('Project').selectOption(project.id);
    await page.getByRole('button', { name: 'Use as fallback destination' }).click();
    await expect(page.getByRole('heading', { name: 'Reports are routed here' })).toBeVisible();
    await page.screenshot({ path: resolve(screenshotDir, 'assigned-390.png'), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.screenshot({ path: resolve(screenshotDir, 'assigned-1280.png'), fullPage: true });

    const question = `Where should reports go ${suffix}?`;
    await submitGap(api, token.token, question, []);
    await expect.poll(async () => {
      const deliveries = await admin.call<{ items: { project_id: string }[] }>('GET', `/deliveries?destination_id=${destination.id}&limit=10`);
      return deliveries.items.some(item => item.project_id === project.id);
    }, { timeout: 60_000 }).toBe(true);
    await page.goto(`/deliveries?destination_id=${destination.id}`);
    const deliveryRow = page.getByRole('row').filter({ hasText: project.name }).filter({ hasText: destination.name });
    await expect(deliveryRow).toBeVisible();
    await page.screenshot({ path: resolve(screenshotDir, 'delivery-1280.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: resolve(screenshotDir, 'delivery-390.png'), fullPage: true });
  } finally {
    await api.dispose();
  }
});
