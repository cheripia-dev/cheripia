/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert, { deepStrictEqual, strictEqual } from 'assert';
import { describe, test, beforeAll } from 'vitest';
import { addCustomEmoji, createAccount, fetchAdmin, type LoginUser, requestFederationTestNote, resolveRemoteUser, sleep, waitForFollowRelation, waitForRemoteEmoji } from './utils.js';

describe('Emoji', () => {
	let alice: LoginUser, bob: LoginUser;
	let bAdmin: LoginUser;

	beforeAll(async () => {
		[alice, bob] = await Promise.all([
			createAccount('a.test'),
			createAccount('b.test'),
		]);

		const aliceInB = await resolveRemoteUser('a.test', alice.id, bob);

		await bob.client.request('following/create', { userId: aliceInB.id });
		bAdmin = await fetchAdmin('b.test');
		await waitForFollowRelation(bob, alice, 1);
	});

	test('コピー拒否の絵文字をコピーできない(copy)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'deny',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);

		// @ts-expect-error anyで警告が出るため
		const emojiId = (await bAdmin.client.request('admin/emoji/list-remote')).find( x => x.name === emoji.name).id;
		const res = await fetch('https://b.test/api/admin/emoji/copy', {
			method: 'POST',
			body: JSON.stringify({
				emojiId: emojiId,
				i: bAdmin.client.credential,
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			credentials: 'omit',
			cache: 'no-cache',
		});
		strictEqual((await res.json()).error.code, 'NOT_ALLOWED');
	});
	test('コピー拒否の絵文字をコピーできない(steal)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'deny',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		const res = await fetch('https://b.test/api/admin/emoji/steal', {
			method: 'POST',
			body: JSON.stringify({
				name: emoji.name,
				host: 'a.test',
				i: bAdmin.client.credential,
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			credentials: 'omit',
			cache: 'no-cache',
		});
		strictEqual((await res.json()).error.code, 'NOT_ALLOWED');
	});

	test('コピー許可の絵文字をコピーできる(copy)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'allow',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		// @ts-expect-error anyで警告が出るため
		const emojiId = (await bAdmin.client.request('admin/emoji/list-remote')).find( x => x.name === emoji.name).id;
		const res = await bAdmin.client.request('admin/emoji/copy', { emojiId: emojiId, licenseReadText: emoji.license });
		strictEqual(JSON.stringify({
			id: res.id,
			aliases: emoji.aliases,
			name: emoji.name,
			category: emoji.category,
			host: null,
			url: res.url,
			license: emoji.license,
			isSensitive: false,
			localOnly: false,
			roleIdsThatCanBeUsedThisEmojiAsReaction: [],
			copyPermission: emoji.copyPermission,
			usageInfo: emoji.usageInfo,
			author: emoji.author,
			description: emoji.description,
			isBasedOn: 'isBasedOn',
			importFrom: 'a.test',
		}), JSON.stringify(res));
	});
	test('コピー許可の絵文字をコピーできる(steal)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			isSensitive: true,
			category: 'category',
			copyPermission: 'allow',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		const res = await bAdmin.client.request('admin/emoji/steal', { name: emoji.name, host: 'a.test', licenseReadText: emoji.license });
		strictEqual(JSON.stringify({
			id: res.id,
			aliases: emoji.aliases,
			name: emoji.name,
			category: emoji.category,
			host: null,
			url: res.url,
			license: emoji.license,
			isSensitive: true,
			localOnly: false,
			roleIdsThatCanBeUsedThisEmojiAsReaction: [],
			copyPermission: emoji.copyPermission,
			usageInfo: emoji.usageInfo,
			author: emoji.author,
			description: emoji.description,
			isBasedOn: 'isBasedOn',
			importFrom: 'a.test',
		}), JSON.stringify(res));
	});

	test('条件付きの絵文字をコピーできない(copy)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'conditional',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);

		// @ts-expect-error anyで警告が出るため
		const emojiId = (await bAdmin.client.request('admin/emoji/list-remote')).find( x => x.name === emoji.name).id;
		const res = await fetch('https://b.test/api/admin/emoji/copy', {
			method: 'POST',
			body: JSON.stringify({
				emojiId: emojiId,
				i: bAdmin.client.credential,
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			credentials: 'omit',
			cache: 'no-cache',
		});
		strictEqual((await res.json()).error.code, 'SEE_LICENSE');
	});
	test('条件付きの絵文字をコピーできない(steal)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'conditional',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		const res = await fetch('https://b.test/api/admin/emoji/steal', {
			method: 'POST',
			body: JSON.stringify({
				name: emoji.name,
				host: 'a.test',
				i: bAdmin.client.credential,
			}),
			headers: {
				'Content-Type': 'application/json',
			},
			credentials: 'omit',
			cache: 'no-cache',
		});
		strictEqual((await res.json()).error.code, 'SEE_LICENSE');
	});

	test('条件付きの絵文字をコピーできる(copy)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'allow',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		// @ts-expect-error anyで警告が出るため
		const emojiId = (await bAdmin.client.request('admin/emoji/list-remote')).find( x => x.name === emoji.name).id;
		const res = await bAdmin.client.request('admin/emoji/copy', { emojiId: emojiId, usageInfoReaded: true });
		strictEqual(JSON.stringify({
			id: res.id,
			aliases: emoji.aliases,
			name: emoji.name,
			category: emoji.category,
			host: null,
			url: res.url,
			license: emoji.license,
			isSensitive: false,
			localOnly: false,
			roleIdsThatCanBeUsedThisEmojiAsReaction: [],
			copyPermission: emoji.copyPermission,
			usageInfo: emoji.usageInfo,
			author: emoji.author,
			description: emoji.description,
			isBasedOn: 'isBasedOn',
			importFrom: 'a.test',
		}), JSON.stringify(res));
	});
	test('条件付きの絵文字をコピーできる(steal)', async () => {
		const emoji = await addCustomEmoji('a.test', {
			aliases: ['a', 'b', 'c'],
			license: 'license',
			category: 'category',
			copyPermission: 'allow',
			usageInfo: 'usageInfo',
			author: '@alice@a.test',
			description: 'description',
			isBasedOn: 'isBasedOn',
		});
		await alice.client.request('notes/create', { text: `I love :${emoji.name}:` });
		await sleep();

		const notes = await bob.client.request('notes/timeline', {});
		const noteInB = notes[0];

		strictEqual(noteInB.text, `I love \u200b:${emoji.name}:\u200b`);
		assert(noteInB.emojis != null);
		assert(emoji.name in noteInB.emojis);
		strictEqual(noteInB.emojis[emoji.name], emoji.url);
		const res = await bAdmin.client.request('admin/emoji/steal', { name: emoji.name, host: 'a.test', usageInfoReaded: true });
		strictEqual(JSON.stringify({
			id: res.id,
			aliases: emoji.aliases,
			name: emoji.name,
			category: emoji.category,
			host: null,
			url: res.url,
			license: emoji.license,
			isSensitive: false,
			localOnly: false,
			roleIdsThatCanBeUsedThisEmojiAsReaction: [],
			copyPermission: emoji.copyPermission,
			usageInfo: emoji.usageInfo,
			author: emoji.author,
			description: emoji.description,
			isBasedOn: 'isBasedOn',
			importFrom: 'a.test',
		}), JSON.stringify(res));
	});
});

