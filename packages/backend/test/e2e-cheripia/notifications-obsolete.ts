/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { afterAll, beforeAll, describe, test } from 'vitest';
import { Redis } from 'ioredis';
import type * as misskey from 'misskey-js';
import { loadConfig } from '@/config.js';
import { IdService } from '@/core/IdService.js';
import { api, signup } from '../utils.js';

describe('廃止された通知タイプの除外', () => {
	let redis: Redis;
	let idService: IdService;
	let alice: misskey.entities.SignupResponse;
	let bob: misskey.entities.SignupResponse;

	beforeAll(async () => {
		const config = loadConfig();
		redis = new Redis(config.redis);
		idService = new IdService(config);
		alice = await signup({ username: 'obsoleteNotifAlice' });
		bob = await signup({ username: 'obsoleteNotifBob' });
	}, 1000 * 60 * 2);

	afterAll(async () => {
		redis.disconnect();
	});

	function createNotification(type: 'follow' | 'groupInvited', baseTime: number) {
		return {
			id: idService.gen(baseTime),
			createdAt: new Date(baseTime).toISOString(),
			type,
			notifierId: alice.id,
			...(type === 'groupInvited' ? { userGroupInvitationId: idService.gen(baseTime) } : {}),
		};
	}

	test('Redisに残った groupInvited 通知は通知一覧・未読件数から除外される', async () => {
		const key = `notificationTimeline:${bob.id}`;
		await redis.del(key, `latestReadNotification:${bob.id}`);

		const baseTime = Date.now();
		await redis.xadd(key, `${baseTime}-0`, 'data', JSON.stringify(createNotification('follow', baseTime)));
		await redis.xadd(key, `${baseTime}-1`, 'data', JSON.stringify(createNotification('groupInvited', baseTime)));

		// 未読件数: 正常な follow 1件のみが数えられる（廃止通知は含まれない）
		const me = await api('i', {}, bob);
		assert.strictEqual(me.status, 200);
		assert.strictEqual(me.body.unreadNotificationsCount, 1);
		assert.strictEqual(me.body.hasUnreadNotification, true);

		const res = await api('i/notifications', { limit: 100, markAsRead: false }, bob);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(Array.isArray(res.body), true);
		assert.strictEqual(res.body.some((n: any) => n.type === 'groupInvited'), false);
		assert.strictEqual(res.body.some((n: any) => n.type === 'follow'), true);

		const groupedRes = await api('i/notifications-grouped', { limit: 100, markAsRead: false }, bob);
		assert.strictEqual(groupedRes.status, 200);
		assert.strictEqual(Array.isArray(groupedRes.body), true);
		assert.strictEqual(groupedRes.body.some((n: any) => n.type === 'groupInvited'), false);
		assert.strictEqual(groupedRes.body.some((n: any) => n.type === 'follow'), true);

		// 廃止タイプだけを includeTypes に指定しても空配列になる
		const obsoleteOnly = await api('i/notifications', { limit: 100, markAsRead: false, includeTypes: ['groupInvited'] }, bob);
		assert.strictEqual(obsoleteOnly.status, 200);
		assert.deepStrictEqual(obsoleteOnly.body, []);

		const obsoleteOnlyGrouped = await api('i/notifications-grouped', { limit: 100, markAsRead: false, includeTypes: ['groupInvited'] }, bob);
		assert.strictEqual(obsoleteOnlyGrouped.status, 200);
		assert.deepStrictEqual(obsoleteOnlyGrouped.body, []);
	}, 1000 * 60);

	test('既読位置より後に残った groupInvited 通知だけでは未読にならない', async () => {
		const key = `notificationTimeline:${bob.id}`;
		const latest = await redis.xrevrange(key, '+', '-', 'COUNT', 1);
		assert.strictEqual(latest.length, 1);
		await redis.set(`latestReadNotification:${bob.id}`, latest[0][0]);

		const nextMs = Number(latest[0][0].split('-')[0]) + 1;
		await redis.xadd(key, `${nextMs}-0`, 'data', JSON.stringify(createNotification('groupInvited', nextMs)));

		const me = await api('i', {}, bob);
		assert.strictEqual(me.status, 200);
		assert.strictEqual(me.body.unreadNotificationsCount, 0);
		assert.strictEqual(me.body.hasUnreadNotification, false);

		const res = await api('i/notifications', { limit: 100, markAsRead: false }, bob);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.some((n: any) => n.type === 'groupInvited'), false);
	}, 1000 * 60);
});
