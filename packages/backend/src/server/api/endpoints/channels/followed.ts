/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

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
			// cheripia: チャンネルのフォローはチャンネルアカウントのフォローとして扱われるため、
			// フォローリクエストが保留中のチャンネルもフォロー中の一覧に含める。
			// フォロー対象のアクターIDを先にUNIONで収集してからchannelテーブルに結合する。
			// 2つのLEFT JOINをORで絞り込む形にするとPostgreSQLがchannel全件を走査するため、この順序を変えないこと。
			// 並び順は従来通りチャンネルIDの降順 (following.followee.channelId)。
			const q = this.channelsRepository.createQueryBuilder('channel')
				.innerJoin(
					'(SELECT "followeeId" AS "actorId" FROM "following" WHERE "followerId" = :userId'
					+ ' UNION SELECT "followeeId" AS "actorId" FROM "follow_request" WHERE "followerId" = :userId)',
					'followed_channel',
					'followed_channel."actorId" = channel."actorId"',
					{ userId: me.id },
				);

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
