/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { describe, expect, test, vi } from 'vitest';
import type { Config } from '@/config.js';
import type { MiChannel, MiDriveFile, MiMeta, MiUser } from '@/models/_.js';
import { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { IdService } from '@/core/IdService.js';
import { genAidx } from '@/misc/id/aidx.js';

function createService(
	configOverrides: Partial<Config> = {},
	metaOverrides: Partial<MiMeta> = {},
	driveService: any = {},
	repos: {
		followingsRepository?: any;
		followRequestsRepository?: any;
		channelFavoritesRepository?: any;
		channelMutingRepository?: any;
		channelsRepository?: any;
		usersRepository?: any;
		driveFilesRepository?: any;
		notesRepository?: any;
	} = {},
): ChannelEntityService {
	const config = {
		id: 'aidx',
		url: 'https://example.com',
		mediaProxy: 'https://proxy.example.com',
		externalMediaProxyEnabled: false,
		...configOverrides,
	} as Config;
	const driveFileEntityService = new DriveFileEntityService(
		config,
		{
			proxyRemoteFiles: true,
			...metaOverrides,
		} as MiMeta,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
	);
	return new ChannelEntityService(
		repos.channelsRepository ?? ({} as any),
		repos.followingsRepository ?? ({} as any),
		repos.followRequestsRepository ?? ({} as any),
		repos.channelFavoritesRepository ?? ({} as any),
		repos.channelMutingRepository ?? ({} as any),
		repos.notesRepository ?? ({} as any),
		repos.driveFilesRepository ?? ({ findOneBy: vi.fn().mockResolvedValue(null) } as any),
		{} as any,
		repos.usersRepository ?? ({ findOneBy: vi.fn().mockResolvedValue(null) } as any),
		{} as any,
		driveFileEntityService,
		new IdService(config),
		driveService,
	);
}

function channel(overrides: Partial<MiChannel> = {}): MiChannel {
	return {
		id: genAidx(Date.now()),
		lastNotedAt: null,
		userId: null,
		name: 'channel',
		description: null,
		bannerId: 'banner',
		pinnedNoteIds: [],
		color: '#000000',
		isArchived: false,
		usersCount: 0,
		notesCount: 0,
		isSensitive: false,
		host: null,
		actorId: null,
		...overrides,
	} as MiChannel;
}

function bannerFile(overrides: Partial<MiDriveFile> = {}): MiDriveFile {
	return {
		id: 'banner',
		url: 'https://example.com/files/raw',
		webpublicUrl: null,
		uri: null,
		userHost: null,
		isLink: false,
		storedInternal: true,
		webpublicAccessKey: null,
		...overrides,
	} as MiDriveFile;
}

async function packBannerUrl(service: ChannelEntityService, src: MiChannel, file: MiDriveFile): Promise<string | null> {
	const packed = await service.pack(src, null, false, { bannerFiles: new Map([[file.id, file]]) });
	return packed.bannerUrl;
}

async function packIconUrl(service: ChannelEntityService, actor: MiUser): Promise<string | null> {
	const packed = await service.pack(channel({ bannerId: null, actorId: actor.id }), null, false, { actors: new Map([[actor.id, actor]]) });
	return packed.iconUrl;
}

function actorUser(overrides: Partial<MiUser> = {}): MiUser {
	return {
		id: 'actor',
		avatarId: 'avatar',
		avatarUrl: 'https://example.com/files/avatar',
		...overrides,
	} as MiUser;
}

function assertProxied(actual: string | null, rawUrl: string): void {
	assert.ok(actual, 'URLが返される');
	const result = new URL(actual);
	assert.strictEqual(`${result.origin}${result.pathname}`, 'https://proxy.example.com/image.webp');
	assert.strictEqual(result.searchParams.get('url'), rawUrl);
}

describe('ChannelEntityService', () => {
	describe('bannerUrlのメディアプロキシ付与', () => {
		const remoteUrl = 'https://remote.example/media/banner.png';
		const remoteFile = bannerFile({ url: remoteUrl, uri: remoteUrl, userHost: 'remote.example', isLink: true, storedInternal: false });
		const remoteChannel = channel({ host: 'remote.example' });

		test('ローカルのチャンネルのバナーはproxyRemoteFiles=trueならプロキシする', async () => {
			const service = createService({}, { proxyRemoteFiles: true });
			assertProxied(await packBannerUrl(service, channel(), bannerFile()), 'https://example.com/files/raw');
		});

		test('ローカルのチャンネルのバナーはproxyRemoteFiles=falseなら元のURLを返す', async () => {
			const service = createService({}, { proxyRemoteFiles: false });
			assert.strictEqual(await packBannerUrl(service, channel(), bannerFile()), 'https://example.com/files/raw');
		});

		test('ローカルのチャンネルのバナーは外部メディアプロキシが有効ならproxyRemoteFiles=falseでもプロキシする', async () => {
			const service = createService({ externalMediaProxyEnabled: true }, { proxyRemoteFiles: false });
			assertProxied(await packBannerUrl(service, channel(), bannerFile()), 'https://example.com/files/raw');
		});

		test('ローカルのチャンネルのバナーはwebpublicUrlがあればそれをプロキシする', async () => {
			const service = createService();
			const file = bannerFile({ webpublicUrl: 'https://example.com/files/public' });
			assertProxied(await packBannerUrl(service, channel(), file), 'https://example.com/files/public');
		});

		test('リモートのチャンネルのバナーはproxyRemoteFiles=trueならプロキシする', async () => {
			const service = createService({}, { proxyRemoteFiles: true });
			assertProxied(await packBannerUrl(service, remoteChannel, remoteFile), remoteUrl);
		});

		test('リモートのチャンネルのバナーはproxyRemoteFiles=falseなら元のURLを返す', async () => {
			const service = createService({}, { proxyRemoteFiles: false });
			assert.strictEqual(await packBannerUrl(service, remoteChannel, remoteFile), remoteUrl);
		});

		test('リモートのチャンネルのバナーは外部メディアプロキシが有効ならproxyRemoteFiles=falseでもプロキシする', async () => {
			const service = createService({ externalMediaProxyEnabled: true }, { proxyRemoteFiles: false });
			assertProxied(await packBannerUrl(service, remoteChannel, remoteFile), remoteUrl);
		});

		test('バナー未設定ならnullを返す', async () => {
			const service = createService();
			const packed = await service.pack(channel({ bannerId: null }), null);
			assert.strictEqual(packed.bannerUrl, null);
		});
	});

	describe('iconUrlのメディアプロキシ付与', () => {
		test('actorのavatarUrlをavatarモードでプロキシする', async () => {
			const service = createService();
			const actual = await packIconUrl(service, actorUser());
			assert.ok(actual, 'URLが返される');
			const result = new URL(actual);
			assert.strictEqual(`${result.origin}${result.pathname}`, 'https://proxy.example.com/avatar.webp');
			assert.strictEqual(result.searchParams.get('url'), 'https://example.com/files/avatar');
			assert.strictEqual(result.searchParams.get('avatar'), '1');
		});

		test('proxyRemoteFiles=falseかつ外部メディアプロキシが無効でもプロキシする', async () => {
			const service = createService({}, { proxyRemoteFiles: false });
			const actual = await packIconUrl(service, actorUser());
			assert.ok(actual?.startsWith('https://proxy.example.com/avatar.webp?'));
		});

		test('avatarIdがnullならavatarUrlが残っていてもnullを返す', async () => {
			const service = createService();
			assert.strictEqual(await packIconUrl(service, actorUser({ avatarId: null })), null);
		});

		test('avatarUrlが無ければnullを返す', async () => {
			const service = createService();
			assert.strictEqual(await packIconUrl(service, actorUser({ avatarUrl: null })), null);
		});

		test('actorIdが無ければnullを返す', async () => {
			const service = createService();
			const packed = await service.pack(channel({ bannerId: null }), null);
			assert.strictEqual(packed.iconUrl, null);
		});
	});

	describe('フォロー状況と承認制の pack', () => {
		const me = { id: 'me' };

		function repoWith(existsResults: { followings?: boolean; followRequests?: boolean; favorites?: boolean; muting?: boolean }) {
			return {
				followingsRepository: { exists: vi.fn().mockResolvedValue(existsResults.followings ?? false) },
				followRequestsRepository: { exists: vi.fn().mockResolvedValue(existsResults.followRequests ?? false) },
				channelFavoritesRepository: { exists: vi.fn().mockResolvedValue(existsResults.favorites ?? false) },
				channelMutingRepository: { exists: vi.fn().mockResolvedValue(existsResults.muting ?? false) },
			};
		}

		test('フォロー済みなら isFollowing が true で申請中は false', async () => {
			const service = createService({}, {}, {}, repoWith({ followings: true }));
			const packed = await service.pack(channel({ actorId: 'actor' }), me);
			assert.strictEqual(packed.isFollowing, true);
			assert.strictEqual(packed.hasPendingFollowRequestFromYou, false);
		});

		test('フォローリクエスト中なら isFollowing も true になり hasPendingFollowRequestFromYou が true', async () => {
			const service = createService({}, {}, {}, repoWith({ followRequests: true }));
			const packed = await service.pack(channel({ actorId: 'actor' }), me);
			assert.strictEqual(packed.isFollowing, true);
			assert.strictEqual(packed.hasPendingFollowRequestFromYou, true);
		});

		test('me が無ければフォロー状況のフィールドは付かない', async () => {
			const service = createService();
			const packed = await service.pack(channel({ actorId: 'actor' }), null);
			assert.ok(!('isFollowing' in packed));
			assert.ok(!('hasPendingFollowRequestFromYou' in packed));
		});

		test('actor がフォローリクエストを承認制にしているなら isLocked が true', async () => {
			const service = createService();
			const packed = await service.pack(channel({ actorId: 'actor' }), null, false, {
				actors: new Map([[('actor' as MiUser['id']), actorUser({ isLocked: true })]]),
			});
			assert.strictEqual(packed.isLocked, true);
		});

		test('actor が無いチャンネルは isLocked が false', async () => {
			const service = createService();
			const packed = await service.pack(channel({ actorId: null }), null);
			assert.strictEqual(packed.isLocked, false);
		});

		test('packMany はフォローとフォローリクエストをまとめて取得し、actorId が無いチャンネルでもエラーにならない', async () => {
			const followingChannel = channel({ actorId: 'actorFollowing' });
			const requestChannel = channel({ actorId: 'actorRequest' });
			const legacyChannel = channel({ actorId: null });

			const followingsFindBy = vi.fn().mockResolvedValue([{ followeeId: 'actorFollowing' }]);
			const followRequestsFindBy = vi.fn().mockResolvedValue([{ followeeId: 'actorRequest' }]);
			const service = createService({}, {}, {}, {
				channelsRepository: { find: vi.fn().mockResolvedValue([]) },
				followingsRepository: { findBy: followingsFindBy },
				followRequestsRepository: { findBy: followRequestsFindBy },
				channelFavoritesRepository: { findBy: vi.fn().mockResolvedValue([]) },
				channelMutingRepository: { findBy: vi.fn().mockResolvedValue([]) },
				usersRepository: { findBy: vi.fn().mockResolvedValue([]), findOneBy: vi.fn().mockResolvedValue(null) },
				driveFilesRepository: { findBy: vi.fn().mockResolvedValue([]), findOneBy: vi.fn().mockResolvedValue(null) },
				notesRepository: { find: vi.fn().mockResolvedValue([]) },
			});

			const packed = await service.packMany([followingChannel, requestChannel, legacyChannel], me);

			const byId = new Map(packed.map(it => [it.id, it]));
			assert.strictEqual(byId.get(followingChannel.id)?.isFollowing, true);
			assert.strictEqual(byId.get(followingChannel.id)?.hasPendingFollowRequestFromYou, false);
			assert.strictEqual(byId.get(requestChannel.id)?.isFollowing, true);
			assert.strictEqual(byId.get(requestChannel.id)?.hasPendingFollowRequestFromYou, true);
			assert.strictEqual(byId.get(legacyChannel.id)?.isFollowing, false);
			assert.strictEqual(byId.get(legacyChannel.id)?.hasPendingFollowRequestFromYou, false);

			// In() に null を渡さないこと
			const followingsArg = followingsFindBy.mock.calls[0]![0] as { followeeId: { value: unknown[] } };
			assert.ok(followingsArg.followeeId.value.every(it => it != null));
			const followRequestsArg = followRequestsFindBy.mock.calls[0]![0] as { followeeId: { value: unknown[] } };
			assert.ok(followRequestsArg.followeeId.value.every(it => it != null));
		});
	});

	describe('reuploadFileAsChannelAccount', () => {
		test('他ユーザー所有のファイルは originalDriveFile を渡してチャンネルアカウント所有で再アップロードする', async () => {
			const copied = bannerFile({ id: 'copied', userId: 'actorId', url: 'https://example.com/files/copied' });
			const driveService = {
				reuploadFile: vi.fn().mockResolvedValue(copied),
			};
			const service = createService({}, {}, driveService);
			const original = bannerFile({ id: 'original', userId: 'otherUserId', url: 'https://example.com/files/original' });

			const result = await service.reuploadFileAsChannelAccount(original, 'actorId');

			expect(result).toBe(copied);
			expect(driveService.reuploadFile).toHaveBeenCalledWith({
				originalUrl: original.url,
				originalDriveFile: original,
				user: { id: 'actorId', host: null },
			});
		});

		test('既にチャンネルアカウント所有のファイルは再アップロードせずそのまま返す', async () => {
			const driveService = {
				reuploadFile: vi.fn(),
			};
			const service = createService({}, {}, driveService);
			const owned = bannerFile({ id: 'owned', userId: 'actorId', url: 'https://example.com/files/owned' });

			const result = await service.reuploadFileAsChannelAccount(owned, 'actorId');

			expect(result).toBe(owned);
			expect(driveService.reuploadFile).not.toHaveBeenCalled();
		});
	});
});
