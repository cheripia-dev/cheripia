/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { DataSource, EntityManager } from 'typeorm';
import ChannelsUpdate from '@/server/api/endpoints/channels/update.js';
import { MiChannel } from '@/models/_.js';
import type { ChannelsRepository, DriveFilesRepository, NotesRepository, UserNotePiningsRepository, UserProfilesRepository, UsersRepository } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import type { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { NotePiningService } from '@/core/NotePiningService.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';
import type { HashtagService } from '@/core/HashtagService.js';
import type { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import type { UserFollowingService } from '@/core/UserFollowingService.js';
import type { AccountUpdateService } from '@/core/AccountUpdateService.js';

describe('channels/update pinned notes', () => {
	const channelId = 'channel1';
	const owner = mock<MiLocalUser>({ id: 'owner1' });
	const pinIds = Array.from({ length: 50 }, (_, i) => `note${i}`);

	let channels: ReturnType<typeof mock<ChannelsRepository>>;
	let db: ReturnType<typeof mock<DataSource>>;
	let entityManager: ReturnType<typeof mock<EntityManager>>;
	let endpoint: ChannelsUpdate;

	beforeEach(() => {
		channels = mock<ChannelsRepository>();
		channels.findOneBy.mockResolvedValue(mock<MiChannel>({ id: channelId, userId: owner.id, host: null, actorId: null }));
		const roles = mock<RoleService>();
		roles.isModerator.mockResolvedValue(false);
		// チャンネルの更新は db.transaction 経由で EntityManager に委譲されるため、トランザクションを透過させる
		db = mock<DataSource>();
		entityManager = mock<EntityManager>();
		db.transaction.mockImplementation(((cb: (em: EntityManager) => Promise<unknown>) => cb(entityManager)) as never);
		endpoint = new ChannelsUpdate(
			channels,
			mock<DriveFilesRepository>(),
			mock<NotesRepository>(),
			mock<UsersRepository>(),
			mock<UserNotePiningsRepository>(),
			mock<UserProfilesRepository>(),
			db,
			mock<ChannelEntityService>(),
			mock<NotePiningService>(),
			mock<GlobalEventService>(),
			mock<HashtagService>(),
			mock<DriveFileEntityService>(),
			mock<UserFollowingService>(),
			mock<AccountUpdateService>(),
			roles,
		);
	});

	test('accepts a list at the limit without changing its order', async () => {
		await endpoint.exec({ channelId, pinnedNoteIds: pinIds }, owner, null, null);

		expect(entityManager.update).toHaveBeenCalledWith(MiChannel, channelId, { pinnedNoteIds: pinIds });
	});

	test('rejects a list above the limit before saving it', async () => {
		await expect(endpoint.exec({ channelId, pinnedNoteIds: [...pinIds, 'extra'] }, owner, null, null))
			.rejects.toMatchObject({ code: 'INVALID_PARAM' });
		expect(db.transaction).not.toHaveBeenCalled();
		expect(entityManager.update).not.toHaveBeenCalled();
	});

	test('rejects duplicate pins before saving them', async () => {
		await expect(endpoint.exec({ channelId, pinnedNoteIds: ['note1', 'note1'] }, owner, null, null))
			.rejects.toMatchObject({ code: 'INVALID_PARAM' });
		expect(db.transaction).not.toHaveBeenCalled();
		expect(entityManager.update).not.toHaveBeenCalled();
	});

	test('allows the owner to clear all pins', async () => {
		await endpoint.exec({ channelId, pinnedNoteIds: [] }, owner, null, null);

		expect(entityManager.update).toHaveBeenCalledWith(MiChannel, channelId, { pinnedNoteIds: [] });
	});
});
