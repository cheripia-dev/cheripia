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
import { QueueService } from '@/core/QueueService.js';
import { AccountUpdateService } from '@/core/AccountUpdateService.js';
import type { AcceptAllFollowRequestsJobData } from '../types.js';
import { QueueLoggerService } from '../QueueLoggerService.js';

const BATCH_SIZE = 10;
const CONTINUATION_DELAY_MS = 1000;

@Injectable()
export class AcceptAllFollowRequestsProcessorService {
	private logger: Logger;

	constructor(
		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private userFollowingService: UserFollowingService,
		private queueService: QueueService,
		private accountUpdateService: AccountUpdateService,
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

		// 他のシステムキュージョブを長時間ブロックしないよう、1ジョブあたり最大 BATCH_SIZE 件のリクエストを処理し、残りのリクエストは遅延継続ジョブとしてスケジュールしてください。
		const { nextCursor } = await this.userFollowingService.acceptAllFollowRequests(user as MiLocalUser, {
			limit: BATCH_SIZE,
			cursor: job.data.cursor,
		});

		if (nextCursor != null) {
			await this.queueService.enqueueAcceptAllFollowRequests(user.id, {
				cursor: nextCursor,
				delay: CONTINUATION_DELAY_MS,
			});
			this.logger.debug(`Processed a batch of pending follow requests of ${user.id}. Scheduled a continuation job.`);
			return;
		}

		// 新たに承認したフォロワーを含むフォロワーへ、承認制解除後の manuallyApprovesFollowers を伝える
		await this.accountUpdateService.publishToFollowers(user.id);
		this.logger.succ(`Accepted pending follow requests of ${user.id}.`);
	}
}
