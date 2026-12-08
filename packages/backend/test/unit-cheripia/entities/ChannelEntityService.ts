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
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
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

	describe('isLocked', () => {
		test('actorのisLockedをそのまま返す', async () => {
			const service = createService();
			const actor = actorUser({ isLocked: true });
			const packed = await service.pack(channel({ bannerId: null, actorId: actor.id }), null, false, { actors: new Map([[actor.id, actor]]) });
			assert.strictEqual(packed.isLocked, true);
		});

		test('actorが無ければfalseを返す', async () => {
			const service = createService();
			const packed = await service.pack(channel({ bannerId: null, actorId: null }), null);
			assert.strictEqual(packed.isLocked, false);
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
