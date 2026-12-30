/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { beforeAll, describe, test } from 'vitest';
import { api, castAsError, role, signup } from '../utils.js';
import type * as misskey from 'misskey-js';

describe('i/update のアバターデコレーション装備(ロール制限)', () => {
	// 最初にサインアップしたアカウントはrootアカウントで、管理者ポリシーを持つ
	let root: misskey.entities.SignupResponse;
	let alice: misskey.entities.SignupResponse;

	// 定義行もロールも存在しないid(format: 'misskey:id' は通す)
	const UNKNOWN_ID = '9999999999999999999999';
	const ANOTHER_UNKNOWN_ID = '9999999999999999999998';

	const createDecoration = async (name: string, roleIds: string[]): Promise<string> => {
		const created = await api('admin/avatar-decorations/create', {
			name: name,
			description: `${name} description`,
			url: `https://example.com/deco/${name}.png`,
			roleIdsThatCanBeUsedThisDecoration: roleIds,
		}, root);
		assert.strictEqual(created.status, 200);
		return created.body.id;
	};

	// i/update は更新後のMeDetailedを返す。保存として残った装備のidだけを読む
	const equip = async (user: misskey.entities.SignupResponse, ids: string[]): Promise<string[]> => {
		const res = await api('i/update', { avatarDecorations: ids.map(id => ({ id })) }, user);
		assert.strictEqual(res.status, 200);
		return res.body.avatarDecorations.map(d => d.id);
	};

	beforeAll(async () => {
		root = await signup({ username: 'root' });
		alice = await signup({ username: 'alice' });
	}, 1000 * 60 * 2);

	// 既定の avatarDecorationLimit は1なので、aliceへの1リクエストで装備できるデコレーションは1つ
	test('ロール制限の無いデコレーションは装備される。', async () => {
		const decorationId = await createDecoration('no-role-limit', []);
		assert.deepStrictEqual(await equip(alice, [decorationId]), [decorationId]);
	});

	test('自分に割り当てられていないロール限定のデコレーションは装備されず、先に装備していたデコレーションは解除される。', async () => {
		// 存在はするが、aliceに割り当てられていないロール
		const restrictedRole = await role(root, { name: 'restricted decoration users' });
		const equipped = await createDecoration('equipped-first', []);
		const restricted = await createDecoration('role-restricted', [restrictedRole.id]);

		assert.deepStrictEqual(await equip(alice, [equipped]), [equipped]);
		assert.deepStrictEqual(await equip(alice, [restricted]), []);
	});

	test('実在しないロールidだけを参照するデコレーションは誰でも装備できる。', async () => {
		const decorationId = await createDecoration('stale-role', [UNKNOWN_ID]);
		assert.deepStrictEqual(await equip(alice, [decorationId]), [decorationId]);
	});

	test('デコレーション定義行の無いidは黙って除外される。', async () => {
		const decorationId = await createDecoration('unknown-id', []);
		assert.deepStrictEqual(await equip(alice, [decorationId]), [decorationId]);
		assert.deepStrictEqual(await equip(alice, [UNKNOWN_ID]), []);
	});

	test('空のデコレーション配列は全ての装備を解除する。', async () => {
		const decorationId = await createDecoration('unequip', []);
		assert.deepStrictEqual(await equip(alice, [decorationId]), [decorationId]);
		assert.deepStrictEqual(await equip(alice, []), []);
	});

	test('avatarDecorationLimit を超える装備は RESTRICTED_BY_ROLE で拒否される。', async () => {
		const first = await createDecoration('limit-a', []);
		const second = await createDecoration('limit-b', []);

		const res = await api('i/update', {
			avatarDecorations: [{ id: first }, { id: second }],
		}, alice);
		assert.strictEqual(res.status, 400);
		assert.strictEqual(castAsError(res.body as any).error.code, 'RESTRICTED_BY_ROLE');
	});

	test('avatarDecorationLimit はフィルタ前の要求件数と照合されるため、定義行の無いidだけの要求も拒否される。', async () => {
		const res = await api('i/update', {
			avatarDecorations: [{ id: UNKNOWN_ID }, { id: ANOTHER_UNKNOWN_ID }],
		}, alice);
		assert.strictEqual(res.status, 400);
		assert.strictEqual(castAsError(res.body as any).error.code, 'RESTRICTED_BY_ROLE');
	});

	describe('avatarDecorationLimit を16へ引き上げたロールを割り当てたユーザー', () => {
		let bob: misskey.entities.SignupResponse;

		beforeAll(async () => {
			const manyDecorationsRole = await role(root, { name: 'many decorations' }, {
				avatarDecorationLimit: { useDefault: false, priority: 1, value: 16 },
			});
			bob = await signup({ username: 'bob' });
			const assigned = await api('admin/roles/assign', { userId: bob.id, roleId: manyDecorationsRole.id }, root);
			assert.strictEqual(assigned.status, 204);
		});

		test('1リクエストで複数のidを送ると、装備できるidだけが要求順に残る。', async () => {
			// 存在はするが、bobに割り当てられていないロール
			const otherRole = await role(root, { name: 'other decoration users' });
			const first = await createDecoration('mixed-first', []);
			const second = await createDecoration('mixed-second', []);
			const restricted = await createDecoration('mixed-restricted', [otherRole.id]);

			assert.deepStrictEqual(
				await equip(bob, [UNKNOWN_ID, second, restricted, first]),
				[second, first],
			);
		});

		test('自分に割り当てられたロール限定のデコレーションは装備される。', async () => {
			const myRole = await role(root, { name: 'bob decoration users' });
			const assigned = await api('admin/roles/assign', { userId: bob.id, roleId: myRole.id }, root);
			assert.strictEqual(assigned.status, 204);

			const decorationId = await createDecoration('role-assigned', [myRole.id]);
			assert.deepStrictEqual(await equip(bob, [decorationId]), [decorationId]);
			// 同じ定義を alice は装備できないので、myRole がロール一覧に載っていることも同時に確認できる
			assert.deepStrictEqual(await equip(alice, [decorationId]), []);
		});

		test('同じデコレーションidを2回送ると、両方の装備が残る。', async () => {
			const decorationId = await createDecoration('duplicated', []);
			assert.deepStrictEqual(await equip(bob, [decorationId, decorationId]), [decorationId, decorationId]);
		});
	});
});
