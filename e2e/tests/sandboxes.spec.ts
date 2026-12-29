import { expect, test } from '@playwright/test';

test('sandbox dashboard shows hosts, instances, and the seeded profile', async ({ page }) => {
  // Arrange: open the sandbox dashboard.
  await page.goto('/sandboxes');
  await expect(page.getByRole('heading', { name: '沙箱管理' })).toBeVisible();

  // Assert: no runner is registered in the fresh E2E database.
  await expect(page.getByText('还没有沙箱实例')).toBeVisible();
  await page.getByRole('tab', { name: /主机/ }).click();
  await expect(page.getByText('还没有登记主机')).toBeVisible();

  // Act: open the profile tab.
  await page.getByRole('tab', { name: /沙箱配置/ }).click();

  // Assert: the seeded Node 22 profile is listed and active.
  const profile = page.locator('.list-row').filter({ hasText: 'Node 22 沙箱' });
  await expect(profile).toBeVisible();
  await expect(profile.getByText('启用')).toBeVisible();

  // Act: create a new sandbox profile, verify it appears, then delete it.
  await page.getByRole('button', { name: '+ 新建配置' }).click();
  await page.getByLabel('名称').fill('E2E 临时沙箱');
  await page.getByLabel('Rootfs 路径').fill('/var/lib/autosdd/rootfs/e2e');
  await page.getByRole('button', { name: '保存配置' }).click();

  const createdRow = page.locator('.list-row').filter({ hasText: 'E2E 临时沙箱' });
  await expect(createdRow).toBeVisible();
  await createdRow.getByRole('button', { name: '删除' }).click();
  await page.getByRole('button', { name: '确认删除' }).click();
  await expect(createdRow).toHaveCount(0);
});
