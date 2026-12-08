/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import type { ChannelsRepository } from '@/models/_.js';
import { QueryService } from '@/core/QueryService.js';
import { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['channels', 'account'],

	requireCredential: true,

	kind: 'read:channels',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Channel',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 5 },
	},
	required: [],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		private channelEntityService: ChannelEntityService,
		private queryService: QueryService,
	) {
		super(meta, paramDef, async (ps, me) => {
			// cheripia: チャンネルのフォローはチャンネルアカウントのフォローとして処理されるため、
			// フォローリクエストが保留中のチャンネルもフォロー中の一覧に含める。
			// 並び順は従来と同じチャンネルIDの降順 (following.followee.channelId) を保つ。
			const q = this.channelsRepository.createQueryBuilder('channel')
				.leftJoin('following', 'following', 'following.followeeId = channel.actorId AND following.followerId = :userId', { userId: me.id })
				.leftJoin('follow_request', 'follow_request', 'follow_request.followeeId = channel.actorId AND follow_request.followerId = :userId', { userId: me.id })
				.where('channel.actorId IS NOT NULL')
				.andWhere(new Brackets(qb => {
					qb.where('following.id IS NOT NULL')
						.orWhere('follow_request.id IS NOT NULL');
				}));

			const query = this.queryService.makePaginationQuery(
				q,
				ps.sinceId,
				ps.untilId,
				ps.sinceDate,
				ps.untilDate,
			);

			const channels = await query
				.limit(ps.limit)
				.getMany();

			const packed = await this.channelEntityService.packMany(channels, me);

			// packManyはIDの昇順で並び替えるため、クエリの並び順に戻す
			const order = new Map(channels.map((it, i) => [it.id, i]));

			return packed.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
		});
	}
}
