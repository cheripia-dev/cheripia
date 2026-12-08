import assert, { rejects, strictEqual } from 'node:assert';
import { afterAll, beforeAll, describe, test, vi } from 'vitest';
import * as Misskey from 'misskey-js';
import {
	createAccount,
	createRole,
	fetchAdmin,
	randomUsername,
	resolveRemoteUser,
	WAIT_FOR_FEDERATION,
	type LoginUser,
} from './utils.js';

describe('Channel follow approval', () => {
	let alice: LoginUser, bob: LoginUser, dave: LoginUser, frank: LoginUser, carol: LoginUser;
	let bobInA: Misskey.entities.UserDetailedNotMe, daveInA: Misskey.entities.UserDetailedNotMe;
	let frankInA: Misskey.entities.UserDetailedNotMe, aliceInC: Misskey.entities.UserDetailedNotMe;
	// d1 / d2 で共有するローカルの承認制チャンネル
	let lockedCh: Misskey.entities.Channel, lockedChActorInB: Misskey.entities.UserDetailedNotMe, lockedChInB: Misskey.entities.Channel;

	beforeAll(async () => {
		[alice, bob, dave, frank, carol] = await Promise.all([
			createAccount('a.test'),
			createAccount('b.test'),
			createAccount('b.test'),
			createAccount('b.test'),
			createAccount('c.test'),
		]);
		[bobInA, daveInA, frankInA, aliceInC] = await Promise.all([
			resolveRemoteUser('b.test', bob.id, alice),
			resolveRemoteUser('b.test', dave.id, alice),
			resolveRemoteUser('b.test', frank.id, alice),
			resolveRemoteUser('a.test', alice.id, carol),
		]);
	});

	/** チャンネルアクターは User エンティティなので、フォロー関係は users/show で参照できる */
	const showActorRelation = (viewer: LoginUser, actorId: string): Promise<Misskey.entities.UserDetailedNotMe> =>
		viewer.client.request('users/show', { userId: actorId });

	/** channels/members/requests の承認待ちにいるフォロワー id 一覧 */
	const listRequestFollowerIds = async (owner: LoginUser, channelId: string): Promise<string[]> => {
		const requests = await owner.client.request('channels/members/requests', { channelId });
		return requests.map(request => request.follower.id);
	};

	/**
	 * チャンネルアクターを viewer のインスタンスで解決し、ミラーのチャンネルレコード作成完了まで待ってから
	 * アクターと viewer 視点のチャンネルを返す。
	 * ap/show で actor ユーザーが作られると同じプロセス内で channels/show を叩くとチャンネルレコードが間に合わず NO_SUCH_CHANNEL になる。
	 */
	const resolveChannelOn = async (channel: Misskey.entities.Channel, viewer: LoginUser, host: 'a.test' | 'b.test' | 'c.test') => {
		let actor!: Misskey.entities.UserDetailedNotMe;
		let ch!: Misskey.entities.Channel;
		await vi.waitFor(async () => {
			actor = await resolveRemoteUser(host, channel.actorId!, viewer);
			assert(actor.channelId, 'チャンネルアクターを照会するとローカルにチャンネルが作られる');
			ch = await viewer.client.request('channels/show', { channelId: actor.channelId });
		}, WAIT_FOR_FEDERATION);
		return { actor, ch };
	};

	describe('ローカル承認制チャンネルへのリモートからのフォロー', () => {
		beforeAll(async () => {
			lockedCh = await alice.client.request('channels/create', { username: randomUsername(), isLocked: true });
			({ actor: lockedChActorInB, ch: lockedChInB } = await resolveChannelOn(lockedCh, bob, 'a.test'));
		});

		test('承認制で作成すると isLocked がリモートに伝播する', () => {
			strictEqual(lockedCh.isLocked, true, 'ローカルで作成直後から isLocked が true');
			strictEqual(lockedChActorInB.isLocked, true, 'リモートで取得したチャンネルアクターの isLocked が true (manuallyApprovesFollowers)');
			strictEqual(lockedChInB.isLocked, true, 'リモートの channels/show でも isLocked が true');
		});

		test('リモートからのフォローがチャンネル所有者のインスタンスにフォローリクエストとして届く', async () => {
			await bob.client.request('channels/follow', { channelId: lockedChInB.id });

			// フォロワー側には承認待ちのフォローリクエストが作られる (Accept はまだ返らない)
			const relation = await showActorRelation(bob, lockedChActorInB.id);
			strictEqual(relation.isFollowing, false, '承認前はフォロー成立しない');
			strictEqual(relation.hasPendingFollowRequestFromYou, true, 'フォロワー側に承認待ちがある');
			const ch = await bob.client.request('channels/show', { channelId: lockedChInB.id });
			strictEqual(ch.isFollowing ?? false, false, '承認前はチャンネルもフォローされていない');

			// Follow activity が A に届く
			await vi.waitFor(async () => {
				assert((await listRequestFollowerIds(alice, lockedCh.id)).includes(bobInA.id), '承認待ち一覧に届く');
			}, WAIT_FOR_FEDERATION);
		});

		test('承認すると Accept が配送されリモートでフォローが成立する', async () => {
			await alice.client.request('channels/members/accept', { channelId: lockedCh.id, userId: bobInA.id });

			await vi.waitFor(async () => {
				const relation = await showActorRelation(bob, lockedChActorInB.id);
				strictEqual(relation.isFollowing, true, 'Accept が返ってリモートでフォロー成立');
				strictEqual(relation.hasPendingFollowRequestFromYou, false, 'フォローリクエストは消える');
			}, WAIT_FOR_FEDERATION);

			const ch = await bob.client.request('channels/show', { channelId: lockedChInB.id });
			strictEqual(ch.isFollowing, true, 'チャンネル側でもフォロー済みになる');
			strictEqual((await listRequestFollowerIds(alice, lockedCh.id)).includes(bobInA.id), false, 'A側の承認待ちから消える');
		});

		test('リモートチャンネルのフォローリクエスト管理エンドポイントは ACCESS_DENIED になる', async () => {
			await rejects(
				() => bob.client.request('channels/members/requests', { channelId: lockedChInB.id }),
				(err: any) => {
					strictEqual(err.code, 'ACCESS_DENIED');
					return true;
				},
			);
		});
	});

	describe('リモートからのフォローリクエストの拒否', () => {
		let daveActorInB: Misskey.entities.UserDetailedNotMe, daveChInB: Misskey.entities.Channel;

		beforeAll(async () => {
			({ actor: daveActorInB, ch: daveChInB } = await resolveChannelOn(lockedCh, dave, 'a.test'));
		});

		test('フォローリクエストを拒否するとリモートの承認待ち状態が解消される', async () => {
			await dave.client.request('channels/follow', { channelId: daveChInB.id });

			await vi.waitFor(async () => {
				assert((await listRequestFollowerIds(alice, lockedCh.id)).includes(daveInA.id), 'Aにフォローリクエストが届く');
			}, WAIT_FOR_FEDERATION);
			const before = await showActorRelation(dave, daveActorInB.id);
			strictEqual(before.hasPendingFollowRequestFromYou, true, '拒否前はB側に承認待ちがある');

			await alice.client.request('channels/members/reject', { channelId: lockedCh.id, userId: daveInA.id });

			// Reject activity が B に届いて承認待ちが消える
			await vi.waitFor(async () => {
				const relation = await showActorRelation(dave, daveActorInB.id);
				strictEqual(relation.hasPendingFollowRequestFromYou, false, 'Reject でリモートの承認待ちが解消される');
				strictEqual(relation.isFollowing, false, 'Reject 後もフォローは成立しない');
			}, WAIT_FOR_FEDERATION);
			strictEqual((await listRequestFollowerIds(alice, lockedCh.id)).includes(daveInA.id), false, 'A側の承認待ちからも消える');
		});
	});

	describe('承認制設定のリモートへの伝播', () => {
		let ch: Misskey.entities.Channel, chActorInB: Misskey.entities.UserDetailedNotMe, chInB: Misskey.entities.Channel;

		beforeAll(async () => {
			ch = await alice.client.request('channels/create', { username: randomUsername() });
			({ actor: chActorInB, ch: chInB } = await resolveChannelOn(ch, dave, 'a.test'));
		});

		test('承認制でないチャンネルはリモートから即フォローできる', async () => {
			await dave.client.request('channels/follow', { channelId: chInB.id });

			await vi.waitFor(async () => {
				const relation = await showActorRelation(dave, chActorInB.id);
				strictEqual(relation.isFollowing, true, '承認制でなければ承認なしでフォロー成立');
			}, WAIT_FOR_FEDERATION);
			strictEqual((await listRequestFollowerIds(alice, ch.id)).includes(daveInA.id), false, '承認待ちに入らない');

			// ベースライン確認なので後続テストのためにアンフォローする (Undo Follow の配送も検証)
			await dave.client.request('channels/unfollow', { channelId: chInB.id });
			await vi.waitFor(async () => {
				const relation = await showActorRelation(dave, chActorInB.id);
				strictEqual(relation.isFollowing, false, 'Undo Follow が届いてフォロー解除される');
			}, WAIT_FOR_FEDERATION);
		});

		test('isLocked の変更が channels/update 経由でリモートに伝播する', async () => {
			await alice.client.request('channels/update', { channelId: ch.id, isLocked: true });

			await dave.client.request('federation/update-remote-user', { userId: chActorInB.id });
			await vi.waitFor(async () => {
				const remote = await dave.client.request('channels/show', { channelId: chInB.id });
				strictEqual(remote.isLocked, true, 'リモートの channels/show に isLocked が反映される');
			}, WAIT_FOR_FEDERATION);
		});

		test('ロックされたチャンネルはリモートからの新規フォローも承認が必要になる', async () => {
			await dave.client.request('channels/follow', { channelId: chInB.id });

			await vi.waitFor(async () => {
				const relation = await showActorRelation(dave, chActorInB.id);
				strictEqual(relation.isFollowing, false, '承認制変更後はフォローが即成立しない');
				strictEqual(relation.hasPendingFollowRequestFromYou, true, 'リモート側で承認待ちになる');
			}, WAIT_FOR_FEDERATION);
			await vi.waitFor(async () => {
				assert((await listRequestFollowerIds(alice, ch.id)).includes(daveInA.id), 'Aにフォローリクエストが届く');
			}, WAIT_FOR_FEDERATION);

			// 後続 describe に承認待ちを残さないため承認する
			await alice.client.request('channels/members/accept', { channelId: ch.id, userId: daveInA.id });
			await vi.waitFor(async () => {
				const relation = await showActorRelation(dave, chActorInB.id);
				strictEqual(relation.isFollowing, true, 'Accept が返ってリモートでフォロー成立');
			}, WAIT_FOR_FEDERATION);
		});
	});

	describe('承認制解除時の一括承認', () => {
		let bulkCh: Misskey.entities.Channel;
		let bulkActorInB_dave: Misskey.entities.UserDetailedNotMe, bulkChInB_dave: Misskey.entities.Channel;
		let bulkActorInB_frank: Misskey.entities.UserDetailedNotMe, bulkChInB_frank: Misskey.entities.Channel;

		beforeAll(async () => {
			bulkCh = await alice.client.request('channels/create', { username: randomUsername(), isLocked: true });
			[{ actor: bulkActorInB_dave, ch: bulkChInB_dave }, { actor: bulkActorInB_frank, ch: bulkChInB_frank }] = await Promise.all([
				resolveChannelOn(bulkCh, dave, 'a.test'),
				resolveChannelOn(bulkCh, frank, 'a.test'),
			]);
		});

		test('承認制を解除するとリモートユーザーの承認待ちが一括承認される', async () => {
			// dave (B) と frank (B) の 2 人が承認待ちの状態にする
			await dave.client.request('channels/follow', { channelId: bulkChInB_dave.id });
			await frank.client.request('channels/follow', { channelId: bulkChInB_frank.id });
			await vi.waitFor(async () => {
				const ids = await listRequestFollowerIds(alice, bulkCh.id);
				assert(ids.includes(daveInA.id) && ids.includes(frankInA.id), '2人とも承認待ちにいる');
			}, WAIT_FOR_FEDERATION);

			await alice.client.request('channels/update', { channelId: bulkCh.id, isLocked: false });

			await vi.waitFor(async () => {
				strictEqual((await listRequestFollowerIds(alice, bulkCh.id)).length, 0, 'A側の承認待ちが消える');
			}, WAIT_FOR_FEDERATION);

			// acceptAllFollowRequests が各リモートフォロワーへ Accept を配送する
			for (const [viewer, actorId] of [[dave, bulkActorInB_dave.id], [frank, bulkActorInB_frank.id]] as const) {
				await vi.waitFor(async () => {
					const relation = await showActorRelation(viewer, actorId);
					strictEqual(relation.isFollowing, true, 'Accept が届いてリモートでフォロー成立');
					strictEqual(relation.hasPendingFollowRequestFromYou, false, '承認待ち状態が消える');
				}, WAIT_FOR_FEDERATION);
			}
		});

		test('isLocked の解除がリモートに伝播する', async () => {
			// Update activity がフォロワーへ配送され、manuallyApprovesFollowers の変更がリモートに反映される
			await vi.waitFor(async () => {
				const remote = await dave.client.request('channels/show', { channelId: bulkChInB_dave.id });
				strictEqual(remote.isLocked, false, 'リモートの channels/show に isLocked 解除が反映される');
			}, WAIT_FOR_FEDERATION);
		});
	});

	describe('ローカルユーザーのリモート承認制チャンネルへのフォロー', () => {
		let carolLockedCh: Misskey.entities.Channel;
		let carolActorInA: Misskey.entities.UserDetailedNotMe, carolChInA: Misskey.entities.Channel;

		beforeAll(async () => {
			carolLockedCh = await carol.client.request('channels/create', { username: randomUsername(), isLocked: true });
			({ actor: carolActorInA, ch: carolChInA } = await resolveChannelOn(carolLockedCh, alice, 'c.test'));
		});

		test('リモートチャンネルの承認制が伝播しローカルからのフォローは承認待ちになる', async () => {
			strictEqual(carolLockedCh.isLocked, true, 'Cで承認制チャンネルを作成した');
			strictEqual(carolActorInA.isLocked, true, 'Aで取得したチャンネルアクターの isLocked が true');

			await alice.client.request('channels/follow', { channelId: carolChInA.id });

			const relation = await showActorRelation(alice, carolActorInA.id);
			strictEqual(relation.isFollowing, false, '承認前はフォロー成立しない');
			strictEqual(relation.hasPendingFollowRequestFromYou, true, 'A側に承認待ちがある');

			await vi.waitFor(async () => {
				assert((await listRequestFollowerIds(carol, carolLockedCh.id)).includes(aliceInC.id), 'Cにフォローリクエストが届く');
			}, WAIT_FOR_FEDERATION);
		});

		test('リモート側で承認されるとローカルでフォローが成立する', async () => {
			await carol.client.request('channels/members/accept', { channelId: carolLockedCh.id, userId: aliceInC.id });

			await vi.waitFor(async () => {
				const relation = await showActorRelation(alice, carolActorInA.id);
				strictEqual(relation.isFollowing, true, 'Accept が A に届いてフォロー成立');
				strictEqual(relation.hasPendingFollowRequestFromYou, false, '承認待ちが消える');
			}, WAIT_FOR_FEDERATION);
			const ch = await alice.client.request('channels/show', { channelId: carolChInA.id });
			strictEqual(ch.isFollowing, true, 'チャンネル側でもフォロー済みになる');
		});
	});

	describe('モデレーターの自動承認 (連合越し)', () => {
		let modCh: Misskey.entities.Channel, modActorInB: Misskey.entities.UserDetailedNotMe, modChInB: Misskey.entities.Channel;
		let modRole: Misskey.entities.Role;

		beforeAll(async () => {
			modCh = await alice.client.request('channels/create', { username: randomUsername(), isLocked: true });
			// A のインスタンスでリモートユーザー bobInA にモデレーター権限を付与する。
			// 対照用に、モデレーターロールを持たない frankInA にも同じチャンネルへフォローさせる。
			modRole = await createRole('a.test', { name: randomUsername(), target: 'manual', isModerator: true });
			const admin = await fetchAdmin('a.test');
			await admin.client.request('admin/roles/assign', { expiresAt: null, roleId: modRole.id, userId: bobInA.id });
			({ actor: modActorInB, ch: modChInB } = await resolveChannelOn(modCh, bob, 'a.test'));
		});

		test('モデレーター権限を持つリモートユーザーは連合越しに自動承認される', async () => {
			await bob.client.request('channels/follow', { channelId: modChInB.id });

			// A 側で自動承認され、Accept が能動配送される
			await vi.waitFor(async () => {
				const relation = await showActorRelation(bob, modActorInB.id);
				strictEqual(relation.isFollowing, true, '承認操作なしでリモートでフォロー成立');
				strictEqual(relation.hasPendingFollowRequestFromYou, false, '承認待ちに入らない');
			}, WAIT_FOR_FEDERATION);
			strictEqual((await listRequestFollowerIds(alice, modCh.id)).includes(bobInA.id), false, 'A側の承認待ちに入らない');

			const followers = await alice.client.request('users/followers', { userId: modCh.actorId! });
			assert(followers.some(follower => follower.follower?.id === bobInA.id), 'A側ではチャンネルのメンバーになっている');
		});

		test('対照: 権限のないリモート一般ユーザーは承認待ちになる', async () => {
			const { actor: frankActorInB, ch: frankChInB } = await resolveChannelOn(modCh, frank, 'a.test');

			await frank.client.request('channels/follow', { channelId: frankChInB.id });

			await vi.waitFor(async () => {
				assert((await listRequestFollowerIds(alice, modCh.id)).includes(frankInA.id), '承認待ち一覧に届く');
			}, WAIT_FOR_FEDERATION);
			const relation = await showActorRelation(frank, frankActorInB.id);
			strictEqual(relation.isFollowing, false, '承認前はフォロー成立しない');
		});

		afterAll(async () => {
			// ロール割当はインスタンス単位の状態なので後片付けする
			const admin = await fetchAdmin('a.test');
			await admin.client.request('admin/roles/unassign', { roleId: modRole.id, userId: bobInA.id });
		});
	});
});
