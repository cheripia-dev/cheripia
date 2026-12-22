/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { describe, beforeAll, test } from 'vitest';
import type * as misskey from 'misskey-js';
import { api, castAsError, initTestDb, post, signup } from '../utils.js';

describe('Note', () => {
	let alice: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;

	beforeAll(async () => {
		await initTestDb(true);
		alice = await signup({ username: 'alice' });
		bob = await signup({ username: 'bob' });
	}, 1000 * 60 * 2);

	describe('notes/create', () => {
		test('イベントの metadata.url に javascript: は保存されない', async () => {
			const created = await api('notes/create', {
				text: 'event xss poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'javascript:alert(1)' },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);

			const shown = await api('notes/show', { noteId: created.body.createdNote.id }, alice);
			assert.strictEqual(shown.status, 200);
			assert.strictEqual((shown.body as any).event?.metadata?.url, undefined);
		});

		test('イベントの offers.url に javascript: は保存されない', async () => {
			const created = await api('notes/create', {
				text: 'event xss poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { offers: { '@type': 'Offer', url: 'javascript:alert(1)' } },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);

			const shown = await api('notes/show', { noteId: created.body.createdNote.id }, alice);
			assert.strictEqual(shown.status, 200);
			assert.strictEqual((shown.body as any).event?.metadata?.offers?.url, undefined);
		});

		test('イベントの metadata.url の https は保存される', async () => {
			const created = await api('notes/create', {
				text: 'event poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'https://example.com/event' },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);

			const shown = await api('notes/show', { noteId: created.body.createdNote.id }, alice);
			assert.strictEqual(shown.status, 200);
			assert.strictEqual((shown.body as any).event?.metadata?.url, 'https://example.com/event');
		});

		test('イベントの metadata の本文 (description等) は編集されない', async () => {
			const created = await api('notes/create', {
				text: 'event poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'javascript:alert(1)', description: 'javascript:alert(1) を含む本文' },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);

			const shown = await api('notes/show', { noteId: created.body.createdNote.id }, alice);
			assert.strictEqual(shown.status, 200);
			assert.strictEqual((shown.body as any).event?.metadata?.url, undefined);
			assert.strictEqual((shown.body as any).event?.metadata?.description, 'javascript:alert(1) を含む本文');
		});
	});

	describe('notes/drafts', () => {
		test('下書きの eventMetadata に javascript: は保存されない', async () => {
			const created = await api('notes/drafts/create', {
				text: 'draft event xss poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'javascript:alert(1)' },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);
			assert.strictEqual((created.body as any).createdDraft?.event?.metadata?.url, undefined);
		});

		test('下書き更新の eventMetadata に javascript: は保存されない', async () => {
			const created = await api('notes/drafts/create', {
				text: 'draft event poc',
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'https://example.com/event' },
				},
			} as any, alice);

			assert.strictEqual(created.status, 200);
			const draftId = (created.body as any).createdDraft.id;

			const updated = await api('notes/drafts/update', {
				draftId,
				event: {
					title: 'poc event',
					start: Date.now() + 1000 * 60 * 60,
					end: Date.now() + 1000 * 60 * 60 * 2,
					metadata: { url: 'javascript:alert(1)' },
				},
			} as any, alice);

			assert.strictEqual(updated.status, 200);

			const listed = await api('notes/drafts/list', {}, alice);
			assert.strictEqual(listed.status, 200);
			const draft = (listed.body as any[]).find((d: any) => d.id === draftId);
			assert.ok(draft);
			assert.strictEqual(draft.event?.metadata?.url, undefined);
		});
	});

	describe('notes/polls/translate', () => {
		test('存在しないノートの投票は翻訳できない', async () => {
			const res = await api('notes/polls/translate', { noteId: 'foo', targetLang: 'ja' }, alice);

			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'NO_SUCH_NOTE');
		});

		test('不可視なノートの投票は翻訳できない', async () => {
			const aliceNote = await post(alice, { visibility: 'followers', text: 'Hello', poll: { choices: ['kinoko', 'takenoko'] } });
			const bobTranslateAttempt = await api('notes/polls/translate', { noteId: aliceNote.id, targetLang: 'ja' }, bob);

			assert.strictEqual(bobTranslateAttempt.status, 400);
			assert.strictEqual(castAsError(bobTranslateAttempt.body).error.code, 'CANNOT_TRANSLATE_INVISIBLE_NOTE');
		});

		test('投票のないノートは翻訳できない', async () => {
			const aliceNote = await post(alice, { text: 'Hello' });
			const res = await api('notes/polls/translate', { noteId: aliceNote.id, targetLang: 'ja' }, alice);

			assert.strictEqual(res.status, 400);
			assert.strictEqual(castAsError(res.body).error.code, 'NO_SUCH_NOTE');
		});
	});

	describe('非表示ハッシュタグ', () => {
		test('作成時にtagTextからハッシュタグを追加できる', async () => {
			const aliceNote = await post(alice, { text: 'Hello', tagText: '#aaa #bbb #ccc' });
			const res = await api('notes/show', {
				noteId: aliceNote.id,
			}, alice);

			assert.strictEqual(Array.isArray(res.body.tags), true);
			const arr = res.body.tags as string[];
			assert.strictEqual(arr.length, 3);
			assert.strictEqual(arr[0], 'aaa');
			assert.strictEqual(arr[1], 'bbb');
			assert.strictEqual(arr[2], 'ccc');
		});
		test('更新時にtagTextからハッシュタグを追加できる', async () => {
			const aliceNote = await post(alice, { text: 'Hello' });

			const first = await api('notes/show', {
				noteId: aliceNote.id,
			}, alice);
			assert.strictEqual(first.body.tags, undefined);

			await api('notes/update', {
				cw: null,
				noteId: aliceNote.id,
				tagText: '#aaa #bbb #ccc',
				text: 'Hello',
			}, alice);

			const res = await api('notes/show', {
				noteId: aliceNote.id,
			}, alice);

			assert.strictEqual(Array.isArray(res.body.tags), true);
			const arr = res.body.tags as string[];
			assert.strictEqual(arr.length, 3);
			assert.strictEqual(arr[0], 'aaa');
			assert.strictEqual(arr[1], 'bbb');
			assert.strictEqual(arr[2], 'ccc');
		});
	});
});
