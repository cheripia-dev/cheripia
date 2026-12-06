/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, test, beforeAll } from 'vitest';
import { strictEqual } from 'node:assert';
import * as Misskey from 'misskey-js';
import { createAccount, type LoginUser, resolveRemoteUser, sleep } from './utils.js';

describe('User', () => {
	describe('Remote user', () => {
		let alice: LoginUser, bob: LoginUser;
		let aliceInB: Misskey.entities.UserDetailedNotMe;

		beforeAll(async () => {
			[alice, bob] = await Promise.all([
				createAccount('a.test'),
				createAccount('b.test'),
			]);

			aliceInB = await resolveRemoteUser('a.test', alice.id, bob);
		});

		test('Bob can retrieve Alice\'s username change even though Bob does not follow Alice.', async () => {
			const aliceFollowers = await alice.client.request('users/followers', { userId: alice.id });
			strictEqual(aliceFollowers.length, 0);

			const bobFollowers = await bob.client.request('users/followers', { userId: bob.id });
			strictEqual(bobFollowers.length, 0);

			const renewedAlice = await alice.client.request('i/update', { name: 'alice-test' });
			strictEqual(renewedAlice.name, 'alice-test');
			await sleep();

			await bob.client.request('federation/update-remote-user', { userId: aliceInB.id });
			await sleep();

			// キャッシュされている場合、nameがnullで返ってきてnameの変更が反映されていないように見える
			const newAliceInB = await bob.client.request('users/show', { userId: aliceInB.id });
			strictEqual(newAliceInB.name, 'alice-test');
		});
	});
});
