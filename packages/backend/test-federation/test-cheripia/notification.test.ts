/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { strictEqual } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { describe, test, beforeAll, afterAll, vi } from 'vitest';
import * as Misskey from 'misskey-js';
import { assertNotificationReceived, createAccount, type LoginUser } from './utils.js';

const ANTENNA_KEYWORD = 'Alice';

/**
 * Antenna は Redis pub/sub 経由で非同期にキャッシュへ反映されるため、
 * `antennas/create` の直後に投稿するとキャッシュ未反映でノートがマッチせず、
 * 通知自体が生成されないことがある。
 * キーワードにマッチする warm-up ノートが `antennas/notes` に現れるまで待ち、
 * キャッシュが有効になったことを確認する。
 *
 * warm-up ノートの本文は本テストの通知条件 (`My name is Alice`) と一致しないため、
 * 本検証の通知判定には影響しない。
 */
async function waitForAntennaReady(receiver: LoginUser, antennaId: string, keyword: string): Promise<void> {
	await vi.waitFor(async () => {
		const warmupText = `${keyword} antenna ready ${randomUUID()}`;
		await receiver.client.request('notes/create', { text: warmupText });

		const notes = await receiver.client.request('antennas/notes', { antennaId });
		strictEqual(
			notes.some(note => note.text === warmupText),
			true,
			`antenna ${antennaId} did not match the warm-up note for "${keyword}" yet (cache may not be ready)`,
		);
	}, { timeout: 15_000, interval: 1_000 });
}

describe('Notification', () => {
	let alice: LoginUser;

	beforeAll(async () => {
		alice = await createAccount('a.test');
	});

	describe('Note Antenna Notification', () => {
		let aliceAntenna: Misskey.entities.Antenna | undefined;

		test('Get notification when antenna matches', async () => {
			const text = `My name is ${ANTENNA_KEYWORD}`;
			const antenna = await alice.client.request('antennas/create', {
				name: 'Alice\'s Egosurfing Antenna',
				src: 'all',
				keywords: [[ANTENNA_KEYWORD]],
				excludeKeywords: [],
				users: [],
				caseSensitive: false,
				localOnly: false,
				withReplies: true,
				withFile: false,
				notify: true,
			});
			aliceAntenna = antenna;
			await waitForAntennaReady(alice, antenna.id, ANTENNA_KEYWORD);
			await assertNotificationReceived(
				'a.test', alice,
				async () =>	await alice.client.request('notes/create', { text }),
				notification => notification.type === 'note' && notification.note.userId === alice.id && notification.note.text === text,
				true,
			);
		});

		afterAll(async () => {
			if (aliceAntenna != null) {
				await alice.client.request('antennas/delete', { antennaId: aliceAntenna.id });
			}
		});
	});
});
