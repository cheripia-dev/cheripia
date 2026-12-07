/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { describe, beforeAll, test } from 'vitest';
import { api, initTestDb, randomString, signup, waitFire } from '../utils.js';
import type * as misskey from 'misskey-js';
import { MiFollowing } from '@/models/Following.js';

describe('Streaming', () => {
	let Followings: any;

	const follow = async (follower: any, followee: any) => {
		await Followings.save({
			id: 'a',
			followerId: follower.id,
			followeeId: followee.id,
			followerHost: follower.host,
			followerInbox: null,
			followerSharedInbox: null,
			followeeHost: followee.host,
			followeeInbox: null,
			followeeSharedInbox: null,
		});
	};

	describe('Streaming', () => {
		let ayano: misskey.entities.SignupResponse;
		let kyoko: misskey.entities.SignupResponse;

		beforeAll(async () => {
			const connection = await initTestDb(true);
			Followings = connection.getRepository(MiFollowing);

			ayano = await signup({ username: 'ayano' });
			kyoko = await signup({ username: 'kyoko' });

			// Follow: ayano => kyoko
			await follow(ayano, kyoko);
		}, 1000 * 60 * 2);

		describe('Home Timeline', () => {
			test('withCats: true のときノートが流れる', async () => {
				await api('i/update', {
					isCat: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'homeTimeline',	// ayano:home
					() => api('notes/create', { text: 'meow' }, kyoko),	// cat kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, true);
				await api('i/update', {
					isCat: false,
				}, kyoko);
			});

			test('withCats: true のときノートが流れない', async () => {
				const fired = await waitFire(
					ayano, 'homeTimeline',	// ayano:home
					() => api('notes/create', { text: 'test' }, kyoko),	// kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, false);
			});

			test('withBots: false のときBOTのノートが流れない', async () => {
				await api('i/update', {
					isBot: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'homeTimeline',	// ayano:home
					() => api('notes/create', { text: 'bot test' }, kyoko),	// bot kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withBots: false },
				);

				assert.strictEqual(fired, false);
				await api('i/update', {
					isBot: false,
				}, kyoko);
			});

			test('withBots: false のとき通常ユーザーのノートが流れる', async () => {
				const fired = await waitFire(
					ayano, 'homeTimeline',	// ayano:home
					() => api('notes/create', { text: 'human test' }, kyoko),	// kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withBots: false },
				);

				assert.strictEqual(fired, true);
			});
		});

		describe('Local Timeline', () => {
			test('withCats: true のときノートが流れる', async () => {
				await api('i/update', {
					isCat: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'localTimeline',	// ayano:local
					() => api('notes/create', { text: 'meow' }, kyoko),	// cat kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, true);
				await api('i/update', {
					isCat: false,
				}, kyoko);
			});

			test('withCats: true のときノートが流れない', async () => {
				const fired = await waitFire(
					ayano, 'localTimeline',	// ayano:local
					() => api('notes/create', { text: 'test' }, kyoko),	// kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, false);
			});

			test('withBots: false のときBOTのノートが流れない', async () => {
				await api('i/update', {
					isBot: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'localTimeline',	// ayano:local
					() => api('notes/create', { text: 'bot test' }, kyoko),	// bot kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withBots: false },
				);

				assert.strictEqual(fired, false);
				await api('i/update', {
					isBot: false,
				}, kyoko);
			});
		});

		describe('Hybrid Timeline', () => {
			test('withCats: true のときノートが流れる', async () => {
				await api('i/update', {
					isCat: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'hybridTimeline',	// ayano:hybrid
					() => api('notes/create', { text: 'meow' }, kyoko),	// cat kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, true);
				await api('i/update', {
					isCat: false,
				}, kyoko);
			});

			test('withCats: true のときノートが流れない', async () => {
				const fired = await waitFire(
					ayano, 'hybridTimeline',	// ayano:hybrid
					() => api('notes/create', { text: 'test' }, kyoko),	// kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, false);
			});

			test('withBots: false のときBOTのノートが流れない', async () => {
				await api('i/update', {
					isBot: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'hybridTimeline',	// ayano:hybrid
					() => api('notes/create', { text: 'bot test' }, kyoko),	// bot kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withBots: false },
				);

				assert.strictEqual(fired, false);
				await api('i/update', {
					isBot: false,
				}, kyoko);
			});
		});

		describe('Global Timeline', () => {
			test('withCats: true のときノートが流れる', async () => {
				await api('i/update', {
					isCat: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'globalTimeline',	// ayano:global
					() => api('notes/create', { text: 'meow' }, kyoko),	// cat kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, true);
				await api('i/update', {
					isCat: false,
				}, kyoko);
			});

			test('withCats: true のときノートが流れない', async () => {
				const fired = await waitFire(
					ayano, 'globalTimeline',	// ayano:global
					() => api('notes/create', { text: 'test' }, kyoko),	// kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withCats: true },
				);

				assert.strictEqual(fired, false);
			});

			test('withBots: false のときBOTのノートが流れない', async () => {
				await api('i/update', {
					isBot: true,
				}, kyoko);
				const fired = await waitFire(
					ayano, 'globalTimeline',	// ayano:global
					() => api('notes/create', { text: 'bot test' }, kyoko),	// bot kyoko note
					msg => msg.type === 'note' && msg.body.userId === kyoko.id,	// wait kyoko
					{ withBots: false },
				);

				assert.strictEqual(fired, false);
				await api('i/update', {
					isBot: false,
				}, kyoko);
			});
		});

		describe('Channel Timeline', () => {
			let testChannel: misskey.entities.Channel;
			let otherChannel: misskey.entities.Channel;

			beforeAll(async () => {
				testChannel = await api('channels/create', { name: 'test-channel', username: randomString() }, kyoko).then(x => x.body);
				otherChannel = await api('channels/create', { name: 'other-channel', username: randomString() }, ayano).then(x => x.body);
			});

			test('自分のチャンネル投稿が流れる', async () => {
				const fired = await waitFire(
					kyoko, 'channel',
					() => api('notes/create', { text: 'channel post', channelId: testChannel.id }, kyoko),
					msg => msg.type === 'note' && msg.body.text === 'channel post',
					{ channelId: testChannel.id },
				);

				assert.strictEqual(fired, true);
			});

			test('フォローしていないユーザーのチャンネル投稿が流れる', async () => {
				const fired = await waitFire(
					kyoko, 'channel',
					() => api('notes/create', { text: 'channel post by ayano', channelId: testChannel.id }, ayano),
					msg => msg.type === 'note' && msg.body.text === 'channel post by ayano',
					{ channelId: testChannel.id },
				);

				assert.strictEqual(fired, true);
			});

			test('別のチャンネルの投稿は流れない', async () => {
				const fired = await waitFire(
					kyoko, 'channel',
					() => api('notes/create', { text: 'other channel post', channelId: otherChannel.id }, ayano),
					msg => msg.type === 'note' && msg.body.text === 'other channel post',
					{ channelId: testChannel.id },
				);

				assert.strictEqual(fired, false);
			});
		});
	});
});