describe('AP絵文字タグの正規化 (#1049)', () => {
	let bob: LoginUser;

	beforeAll(async () => {
		bob = await createAccount('b.test');
		await sleep();
	});

	// 優先度1: insert前に未対応のcopyPermissionを正規化
	test('insert前に未対応のcopyPermissionを正規化してリモートAP絵文字を登録する', async () => {
		await requestFederationTestNote(bob, 'ap-emoji-1049/10-copy-permission-none');

		const emoji = await waitForRemoteEmoji(bob, 'copy_permission_none');
		deepStrictEqual(JSON.stringify(emoji.aliases), JSON.stringify([]));
		strictEqual(emoji.copyPermission, null);
		strictEqual(emoji.isSensitive, false);
		strictEqual(emoji.license, null);
		strictEqual(emoji.category, null);
		strictEqual(emoji.usageInfo, null);
		strictEqual(emoji.description, null);
		strictEqual(emoji.isBasedOn, null);
	});

	// 優先度2: 不正な拡張フィールド型を正規化
	test('insert前に不正な拡張フィールドを正規化してリモートAP絵文字を登録する', async () => {
		await requestFederationTestNote(bob, 'ap-emoji-1049/20-invalid-extension-fields');

		const emoji = await waitForRemoteEmoji(bob, 'invalid_extension_fields');
		deepStrictEqual(JSON.stringify(emoji.aliases), JSON.stringify([]));
		strictEqual(emoji.copyPermission, null);
		strictEqual(emoji.category, null);
		strictEqual(emoji.usageInfo, null);
		strictEqual(emoji.description, null);
		strictEqual(emoji.isBasedOn, null);
	});

	test('部分タグ更新時にタグから欠落した既存メタデータをクリアする', async () => {
		await requestFederationTestNote(bob, 'ap-emoji-1049/30-existing-remote-initial');
		await waitForRemoteEmoji(bob, 'existing_remote');

		await requestFederationTestNote(bob, 'ap-emoji-1049/40-existing-remote-partial-update');

		const emoji = await waitForRemoteEmoji(bob, 'existing_remote');
		strictEqual(emoji.copyPermission, 'deny');
		deepStrictEqual(JSON.stringify(emoji.aliases), JSON.stringify([]));
		strictEqual(emoji.license, null);
		strictEqual(emoji.category, null);
		strictEqual(emoji.usageInfo, null);
		strictEqual(emoji.description, null);
		strictEqual(emoji.isBasedOn, null);
		strictEqual(emoji.isSensitive, false);
	});

	test('keywordsが明示されたときのみaliasesを更新する', async () => {
		await requestFederationTestNote(bob, 'ap-emoji-1049/50-existing-remote-alias-only-initial');
		await waitForRemoteEmoji(bob, 'existing_remote_alias');

		await requestFederationTestNote(bob, 'ap-emoji-1049/60-existing-remote-alias-update');

		const emoji = await waitForRemoteEmoji(bob, 'existing_remote_alias');
		deepStrictEqual(JSON.stringify(emoji.aliases), JSON.stringify(['new', 'alias']));
	});
});
