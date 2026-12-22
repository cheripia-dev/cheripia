/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { beforeAll, describe, test } from 'vitest';
import { signup, successfulApiCall } from '../utils.js';
import type * as misskey from 'misskey-js';

describe('ユーザー', () => {
	const stripUndefined = <T extends { [key: string]: any } >(orig: T): Partial<T> => {
		return Object.entries({ ...orig })
			.filter(([, value]) => value !== undefined)
			.reduce((obj: Partial<T>, [key, value]) => {
				obj[key as keyof T] = value;
				return obj;
			}, {});
	};

	let alice: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;
	let carol: misskey.entities.SignupResponse;

	beforeAll(async () => {
		alice = await signup({ username: 'alice' });
		bob = await signup({ username: 'bob' });
		carol = await signup({ username: 'carol' });
	});

	const show = async (id: string, me = alice): Promise<misskey.entities.UserDetailed> => {
		return successfulApiCall({ endpoint: 'users/show', parameters: { userId: id }, user: me });
	};

	// UserLiteのキーが過不足なく入っている？
	const userLite = (user: misskey.entities.UserLite): Partial<misskey.entities.UserLite> => {
		return stripUndefined({
			id: user.id,
			name: user.name,
			username: user.username,
			host: user.host,
			avatarUrl: user.avatarUrl,
			avatarBlurhash: user.avatarBlurhash,
			avatarDecorations: user.avatarDecorations,
			isLocked: user.isLocked,
			isBot: user.isBot,
			isCat: user.isCat,
			channelId: user.channelId,
			instance: user.instance,
			emojis: user.emojis,
			onlineStatus: user.onlineStatus,
			badgeRoles: user.badgeRoles,

			// BUG isAdmin/isModeratorはUserLiteではなくMeDetailedOnlyに含まれる。
			isAdmin: undefined,
			isModerator: undefined,
		});
	};

	test('をID指定で取得することができ、UserLiteが返る', async () => {
		const response = await successfulApiCall({ endpoint: 'users/show', parameters: { userId: bob.id, detail: false }, user: alice });
		const expected = userLite(await show(bob.id, alice));
		assert.deepStrictEqual(response, expected);
	});

	test('をID指定のリスト形式で取得することができ、UserLiteが返る', async () => {
		const parameters = { userIds: [bob.id, alice.id, carol.id], detail: false };
		const response = await successfulApiCall({ endpoint: 'users/show', parameters, user: alice });
		const expected = [
			userLite(await show(bob.id, alice)),
			userLite(await show(alice.id, alice)),
			userLite(await show(carol.id, alice)),
		];
		assert.deepStrictEqual(response, expected);
	});
});
