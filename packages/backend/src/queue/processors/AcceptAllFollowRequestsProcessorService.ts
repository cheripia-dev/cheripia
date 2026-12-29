/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type * as Bull from 'bullmq';
import { DI } from '@/di-symbols.js';
import type { UsersRepository } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import type Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import type { AcceptAllFollowRequestsJobData } from '../types.js';
import { QueueLoggerService } from '../QueueLoggerService.js';

@Injectable()
export class AcceptAllFollowRequestsProcessorService {
	private logger: Logger;

	constructor(
		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private userFollowingService: UserFollowingService,
		private queueLoggerService: QueueLoggerService,
	) {
		this.logger = this.queueLoggerService.logger.createSubLogger('accept-all-follow-requests');
	}

	@bindThis
	public async process(job: Bull.Job<AcceptAllFollowRequestsJobData>): Promise<void> {
		const user = await this.usersRepository.findOneBy({ id: job.data.userId });

		// ジョブ実行前にアカウントが削除されたか、リモート状態の場合は中止する。
		if (user == null || user.host !== null) {
			this.logger.debug(`Account ${job.data.userId} not found or remote. Skipped.`);
			return;
		}

		// ジョブ実行前にアカウントが再びロックされた場合は中止する。
		if (user.isLocked) {
			this.logger.debug(`Account ${job.data.userId} is locked again. Skipped.`);
			return;
		}

		await this.userFollowingService.acceptAllFollowRequests(user as MiLocalUser);
		this.logger.succ(`Accepted pending follow requests of ${user.id}.`);
	}
}
