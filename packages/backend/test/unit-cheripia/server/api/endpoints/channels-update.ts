/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import type { MiLocalUser } from '@/models/User.js';
import { DI } from '@/di-symbols.js';
import type {
	ChannelsRepository,
	DriveFilesRepository,
	MiChannel,
	MiDriveFile,
	MiUser,
	NotesRepository,
	UserNotePiningsRepository,
	UserProfilesRepository,
	UsersRepository,
} from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import { AccountUpdateService } from '@/core/AccountUpdateService.js';
import { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { HashtagService } from '@/core/HashtagService.js';
import { IdService } from '@/core/IdService.js';
import { NotePiningService } from '@/core/NotePiningService.js';
import { QueueService } from '@/core/QueueService.js';
import { RoleService } from '@/core/RoleService.js';
import { secureRndstr } from '@/misc/secure-rndstr.js';
import ChannelsUpdateEndpoint from '@/server/api/endpoints/channels/update.js';
import type { TestingModule } from '@nestjs/testing';

describe('channels/update', () => {
	let app: TestingModule;
	let endpoint: ChannelsUpdateEndpoint;
	let idService: IdService;

	let channelsRepository: ChannelsRepository;
	let driveFilesRepository: DriveFilesRepository;
	let notesRepository: NotesRepository;
	let userNotePiningsRepository: UserNotePiningsRepository;
	let userProfilesRepository: UserProfilesRepository;
	let usersRepository: UsersRepository;

	const channelEntityService = {
		reuploadFileAsChannelAccount: vi.fn(),
		deleteChannelAccountFile: vi.fn(),
		pack: vi.fn(),
	};
	const driveFileEntityService = {
		getPublicUrl: vi.fn(),
	};
	const globalEventService = {
		publishInternalEvent: vi.fn(),
	};
	const hashtagService = {
		updateUsertags: vi.fn(),
	};
	const notePiningService = {
		addPinned: vi.fn(),
		removePinned: vi.fn(),
	};
	const queueService = {
		enqueueAcceptAllFollowRequests: vi.fn(),
	};
	const accountUpdateService = {
		publishToFollowers: vi.fn(),
	};
	const roleService = {
		isModerator: vi.fn(),
	};

	let me: MiLocalUser;
	let actor: MiUser;
	let channel: MiChannel;
	let banner: MiDriveFile;

	async function createUser(data: Partial<MiUser> = {}) {
		const un = secureRndstr(16);
		const user = await usersRepository
			.insert({
				id: idService.gen(),
				username: un,
				usernameLower: un.toLowerCase(),
				...data,
			})
			.then(x => usersRepository.findOneByOrFail(x.identifiers[0]));

		await userProfilesRepository.insert({
			userId: user.id,
		});

		return user;
	}

	async function createChannel(data: Partial<MiChannel> = {}) {
		return await channelsRepository
			.insert({
				id: idService.gen(),
				userId: me.id,
				actorId: actor.id,
				name: 'test channel',
				host: null,
				...data,
			})
			.then(x => channelsRepository.findOneByOrFail(x.identifiers[0]));
	}

	async function createDriveFile(data: Partial<MiDriveFile> = {}) {
		return await driveFilesRepository
			.insert({
				id: idService.gen(),
				userId: me.id,
				userHost: null,
				md5: secureRndstr(32),
				name: 'banner.png',
				type: 'image/png',
				size: 1,
				comment: null,
				blurhash: 'hash',
				properties: {},
				storedInternal: true,
				url: 'https://example.com/banner.png',
				thumbnailUrl: null,
				webpublicUrl: null,
				webpublicType: null,
				accessKey: null,
				thumbnailAccessKey: null,
				webpublicAccessKey: null,
				uri: null,
				src: null,
				folderId: null,
				isSensitive: false,
				maybeSensitive: false,
				maybePorn: false,
				isLink: false,
				requestHeaders: null,
				requestIp: null,
				...data,
			})
			.then(x => driveFilesRepository.findOneByOrFail(x.identifiers[0]));
	}

	async function createNote(userId: MiUser['id']) {
		return await notesRepository
			.insert({
				id: idService.gen(),
				userId,
				text: 'note',
				visibility: 'public',
				searchableBy: 'public',
			})
			.then(x => notesRepository.findOneByOrFail(x.identifiers[0]));
	}

	// reuploadFileAsChannelAccount の戻り値は実ファイルとして存在させる (bannerId/avatarId の外部キー制約対策)
	async function createCopiedFile() {
		return await createDriveFile({
			userId: actor.id,
			name: 'copied.png',
			url: 'https://example.com/copied.png',
		});
	}

	// DataSource を使う他のテストのスタイルに合わせるため、実際の DataSource (テスト用データベース) を使用し、外部連携を持つサービスのみをモック化する
	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
			providers: [ChannelsUpdateEndpoint],
		})
			.overrideProvider(ChannelEntityService).useValue(channelEntityService as unknown as ChannelEntityService)
			.overrideProvider(DriveFileEntityService).useValue(driveFileEntityService as unknown as DriveFileEntityService)
			.overrideProvider(GlobalEventService).useValue(globalEventService as unknown as GlobalEventService)
			.overrideProvider(HashtagService).useValue(hashtagService as unknown as HashtagService)
			.overrideProvider(NotePiningService).useValue(notePiningService as unknown as NotePiningService)
			.overrideProvider(QueueService).useValue(queueService as unknown as QueueService)
			.overrideProvider(AccountUpdateService).useValue(accountUpdateService as unknown as AccountUpdateService)
			.overrideProvider(RoleService).useValue(roleService as unknown as RoleService)
			.compile();
		app.enableShutdownHooks();
		await app.init();

		endpoint = app.get(ChannelsUpdateEndpoint);
		idService = app.get(IdService);
		channelsRepository = app.get<ChannelsRepository>(DI.channelsRepository);
		driveFilesRepository = app.get<DriveFilesRepository>(DI.driveFilesRepository);
		notesRepository = app.get<NotesRepository>(DI.notesRepository);
		userNotePiningsRepository = app.get<UserNotePiningsRepository>(DI.userNotePiningsRepository);
		userProfilesRepository = app.get<UserProfilesRepository>(DI.userProfilesRepository);
		usersRepository = app.get<UsersRepository>(DI.usersRepository);
	}, 60000);

	afterAll(async () => {
		await app.close();
	}, 60000);

	// 各テストごとに新規ユーザー、チャンネル、ファイルの行を挿入する
	beforeEach(async () => {
		vi.resetAllMocks();
		roleService.isModerator.mockResolvedValue(false);
		channelEntityService.reuploadFileAsChannelAccount.mockResolvedValue(null);
		channelEntityService.deleteChannelAccountFile.mockResolvedValue(undefined);
		channelEntityService.pack.mockImplementation(async (id: string) => ({ id }) as Packed<'Channel'>);
		driveFileEntityService.getPublicUrl.mockImplementation(({ file }: { file: MiDriveFile }) => file.url);
		globalEventService.publishInternalEvent.mockImplementation(() => {});
		hashtagService.updateUsertags.mockImplementation(() => {});
		notePiningService.addPinned.mockResolvedValue(undefined);
		notePiningService.removePinned.mockResolvedValue(undefined);
		queueService.enqueueAcceptAllFollowRequests.mockResolvedValue(undefined);
		accountUpdateService.publishToFollowers.mockImplementation(() => {});

		me = await createUser() as MiLocalUser;
		actor = await createUser();
		channel = await createChannel();
		banner = await createDriveFile();
	});

	type ExecParams = Parameters<typeof endpoint.exec>[0];

	function exec(params: Partial<Omit<ExecParams, 'channelId'>>) {
		return endpoint.exec({ ...params, channelId: channel.id }, me, null, null);
	}

	// リポジトリ呼び出しのモックで判定するのではなく、トランザクション後のデータベース状態を確認する

	test('rejects when the banner copy fails instead of reporting success', async () => {
		await expect(exec({ bannerId: banner.id })).rejects.toMatchObject({
			code: 'BANNER_REUPLOAD_FAILED',
			kind: 'server',
			httpStatusCode: 500,
		});

		const saved = await reloadChannel();
		expect(saved.bannerId).toBeNull();
		expect(channelEntityService.pack).not.toHaveBeenCalled();
	});

	test('rejects a non-image banner instead of silently ignoring it', async () => {
		const textFile = await createDriveFile({ type: 'text/plain' });

		await expect(exec({ bannerId: textFile.id })).rejects.toMatchObject({
			code: 'BANNER_NOT_AN_IMAGE',
			httpStatusCode: 400,
		});
		expect(channelEntityService.reuploadFileAsChannelAccount).not.toHaveBeenCalled();
	});

	test('rejects when the icon copy fails instead of reporting success', async () => {
		await expect(exec({ iconId: banner.id })).rejects.toMatchObject({
			code: 'ICON_REUPLOAD_FAILED',
			kind: 'server',
			httpStatusCode: 500,
		});

		const savedActor = await reloadActor();
		expect(savedActor.avatarId).toBeNull();
		expect(channelEntityService.pack).not.toHaveBeenCalled();
	});

	test('cleans up the copied banner when the icon copy fails', async () => {
		const copied = await createCopiedFile();
		channelEntityService.reuploadFileAsChannelAccount
			.mockResolvedValueOnce(copied)
			.mockResolvedValueOnce(null);

		await expect(exec({ bannerId: banner.id, iconId: banner.id })).rejects.toMatchObject({
			code: 'ICON_REUPLOAD_FAILED',
		});
		expect(channelEntityService.deleteChannelAccountFile).toHaveBeenCalledWith(copied.id, actor.id);

		const saved = await reloadChannel();
		expect(saved.bannerId).toBeNull();
		expect(channelEntityService.pack).not.toHaveBeenCalled();
	});

	test('returns the copied banner on success', async () => {
		const copied = await createCopiedFile();
		channelEntityService.reuploadFileAsChannelAccount.mockResolvedValue(copied);
		channelEntityService.pack.mockResolvedValue({
			id: channel.id,
			bannerId: copied.id,
		} as Packed<'Channel'>);

		await expect(exec({ bannerId: banner.id })).resolves.toMatchObject({
			bannerId: copied.id,
		});

		const saved = await reloadChannel();
		expect(saved.bannerId).toBe(copied.id);

		const savedActor = await reloadActor();
		expect(savedActor.bannerId).toBe(copied.id);
		expect(savedActor.bannerUrl).toBe(copied.url);
		expect(savedActor.bannerBlurhash).toBe(copied.blurhash);
		expect(channelEntityService.deleteChannelAccountFile).not.toHaveBeenCalled();
	});

	test('updates description and pins after successful image copies', async () => {
		const copied = await createCopiedFile();
		channelEntityService.reuploadFileAsChannelAccount.mockResolvedValue(copied);

		const oldNote = await createNote(actor.id);
		const newNote = await createNote(actor.id);
		await userNotePiningsRepository.insert({
			id: idService.gen(),
			userId: actor.id,
			noteId: oldNote.id,
		});

		await exec({
			bannerId: banner.id,
			iconId: banner.id,
			description: 'Updated description',
			pinnedNoteIds: [newNote.id],
		});

		const profile = await userProfilesRepository.findOneByOrFail({ userId: actor.id });
		expect(profile.description).toBe('Updated description');
		expect(notePiningService.removePinned).toHaveBeenCalledWith(
			{ id: actor.id, host: null }, oldNote.id, expect.objectContaining({ id: channel.id }),
		);
		expect(notePiningService.addPinned).toHaveBeenCalledWith(
			{ id: actor.id, host: null }, newNote.id, expect.objectContaining({ id: channel.id }),
		);

		const saved = await reloadChannel();
		expect(saved.bannerId).toBe(copied.id);
		expect(saved.description).toBe('Updated description');
		expect(saved.pinnedNoteIds).toEqual([newNote.id]);

		const savedActor = await reloadActor();
		expect(savedActor.avatarId).toBe(copied.id);
		expect(savedActor.avatarUrl).toBe(copied.url);
		expect(savedActor.avatarBlurhash).toBe(copied.blurhash);
		expect(channelEntityService.deleteChannelAccountFile).not.toHaveBeenCalled();
	});

	test.each([
		{ kind: 'banner', code: 'BANNER_REUPLOAD_FAILED' },
		{ kind: 'icon', code: 'ICON_REUPLOAD_FAILED' },
		{ kind: 'both', code: 'ICON_REUPLOAD_FAILED' },
	])('does not update description or pins when $code', async ({ kind, code }) => {
		const copied = await createCopiedFile();
		const imageParams =
			kind === 'banner' ? { bannerId: banner.id }
			: kind === 'icon' ? { iconId: banner.id }
			: { bannerId: banner.id, iconId: banner.id };
		if (kind === 'both') {
			channelEntityService.reuploadFileAsChannelAccount.mockResolvedValueOnce(copied);
		}

		await expect(exec({
			description: 'Updated description',
			pinnedNoteIds: [idService.gen()],
			...imageParams,
		})).rejects.toMatchObject({ code });

		const saved = await reloadChannel();
		expect(saved.bannerId).toBeNull();
		expect(saved.pinnedNoteIds).toEqual([]);

		const profile = await userProfilesRepository.findOneByOrFail({ userId: actor.id });
		expect(profile.description).toBeNull();

		const savedActor = await reloadActor();
		expect(savedActor.bannerId).toBeNull();
		expect(savedActor.avatarId).toBeNull();

		expect(notePiningService.addPinned).not.toHaveBeenCalled();
		expect(notePiningService.removePinned).not.toHaveBeenCalled();
		expect(channelEntityService.pack).not.toHaveBeenCalled();
		if (kind === 'both') {
			expect(channelEntityService.deleteChannelAccountFile).toHaveBeenCalledWith(copied.id, actor.id);
		}
	});

	describe('isLocked', () => {
		test('locks the channel account without accepting pending requests', async () => {
			await exec({ isLocked: true });

			const savedActor = await reloadActor();
			expect(savedActor.isLocked).toBe(true);
			expect(queueService.enqueueAcceptAllFollowRequests).not.toHaveBeenCalled();
			expect(accountUpdateService.publishToFollowers).toHaveBeenCalledWith(actor.id);
		});

		test('unlocks the channel account and queues bulk acceptance of pending requests', async () => {
			await usersRepository.update({ id: actor.id }, { isLocked: true });

			await exec({ isLocked: false });

			const savedActor = await reloadActor();
			expect(savedActor.isLocked).toBe(false);
			expect(queueService.enqueueAcceptAllFollowRequests).toHaveBeenCalledWith(actor.id);
			// 承認制解除の Update は一括承認の完了後にジョブから配送される
			expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
		});

		test('rejects when enqueueing the bulk accept job fails', async () => {
			await usersRepository.update({ id: actor.id }, { isLocked: true });
			queueService.enqueueAcceptAllFollowRequests.mockRejectedValueOnce(new Error('enqueue failed'));

			await expect(exec({ isLocked: false })).rejects.toThrow('enqueue failed');

			const savedActor = await reloadActor();
			expect(savedActor.isLocked).toBe(false);
			expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
		});

		test('does nothing extra when the lock state does not change', async () => {
			await exec({ isLocked: false });

			expect(queueService.enqueueAcceptAllFollowRequests).not.toHaveBeenCalled();
			expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();

			const savedActor = await reloadActor();
			expect(savedActor.isLocked).toBe(false);
		});
	});

	async function reloadChannel() {
		return await channelsRepository.findOneByOrFail({ id: channel.id });
	}

	async function reloadActor() {
		return await usersRepository.findOneByOrFail({ id: actor.id });
	}
});
