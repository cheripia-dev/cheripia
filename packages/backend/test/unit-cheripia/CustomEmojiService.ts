/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { MiDriveFile } from '@/models/_.js';
import { MiEmoji } from '@/models/Emoji.js';

	describe('URL ルックアップの回帰テスト', () => {
		type AddData = Parameters<CustomEmojiService['add']>[0];

		function createService() {
			const emojisRepository = {
				exists: vi.fn(),
				findOneBy: vi.fn(),
				find: vi.fn().mockResolvedValue([]),
				insertOne: vi.fn(async (value: any) => value),
				update: vi.fn(),
			};
			const driveFilesRepository = {
				findOneBy: vi.fn(),
				existsBy: vi.fn(),
			};
			const driveService = {
				uploadFromUrl: vi.fn(),
				reuploadFile: vi.fn(),
				deleteFile: vi.fn(),
			};
			const redisClient = {
				get: vi.fn().mockResolvedValue(null),
				set: vi.fn().mockResolvedValue('OK'),
				del: vi.fn().mockResolvedValue(1),
			};
			const emojiEntityService = {
				packDetailed: vi.fn().mockResolvedValue({}),
			};
			const globalEventService = {
				publishBroadcastStream: vi.fn(),
			};
			const moderationLogService = {
				log: vi.fn(),
			};
			const logger = {
				info: vi.fn(),
				warn: vi.fn(),
				error: vi.fn(),
			};

			const service = new CustomEmojiService(
				{} as any,
				redisClient as any,
				emojisRepository as any,
				driveFilesRepository as any,
				{} as any,
				{ gen: vi.fn(() => 'newEmojiId') } as any,
				emojiEntityService as any,
				moderationLogService as any,
				globalEventService as any,
				driveService as any,
				{ getLogger: vi.fn(() => logger) } as any,
			);

			return { service, emojisRepository, driveFilesRepository, driveService };
		}

		function createEmoji(overrides: Partial<MiEmoji> = {}): MiEmoji {
			return {
				id: 'emojiId',
				updatedAt: new Date(),
				name: 'emoji',
				host: null,
				category: null,
				originalUrl: 'https://example.com/emoji.png',
				publicUrl: 'https://example.com/emoji.png',
				uri: null,
				type: 'image/png',
				aliases: [],
				license: null,
				localOnly: false,
				isSensitive: false,
				usageInfo: null,
				description: null,
				author: null,
				copyPermission: null,
				isBasedOn: null,
				importFrom: null,
				roleIdsThatCanBeUsedThisEmojiAsReaction: [],
				...overrides,
			};
		}

		function createDriveFile(overrides: Partial<MiDriveFile> = {}): MiDriveFile {
			return {
				id: 'driveFileId',
				userId: null,
				userHost: null,
				md5: 'd41d8cd98f00b204e9800998ecf8427e',
				url: 'https://example.com/drive.png',
				webpublicUrl: null,
				type: 'image/png',
				webpublicType: null,
				...overrides,
			} as MiDriveFile;
		}

		function createAddData(overrides: Partial<AddData> = {}): AddData {
			return {
				originalUrl: 'https://example.com/emoji.png',
				publicUrl: 'https://example.com/emoji.png',
				fileType: 'image/png',
				name: 'emoji',
				category: null,
				aliases: [],
				host: null,
				license: null,
				isSensitive: false,
				localOnly: false,
				roleIdsThatCanBeUsedThisEmojiAsReaction: [],
				copyPermission: null,
				usageInfo: null,
				author: null,
				description: null,
				isBasedOn: null,
				...overrides,
			};
		}

		test('importEmoji はアップロード済みのシステム所有ファイルを再コピーしない', async () => {
			const { service, emojisRepository, driveFilesRepository, driveService } = createService();
			const uploadedFile = createDriveFile({
				id: 'uploadedFileId',
				url: 'https://example.com/uploaded.png',
				userId: null,
				userHost: null,
			});
			const remoteEmoji = createEmoji({
				id: 'remoteEmojiId',
				name: 'remoteEmoji',
				host: 'remote.test',
				originalUrl: 'https://remote.test/emoji.png',
				copyPermission: 'allow',
			});

			emojisRepository.findOneBy.mockResolvedValue(remoteEmoji);
			emojisRepository.exists.mockResolvedValue(false);
			driveService.uploadFromUrl.mockResolvedValue(uploadedFile);

			const emoji = await service.importEmoji({ id: remoteEmoji.id, licenseReadText: null }, {} as any);

			expect(emoji.originalUrl).toBe(uploadedFile.url);
			expect(driveService.uploadFromUrl).toHaveBeenCalledWith({
				url: remoteEmoji.originalUrl,
				user: null,
				force: true,
			});
			expect(driveService.reuploadFile).not.toHaveBeenCalled();
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveFilesRepository.existsBy).not.toHaveBeenCalled();
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('add は渡された元ファイルを使って再アップロードし、URL で検索しない', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const originalFile = createDriveFile({
				id: 'originalFileId',
				md5: '0123456789abcdef0123456789abcdef',
				url: 'https://example.com/original.png',
				userId: 'userId',
				userHost: null,
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			driveService.reuploadFile.mockResolvedValue(copiedFile);
			driveFilesRepository.existsBy.mockResolvedValue(false);

			const emoji = await service.add(createAddData({
				originalUrl: originalFile.url,
				driveFile: originalFile,
			}));

			expect(emoji.originalUrl).toBe(copiedFile.url);
			expect(driveService.reuploadFile).toHaveBeenCalledWith(expect.objectContaining({
				originalUrl: originalFile.url,
				originalDriveFile: originalFile,
			}));
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveFilesRepository.existsBy).toHaveBeenCalledTimes(1);
			expect(driveFilesRepository.existsBy.mock.calls[0][0].md5).toBe(originalFile.md5);
			expect(driveFilesRepository.existsBy.mock.calls[0][0].url).toBe(originalFile.url);
			expect(driveFilesRepository.existsBy.mock.calls[0][0].id.type).toBe('not');
			expect(driveFilesRepository.existsBy.mock.calls[0][0].id.value).toBe(originalFile.id);
			expect(driveService.deleteFile).toHaveBeenCalledWith(originalFile);
		});

		test('add は同じ md5 と URL を参照する別ファイルがある場合は元ファイルを削除しない', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const originalFile = createDriveFile({
				id: 'originalFileId',
				md5: '0123456789abcdef0123456789abcdef',
				url: 'https://example.com/original.png',
				userId: 'userId',
				userHost: null,
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			driveService.reuploadFile.mockResolvedValue(copiedFile);
			driveFilesRepository.existsBy.mockResolvedValue(true);

			await service.add(createAddData({
				originalUrl: originalFile.url,
				driveFile: originalFile,
			}));

			expect(driveFilesRepository.existsBy).toHaveBeenCalledTimes(1);
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('add は reuseDriveFile が true のシステム所有ファイルをそのまま利用する', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const driveFile = createDriveFile({
				id: 'systemFileId',
				url: 'https://example.com/system.png',
				userId: null,
				userHost: null,
			});

			const emoji = await service.add(createAddData({
				originalUrl: driveFile.url,
				driveFile,
				reuseDriveFile: true,
			}));

			expect(emoji.originalUrl).toBe(driveFile.url);
			expect(driveService.reuploadFile).not.toHaveBeenCalled();
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveFilesRepository.existsBy).not.toHaveBeenCalled();
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('add は reuseDriveFile が true でもユーザー所有ファイルは再アップロードする', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const originalFile = createDriveFile({
				id: 'userFileId',
				url: 'https://example.com/user.png',
				userId: 'userId',
				userHost: null,
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			driveService.reuploadFile.mockResolvedValue(copiedFile);
			driveFilesRepository.existsBy.mockResolvedValue(false);

			await service.add(createAddData({
				originalUrl: originalFile.url,
				driveFile: originalFile,
				reuseDriveFile: true,
			}));

			expect(driveService.reuploadFile).toHaveBeenCalledWith(expect.objectContaining({
				originalDriveFile: originalFile,
			}));
			expect(driveService.deleteFile).toHaveBeenCalledWith(originalFile);
		});

		test('add は reuseDriveFile が true でもリモート所有ファイルは再アップロードする', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const originalFile = createDriveFile({
				id: 'remoteFileId',
				url: 'https://remote.test/file.png',
				userId: null,
				userHost: 'remote.test',
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			driveService.reuploadFile.mockResolvedValue(copiedFile);
			driveFilesRepository.existsBy.mockResolvedValue(false);

			await service.add(createAddData({
				originalUrl: originalFile.url,
				driveFile: originalFile,
				reuseDriveFile: true,
			}));

			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveService.reuploadFile).toHaveBeenCalledWith(expect.objectContaining({
				originalUrl: originalFile.url,
				originalDriveFile: originalFile,
			}));
		});

		test('add は reuseDriveFile が true でも driveFile が null なら URL 検索せず再アップロードする', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			driveService.reuploadFile.mockResolvedValue(copiedFile);

			await service.add(createAddData({
				originalUrl: 'https://example.com/missing.png',
				driveFile: null,
				reuseDriveFile: true,
			}));

			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveService.reuploadFile).toHaveBeenCalledWith({
				originalUrl: 'https://example.com/missing.png',
				originalDriveFile: null,
			});
			expect(driveFilesRepository.existsBy).not.toHaveBeenCalled();
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('update は渡された元ファイルを使って再アップロードし、URL で検索しない', async () => {
			const { service, emojisRepository, driveFilesRepository, driveService } = createService();
			const existingEmoji = createEmoji({
				id: 'emojiId',
				name: 'emoji',
				originalUrl: 'https://example.com/old.png',
			});
			const newFile = createDriveFile({
				id: 'newFileId',
				md5: 'fedcba9876543210fedcba9876543210',
				url: 'https://example.com/new.png',
				userId: 'userId',
				userHost: null,
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});

			emojisRepository.findOneBy.mockResolvedValue(existingEmoji);
			driveService.reuploadFile.mockResolvedValue(copiedFile);
			driveFilesRepository.existsBy.mockResolvedValue(false);

			const error = await service.update({
				id: existingEmoji.id,
				originalUrl: newFile.url,
				publicUrl: newFile.url,
				fileType: newFile.type,
				driveFile: newFile,
			});

			expect(error).toBeNull();
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveService.reuploadFile).toHaveBeenCalledWith({
				originalUrl: newFile.url,
				originalDriveFile: newFile,
			});
			expect(driveFilesRepository.existsBy).toHaveBeenCalledTimes(1);
			expect(driveFilesRepository.existsBy.mock.calls[0][0].md5).toBe(newFile.md5);
			expect(driveFilesRepository.existsBy.mock.calls[0][0].url).toBe(newFile.url);
			expect(driveService.deleteFile).toHaveBeenCalledWith(newFile);
			expect(emojisRepository.update).toHaveBeenCalledWith(existingEmoji.id, expect.objectContaining({
				originalUrl: copiedFile.url,
				publicUrl: copiedFile.url,
				type: copiedFile.type,
			}));
		});

		test('update はファイル変更がない場合は再アップロードも URL 検索もしない', async () => {
			const { service, emojisRepository, driveFilesRepository, driveService } = createService();
			const existingEmoji = createEmoji({
				id: 'emojiId',
				name: 'emoji',
				originalUrl: 'https://example.com/same.png',
			});

			emojisRepository.findOneBy.mockResolvedValue(existingEmoji);

			const errorWithoutUrl = await service.update({
				id: existingEmoji.id,
				category: 'updated-category',
			});
			const errorWithSameUrl = await service.update({
				id: existingEmoji.id,
				originalUrl: existingEmoji.originalUrl,
			});

			expect(errorWithoutUrl).toBeNull();
			expect(errorWithSameUrl).toBeNull();
			expect(driveService.reuploadFile).not.toHaveBeenCalled();
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveFilesRepository.existsBy).not.toHaveBeenCalled();
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('reuploadFileAndCleanup は originalDriveFile が null なら URL 検索しない', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});
			driveService.reuploadFile.mockResolvedValue(copiedFile);

			const result = await service.reuploadFileAndCleanup({
				originalUrl: 'https://example.com/missing.png',
				originalDriveFile: null,
			});

			expect(result).toBe(copiedFile);
			expect(driveFilesRepository.findOneBy).not.toHaveBeenCalled();
			expect(driveService.reuploadFile).toHaveBeenCalledWith({
				originalUrl: 'https://example.com/missing.png',
				originalDriveFile: null,
			});
			expect(driveFilesRepository.existsBy).not.toHaveBeenCalled();
			expect(driveService.deleteFile).not.toHaveBeenCalled();
		});

		test('reuploadFileAndCleanup は originalDriveFile 未指定なら URL を1回だけ検索する', async () => {
			const { service, driveFilesRepository, driveService } = createService();
			const originalFile = createDriveFile({
				id: 'originalFileId',
				url: 'https://example.com/original.png',
				userId: 'userId',
				userHost: null,
			});
			const copiedFile = createDriveFile({
				id: 'copiedFileId',
				url: 'https://example.com/copied.png',
				userId: null,
				userHost: null,
			});
			driveFilesRepository.findOneBy.mockResolvedValue(originalFile);
			driveFilesRepository.existsBy.mockResolvedValue(false);
			driveService.reuploadFile.mockResolvedValue(copiedFile);

			await service.reuploadFileAndCleanup({ originalUrl: originalFile.url });

			expect(driveFilesRepository.findOneBy).toHaveBeenCalledTimes(1);
			expect(driveFilesRepository.findOneBy).toHaveBeenCalledWith({ url: originalFile.url });
			expect(driveService.reuploadFile).toHaveBeenCalledWith(expect.objectContaining({
				originalDriveFile: originalFile,
			}));
			expect(driveService.deleteFile).toHaveBeenCalledWith(originalFile);
		});
	});
