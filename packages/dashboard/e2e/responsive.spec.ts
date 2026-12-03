// Phone and tablet widths: every page fits the window (WCAG 1.4.10 Reflow). Below the shell breakpoint the sidebar
// becomes a top bar with a Menu button that opens the navigation as a drawer; at desktop width nothing changes.
import { expect, type Page, test } from '@playwright/test';

const PAGES = [
  '/',
  '/live',
  '/map',
  '/map?screen=scr_tasks&tab=elements&element=el_tasks_icon',
  '/map?screen=scr_tasks&tab=revisits',
  '/queue',
  '/findings',
  '/findings/fnd_tb0001',
  '/findings/fnd_tb0002',
  '/findings/fnd_tb0003',
  '/findings/fnd_tb0004',
  '/leads',
  '/leads?layer=ruleset',
  '/leads?view=sent',
  '/leads?status=at_verification',
  '/leads?status=confirmed',
  '/leads?status=dismissed',
  '/warnings',
  '/runs',
  '/runs/run_tb0002',
  '/runs?session=ses_run1a1&step=stp_run1a1x021',
  '/personas',
  '/usage',
  '/setup',
  '/settings/health',
  '/settings/secrets',
  '/settings/vision',
  '/settings/brain',
  '/settings/hosts',
  '/settings/target',
  '/settings/ruleset',
  '/settings/github',
  '/settings/limits',
  '/settings/data',
  '/settings/appearance',
] as const;

const NARROW = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 768, height: 1024 },
] as const;

/** How far the page and <main> scroll sideways, and which elements stick out past the right edge of the window. */
function overflow(page: Page) {
  return page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('main')!;
    const vw = document.documentElement.clientWidth;
    // An element inside a box that scrolls on its own (a wide table in its card) may be wider than the window.
    const scrolls = (el: Element) => {
      for (let p = el.parentElement; p && p !== main; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX;
        if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') return true;
      }
      return false;
    };
    const sticking = [...main.querySelectorAll<HTMLElement>('*')]
      .filter((el) => el.getBoundingClientRect().right > vw + 1 && el.getClientRects().length && !scrolls(el))
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} → ${Math.round(el.getBoundingClientRect().right)}`);
    return {
      page: document.documentElement.scrollWidth - vw,
      main: main.scrollWidth - main.clientWidth,
      mainWidth: main.clientWidth,
      sticking,
    };
  });
}

for (const size of NARROW) {
  test.describe(`${size.name} (${size.width} px)`, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    for (const path of PAGES) {
      test(`${path} fits the window`, async ({ page }) => {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
        const r = await overflow(page);
        expect(r.mainWidth, '<main> takes the full width').toBeGreaterThan(size.width - 40);
        expect(r.sticking, 'elements past the right edge').toEqual([]);
        expect(r.main, '<main> scrolls sideways').toBeLessThanOrEqual(1);
        expect(r.page, 'page scrolls sideways').toBeLessThanOrEqual(0);
      });
    }

    test('the Menu button opens the navigation, and following a link closes it', async ({ page }) => {
      await page.goto('/');
      const nav = page.getByRole('navigation', { name: 'Main' });
      await expect(nav).toBeHidden();
      const menu = page.getByRole('button', { name: 'Menu' });
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      await menu.click();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await expect(nav).toBeVisible();
      await expect(page.getByRole('combobox', { name: 'Project' })).toBeVisible();
      await expect(page.getByTestId('launch-button')).toBeVisible();
      await nav.getByRole('link', { name: 'Runs' }).click();
      await expect(page).toHaveURL(/\/runs$/);
      await expect(nav).toBeHidden();
      await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
    });

    test('Escape and the backdrop close the menu and focus returns to the Menu button', async ({ page }) => {
      await page.goto('/findings');
      const menu = page.getByRole('button', { name: 'Menu' });
      const nav = page.getByRole('navigation', { name: 'Main' });
      await menu.click();
      await expect(nav).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(nav).toBeHidden();
      await expect(menu).toBeFocused();
      await menu.click();
      await expect(page.getByTestId('drawer-backdrop')).toBeVisible();
      // The backdrop is the page area right of the drawer.
      await page.mouse.click(size.width - 10, size.height - 10);
      await expect(nav).toBeHidden();
    });

    test('the Launch sheet covers the whole width', async ({ page }) => {
      await page.goto('/?launch=new');
      const sheet = page.getByRole('dialog');
      await expect(sheet).toBeVisible();
      // Wait for the slide-in to end, then: the sheet ends at the right edge and is 600 px or the whole window.
      await expect.poll(async () => Math.round((await sheet.boundingBox())!.x + (await sheet.boundingBox())!.width)).toBe(size.width);
      const box = (await sheet.boundingBox())!;
      expect(Math.round(box.width)).toBe(Math.min(size.width, 600));
      const scrim = (await page.locator('.sheet-scrim').boundingBox())!;
      expect(Math.round(scrim.x), 'the scrim covers the whole window').toBe(0);
    });
  });
}

test.describe('desktop (1440 px)', () => {
  test('keeps the sidebar: navigation always shown, no Menu button', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Menu' })).toBeHidden();
    const sidebar = (await page.locator('.sidebar').boundingBox())!;
    expect(Math.round(sidebar.width)).toBe(224);
    expect(Math.round(sidebar.height)).toBe(900);
  });
});
