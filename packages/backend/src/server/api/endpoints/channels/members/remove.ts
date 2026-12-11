/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import ms from 'ms';
import { Inject, Injectable } from '@nestjs/common';
import type { ChannelsRepository, FollowingsRepository, UsersRepository } from '@/models/_.js';
import type { MiLocalUser } from '@/models/User.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { GetterService } from '@/server/api/GetterService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { RoleService } from '@/core/RoleService.js';
import { DI } from '@/di-symbols.js';
import { CacheService } from '@/core/CacheService.js';
import { ApiError } from '../../../error.js';

export const meta = {
	tags: ['channels', 'following', 'account'],

	limit: {
		duration: ms('1hour'),
		max: 100,
	},

	requireCredential: true,

	kind: 'write:following',

	errors: {
		noSuchChannel: {
			message: 'No such channel.',
			code: 'NO_SUCH_CHANNEL',
			id: 'b3d9f1e7-5c28-4a76-8e04-1f9b6d2a7c58',
		},

		accessDenied: {
			message: 'You do not have edit privilege of the channel.',
			code: 'ACCESS_DENIED',
			id: 'c8a4e2f6-9d17-4b35-a690-3e5c8f1d7b24',
		},

		noSuchUser: {
			message: 'No such user.',
			code: 'NO_SUCH_USER',
			id: 'd2f8b6a4-1e53-4c97-8b20-6a4d9f3e5c17',
		},

		notFollowing: {
			message: 'The user is not following this channel.',
			code: 'NOT_FOLLOWING',
			id: 'd81d6f6e-52dd-4528-b07d-d67dc8c55d96',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		channelId: { type: 'string', format: 'misskey:id' },
		userId: { type: 'string', format: 'misskey:id' },
	},
	required: ['channelId', 'userId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		private getterService: GetterService,
		private userFollowingService: UserFollowingService,
		private roleService: RoleService,
		private cacheService: CacheService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const channel = await this.channelsRepository.findOneBy({ id: ps.channelId });

			if (channel == null) {
				throw new ApiError(meta.errors.noSuchChannel);
			}

			const iAmModerator = await this.roleService.isModerator(me);
			if (channel.userId !== me.id && !iAmModerator) {
				throw new ApiError(meta.errors.accessDenied);
			}
			if (channel.host !== null) {
				throw new ApiError(meta.errors.accessDenied);
			}

			const actor = channel.actorId ? await this.usersRepository.findOneBy({ id: channel.actorId }) : null;
			if (actor == null) {
				throw new ApiError(meta.errors.noSuchChannel);
			}

			const follower = await this.getterService.getUser(ps.userId).catch(err => {
				if (err.id === '15348ddd-432d-49c2-8a5a-8069753becff') throw new ApiError(meta.errors.noSuchUser);
				throw err;
			});

			const following = await this.followingsRepository.findOneBy({
				followerId: follower.id,
				followeeId: actor.id,
			});

			if (following == null) {
				throw new ApiError(meta.errors.notFollowing);
			}

			await this.userFollowingService.rejectFollow(actor as MiLocalUser, follower);
			this.cacheService.userFollowingsCache.refresh(follower.id);
		});
	}
}
