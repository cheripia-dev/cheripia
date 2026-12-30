/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type {
	ChannelFavoritesRepository,
	ChannelMutingRepository,
	ChannelsRepository,
	DriveFilesRepository,
	FollowingsRepository,
	FollowRequestsRepository,
	MiDriveFile,
	MiNote,
	NotesRepository,
	UserProfilesRepository,
	UsersRepository,
} from '@/models/_.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiUser } from '@/models/User.js';
import type { MiChannel } from '@/models/Channel.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { MAX_CHANNEL_PINNED_NOTES } from '@/const.js';
import { DriveService } from '@/core/DriveService.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';
import { NoteEntityService } from './NoteEntityService.js';

function getPinnedNoteIds(channel: MiChannel): string[] {
	// 上限の導入前に保存されたチャンネルでは、ピン留めされたノートの件数が上限を超えている場合がある。
	return [...new Set(channel.pinnedNoteIds.slice(0, MAX_CHANNEL_PINNED_NOTES))];
}

@Injectable()
export class ChannelEntityService {
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,
		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,
		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,
		@Inject(DI.channelFavoritesRepository)
		private channelFavoritesRepository: ChannelFavoritesRepository,
		@Inject(DI.channelMutingRepository)
		private channelMutingRepository: ChannelMutingRepository,
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,
		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,
		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,
		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,
		private noteEntityService: NoteEntityService,
		private driveFileEntityService: DriveFileEntityService,
		private idService: IdService,
		private driveService: DriveService,
	) {
	}

	@bindThis
	public async pack(
		src: MiChannel['id'] | MiChannel,
		me?: { id: MiUser['id'] } | null | undefined,
		detailed?: boolean,
		opts?: {
			bannerFiles?: Map<MiDriveFile['id'], MiDriveFile>;
			followings?: Set<MiChannel['id']>;
			followRequests?: Set<MiChannel['id']>;
			favorites?: Set<MiChannel['id']>;
			muting?: Set<MiChannel['id']>;
			pinnedNotes?: Map<MiNote['id'], MiNote>;
			actors?: Map<MiUser['id'], MiUser>;
		},
	): Promise<Packed<'Channel'>> {
		const channel = typeof src === 'object' ? src : await this.channelsRepository.findOneByOrFail({ id: src });

		let bannerFile: MiDriveFile | null = null;
		if (channel.bannerId) {
			bannerFile = opts?.bannerFiles?.get(channel.bannerId)
				?? await this.driveFilesRepository.findOneBy({ id: channel.bannerId });
		}

		let iconUrl: string | null = null;
		let isLocked = false;
		if (channel.actorId) {
			const actor = opts?.actors?.get(channel.actorId)
				?? await this.usersRepository.findOneBy({ id: channel.actorId });
			channel.actor = actor;
			isLocked = actor?.isLocked ?? false;
			// DBにはプロキシを通さないURLを保存しているため、返す際にメディアプロキシのURLを付与する
			iconUrl = actor?.avatarId != null && actor.avatarUrl ? this.driveFileEntityService.getProxiedUrl(actor.avatarUrl, 'avatar') : null;
		}

		let isFollowing = false;
		let hasPendingFollowRequestFromYou = false;
		let isFavorited = false;
		let isMuting = false;
		if (me) {
			// cheripia: チャンネルのフォローはチャンネルアカウントのフォローとして処理されるため、
			// フォローリクエストが保留中も isFollowing は true として返す (サードパーティとの互換性維持)。
			// 保留中かどうかは hasPendingFollowRequestFromYou で判別する。
			const followings = opts?.followings;
			const followRequests = opts?.followRequests;

			const isFollowed = followings != null
				? followings.has(channel.id)
				: (channel.actorId == null ? false : await this.followingsRepository.exists({
					where: {
						followerId: me.id,
						followeeId: channel.actorId,
					},
				}));

			const hasPendingRequest = followRequests != null
				? followRequests.has(channel.id)
				: (channel.actorId == null ? false : await this.followRequestsRepository.exists({
					where: {
						followerId: me.id,
						followeeId: channel.actorId,
					},
				}));

			isFollowing = isFollowed || hasPendingRequest;
			hasPendingFollowRequestFromYou = hasPendingRequest;

			isFavorited = opts?.favorites?.has(channel.id) ?? await this.channelFavoritesRepository.exists({
				where: {
					userId: me.id,
					channelId: channel.id,
				},
			});

			isMuting = opts?.muting?.has(channel.id) ?? await this.channelMutingRepository.exists({
				where: {
					userId: me.id,
					channelId: channel.id,
				},
			});
		}

		const pinnedNoteIds = getPinnedNoteIds(channel);
		let pinnedNotes: Packed<'Note'>[] | undefined;
		if (detailed) {
			const notesById = opts?.pinnedNotes ?? new Map(
				(pinnedNoteIds.length > 0 ? await this.notesRepository.findBy({ id: In(pinnedNoteIds) }) : [])
					.map(note => [note.id, note]),
			);
			const orderedNotes = pinnedNoteIds.map(id => notesById.get(id)).filter(note => note != null);
			pinnedNotes = await this.noteEntityService.packMany(orderedNotes, me);
		}

		return {
			id: channel.id,
			createdAt: this.idService.parse(channel.id).date.toISOString(),
			lastNotedAt: channel.lastNotedAt ? channel.lastNotedAt.toISOString() : null,
			name: channel.name,
			description: channel.description,
			userId: channel.userId,
			// ユーザーのバナーと同じ判定でメディアプロキシのURLを付与する
			bannerUrl: bannerFile ? this.driveFileEntityService.getBannerUrl(this.driveFileEntityService.getPublicUrl({ file: bannerFile, allowProxiedUrl: false })) : null,
			bannerId: channel.bannerId,
			iconUrl: iconUrl,
			pinnedNoteIds,
			color: channel.color,
			isArchived: channel.isArchived,
			usersCount: channel.usersCount,
			notesCount: channel.notesCount,
			isSensitive: channel.isSensitive,
			isLocked: isLocked, //cheripia: チャンネルアカウントのフォロー承認制
			host: channel.host, //ローカルユーザーはnullリモートユーザーはstring
			actorId: channel.actorId ?? undefined, //マイグレすると無い事がある

			...(me ? {
				isFollowing,
				isFavorited,
				isMuting,
				hasPendingFollowRequestFromYou, //cheripia: フォロー申請中かどうか
				hasUnreadNote: false, // 後方互換性のため
			} : {}),

			...(pinnedNotes !== undefined ? { pinnedNotes } : {}),
		};
	}

	@bindThis
	public async packMany(
		src: MiChannel['id'][] | MiChannel[],
		me?: { id: MiUser['id'] } | null | undefined,
		detailed?: boolean,
	): Promise<Packed<'Channel'>[]> {
		// IDのみの要素がある場合、DBからオブジェクトを取得して補う
		const channels = src.filter(it => typeof it === 'object') as MiChannel[];
		channels.push(
			...(await this.channelsRepository.find({
				where: {
					id: In(src.filter(it => typeof it !== 'object') as MiChannel['id'][]),
				},
			})),
		);
		channels.sort((a, b) => a.id.localeCompare(b.id));

		const bannerFiles = await this.driveFilesRepository
			.findBy({
				id: In(channels.map(it => it.bannerId).filter(it => it != null)),
			})
			.then(it => new Map(it.map(it => [it.id, it])));

		const actorIds = channels.map(it => it.actorId).filter(it => it != null);
		// actorId -> channel.id の対応 (フォロー関係は MiUser 単位なのでチャンネル単位に変換する)
		const actorIdToChannelId = new Map(channels.map(it => it.actorId ? [it.actorId, it.id] as [string, string] : null).filter(x => x != null));

		const actors = actorIds.length > 0
			? await this.usersRepository
				.findBy({
					id: In(actorIds),
				})
				.then(it => new Map(it.map(it => [it.id, it])))
			: new Map<MiUser['id'], MiUser>();

		const followings = me && actorIds.length > 0
			? await this.followingsRepository
				.findBy({
					followerId: me.id,
					followeeId: In(actorIds),
				})
				.then(it => new Set(it.map(it => actorIdToChannelId.get(it.followeeId)).filter(x => x != null)))
			: new Set<MiChannel['id']>();

		// cheripia: チャンネルのフォローはチャンネルアカウントのフォローとして処理されるため、
		// pack 側で isFollowing に加算する用の申請中集合を別に持つ
		const followRequests = me && actorIds.length > 0
			? await this.followRequestsRepository
				.findBy({
					followerId: me.id,
					followeeId: In(actorIds),
				})
				.then(it => new Set(it.map(it => actorIdToChannelId.get(it.followeeId)).filter(x => x != null)))
			: new Set<MiChannel['id']>();

		const favorites = me
			? await this.channelFavoritesRepository
				.findBy({
					userId: me.id,
					channelId: In(channels.map(it => it.id)),
				})
				.then(it => new Set(it.map(it => it.channelId)))
			: new Set<MiChannel['id']>();

		const muting = me
			? await this.channelMutingRepository
				.findBy({
					userId: me.id,
					channelId: In(channels.map(it => it.id)),
				})
				.then(it => new Set(it.map(it => it.channelId)))
			: new Set<MiChannel['id']>();

		const pinnedNoteIds = detailed ? [...new Set(channels.flatMap(getPinnedNoteIds))] : [];
		const pinnedNotes = pinnedNoteIds.length > 0
			? await this.notesRepository.find({ where: { id: In(pinnedNoteIds) } })
				.then(notes => new Map(notes.map(note => [note.id, note])))
			: undefined;

		return Promise.all(channels.map(it => this.pack(it, me, detailed, {
			bannerFiles,
			actors,
			followings,
			followRequests,
			favorites,
			muting,
			pinnedNotes,
		})));
	}

	/***
	 * ファイルをチャンネルアカウント所有のファイルとして複製する。
	 * 既にチャンネルアカウントが所有するファイルの場合はそのまま返し、
	 * 複製に失敗した時は null を返す。元ファイルは削除しない。
	 */
	@bindThis
	public async reuploadFileAsChannelAccount(file: MiDriveFile | null | undefined, actorId: MiUser['id']): Promise<MiDriveFile | null> {
		if (file == null) return null;
		if (file.userId === actorId) return file;

		try {
			return await this.driveService.reuploadFile({
				originalUrl: file.url,
				originalDriveFile: file,
				user: { id: actorId, host: null },
			});
		} catch {
			return null;
		}
	}

	/***
	 * チャンネルアカウントが所有するファイルを削除する。
	 * チャンネルアカウントが所有しないファイル（ユーザーがアップロードした元ファイル等）は削除しない。
	 */
	@bindThis
	public async deleteChannelAccountFile(fileId: MiDriveFile['id'], actorId: MiUser['id']): Promise<void> {
		const file = await this.driveFilesRepository.findOneBy({ id: fileId });
		if (file == null || file.userId !== actorId) return;

		try {
			await this.driveService.deleteFile(file);
		} catch {
			// 削除失敗は孤児が残るだけで参照整合性は保たれるので放置する
		}
	}
}

