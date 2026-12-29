import { expect, test } from '@playwright/test';
import { assertNoHorizontalOverflow } from './fixtures';

test('ATI mock preview has responsive forecast disclosure and native configuration', async ({ page }) => {
  // The existing preview is explicitly synthetic; never access a trading account.
  await page.route('**/api/v1/**', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: '{}',
  }));
  await page.goto('/ati-demo');
  await expect(page.getByText(/MOCKED status payload/)).toBeVisible();
  const panel = page.getByTestId('ati-status-panel');
  const configure = panel.getByRole('button', { name: 'Configure' });
  const forecastToggle = panel.getByTestId('ati-forecast-toggle');
  await expect(forecastToggle).toHaveAccessibleName('Show multi-horizon forecasts');
  await expect(configure).toBeVisible();
  await expect(forecastToggle).toBeVisible();
  for (const button of [configure, forecastToggle]) {
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await button.evaluate(el => getComputedStyle(el).borderRadius)).toBe('10px');
  }

  await forecastToggle.click();
  await expect(forecastToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(forecastToggle).toHaveAccessibleName('Hide multi-horizon forecasts');
  await expect(panel.getByTestId('ati-forecast-table-EURUSD').locator('tbody tr')).toHaveCount(10);
  const scrollRegion = panel.getByRole('region', { name: 'EURUSD multi-horizon forecasts' });
  await expect(scrollRegion).toBeVisible();
  expect(await scrollRegion.evaluate(el => getComputedStyle(el).overflowX)).toBe('auto');
  if (page.viewportSize()!.width <= 480) {
    expect(await scrollRegion.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  }
  await assertNoHorizontalOverflow(page);
  await forecastToggle.click();
  await expect(forecastToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByTestId('ati-forecast-panel')).toHaveCount(0);

  await configure.click();
  const dialog = page.getByTestId('ati-settings-modal');
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(el => el.matches(':modal'))).toBe(true);
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await expect(dialog.getByTestId('ati-settings-save')).toBeDisabled();
  await dialog.getByTestId('ati-mode-TREND_TRADING').locator('input').check();
  await expect(dialog.getByTestId('ati-settings-save')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(configure).toBeFocused();
  await expect(panel.getByTestId('ati-status-preference')).toContainText('Intelligent Automatic');
});
