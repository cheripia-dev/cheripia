/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { afterAll, beforeAll, beforeEach, describe, test, vi } from 'vitest';
import type { INestApplicationContext } from '@nestjs/common';
import { api, castAsError, signup, randomString, uploadFile, uploadUrl, post, origin, startJobQueue, testPaginationConsistency } from '../utils.js';
import type * as misskey from 'misskey-js';

describe('Channel', () => {
	let queue: INestApplicationContext;
	let root: misskey.entities.SignupResponse;
	let alice: misskey.entities.SignupResponse;

	beforeAll(async () => {
		queue = await startJobQueue();
		root = await signup({ username: 'root' });
		alice = await signup({ username: 'alice' });
	}, 60000);

	afterAll(async () => {
		await queue?.close();
	});

	describe('Create with canCreateChannel policy', () => {
		let roleId: string;
		const defaultCanCreateChannel = true;

		beforeAll(async () => {
			const res = await api('admin/roles/create', {
				name: 'New Role',
				description: '',
				color: null,
				iconUrl: null,
				target: 'manual',
				condFormula: {},
				displayOrder: 0,
				canEditMembersByModerator: false,
				asBadge: false,
				isAdministrator: false,
				isExplorable: false,
				isModerator: false,
				isPublic: false,
				policies: {
					canCreateChannel: false,
				} as any,
			}, root);
			assert.strictEqual(res.status, 200, 'ロールが作成されること');
			assert.strictEqual(res.body.name, 'New Role', 'ロール名が New Role に設定されること');
			assert.strictEqual(res.body.policies.canCreateChannel, false, 'チャンネル作成ポリシーが false であること');
			roleId = res.body.id;
		});

		afterAll(async () => {
			await api('admin/roles/delete', { roleId }, root).catch(() => {});
		});

		beforeEach(async () => {
			await api('admin/roles/update-default-policies', {
				policies: {
					canCreateChannel: defaultCanCreateChannel,
				} as any,
			}, root);
		});

		test('ベースロールで canCreateChannel が false ならチャンネルを作成できない', async () => {
			await api('admin/roles/update-default-policies', {
				policies: {
					canCreateChannel: false,
				} as any,
			}, root);

			// /api/i を叩いて policies.canCreateChannel が false であることを確認
			const iRes = await api('i', {}, alice);
			assert.strictEqual(iRes.status, 200);
			assert.strictEqual(iRes.body.policies.canCreateChannel, false);

			const res = await api('channels/create', { name: 'channel-ng', username: randomString() }, alice);
			assert.strictEqual(res.status, 403, 'チャンネル作成が拒否されること');
		});

		test('ベースロールで canCreateChannel が true ならチャンネルを作成できる', async () => {
			const iRes = await api('i', {}, alice);
			assert.strictEqual(iRes.status, 200);
			assert.strictEqual(iRes.body.policies.canCreateChannel, true, 'canCreateChannel が true であること');

			const res = await api('channels/create', { name: 'channel-ok', username: randomString() }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.name, 'channel-ok', 'チャンネル作成ができること');
		});

		test('付与したロールで canCreateChannel が false ならチャンネルを作成できない', async() => {
			const iRes1 = await api('i', {}, alice);
			assert.strictEqual(iRes1.status, 200);
			assert.strictEqual(iRes1.body.policies.canCreateChannel, true, 'canCreateChannel が true であること');

			const res = await api('admin/roles/assign', { expiresAt: null, roleId: roleId, userId: alice.id }, root);
			assert.strictEqual(res.status, 204);

			// ロール割り当て後、チャンネルが作成できないポリシーになっていることを確認する
			const iRes2 = await api('i', {}, alice);
			assert.strictEqual(iRes2.status, 200);
			assert.strictEqual(iRes2.body.policies.canCreateChannel, false, 'canCreateChannel が false であること');

			const res2 = await api('channels/create', { name: 'channel-ng', username: randomString() }, alice);
			assert.strictEqual(res2.status, 403, 'チャンネル作成が拒否されること');
		});
	});

	describe('チャンネル作成時の基本設定', () => {
		test('チャンネル作成時にバナーが設定される', async () => {
			const file = await uploadUrl(root, 'https://raw.githubusercontent.com/cheripia-dev/cheripia/develop/packages/backend/test/resources/192.jpg');
			const username = randomString();
			const name = randomString() + ' Channel';
			const ch = await api('channels/create', { username: username, name: name, bannerId: file.id }, root);
			assert.strictEqual(ch.status, 200);
			assert.notStrictEqual(ch.body.bannerUrl, null, 'チャンネルのbannerUrlが設定される');
			const channelActor = await api('users/show', { userId: ch.body.actorId! }, root);
			assert.notStrictEqual(channelActor.body.bannerUrl, null, 'チャンネルアカウントのbannerUrlが設定される');
			assert.notStrictEqual(channelActor.body.bannerBlurhash, null, 'チャンネルアカウントのbannerBlurhashが設定される');
		});

		test('チャンネル作成時にユーザーの名前が設定される', async () => {
			const username = randomString();
			const name = randomString() + ' Channel';
			const ch = await api('channels/create', { username: username, name: name }, root);
			assert.strictEqual(ch.status, 200);
			const channelActor = await api('users/show', { userId: ch.body.actorId! }, root);
			assert.strictEqual(channelActor.body.name!, name, 'チャンネル作成時に指定した名前がユーザーとして正しく設定される');
		});
	});

	describe('チャンネルバナーの複製ファイル', () => {
		let channel: misskey.entities.ChannelsCreateResponse;
		let imageFile: misskey.entities.DriveFile;

		beforeAll(async () => {
			const res = await api('channels/create', { name: 'banner-reupload-test', username: randomString() }, root);
			assert.strictEqual(res.status, 200);
			channel = res.body;
			const uploaded = await uploadFile(root);
			assert.strictEqual(uploaded.status, 200);
			imageFile = uploaded.body!;
		});

		test('バナーを設定するとチャンネルアカウント所有の複製ファイルが設定される', async () => {
			const res = await api('channels/update', { channelId: channel.id, bannerId: imageFile.id }, root);
			assert.strictEqual(res.status, 200);
			assert.notStrictEqual(res.body.bannerUrl, null, 'バナーが設定される');
			const bannerId = res.body.bannerId!;
			assert.notStrictEqual(bannerId, imageFile.id, 'バナーは元画像とは別の複製ファイルである');

			const bannerFile = await api('admin/drive/show-file', { fileId: bannerId }, root);
			assert.strictEqual(bannerFile.status, 200);
			assert.strictEqual(bannerFile.body.userId, channel.actorId, '複製ファイルはチャンネルアカウントが所有する');

			const originalFile = await api('drive/files/show', { fileId: imageFile.id }, root);
			assert.strictEqual(originalFile.status, 200, '元ファイルは削除されない');
		});

		test('現在のバナーIDを再送してもバナーファイルは削除されない', async () => {
			const current = await api('channels/show', { channelId: channel.id }, root);
			const bannerId = current.body.bannerId!;

			const res = await api('channels/update', { channelId: channel.id, bannerId: bannerId }, root);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.bannerId, bannerId, 'バナーは変更されない');
			assert.notStrictEqual(res.body.bannerUrl, null, 'バナー画像がそのまま設定されたままである');

			const bannerFile = await api('admin/drive/show-file', { fileId: bannerId }, root);
			assert.strictEqual(bannerFile.status, 200, '現在のバナーファイルは削除されない');
		});

		test('bannerId を指定しない更新でもバナーは保持される', async () => {
			const current = await api('channels/show', { channelId: channel.id }, root);
			const bannerId = current.body.bannerId!;

			const res = await api('channels/update', { channelId: channel.id, name: randomString() + ' renamed' }, root);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.bannerId, bannerId, 'bannerId 未指定の更新でバナーはクリアされない');
			assert.notStrictEqual(res.body.bannerUrl, null, 'バナー画像がそのまま設定されたままである');
		});

		test('bannerId: null でバナーを解除すると複製ファイルは削除される', async () => {
			const current = await api('channels/show', { channelId: channel.id }, root);
			const bannerId = current.body.bannerId!;

			const res = await api('channels/update', { channelId: channel.id, bannerId: null }, root);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.bannerId, null, 'バナーが解除される');
			assert.strictEqual(res.body.bannerUrl, null, 'バナー画像が解除される');

			// ファイル削除の DB 反映は非同期なので待つ
			let deleted = false;
			for (let i = 0; i < 10 && !deleted; i++) {
				await new Promise(resolve => setTimeout(resolve, 500));
				const bannerFile = await api('admin/drive/show-file', { fileId: bannerId }, root);
				deleted = bannerFile.status !== 200 && castAsError(bannerFile.body as any).error?.code === 'NO_SUCH_FILE';
			}
			assert.ok(deleted, '解除されたバナーファイルは削除される');

			const originalFile = await api('drive/files/show', { fileId: imageFile.id }, root);
			assert.strictEqual(originalFile.status, 200, '元ファイルは削除されない');
		});
	});

	describe('usersCount', () => {
		test('チャンネルへの投稿でチャンネルアカウントのリノートがusersCountに含まれない', async () => {
			const ch = await api('channels/create', { name: 'usersCount-test', username: randomString() }, root);
			assert.strictEqual(ch.status, 200);
			const channelId = ch.body.id;

			// 投稿前は0
			const beforeRes = await api('channels/show', { channelId }, root);
			assert.strictEqual(beforeRes.status, 200);
			assert.strictEqual(beforeRes.body.usersCount, 0, '投稿前のusersCountは0');

			// Aliceがチャンネルに投稿
			await post(alice, { text: 'hello channel', channelId });

			// 自動リノートとusersCountインクリメントが完了するまで待つ
			await new Promise(resolve => setTimeout(resolve, 3000));

			const afterRes = await api('channels/show', { channelId }, root);
			assert.strictEqual(afterRes.status, 200);
			assert.strictEqual(afterRes.body.usersCount, 1, 'チャンネルアカウントのリノートを除きusersCountは1のはず');
		});
	});

	describe('notesCount', () => {
		test('チャンネルへの投稿でチャンネルアカウントのリノートがnotesCountに含まれない', async () => {
			const ch = await api('channels/create', { name: 'notesCount-test', username: randomString() }, root);
			assert.strictEqual(ch.status, 200);
			const channelId = ch.body.id;

			// 投稿前は0
			const beforeRes = await api('channels/show', { channelId }, root);
			assert.strictEqual(beforeRes.status, 200);
			assert.strictEqual(beforeRes.body.notesCount, 0, '投稿前のnotesCountは0');

			// Aliceがチャンネルに投稿
			await post(alice, { text: 'hello channel notes', channelId });

			// 自動リノートが完了するまで待つ
			await new Promise(resolve => setTimeout(resolve, 1000));

			const afterRes = await api('channels/show', { channelId }, root);
			assert.strictEqual(afterRes.status, 200);
			assert.strictEqual(afterRes.body.notesCount, 1, 'チャンネルアカウントのリノートを除きnotesCountは1');
		});
	});

	describe('URL照会 (ap/show)', () => {
		let channel: misskey.entities.ChannelsCreateResponse;

		beforeAll(async () => {
			const res = await api('channels/create', { name: 'lookup-test-channel', username: randomString() }, root);
			channel = res.body;
		});

		test('ローカルのチャンネルURLを照会するとチャンネルアカウントが返る', async () => {
			const res = await api('ap/show', { uri: `${origin}/channels/${channel.id}` }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.type, 'User');
			assert.strictEqual(res.body.object.id, channel.actorId);
		});

		test('チャンネルアカウントのcanonical URIを照会するとチャンネルアカウントが返る', async () => {
			const userRes = await api('users/show', { userId: channel.actorId! }, alice);
			assert.strictEqual(userRes.status, 200);

			const res = await api('ap/show', { uri: `${origin}/users/${channel.actorId}` }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.type, 'User');
			assert.strictEqual(res.body.object.id, channel.actorId);
		});

		test('idの無いチャンネルURLを照会するとNO_SUCH_OBJECTになる', async () => {
			const res = await api('ap/show', { uri: `${origin}/channels` }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body as any).error.code, 'NO_SUCH_OBJECT');
		});
	});

	describe('Channel note visibility', () => {
		let channel: misskey.entities.ChannelsCreateResponse;
		let bob: misskey.entities.SignupResponse;

		beforeAll(async () => {
			bob = await signup({ username: 'bob' });
			const res = await api('channels/create', { name: 'visibility-test-channel', username: randomString() }, root);
			assert.strictEqual(res.status, 200);
			channel = res.body;
		});

		test('チャンネル投稿で visibility: followers は CHANNEL_VISIBILITY_NOT_ALLOWED で拒否される', async () => {
			const res = await api('notes/create', { text: 'hi', channelId: channel.id, visibility: 'followers' }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');
			assert.strictEqual(castAsError(res.body).error.id, '4374a6b2-dd91-4b5a-ae5d-c14d9a38a48b');
		});

		test('チャンネル投稿で visibility: specified は CHANNEL_VISIBILITY_NOT_ALLOWED で拒否される', async () => {
			const res = await api('notes/create', { text: 'hi', channelId: channel.id, visibility: 'specified', visibleUserIds: [bob.id] }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');
		});

		test('チャンネル投稿で visibility: public は成功する', async () => {
			const res = await api('notes/create', { text: 'hi', channelId: channel.id, visibility: 'public' }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.createdNote.channelId, channel.id);
			assert.strictEqual(res.body.createdNote.visibility, 'public');
		});

		test('チャンネル投稿で visibility: home は成功する', async () => {
			const res = await api('notes/create', { text: 'hi', channelId: channel.id, visibility: 'home' }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.createdNote.channelId, channel.id);
			assert.strictEqual(res.body.createdNote.visibility, 'home');
		});

		test('ドラフト作成で channelId + visibility: followers は拒否される', async () => {
			const res = await api('notes/drafts/create', { text: 'hi', channelId: channel.id, visibility: 'followers' }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');
		});

		test('ドラフト作成で channelId + visibility: specified は拒否される', async () => {
			const res = await api('notes/drafts/create', { text: 'hi', channelId: channel.id, visibility: 'specified', visibleUserIds: [bob.id] }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');
		});

		test('ドラフト更新で channelId に followers を後付けすると拒否される', async () => {
			const draftRes = await api('notes/drafts/create', { text: 'hi', visibility: 'public' }, alice);
			assert.strictEqual(draftRes.status, 200);
			const draftId = draftRes.body.createdDraft.id;

			const res = await api('notes/drafts/update', { draftId, channelId: channel.id, visibility: 'followers' }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');

			await api('notes/drafts/delete', { draftId }, alice).catch(() => {});
		});

		test('既存チャンネルドラフトの visibility を followers に変更すると拒否される', async () => {
			const draftRes = await api('notes/drafts/create', { text: 'hi', channelId: channel.id, visibility: 'public' }, alice);
			assert.strictEqual(draftRes.status, 200);
			const draftId = draftRes.body.createdDraft.id;

			const res = await api('notes/drafts/update', { draftId, visibility: 'followers' }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'CHANNEL_VISIBILITY_NOT_ALLOWED');

			await api('notes/drafts/delete', { draftId }, alice).catch(() => {});
		});
	});

	describe('フォロー状況の応答', () => {
		let channel: misskey.entities.ChannelsCreateResponse;

		beforeAll(async () => {
			const createRes = await api('channels/create', { name: 'follow-state-channel', username: randomString() }, root);
			assert.strictEqual(createRes.status, 200);
			channel = createRes.body;
		});

		test('ローカルチャンネルの isLocked は false で、未フォロー時は isFollowing も false', async () => {
			const res = await api('channels/show', { channelId: channel.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.isLocked, false, 'ローカルチャンネルは承認制ではない');
			assert.strictEqual(res.body.isFollowing, false);
			assert.strictEqual(res.body.hasPendingFollowRequestFromYou, false);
		});

		test('フォローすると isFollowing が true になり、フォロー済み一覧に含まれる', async () => {
			const followRes = await api('channels/follow', { channelId: channel.id }, alice);
			assert.strictEqual(followRes.status, 204);

			const showRes = await api('channels/show', { channelId: channel.id }, alice);
			assert.strictEqual(showRes.status, 200);
			assert.strictEqual(showRes.body.isFollowing, true);
			assert.strictEqual(showRes.body.hasPendingFollowRequestFromYou, false);

			const followedRes = await api('channels/followed', { limit: 100 }, alice);
			assert.strictEqual(followedRes.status, 200);
			assert.ok(followedRes.body.some(it => it.id === channel.id), 'フォロー済みチャンネル一覧に含まれる');
		});

		test('フォロー済みにもう一度 follow すると ALREADY_FOLLOWING', async () => {
			const res = await api('channels/follow', { channelId: channel.id }, alice);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body as any).error.code, 'ALREADY_FOLLOWING');
		});

		test('unfollow で解除でき、解除後は一覧から外れる', async () => {
			const unfollowRes = await api('channels/unfollow', { channelId: channel.id }, alice);
			assert.strictEqual(unfollowRes.status, 204);

			const showRes = await api('channels/show', { channelId: channel.id }, alice);
			assert.strictEqual(showRes.status, 200);
			assert.strictEqual(showRes.body.isFollowing, false);
			assert.strictEqual(showRes.body.hasPendingFollowRequestFromYou, false);

			const followedRes = await api('channels/followed', { limit: 100 }, alice);
			assert.strictEqual(followedRes.status, 200);
			assert.ok(!followedRes.body.some(it => it.id === channel.id), 'フォロー済みチャンネル一覧から外れる');
		});

		test('未フォロー状態での unfollow は成功として扱われる', async () => {
			const res = await api('channels/unfollow', { channelId: channel.id }, alice);
			assert.strictEqual(res.status, 204);
		});

		test('フォロー済みチャンネル一覧はIDの降順でページングできる', async () => {
			const otherRes = await api('channels/create', { name: 'follow-state-channel-2', username: randomString() }, root);
			assert.strictEqual(otherRes.status, 200);
			const other = otherRes.body;

			await api('channels/follow', { channelId: channel.id }, alice);
			await api('channels/follow', { channelId: other.id }, alice);

			const allRes = await api('channels/followed', { limit: 100 }, alice);
			assert.strictEqual(allRes.status, 200);
			assert.ok(allRes.body.some(it => it.id === channel.id));
			assert.ok(allRes.body.some(it => it.id === other.id));

			const ids = allRes.body.map(it => it.id);
			const sortedDesc = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
			assert.deepStrictEqual(ids, sortedDesc, 'ID の降順で並ぶ');

			await testPaginationConsistency(allRes.body, async (paginationParam) =>
				(await api('channels/followed', { ...paginationParam, limit: paginationParam.limit ?? 100 }, alice)).body);

			await api('channels/unfollow', { channelId: channel.id }, alice);
			await api('channels/unfollow', { channelId: other.id }, alice);
		});
	});

	describe('チャンネル外リノート (常時許可)', () => {
		let channel: misskey.entities.ChannelsCreateResponse;
		let otherChannel: misskey.entities.ChannelsCreateResponse;
		let channelNote: misskey.entities.Note;

		beforeAll(async () => {
			const createRes = await api('channels/create', { name: 'renote-test-channel', username: randomString() }, root);
			assert.strictEqual(createRes.status, 200);
			channel = createRes.body;
			const otherRes = await api('channels/create', { name: 'renote-target-channel', username: randomString() }, root);
			assert.strictEqual(otherRes.status, 200);
			otherChannel = otherRes.body;
			channelNote = await post(alice, { text: 'renote me', channelId: channel.id });
		});

		test('チャンネル投稿のチャンネル外(TLへの)リノートが成功する', async () => {
			const res = await api('notes/create', { renoteId: channelNote.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.createdNote.channelId ?? null, null);
			assert.strictEqual(res.body.createdNote.renoteId, channelNote.id);
		});

		test('チャンネル投稿の別チャンネルへのリノートが成功する', async () => {
			const res = await api('notes/create', { renoteId: channelNote.id, channelId: otherChannel.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.createdNote.channelId, otherChannel.id);
			assert.strictEqual(res.body.createdNote.renoteId, channelNote.id);
		});

		test('チャンネル投稿のチャンネル外リノートドラフト作成が成功する', async () => {
			const res = await api('notes/drafts/create', { renoteId: channelNote.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.body.createdDraft.channelId ?? null, null);
			assert.strictEqual(res.body.createdDraft.renoteId, channelNote.id);

			await api('notes/drafts/delete', { draftId: res.body.createdDraft.id }, alice).catch(() => {});
		});
	});

	describe('フォロー承認制', () => {
		let owner: misskey.entities.SignupResponse;
		let follower: misskey.entities.SignupResponse;
		let stranger: misskey.entities.SignupResponse;
		let channel: misskey.entities.ChannelsCreateResponse;

		beforeAll(async () => {
			owner = await signup({ username: randomString() });
			follower = await signup({ username: randomString() });
			stranger = await signup({ username: randomString() });
			const res = await api('channels/create', { name: 'locked-channel', username: randomString(), isLocked: true }, owner);
			assert.strictEqual(res.status, 200);
			channel = res.body;
		});

		test('承認制で作成したチャンネルはactorのisLockedがtrueになる', async () => {
			assert.strictEqual(channel.isLocked, true, '作成結果のisLockedがtrue');
			const show = await api('channels/show', { channelId: channel.id }, owner);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isLocked, true);
			const actor = await api('users/show', { userId: channel.actorId! }, owner);
			assert.strictEqual(actor.status, 200);
			assert.strictEqual(actor.body.isLocked, true);
		});

		test('フォローすると承認待ちになり、フォロワーには含まれない', async () => {
			const follow = await api('channels/follow', { channelId: channel.id }, follower);
			assert.strictEqual(follow.status, 204);

			const followers = await api('users/followers', { userId: channel.actorId! }, follower);
			assert.strictEqual(followers.status, 200);
			assert.strictEqual(followers.body.length, 0, '承認前はフォロワーに含まれない');

			const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.strictEqual(requests.status, 200);
			assert.ok(requests.body.some((req: { follower: { id: string } }) => req.follower.id === follower.id), '承認待ちに入る');
		});

		test('管理者以外は承認待ち一覧を取得できない', async () => {
			const res = await api('channels/followers/requests', { channelId: channel.id }, stranger);
			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body as any).error.code, 'ACCESS_DENIED');
		});

		test('管理者以外は承認・拒否・解除できない', async () => {
			const accept = await api('channels/followers/accept', { channelId: channel.id, userId: follower.id }, stranger);
			assert.strictEqual(accept.status, 400);
			const reject = await api('channels/followers/reject', { channelId: channel.id, userId: follower.id }, stranger);
			assert.strictEqual(reject.status, 400);
			const remove = await api('channels/followers/remove', { channelId: channel.id, userId: follower.id }, stranger);
			assert.strictEqual(remove.status, 400);
		});

		test('管理者が承認するとフォロワーになる', async () => {
			const accept = await api('channels/followers/accept', { channelId: channel.id, userId: follower.id }, owner);
			assert.strictEqual(accept.status, 204);

			const followers = await api('users/followers', { userId: channel.actorId! }, follower);
			assert.strictEqual(followers.status, 200);
			assert.ok(followers.body.some((f) => f.follower?.id === follower.id), '承認後はフォロワーに含まれる');

			const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.strictEqual(requests.body.length, 0, '承認待ちから消える');
		});

		test('管理者がフォロワーを解除できる', async () => {
			const remove = await api('channels/followers/remove', { channelId: channel.id, userId: follower.id }, owner);
			assert.strictEqual(remove.status, 204);

			const followers = await api('users/followers', { userId: channel.actorId! }, follower);
			assert.strictEqual(followers.body.length, 0, '解除後はフォロワーに含まれない');
		});

		test('フォローしていないユーザーは解除できず、NOT_FOLLOWING を返す', async () => {
			const nonFollower = await signup({ username: randomString() });

			const remove = await api('channels/followers/remove', { channelId: channel.id, userId: nonFollower.id }, owner);
			assert.strictEqual(remove.status, 400);
			assert.strictEqual(castAsError(remove.body as any).error.code, 'NOT_FOLLOWING');
		});

		test('承認待ちのユーザーは解除できず、NOT_FOLLOWING を返して保留が残る', async () => {
			const pending = await signup({ username: randomString() });
			const follow = await api('channels/follow', { channelId: channel.id }, pending);
			assert.strictEqual(follow.status, 204);

			const remove = await api('channels/followers/remove', { channelId: channel.id, userId: pending.id }, owner);
			assert.strictEqual(remove.status, 400);
			assert.strictEqual(castAsError(remove.body as any).error.code, 'NOT_FOLLOWING');

			const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.ok(requests.body.some((req: { follower: { id: string } }) => req.follower.id === pending.id), '保留中のリクエストは残る');
		});

		test('承認待ちのフォローを拒否できる', async () => {
			const follower2 = await signup({ username: randomString() });
			await api('channels/follow', { channelId: channel.id }, follower2);

			const reject = await api('channels/followers/reject', { channelId: channel.id, userId: follower2.id }, owner);
			assert.strictEqual(reject.status, 204);

			const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.ok(!requests.body.some((req: { follower: { id: string } }) => req.follower.id === follower2.id), '拒否後は承認待ちから消える');
		});

		test('承認制を解除すると承認待ちが一括承認される', async () => {
			const follower3 = await signup({ username: randomString() });
			await api('channels/follow', { channelId: channel.id }, follower3);

			const update = await api('channels/update', { channelId: channel.id, isLocked: false }, owner);
			assert.strictEqual(update.status, 200);
			assert.strictEqual(update.body.isLocked, false);

			// 一括承認はジョブキュー経由で非同期に実行されるので完了まで待つ
			await vi.waitFor(async () => {
				const followers = await api('users/followers', { userId: channel.actorId! }, owner);
				assert.ok(followers.body.some((f) => f.follower?.id === follower3.id), '一括承認される');

				const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
				assert.strictEqual(requests.body.length, 0, '承認待ちは空になる');
			}, { timeout: 10_000, interval: 200 });
		});
	});

	describe('管理者の自動フォロー承認', () => {
		let owner: misskey.entities.SignupResponse;
		let moderator: misskey.entities.SignupResponse;
		let stranger: misskey.entities.SignupResponse;
		let channel: misskey.entities.ChannelsCreateResponse;

		const isFollower = async (userId: string, as: misskey.entities.SignupResponse): Promise<boolean> => {
			const res = await api('users/followers', { userId: channel.actorId! }, as);
			assert.strictEqual(res.status, 200);
			return res.body.some((f) => f.follower?.id === userId);
		};

		const hasPendingRequest = async (userId: string): Promise<boolean> => {
			const res = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.strictEqual(res.status, 200);
			return res.body.some((req: { follower: { id: string } }) => req.follower.id === userId);
		};

		beforeAll(async () => {
			owner = await signup({ username: randomString() });
			moderator = await signup({ username: randomString() });
			stranger = await signup({ username: randomString() });

			const role = await api('admin/roles/create', {
				name: randomString(),
				description: '',
				color: null,
				iconUrl: null,
				target: 'manual',
				condFormula: {},
				displayOrder: 0,
				canEditMembersByModerator: false,
				asBadge: false,
				isAdministrator: false,
				isExplorable: false,
				isModerator: true,
				isPublic: false,
				policies: {},
			}, root);
			assert.strictEqual(role.status, 200, 'モデレーターロールが作成されること');

			const assign = await api('admin/roles/assign', { expiresAt: null, roleId: role.body.id, userId: moderator.id }, root);
			assert.strictEqual(assign.status, 204, 'モデレーターロールが割り当てられること');

			const res = await api('channels/create', { name: 'locked-privilege-channel', username: randomString(), isLocked: true }, owner);
			assert.strictEqual(res.status, 200);
			channel = res.body;
			assert.strictEqual(channel.isLocked, true, '承認制チャンネルであること');
		});

		test('チャンネル管理者は即フォロワーになる', async () => {
			const follow = await api('channels/follow', { channelId: channel.id }, owner);
			assert.strictEqual(follow.status, 204);
			assert.ok(await isFollower(owner.id, owner), '即フォロワーになる');
			assert.ok(!(await hasPendingRequest(owner.id)), '承認待ちに入らない');

			const show = await api('channels/show', { channelId: channel.id }, owner);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isFollowing, true);
			assert.strictEqual(show.body.hasPendingFollowRequestFromYou, false);
		});

		test('インスタンスのモデレーターは即フォロワーになる', async () => {
			const follow = await api('channels/follow', { channelId: channel.id }, moderator);
			assert.strictEqual(follow.status, 204);
			assert.ok(await isFollower(moderator.id, owner), '即フォロワーになる');
			assert.ok(!(await hasPendingRequest(moderator.id)), '承認待ちに入らない');

			const show = await api('channels/show', { channelId: channel.id }, moderator);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isFollowing, true);
			assert.strictEqual(show.body.hasPendingFollowRequestFromYou, false);
		});

		test('承認権限のないユーザーは承認待ちになる', async () => {
			const follow = await api('channels/follow', { channelId: channel.id }, stranger);
			assert.strictEqual(follow.status, 204);
			assert.ok(!(await isFollower(stranger.id, owner)), 'フォロワーにならない');
			assert.ok(await hasPendingRequest(stranger.id), '承認待ちに入る');

			const show = await api('channels/show', { channelId: channel.id }, stranger);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isFollowing, true);
			assert.strictEqual(show.body.hasPendingFollowRequestFromYou, true);
		});

		test('承認制でないチャンネルでは権限の有無に関わらず即フォロワーになる', async () => {
			const unlocked = await api('channels/create', { name: 'unlocked-privilege-channel', username: randomString() }, owner);
			assert.strictEqual(unlocked.status, 200);
			assert.strictEqual(unlocked.body.isLocked, false);

			const follow = await api('channels/follow', { channelId: unlocked.body.id }, stranger);
			assert.strictEqual(follow.status, 204);

			const followers = await api('users/followers', { userId: unlocked.body.actorId! }, owner);
			assert.strictEqual(followers.status, 200);
			assert.ok(followers.body.some((f) => f.follower?.id === stranger.id), '即フォロワーになる');
		});
	});

	describe('保留中フォローの状態と取り消し', () => {
		const createFixture = async () => {
			const owner = await signup({ username: randomString() });
			const follower = await signup({ username: randomString() });
			const res = await api('channels/create', { name: 'pending-state-channel', username: randomString(), isLocked: true }, owner);
			assert.strictEqual(res.status, 200);
			return { owner, follower, channel: res.body };
		};

		test('保留中のフォローは isFollowing が true で申請中と判別でき、再フォローは ALREADY_FOLLOWING', async () => {
			const { follower, channel } = await createFixture();

			const follow = await api('channels/follow', { channelId: channel.id }, follower);
			assert.strictEqual(follow.status, 204);

			const show = await api('channels/show', { channelId: channel.id }, follower);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isFollowing, true);
			assert.strictEqual(show.body.hasPendingFollowRequestFromYou, true);

			const refollow = await api('channels/follow', { channelId: channel.id }, follower);
			assert.strictEqual(refollow.status, 400);
			assert.strictEqual(castAsError(refollow.body as any).error.code, 'ALREADY_FOLLOWING');
		});

		test('保留中に unfollow すると申請が取り消され、フォロー状態も解除される', async () => {
			const { owner, follower, channel } = await createFixture();

			const follow = await api('channels/follow', { channelId: channel.id }, follower);
			assert.strictEqual(follow.status, 204);

			const unfollow = await api('channels/unfollow', { channelId: channel.id }, follower);
			assert.strictEqual(unfollow.status, 204);

			const show = await api('channels/show', { channelId: channel.id }, follower);
			assert.strictEqual(show.status, 200);
			assert.strictEqual(show.body.isFollowing, false);
			assert.strictEqual(show.body.hasPendingFollowRequestFromYou, false);

			const requests = await api('channels/followers/requests', { channelId: channel.id }, owner);
			assert.strictEqual(requests.status, 200);
			assert.ok(!requests.body.some((req: { follower: { id: string } }) => req.follower.id === follower.id), '取り消した申請は消える');
		});
	});
});
