import { expect, test } from '@playwright/test';
import { signIn, submitGap } from './helpers';
import { loginApi } from './seed';

test('Open routing from a group selects its project and scrolls to routing', async ({ page }) => {
  const { api, admin } = await loginApi(process.env.E2E_BASE_URL ?? 'http://127.0.0.1:18000');
  try {
    const project = await admin.call<{ id: string }>('POST', '/projects', {
      name: 'Routing navigation check', slug: `routing-navigation-${Math.random().toString(36).slice(2, 9)}`,
    });
    const other = `Other project ${project.id.slice(0, 8)}`;
    await admin.call('POST', '/projects', { name: other, slug: `other-${project.id.slice(0, 8)}` });
    const token = await admin.call<{ token: string }>('POST', `/projects/${project.id}/tokens`, { name: 'Routing navigation test' });
    await submitGap(api, token.token, `Where is the routing navigation test ${project.id}?`, []);
    const groups = await admin.call<{ items: { id: string }[] }>('GET', `/admin/groups?project_id=${project.id}&limit=1`);
    expect(groups.items).toHaveLength(1);

    await signIn(page);
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    await page.goto(`/inbox/groups/${groups.items[0].id}`);
    await expect(page.getByRole('heading', { name: 'Delivery history' })).toBeVisible();
    await page.getByRole('button', { name: 'Open routing' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?project=${project.id}#routing$`));
    await expect(page.getByRole('heading', { name: 'Routing rules' })).toBeVisible();
    await expect.poll(() => page.locator('#routing').evaluate(element => element.getBoundingClientRect().top)).toBeLessThan(800);

    // Picking another project afterwards must stick, although the URL still names the first one.
    await page.locator('.project-choice').filter({ hasText: other }).click();
    await expect(page.getByRole('heading', { level: 2, name: other })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('heading', { level: 2, name: other })).toBeVisible();
  } finally {
    await api.dispose();
  }
});
