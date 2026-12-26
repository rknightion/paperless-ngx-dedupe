import { expect, test } from './fixtures/test-app';

test.afterEach(({ clearDB }) => clearDB());

test('the theme radio group has one tab stop and arrows move and select', async ({
  page,
  seedDB,
}) => {
  seedDB();
  await page.goto('/documents');
  const group = page.getByRole('radiogroup', { name: 'Colour theme' });
  const system = group.getByRole('radio', { name: 'System' });
  const light = group.getByRole('radio', { name: 'Light' });
  const dark = group.getByRole('radio', { name: 'Dark' });
  const tabStop = group.getByRole('radio').and(page.locator('[tabindex="0"]'));

  await expect(tabStop).toHaveCount(1);
  await expect(system).toBeChecked();
  await expect(system).toHaveAttribute('tabindex', '0');
  await system.focus();
  await page.keyboard.press('ArrowRight');
  await expect(light).toBeFocused();
  await expect(light).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(dark).toBeFocused();
  await expect(dark).toBeChecked();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await expect(tabStop).toHaveCount(1);
  await expect(dark).toHaveAttribute('tabindex', '0');
  await page.keyboard.press('ArrowUp');
  await expect(light).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(system).toBeFocused();
  await expect(system).toBeChecked();
});

test('the first Tab reveals a skip link that moves focus to main', async ({ page, seedDB }) => {
  seedDB();
  await page.goto('/documents');

  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  expect((await skip.boundingBox())?.width).toBeGreaterThan(1);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
});

test('narrow navigation wraps Tab through the selected theme radio', async ({ page, seedDB }) => {
  seedDB();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/documents');

  await page.getByRole('button', { name: 'Open navigation' }).focus();
  await page.keyboard.press('Enter');
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  const close = drawer.getByRole('button', { name: 'Close navigation' });
  const first = drawer.getByRole('link', { name: 'Paperless NGX Dedupe' });
  const group = drawer.getByRole('radiogroup', { name: 'Colour theme' });
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(first).toBeFocused();
  await page.keyboard.press('Shift+Tab');

  for (const name of ['System', 'Light', 'Dark']) {
    const selected = group.getByRole('radio', { name });
    await expect(selected).toBeChecked();
    await expect(selected).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(first).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(selected).toBeFocused();
    if (name !== 'Dark') await page.keyboard.press('ArrowRight');
  }
});

test('narrow navigation returns focus and blocks duplicate shortcuts', async ({ page, seedDB }) => {
  const seed = seedDB();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/duplicates/${seed.groupIds[0]}`);
  await expect(page.locator('#app-sidebar')).toHaveAttribute('inert', '');

  const open = page.getByRole('button', { name: 'Open navigation' });
  const close = page.getByRole('button', { name: 'Close navigation' });
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await page.keyboard.press('?');
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true })).toBeHidden();
  await expect(close).toBeFocused();
});
