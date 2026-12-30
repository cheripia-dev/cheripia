/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { describe, expect, test, vi } from 'vitest';
import { Response } from 'node-fetch';
import {
	AvatarDecorationService,
	MAX_USER_REMOTE_DECORATIONS,
	MAX_REMOTE_API_RESPONSE_SIZE,
	MAX_DECORATION_NAME_LENGTH,
	MAX_DECORATION_DESCRIPTION_LENGTH,
} from '@/core/AvatarDecorationService.js';

describe('AvatarDecorationService', () => {
	function createService() {
		const config = {
			mediaProxy: 'https://local.example/proxy',
		};
		const redisForSub = {
			on: vi.fn(),
			off: vi.fn(),
		};
		const redisClient = {
			sadd: vi.fn(),
			scard: vi.fn().mockResolvedValue(0),
			spop: vi.fn().mockResolvedValue([]),
		};
		const db = {
			createQueryRunner: vi.fn(),
		};
		const insertedValues: any[] = [];
		const avatarDecorationsRepository = {
			findOneBy: vi.fn(async (where: any) => {
				if (where.id) return insertedValues.find((v) => v.id === where.id) ?? null;
				return null;
			}),
			findOneByOrFail: vi.fn(),
			insertOne: vi.fn(async (data: any) => data),
			update: vi.fn().mockResolvedValue({ affected: 1 }),
			// (host, rawUrl)検索とINSERT ... ON CONFLICT DO NOTHING(createRemoteDecorationIfAbsent)のクエリビルダ
			createQueryBuilder: vi.fn(() => {
				let currentInsert: any;
				const qb: any = {
					where: vi.fn().mockReturnThis(),
					andWhere: vi.fn().mockReturnThis(),
					orderBy: vi.fn().mockReturnThis(),
					getOne: vi.fn().mockResolvedValue(null),
					insert: vi.fn().mockReturnThis(),
					values: vi.fn((v: any) => {
						insertedValues.push(v);
						currentInsert = v;
						return qb;
					}),
					orIgnore: vi.fn().mockReturnThis(),
					returning: vi.fn().mockReturnThis(),
					execute: vi.fn(async () => ({ raw: [{ id: currentInsert.id }] })),
				};
				return qb;
			}),
		};
		const instancesRepository = {
			findOneBy: vi.fn().mockResolvedValue({
				host: 'remote.example',
				softwareName: 'cheripia',
			}),
		};
		const usersRepository = {
			update: vi.fn().mockResolvedValue({ affected: 1 }),
		};
		let seq = 0;
		const idService = {
			gen: vi.fn(() => `dec-${++seq}`),
		};
		const moderationLogService = {
			log: vi.fn(),
		};
		const globalEventService = {
			publishInternalEvent: vi.fn(),
		};
		const httpRequestService = {
			send: vi.fn(),
		};

		const service = new AvatarDecorationService(
			config as any,
			redisForSub as any,
			redisClient as any,
			db as any,
			avatarDecorationsRepository as any,
			instancesRepository as any,
			usersRepository as any,
			idService as any,
			moderationLogService as any,
			globalEventService as any,
			httpRequestService as any,
		);

		return {
			service,
			avatarDecorationsRepository,
			usersRepository,
			httpRequestService,
			insertedValues,
		};
	}

	describe('getPublicUrl', () => {
		test('リモートの安全な rawUrl はメディアプロキシ経由 URL を返す', () => {
			const { service } = createService();
			const url = service.getPublicUrl({
				host: 'remote.example',
				url: 'https://remote.example/dec.png',
				rawUrl: 'https://remote.example/dec.png',
			});
			expect(url).toContain('https://local.example/proxy/avatar.webp?');
			expect(url).toContain(encodeURIComponent('https://remote.example/dec.png'));
		});

		test('リモートの不正な rawUrl や旧レコードの相対 URL (/flush など) は空文字を返す', () => {
			const { service } = createService();
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: '/flush',
				rawUrl: '/flush',
			})).toBe('');
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: '/flush',
				rawUrl: null,
			})).toBe('');
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: 'javascript:alert(1)',
				rawUrl: null,
			})).toBe('');
		});

		test('旧レコードの安全な /proxy/ パスはそのまま許可する', () => {
			const { service } = createService();
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: '/proxy/avatar.webp?url=https%3A%2F%2Fremote.example%2Fa.png',
				rawUrl: null,
			})).toBe('/proxy/avatar.webp?url=https%3A%2F%2Fremote.example%2Fa.png');
		});

		test('1024 文字を超える rawUrl は拒否する', () => {
			const { service } = createService();
			const prefix = 'https://remote.example/';
			const url1025 = prefix + 'a'.repeat(1025 - prefix.length);
			expect(url1025).toHaveLength(1025);
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: url1025,
				rawUrl: url1025,
			})).toBe('');

			const url1024 = prefix + 'a'.repeat(1024 - prefix.length);
			expect(url1024).toHaveLength(1024);
			expect(service.getPublicUrl({
				host: 'remote.example',
				url: url1024,
				rawUrl: url1024,
			})).toContain('https://local.example/proxy/avatar.webp?');
		});
	});

	describe('remoteUserUpdate', () => {
		test('不正な URL や非文字列 id をスキップし、応答サイズ上限を指定する', async () => {
			const { service, httpRequestService, insertedValues } = createService();

			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({
					avatarDecorations: [
						{ id: 'valid-1', url: 'https://remote.example/ok.png' },
						{ id: undefined, url: 'https://remote.example/missing-id.png' },
						{ id: 'bad-relative', url: '/flush' },
						{ id: 'bad-scheme', url: 'javascript:alert(1)' },
						{ id: 'bad-userinfo', url: 'https://user:pass@remote.example/a.png' },
					],
				})))
				.mockResolvedValueOnce(new Response(JSON.stringify([
					{ id: 'valid-1', name: 'Crown', description: 'Gold crown' },
				])));

			await service.remoteUserUpdate({
				id: 'user-1',
				username: 'alice',
				host: 'remote.example',
			} as any);

			expect(httpRequestService.send).toHaveBeenCalledTimes(2);
			for (const call of httpRequestService.send.mock.calls) {
				expect(call[1].size).toBe(MAX_REMOTE_API_RESPONSE_SIZE);
			}
			expect(insertedValues).toHaveLength(1);
			expect(insertedValues[0]).toEqual(expect.objectContaining({
				remoteId: 'valid-1',
				url: 'https://remote.example/ok.png',
				rawUrl: 'https://remote.example/ok.png',
			}));
		});

		test('リモートユーザーのデコレーション件数を上限で切り詰める', async () => {
			const { service, httpRequestService, insertedValues } = createService();

			const many = Array.from({ length: MAX_USER_REMOTE_DECORATIONS + 10 }, (_, i) => ({
				id: `dec-${i}`,
				url: `https://remote.example/dec-${i}.png`,
			}));
			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({ avatarDecorations: many })))
				.mockResolvedValueOnce(new Response(JSON.stringify([])));

			await service.remoteUserUpdate({
				id: 'user-1',
				username: 'alice',
				host: 'remote.example',
			} as any);

			expect(insertedValues).toHaveLength(MAX_USER_REMOTE_DECORATIONS);
		});

		test('リモートカタログの name / description を DB カラム長に切り詰める', async () => {
			const { service, avatarDecorationsRepository, httpRequestService, insertedValues } = createService();

			const longName = 'n'.repeat(256 + 100);
			const longDescription = 'd'.repeat(2048 + 100);

			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({
					avatarDecorations: [
						{ id: 'dec-1', url: 'https://remote.example/dec.png' },
					],
				})))
				.mockResolvedValueOnce(new Response(JSON.stringify([
					{ id: 'dec-1', name: longName, description: longDescription },
				])));

			await service.remoteUserUpdate({
				id: 'user-1',
				username: 'alice',
				host: 'remote.example',
			} as any);

			expect(insertedValues[0]).toEqual(expect.objectContaining({
				name: 'n'.repeat(256),
				description: 'd'.repeat(2048),
			}));
		});

		test('33文字以上の remoteId はスキップする', async () => {
			const { service, httpRequestService, insertedValues } = createService();

			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({
					avatarDecorations: [
						{ id: 'a'.repeat(33), url: 'https://remote.example/long-id.png' },
					],
				})))
				.mockResolvedValueOnce(new Response(JSON.stringify([])));

			await service.remoteUserUpdate({ id: 'user-1', username: 'alice', host: 'remote.example' } as any);

			expect(insertedValues).toHaveLength(0);
		});

		test('NUL(U+0000)を含むremoteIdはスキップする(PostgreSQLのvarcharに保存できない)', async () => {
			const { service, httpRequestService, insertedValues } = createService();

			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({
					avatarDecorations: [
						{ id: 'nul\u0000id', url: 'https://remote.example/nul-id.png' },
						{ id: 'valid-1', url: 'https://remote.example/ok.png' },
					],
				})))
				.mockResolvedValueOnce(new Response(JSON.stringify([])));

			await service.remoteUserUpdate({ id: 'user-1', username: 'alice', host: 'remote.example' } as any);

			expect(insertedValues).toHaveLength(1);
			expect(insertedValues[0]).toEqual(expect.objectContaining({ remoteId: 'valid-1' }));
		});

		test('カタログに存在しない decoration は name/description を空文字で保存する', async () => {
			const { service, httpRequestService, insertedValues } = createService();

			httpRequestService.send
				.mockResolvedValueOnce(new Response(JSON.stringify({
					avatarDecorations: [
						{ id: 'dec-1', url: 'https://remote.example/dec.png' },
					],
				})))
				.mockResolvedValueOnce(new Response(JSON.stringify([])));

			await service.remoteUserUpdate({ id: 'user-1', username: 'alice', host: 'remote.example' } as any);

			expect(insertedValues[0]).toEqual(expect.objectContaining({
				name: '',
				description: '',
			}));
		});
	});

	describe('getRawUrl', () => {
		test('有効な保存済み rawUrl はそのまま返す', async () => {
			const { service, httpRequestService } = createService();
			const decoration = {
				id: 'dec-1',
				host: 'remote.example',
				remoteId: 'remote-1',
				rawUrl: 'https://remote.example/valid.png',
			} as any;

			expect(await service.getRawUrl(decoration)).toBe('https://remote.example/valid.png');
			expect(httpRequestService.send).not.toHaveBeenCalled();
		});

		test('不正な保存済み rawUrl は返さず、リモートカタログも無効なら null を返す', async () => {
			const { service, avatarDecorationsRepository, httpRequestService } = createService();
			const decoration = {
				id: 'dec-1',
				host: 'remote.example',
				remoteId: 'remote-1',
				rawUrl: '/flush',
			} as any;
			avatarDecorationsRepository.findOneBy.mockResolvedValue(decoration);
			httpRequestService.send.mockResolvedValueOnce(new Response(JSON.stringify([
				{ id: 'remote-1', url: '/flush' },
			])));

			expect(await service.getRawUrl(decoration)).toBeNull();
			expect(avatarDecorationsRepository.update).not.toHaveBeenCalled();
		});

		test('不正な保存済み rawUrl はリモートカタログの有効な URL で更新して返す', async () => {
			const { service, avatarDecorationsRepository, httpRequestService } = createService();
			const decoration = {
				id: 'dec-1',
				host: 'remote.example',
				remoteId: 'remote-1',
				rawUrl: '/flush',
			} as any;
			avatarDecorationsRepository.findOneBy.mockResolvedValue(decoration);
			avatarDecorationsRepository.findOneByOrFail.mockResolvedValue(decoration);
			httpRequestService.send.mockResolvedValueOnce(new Response(JSON.stringify([
				{ id: 'remote-1', url: 'https://remote.example/fresh.png' },
			])));

			expect(await service.getRawUrl(decoration)).toBe('https://remote.example/fresh.png');
			expect(avatarDecorationsRepository.update).toHaveBeenCalledWith('dec-1', expect.objectContaining({
				rawUrl: 'https://remote.example/fresh.png',
			}));
		});
	});
});
