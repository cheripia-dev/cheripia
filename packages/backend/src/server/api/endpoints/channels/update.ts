/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as mfm from 'mfm-js';
import { In, DataSource } from 'typeorm';
import { Endpoint } from '@/server/api/endpoint-base.js';
import type { DriveFilesRepository, ChannelsRepository, UsersRepository, NotesRepository, UserNotePiningsRepository, UserProfilesRepository } from '@/models/_.js';
import { MiChannel, MiUser } from '@/models/_.js';
import { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import { DI } from '@/di-symbols.js';
import { RoleService } from '@/core/RoleService.js';
import { MAX_CHANNEL_PINNED_NOTES } from '@/const.js';
import { NotePiningService } from '@/core/NotePiningService.js';
import { extractCustomEmojisFromMfm } from '@/misc/extract-custom-emojis-from-mfm.js';
import { extractHashtags } from '@/misc/extract-hashtags.js';
import type { MiLocalUser } from '@/models/User.js';
import { normalizeTag } from '@/misc/normalize-tag.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { HashtagService } from '@/core/HashtagService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { UserFollowingService } from '@/core/UserFollowingService.js';
import { AccountUpdateService } from '@/core/AccountUpdateService.js';
import { ApiError } from '../../error.js';

export const meta = {
	tags: ['channels'],

	requireCredential: true,

	kind: 'write:channels',

	res: {
		type: 'object',
		optional: false, nullable: false,
		ref: 'Channel',
	},

	errors: {
		noSuchChannel: {
			message: 'No such channel.',
			code: 'NO_SUCH_CHANNEL',
			id: 'f9c5467f-d492-4c3c-9a8d-a70dacc86512',
		},

		accessDenied: {
			message: 'You do not have edit privilege of the channel.',
			code: 'ACCESS_DENIED',
			id: '1fb7cb09-d46a-4fdf-b8df-057788cce513',
		},

		noSuchFile: {
			message: 'No such file.',
			code: 'NO_SUCH_FILE',
			id: 'e86c14a4-0da2-4032-8df3-e737a04c7f3b',
		},

		bannerNotAnImage: {
			message: 'The banner file is not an image.',
			code: 'BANNER_NOT_AN_IMAGE',
			id: '4363e8b5-3fcc-466a-9a02-9fe44e663a17',
			httpStatusCode: 400,
		},

		bannerReuploadFailed: {
			message: 'Failed to set the banner image.',
			code: 'BANNER_REUPLOAD_FAILED',
			id: '35866beb-43d6-463a-ac72-6b2add39c376',
			kind: 'server',
			httpStatusCode: 500,
		},

		iconNotAnImage: {
			message: 'The icon file is not an image.',
			code: 'ICON_NOT_AN_IMAGE',
			id: 'a1d4e7b2-8c35-4f9a-b6e1-2d7f9c0a5e84',
		},

		iconReuploadFailed: {
			message: 'Failed to set the icon image.',
			code: 'ICON_REUPLOAD_FAILED',
			id: '3928a868-723e-4482-894d-fdfd8025a5b6',
			kind: 'server',
			httpStatusCode: 500,
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		channelId: { type: 'string', format: 'misskey:id' },
		name: { type: 'string', minLength: 1, maxLength: 128 },
		description: { type: 'string', nullable: true, maxLength: 2048 },
		bannerId: { type: 'string', format: 'misskey:id', nullable: true },
		iconId: { type: 'string', format: 'misskey:id', nullable: true },
		isArchived: { type: 'boolean', nullable: true },
		pinnedNoteIds: {
			type: 'array',
			maxItems: MAX_CHANNEL_PINNED_NOTES,
			uniqueItems: true,
			items: {
				type: 'string', format: 'misskey:id',
			},
		},
		color: { type: 'string', minLength: 1, maxLength: 16 },
		isSensitive: { type: 'boolean', nullable: true },
		isLocked: { type: 'boolean', nullable: true },
	},
	required: ['channelId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,
		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,
		@Inject(DI.userNotePiningsRepository)
		private userNotePiningsRepository: UserNotePiningsRepository,
		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,
		@Inject(DI.db)
		private db: DataSource,

		private channelEntityService: ChannelEntityService,
		private notePiningService: NotePiningService,
		private globalEventService: GlobalEventService,
		private hashtagService: HashtagService,
		private driveFileEntityService: DriveFileEntityService,
		private userFollowingService: UserFollowingService,
		private accountUpdateService: AccountUpdateService,

		private roleService: RoleService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const channel = await this.channelsRepository.findOneBy({
				id: ps.channelId,
			});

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
			const updates = {} as Partial<MiUser>;

			// eslint:disable-next-line:no-unnecessary-initializer
			let banner = undefined;
			if (ps.bannerId != null) {
				banner = await this.driveFilesRepository.findOneBy({ id: ps.bannerId });

				// 自身が所有するファイルと、チャンネルアカウント所有のファイル（既に複製されているもの）を受け付ける
				if (!(banner != null && (banner.userId === me.id || (channel.actorId != null && banner.userId === channel.actorId)))) {
					throw new ApiError(meta.errors.noSuchFile);
				}
				if (!banner.type.startsWith('image/')) {
					throw new ApiError(meta.errors.bannerNotAnImage);
				}
			} else if (ps.bannerId === null) {
				banner = null;
			}

			// eslint:disable-next-line:no-unnecessary-initializer
			let icon = undefined;
			if (ps.iconId != null) {
				icon = await this.driveFilesRepository.findOneBy({ id: ps.iconId });

				// 自身が所有するファイルと、チャンネルアカウント所有のファイル（既に複製されているもの）を受け付ける
				if (!(icon != null && (icon.userId === me.id || (channel.actorId != null && icon.userId === channel.actorId)))) {
					throw new ApiError(meta.errors.noSuchFile);
				}
				if (!icon.type.startsWith('image/')) throw new ApiError(meta.errors.iconNotAnImage);
			} else if (ps.iconId === null) {
				icon = null;
			}

			const account = channel.actorId ? await this.usersRepository.findOneBy({ id: channel.actorId }) : null;
			const createdCopyIds: string[] = [];
			try {
				if (channel.actorId) {
					// 複製失敗時に説明文・ピン留めの変更が残らないよう、先に画像を準備する
					if (banner != null) {
						const originalBanner = banner;
						const reuploadedBanner = await this.channelEntityService.reuploadFileAsChannelAccount(originalBanner, channel.actorId);
						if (reuploadedBanner == null) {
							throw new ApiError(meta.errors.bannerReuploadFailed);
						}
						// 実際に新規作成された複製ファイルのみ、DB反映失敗時の後始末対象とする
						if (reuploadedBanner.id !== originalBanner.id) {
							createdCopyIds.push(reuploadedBanner.id);
						}
						banner = reuploadedBanner;
					}
					if (banner) {
						updates.bannerId = banner.id;
						updates.bannerUrl = this.driveFileEntityService.getPublicUrl({ file: banner, allowProxiedUrl: false });
						updates.bannerBlurhash = banner.blurhash;
					} else if (ps.bannerId === null) {
						updates.bannerId = null;
						updates.bannerUrl = null;
						updates.bannerBlurhash = null;
					}
					if (icon != null) {
						const originalIcon = icon;
						const reuploadedIcon = await this.channelEntityService.reuploadFileAsChannelAccount(originalIcon, channel.actorId);
						if (reuploadedIcon == null) {
							throw new ApiError(meta.errors.iconReuploadFailed);
						}
						if (reuploadedIcon.id !== originalIcon.id) {
							createdCopyIds.push(reuploadedIcon.id);
						}
						icon = reuploadedIcon;
					}
					if (icon) {
						updates.avatarId = icon.id;
						updates.avatarUrl = this.driveFileEntityService.getPublicUrl({ file: icon, allowProxiedUrl: false });
						updates.avatarBlurhash = icon.blurhash;
					} else if (ps.iconId === null) {
						updates.avatarId = null;
						updates.avatarUrl = null;
						updates.avatarBlurhash = null;
					}
					if (ps.description !== undefined) {
						await this.userProfilesRepository.update({ userId: channel.actorId }, {
							description: ps.description,
						});
					}
					if (ps.pinnedNoteIds) {
						const old_notes = (await this.userNotePiningsRepository.find({
							where: { userId: channel.actorId },
							select: { noteId: true },
						})).map(x => x.noteId);
						const new_notes = (await this.notesRepository.find({
							where: { id: In(ps.pinnedNoteIds) },
							select: { id: true },
						})).map(x => x.id);
						const add = new_notes.filter(x => !old_notes.includes(x));
						const remove = old_notes.filter(x => !new_notes.includes(x));
						for (const pin of remove) {
							console.log('remove pin note ' + pin);
							await this.notePiningService.removePinned({ id: channel.actorId, host: channel.host }, pin, channel);
						}
						for (const pin of add) {
							console.log('add pin note ' + pin);
							await this.notePiningService.addPinned({ id: channel.actorId, host: channel.host }, pin, channel);
						}
					}
					if (ps.name !== undefined || ps.description !== undefined) {
						const user = await this.usersRepository.findOneBy({ id: channel.actorId });
						if (ps.name !== undefined) {
							if (ps.name === user?.username) {
								updates.name = null;
							} else {
								const trimmedName = ps.name.trim();
								updates.name = trimmedName === '' ? null : trimmedName;
							}
						}
						let emojis = [] as string[];
						if (ps.name != null) {
							const tokens = mfm.parseSimple(ps.name);
							emojis = emojis.concat(extractCustomEmojisFromMfm(tokens));
						}
						let tags = [] as string[];
						if (ps.description != null) {
							const tokens = mfm.parse(ps.description);
							emojis = emojis.concat(extractCustomEmojisFromMfm(tokens));
							tags = extractHashtags(tokens).map(tag => normalizeTag(tag)).splice(0, 32);
						}

						updates.emojis = emojis;
						updates.tags = tags;

						// ハッシュタグ更新
						if (user) {
							this.hashtagService.updateUsertags(user, tags);
						}
					}
					if (typeof ps.isLocked === 'boolean') {
						updates.isLocked = ps.isLocked;
					}
				}
				const channelUpdates = {
					...(ps.name !== undefined ? { name: ps.name } : {}),
					...(ps.description !== undefined ? { description: ps.description } : {}),
					...(ps.pinnedNoteIds !== undefined ? { pinnedNoteIds: ps.pinnedNoteIds } : {}),
					...(ps.color !== undefined ? { color: ps.color } : {}),
					...(typeof ps.isArchived === 'boolean' ? { isArchived: ps.isArchived } : {}),
					...(banner !== undefined ? { bannerId: banner?.id ?? null } : {}),
					...(typeof ps.isSensitive === 'boolean' ? { isSensitive: ps.isSensitive } : {}),
				};
				if (Object.keys(updates).length > 0 || Object.keys(channelUpdates).length > 0) {
					await this.db.transaction(async transactionalEntityManager => {
						if (Object.keys(updates).length > 0) {
							await transactionalEntityManager.update(MiUser, channel.actorId, updates);
						}
						if (Object.keys(channelUpdates).length > 0) {
							await transactionalEntityManager.update(MiChannel, channel.id, channelUpdates);
						}
					});
				}
				if (Object.keys(updates).length > 0 && channel.actorId) {
					this.globalEventService.publishInternalEvent('localUserUpdated', { id: channel.actorId });
				}
			} catch (e) {
				// DB反映に失敗したらこの処理で新規作成した複製ファイルだけ後始末する（元ファイルは残す）
				if (channel.actorId != null) {
					for (const fileId of createdCopyIds) {
						await this.channelEntityService.deleteChannelAccountFile(fileId, channel.actorId);
					}
				}
				throw e;
			}
			if (channel.actorId) {
				if (typeof ps.isLocked === 'boolean' && account != null && account.isLocked !== ps.isLocked) {
					// 承認制を解除したときは保留中のフォローリクエストをまとめて承認する
					if (!ps.isLocked) {
						await this.userFollowingService.acceptAllFollowRequests(account as MiLocalUser);
					}
					// リモートに manuallyApprovesFollowers の変更を伝える
					this.accountUpdateService.publishToFollowers(channel.actorId);
				}
			}
			if (account) {
				//このaccountは変更前の状態（新旧同一ファイルの時は削除しない）
				if (updates.bannerId !== undefined && account.bannerId != null && account.bannerId !== updates.bannerId) {
					await this.channelEntityService.deleteChannelAccountFile(account.bannerId, account.id);
				}
				if (updates.avatarId !== undefined && account.avatarId != null && account.avatarId !== updates.avatarId) {
					await this.channelEntityService.deleteChannelAccountFile(account.avatarId, account.id);
				}
			}
			return await this.channelEntityService.pack(channel.id, me);
		});
	}
}
