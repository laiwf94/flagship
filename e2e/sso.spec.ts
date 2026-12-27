import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { DEX_USER } from '../apps/server/test/dex';

/**
 * Single sign-on from the sign-in page against Dex, the OpenID provider that
 * global setup starts beside the server. Dex's mock connector signs in
 * DEX_USER at once, so the browser goes from the button through Dex and the
 * callback to the page it asked for without a form in between.
 */

const base = () => {
  const b = process.env.E2E_BASE_URL;
  if (b === undefined) throw new Error('E2E_BASE_URL not set; run through playwright.config.ts');
  return b;
};

test('signs in with OIDC from the sign-in page and lands where it was going', async ({ page }) => {
  await page.goto(`${base()}/p/default/production/flags?status=on`);
  await expect(page).toHaveURL(/\/sign-in\?next=/);
  const sso = page.getByRole('link', { name: 'Sign in with Dex' });
  await expect(sso).toBeVisible();

  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    result.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);

  // Through Dex: the authorization request carries PKCE, state and nonce.
  const authorize = page.waitForRequest((r) => new URL(r.url()).pathname === '/dex/auth');
  await sso.click();
  const asked = new URL((await authorize).url());
  expect(asked.searchParams.get('code_challenge_method')).toBe('S256');
  expect(asked.searchParams.get('state')).toMatch(/^[\w-]{43}$/);
  expect(asked.searchParams.get('nonce')).toMatch(/^[\w-]{43}$/);

  await expect(page.getByRole('heading', { name: 'Flags' })).toBeVisible();
  await expect(page).toHaveURL(`${base()}/p/default/production/flags?status=on`);
  const me = await page.request.get(`${base()}/api/session`);
  expect(me.ok()).toBe(true);
  const { user } = (await me.json()) as {
    user: { id: string; email: string; name: string; role: string };
  };
  // The groups claim `authors` maps to editor.
  expect(user).toMatchObject({ email: DEX_USER.email, name: DEX_USER.name, role: 'editor' });

  // Signing out and in again finds the same user, not a second one.
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('link', { name: 'Sign in with Dex' }).click();
  await expect(page.getByRole('heading', { name: 'Flags' })).toBeVisible();
  const again = (await (await page.request.get(`${base()}/api/session`)).json()) as {
    user: { id: string };
  };
  expect(again.user.id).toBe(user.id);
});

test('a single sign-on account has no password to sign in with', async ({ page }) => {
  await page.goto(`${base()}/sign-in`);
  await page.getByLabel('Email').fill(DEX_USER.email);
  await page.getByLabel('Password').fill('any password at all');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Email or password is incorrect.');
});

test('a callback this browser did not start is refused and explained', async ({ page }) => {
  await page.goto(`${base()}/auth/oidc/callback?state=forged-state&code=stolen`);
  await expect(page).toHaveURL(`${base()}/sign-in?sso_error=state`);
  await expect(page.getByRole('alert')).toContainText(
    'Single sign-on took too long or was started in another browser.',
  );
  // Nobody was signed in.
  expect((await page.request.get(`${base()}/api/session`)).status()).toBe(401);
});
