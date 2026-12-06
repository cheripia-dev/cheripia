/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { test } from '../e2e/fixtures.js';
import { registerUser, resetState, signIn, closeUserSetupDialog } from '../e2e/utils.js';

test.describe('After user setup', () => {
	test.beforeEach(async ({ page }) => {
		await resetState();
		await registerUser('admin', 'pass', true);
		await registerUser('alice', 'alice1234');
		await signIn(page, 'alice', 'alice1234');

		await closeUserSetupDialog(page);
	});

	test('replay account setup wizard', async ({ page }) => {
		// #37: 初期設定完了後に「初期設定をリプレイ」すると、空のダイアログではなく最初のページから開くこと
		await page.getByTestId('user-setup-continue').waitFor({ state: 'hidden' });
		await page.getByTestId('open-post-form').waitFor({ state: 'visible' });

		await page.getByRole('button', { name: /More!$/ }).click();
		await page.getByRole('button', { name: /Tools$/ }).click();
		await page.getByRole('menuitem', { name: /Replay initial setting$/ }).click();

		await test.expect(page.getByTestId('user-setup-continue')).toBeVisible();
		await test.expect(page.getByTestId('user-setup-back')).toHaveCount(0);
	});
});
