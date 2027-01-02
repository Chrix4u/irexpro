import { test, expect } from '@playwright/test';
import { gotoAsAuthenticated, assertNoHorizontalOverflow, assertNoConsoleErrors } from './fixtures';

test('new users can reach and search their user guide from the workspace', async ({ page }) => {
  await gotoAsAuthenticated(page, '/dashboard', { heading: /welcome back/i });
  const mobile = (page.viewportSize()?.width ?? 1024) <= 700;
  if (mobile) {
    await page.getByRole('button', { name: 'More navigation' }).click();
    await page.getByRole('dialog').getByRole('link', { name: 'Help & guides' }).click();
  } else {
    await page.getByRole('navigation', { name: 'Primary workspace navigation' }).getByRole('link', { name: 'Help & guides' }).click();
  }
  await expect(page).toHaveURL(/\/help$/);
  await expect(page.getByRole('heading', { name: 'Help & guides' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Guide topics' })).toBeVisible();
  await expect(page.locator('.irex-guide__hero').getByText('Start with practice funds.')).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('11 guide topics');
  await expect(page.locator('#broker').getByText(/LIVE uses real funds at a broker. Losses are possible./i)).toBeVisible();
  await assertNoHorizontalOverflow(page);

  const search = page.getByRole('searchbox', { name: 'Search the guide' });
  await search.fill('settlement pending');
  await expect(page.getByRole('heading', { name: 'Positions, orders and reporting' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Fees and payments' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Guide topics' }).getByRole('link', { name: 'Positions, orders and reporting' }).click();
  await expect(page).toHaveURL(/#reports$/);
  await expect(page.getByRole('heading', { name: 'Positions, orders and reporting' })).toBeInViewport();

  await page.getByRole('link', { name: 'Back to topics' }).first().click();
  await expect(search).toBeInViewport();
  await search.fill('no-match-zzzz');
  await expect(page.getByText('No topics match your search.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('heading', { name: 'Risk settings and daily-loss protection' })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  assertNoConsoleErrors(page);
});

test('a contextual help link opens the requested article after session restore', async ({ page }) => {
  await gotoAsAuthenticated(page, '/help#daily-loss', { heading: 'Help & guides' });
  await expect(page.getByRole('heading', { name: 'Risk settings and daily-loss protection' })).toBeInViewport();
  await expect(page.getByText(/does not resume an already paused session/)).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test('the public guide supports direct topic links without signing in', async ({ page }) => {
  await page.route('**/api/v1/auth/refresh', route => route.fulfill({
    status: 401, contentType: 'application/json', body: '{"message":"No session"}',
  }));
  await page.goto('/help#daily-loss');
  await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
  await expect(page.locator('.irex-guide__risk')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Risk settings and daily-loss protection' })).toBeInViewport();
  await expect(page.getByRole('navigation', { name: 'Primary workspace navigation' })).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
});
