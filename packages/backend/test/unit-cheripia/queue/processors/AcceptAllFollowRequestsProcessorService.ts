/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Mocked } from 'vitest';
import { Test } from '@nestjs/testing';
import type * as Bull from 'bullmq';
import { GlobalModule } from '@/GlobalModule.js';
import { DI } from '@/di-symbols.js';
import type { MiUser, UserProfilesRepository, UsersRepository } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { QueueService } from '@/core/QueueService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { AccountUpdateService } from '@/core/AccountUpdateService.js';
import { AcceptAllFollowRequestsProcessorService } from '@/queue/processors/AcceptAllFollowRequestsProcessorService.js';
import { QueueLoggerService } from '@/queue/QueueLoggerService.js';
import type { AcceptAllFollowRequestsJobData } from '@/queue/types.js';
import type { TestingModule } from '@nestjs/testing';

describe('AcceptAllFollowRequestsProcessorService', () => {
	let app: TestingModule;
	let service: AcceptAllFollowRequestsProcessorService;

	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let idService: IdService;
	let userFollowingService: Mocked<UserFollowingService>;
	let queueService: Mocked<QueueService>;
	let accountUpdateService: Mocked<AccountUpdateService>;

	// --------------------------------------------------------------------------------------

	async function createUser(data: Partial<MiUser> = {}): Promise<MiUser> {
		const id = idService.gen();
		const user = await usersRepository
			.insert({
				id: id,
				username: `user_${id}`,
				usernameLower: `user_${id}`.toLowerCase(),
				...data,
			})
			.then(x => usersRepository.findOneByOrFail(x.identifiers[0]));

		await userProfilesRepository.insert({
			userId: user.id,
		});

		return user;
	}

	function createJob(userId: MiUser['id'], cursor?: string): Bull.Job<AcceptAllFollowRequestsJobData> {
		return { data: { userId, cursor } } as Bull.Job<AcceptAllFollowRequestsJobData>;
	}

	// --------------------------------------------------------------------------------------

	beforeAll(async () => {
		app = await Test
			.createTestingModule({
				imports: [
					GlobalModule,
				],
				providers: [
					AcceptAllFollowRequestsProcessorService,
					IdService,
					{
						provide: UserFollowingService, useFactory: () => ({ acceptAllFollowRequests: vi.fn() }),
					},
					{
						provide: QueueService, useFactory: () => ({ enqueueAcceptAllFollowRequests: vi.fn() }),
					},
					{
						provide: AccountUpdateService, useFactory: () => ({ publishToFollowers: vi.fn() }),
					},
					{
						provide: QueueLoggerService, useFactory: () => ({
							logger: ({
								createSubLogger: () => ({
									info: vi.fn(),
									warn: vi.fn(),
									succ: vi.fn(),
									debug: vi.fn(),
								}),
							}),
						}),
					},
				],
			})
			.compile();

		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);

		service = app.get(AcceptAllFollowRequestsProcessorService);
		idService = app.get(IdService);
		userFollowingService = app.get(UserFollowingService) as Mocked<UserFollowingService>;
		queueService = app.get(QueueService) as Mocked<QueueService>;
		accountUpdateService = app.get(AccountUpdateService) as Mocked<AccountUpdateService>;

		app.enableShutdownHooks();
	}, 60000);

	afterAll(async () => {
		await app.close();
	}, 60000);

	beforeEach(() => {
		userFollowingService.acceptAllFollowRequests.mockReset();
		userFollowingService.acceptAllFollowRequests.mockResolvedValue({ nextCursor: null });
		queueService.enqueueAcceptAllFollowRequests.mockReset();
		queueService.enqueueAcceptAllFollowRequests.mockResolvedValue(undefined);
		accountUpdateService.publishToFollowers.mockReset();
		accountUpdateService.publishToFollowers.mockResolvedValue(undefined);
	});

	// --------------------------------------------------------------------------------------

	test('accepts pending follow requests for an unlocked local account', async () => {
		const user = await createUser({ isLocked: false });

		await service.process(createJob(user.id));

		expect(userFollowingService.acceptAllFollowRequests).toHaveBeenCalledTimes(1);
		expect(userFollowingService.acceptAllFollowRequests).toHaveBeenCalledWith(
			expect.objectContaining({ id: user.id }),
			{ limit: 10, cursor: undefined },
		);
		expect(queueService.enqueueAcceptAllFollowRequests).not.toHaveBeenCalled();
		expect(accountUpdateService.publishToFollowers).toHaveBeenCalledExactlyOnceWith(user.id);
	});

	test('schedules a delayed continuation job when there may be more pending requests', async () => {
		const user = await createUser({ isLocked: false });
		userFollowingService.acceptAllFollowRequests.mockResolvedValue({ nextCursor: 'request10' });

		await service.process(createJob(user.id));

		expect(queueService.enqueueAcceptAllFollowRequests).toHaveBeenCalledExactlyOnceWith(user.id, {
			cursor: 'request10',
			delay: 1000,
		});
		expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
	});

	test('resumes from the cursor stored in the job data', async () => {
		const user = await createUser({ isLocked: false });

		await service.process(createJob(user.id, 'request10'));

		expect(userFollowingService.acceptAllFollowRequests).toHaveBeenCalledWith(
			expect.objectContaining({ id: user.id }),
			{ limit: 10, cursor: 'request10' },
		);
	});

	test('skips when the account is locked again before the job runs', async () => {
		const user = await createUser({ isLocked: true });

		await service.process(createJob(user.id));

		expect(userFollowingService.acceptAllFollowRequests).not.toHaveBeenCalled();
		expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
	});

	test('skips when the account was deleted before the job runs', async () => {
		await service.process(createJob(idService.gen()));

		expect(userFollowingService.acceptAllFollowRequests).not.toHaveBeenCalled();
		expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
	});

	test('skips for remote accounts', async () => {
		const id = idService.gen();
		const user = await createUser({
			host: 'example.com',
			uri: `https://example.com/users/${id}`,
		});

		await service.process(createJob(user.id));

		expect(userFollowingService.acceptAllFollowRequests).not.toHaveBeenCalled();
		expect(accountUpdateService.publishToFollowers).not.toHaveBeenCalled();
	});
});
