/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as assert from 'assert';
import { setTimeout } from 'node:timers/promises';
import { describe, beforeAll, test, vi } from 'vitest';
import { entities } from 'misskey-js';
import { SignupResponse } from 'misskey-js/entities.js';
import { api, post, randomString, signup, uploadFile, UserToken, waitFire } from '../utils.js';

const waitForPushToTlOptions = { timeout: 3000, interval: 25 };

async function renote(noteId: string, user: UserToken): Promise<entities.Note> {
	return await api('notes/create', { renoteId: noteId }, user).then(it => it.body.createdNote);
}

async function createChannel(name: string, user: UserToken): Promise<entities.ChannelsCreateResponse> {
	return (await api('channels/create', { name, username: randomString() }, user)).body;
}

async function followChannel(channelId: string, user: UserToken) {
	return await api('channels/follow', { channelId }, user);
}

async function muteChannel(channelId: string, user: UserToken) {
	await api('channels/mute/create', { channelId }, user);
}

describe('Timelines', () => {
	let root: SignupResponse;

	beforeAll(async () => {
		root = await signup({ username: 'root' });
	}, 1000 * 60 * 2);

	describe.each([
		{ enableFanoutTimeline: true },
		{ enableFanoutTimeline: false },
	])('Timelines (enableFanoutTimeline: $enableFanoutTimeline)', ({ enableFanoutTimeline }) => {
		function waitForPushToTl() {
			return setTimeout(250);
		}

		beforeAll(async () => {
			await api('admin/update-meta', { enableFanoutTimeline }, root);
		}, 1000 * 60 * 2);

		describe('Home TL', () => {
			describe('Channel', () => {
				test('チャンネル未フォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＝　TLに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネル未フォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＋　チャンネルミュート　＝　TLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);
					await muteChannel(channel.id, alice);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('チャンネル未フォロー　＋　ユーザ未フォロー　＋　チャンネル投稿を含める設定　＝　TLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('チャンネル投稿を含める設定を切った後はTLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);

					await api('i/update', { includeChannelPostsInTimeline: false }, alice);

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('自分のチャンネル投稿は設定に関係なくTLに流れる', async () => {
					const [alice] = await Promise.all([signup()]);

					const channel = await createChannel('channel', alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('ミュートしているチャンネルへの自分のチャンネル投稿はTLに流れない', async () => {
					const [alice] = await Promise.all([signup()]);

					const channel = await createChannel('channel', alice);
					await muteChannel(channel.id, alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), false);
				});

				test('チャンネルフォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＝　TLに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);
					await followChannel(channel.id, alice);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネル投稿を含める設定をONにしても自分のチャンネル投稿はTLに流れる', async () => {
					const [alice] = await Promise.all([signup()]);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('ユーザーフォロー　＋　チャンネル投稿を含める設定　＋　自分のチャンネル投稿　＝　TLに流れる', async () => {
					// DB取得経路で channelPostsOf のパラメータ上書きにより自分の投稿が落ちる回帰対策
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const aliceNote = await post(alice, { text: 'my channel post', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネルフォローのみ　＋　ミュートしているチャンネルへの自分のチャンネル投稿はTLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);

					const bobChannel = await createChannel('channel', bob);
					await followChannel(bobChannel.id, alice);

					const mutedChannel = await createChannel('muted channel', alice);
					await muteChannel(mutedChannel.id, alice);

					const aliceNote = await post(alice, { text: 'ng', channelId: mutedChannel.id });
					const aliceOkNote = await post(alice, { text: 'ok', channelId: bobChannel.id });

					// ミュート済みチャンネルへの投稿は流れないことを、フォローしているチャンネルへの投稿が流れた後で確認する（タイミングずれを防ぐため）
					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceOkNote.id), true);
						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), false);
					}, waitForPushToTlOptions);
				});

				test('ミュートしているチャンネル投稿の自分のチャンネル外リノートはTLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);

					const channel = await createChannel('channel', bob);
					await muteChannel(channel.id, alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });
					const aliceRenote = await renote(aliceNote.id, alice);

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === aliceRenote.id), false);
				});

				test('ユーザー・チャンネル双方フォロー済みでミュートしているチャンネル投稿のチャンネル外リノートはTLに流れない', async () => {
					// 「ユーザー・チャンネルともにフォローあり」分岐の renoteChannelId ミュート除外の回帰対策
					const [alice, bob, carol] = await Promise.all([signup(), signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);

					const followedChannel = await createChannel('followed channel', carol);
					await followChannel(followedChannel.id, alice);

					const mutedChannel = await createChannel('muted channel', bob);
					await muteChannel(mutedChannel.id, alice);

					const bobNote = await post(bob, { text: 'ng', channelId: mutedChannel.id });
					const aliceRenote = await renote(bobNote.id, alice);

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
					assert.strictEqual(res.body.some((note: any) => note.id === aliceRenote.id), false);
				});

				test('フォローしているユーザーのチャンネル内返信は返信を表示しない設定ならTLに流れない', async () => {
					const [alice, bob, carol] = await Promise.all([signup(), signup(), signup()]);
					await api('following/create', { userId: bob.id, withReplies: false }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const carolNote = await post(carol, { text: 'base', channelId: channel.id });
					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });
					const bobReply = await post(bob, { text: 'reply', replyId: carolNote.id, channelId: channel.id });

					// bobNote が流れる（＝Redisリストが空でなくDBフォールバックが起きない）ことを確認してから、返信が流れないことを見る
					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);

					await waitForPushToTl();

					const res = await api('notes/timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobReply.id), false);
				});

				test('チャンネル投稿を含める設定 ＋ ファイル付きチャンネル投稿 ＝ withFiles: true のTLに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const file = (await uploadFile(bob)).body!;
					const bobNote = await post(bob, { text: 'ok', fileIds: [file.id], channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/timeline', { limit: 100, withFiles: true }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);
				});
			});
		});

		describe('Hybrid TL', () => {
			describe('Channel', () => {
				test('チャンネル未フォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＝　TLに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネル投稿を含める設定を切った後はTLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);

					await api('i/update', { includeChannelPostsInTimeline: false }, alice);

					await waitForPushToTl();

					const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('自分のチャンネル投稿は設定に関係なくTLに流れる', async () => {
					const [alice] = await Promise.all([signup()]);

					const channel = await createChannel('channel', alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネル未フォロー　＋　ユーザ未フォロー　＋　チャンネル投稿を含める設定　＝　TLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('チャンネル未フォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＋　チャンネルミュート　＝　TLに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);
					await muteChannel(channel.id, alice);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), false);
				});

				test('ミュートしているチャンネルへの自分のチャンネル投稿はTLに流れない', async () => {
					const [alice] = await Promise.all([signup()]);

					const channel = await createChannel('channel', alice);
					await muteChannel(channel.id, alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await waitForPushToTl();

					const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

					assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), false);
				});

				test('チャンネルフォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＝　TLに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);
					await followChannel(channel.id, alice);

					const bobNote = await post(bob, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === bobNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('チャンネル投稿を含める設定をONにしても自分のチャンネル投稿はTLに流れる', async () => {
					const [alice] = await Promise.all([signup()]);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', alice);

					const aliceNote = await post(alice, { text: 'ok', channelId: channel.id });

					await vi.waitFor(async () => {
						const res = await api('notes/hybrid-timeline', { limit: 100 }, alice);

						assert.strictEqual(res.body.some((note: any) => note.id === aliceNote.id), true);
					}, waitForPushToTlOptions);
				});

				test('WS hybridTimeline: チャンネル未フォロー　＋　ユーザフォロー　＋　チャンネル投稿を含める設定　＝　ストリームに流れる', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: true }, alice);

					const channel = await createChannel('channel', bob);

					const fired = await waitFire(
						alice,
						'hybridTimeline',
						async () => {
							await post(bob, { text: 'ok', channelId: channel.id });
						},
						msg => msg.type === 'note' && msg.body.userId === bob.id && msg.body.channelId === channel.id,
					);

					assert.strictEqual(fired, true);
				});

				test('WS hybridTimeline: チャンネル未フォロー　＋　ユーザフォロー　＋　設定を切った後はストリームに流れない', async () => {
					const [alice, bob] = await Promise.all([signup(), signup()]);
					await api('following/create', { userId: bob.id }, alice);
					await api('i/update', { includeChannelPostsInTimeline: false }, alice);

					const channel = await createChannel('channel', bob);

					const fired = await waitFire(
						alice,
						'hybridTimeline',
						async () => {
							await post(bob, { text: 'ok', channelId: channel.id });
						},
						msg => msg.type === 'note' && msg.body.userId === bob.id && msg.body.channelId === channel.id,
					);

					assert.strictEqual(fired, false);
				});
			});
		});
	});
});
