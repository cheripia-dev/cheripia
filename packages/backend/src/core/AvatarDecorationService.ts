/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import * as Redis from 'ioredis';
import { IsNull, Not } from 'typeorm';
import type { AvatarDecorationsRepository, InstancesRepository, UsersRepository, MiAvatarDecoration, MiUser } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { MemorySingleCache } from '@/misc/cache.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import { ModerationLogService } from '@/core/ModerationLogService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { appendQuery, query } from '@/misc/prelude/url.js';
import { checkHttps } from '@/misc/check-https.js';
import type { Config } from '@/config.js';

export const MAX_REMOTE_API_RESPONSE_SIZE = 4 * 1024 * 1024;
export const MAX_USER_REMOTE_DECORATIONS = 20;
export const MAX_REMOTE_DECORATIONS_CATALOG = 1000;
export const MAX_DECORATION_NAME_LENGTH = 256;
export const MAX_DECORATION_DESCRIPTION_LENGTH = 2048;
const MAX_REMOTE_DECORATION_URL_LENGTH = 1024;

function isValidRemoteDecorationUrl(url: unknown): url is string {
	if (typeof url !== 'string' || url.length < 1 || url.length > MAX_REMOTE_DECORATION_URL_LENGTH) {
		return false;
	}
	if (!checkHttps(url)) return false;
	if (url.includes('\u0000')) return false;
	try {
		const parsed = new URL(url);
		const isAllowedProtocol = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production');
		return isAllowedProtocol && parsed.hostname !== '' && parsed.username === '' && parsed.password === '';
	} catch {
		return false;
	}
}

function isSafeLegacyProxyUrl(url: string): boolean {
	if (isValidRemoteDecorationUrl(url)) return true;
	let normalized: URL;
	try {
		normalized = new URL(url, 'https://decoration.invalid');
	} catch {
		return false;
	}
	if (normalized.origin !== 'https://decoration.invalid') return false;
	if (/%2e|%2f|%5c|\\/i.test(normalized.pathname)) return false;
	return normalized.pathname.startsWith('/proxy/');
}

// TODO:
// 1. checkDuplicateする => done
// 2. リモートのデコレーションをproxy通してないメディアURLで保存できるようにする => プロキシのURLだと403になるので必須
// 3. AvatarDecorationsEntityServiceを作ってpackする
// 4. リモートユーザーのデコレーションを適宜fetchできる関数とAPIを作る
// 5. remoteUserUpdateの処理をAPIfetchの部分とアップデートの部分に分ける => 4をやるためには必要
// 6. するか迷う: MiAvatarDecorationのカラムにdescriptionの他にライセンス欄を追加する
// 7. するか迷う: APubでデコレーションを配信する? => Misskey自体は今のところやることなさそうだからやるならnsを作る必要がある
// 8. avatar-decorationのjson-schemaを作る => packするためには必要
@Injectable()
export class AvatarDecorationService implements OnApplicationShutdown {
	public cache: MemorySingleCache<MiAvatarDecoration[]>;
	public cacheRemote: MemorySingleCache<MiAvatarDecoration[]>;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.avatarDecorationsRepository)
		private avatarDecorationsRepository: AvatarDecorationsRepository,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		private idService: IdService,
		private moderationLogService: ModerationLogService,
		private globalEventService: GlobalEventService,
		private httpRequestService: HttpRequestService,
	) {
		this.cache = new MemorySingleCache<MiAvatarDecoration[]>(1000 * 60 * 30); // 30min
		this.cacheRemote = new MemorySingleCache<MiAvatarDecoration[]>(1000 * 60 * 30); // 30min

		this.redisForSub.on('message', this.onMessage);
	}

	@bindThis
	private async onMessage(_: string, data: string): Promise<void> {
		const obj = JSON.parse(data);

		if (obj.channel === 'internal') {
			const { type, body: _ } = obj.message as GlobalEvents['internal']['payload'];
			switch (type) {
				case 'avatarDecorationCreated':
				case 'avatarDecorationUpdated':
				case 'avatarDecorationDeleted': {
					this.cache.delete();
					break;
				}
				default:
					break;
			}
		}
	}

	@bindThis
	public async create(options: Partial<MiAvatarDecoration>, moderator?: MiUser): Promise<MiAvatarDecoration> {
		const created = await this.avatarDecorationsRepository.insertOne({
			id: this.idService.gen(),
			...options,
		});

		this.globalEventService.publishInternalEvent('avatarDecorationCreated', created);

		if (moderator) {
			this.moderationLogService.log(moderator, 'createAvatarDecoration', {
				avatarDecorationId: created.id,
				avatarDecoration: created,
			});
		}

		return created;
	}

	@bindThis
	public async update(id: MiAvatarDecoration['id'], params: Partial<MiAvatarDecoration>, moderator?: MiUser): Promise<void> {
		const avatarDecoration = await this.avatarDecorationsRepository.findOneByOrFail({ id });

		const date = new Date();
		await this.avatarDecorationsRepository.update(avatarDecoration.id, {
			updatedAt: date,
			...params,
		});

		const updated = await this.avatarDecorationsRepository.findOneByOrFail({ id: avatarDecoration.id });
		this.globalEventService.publishInternalEvent('avatarDecorationUpdated', updated);

		if (moderator) {
			this.moderationLogService.log(moderator, 'updateAvatarDecoration', {
				avatarDecorationId: avatarDecoration.id,
				before: avatarDecoration,
				after: updated,
			});
		}
	}

	@bindThis
	private getProxiedUrl(url: string, mode?: 'static' | 'avatar'): string {
		return appendQuery(
			`${this.config.mediaProxy}/${mode ?? 'image'}.webp`,
			query({
				url,
				...(mode ? { [mode]: '1' } : {}),
			}),
		);
	}

	/**
	 * リモートのデコレーションは、APIで返す際に元のURL (rawUrl) にメディアプロキシのURLを付与する
	 * 以前のリモートのデコレーションは url にプロキシURLを保存しているため、url ではなく rawUrl を使う
	 * rawUrl の無い古いリモートのデコレーションは url がプロキシURLなので、二重にプロキシしないようそのまま返す (ユーザーの更新時に rawUrl が保存される)
	 */
	@bindThis
	public getPublicUrl(decoration: Pick<MiAvatarDecoration, 'url' | 'rawUrl' | 'host'>): string {
		if (decoration.host == null) return decoration.url;
		if (!decoration.rawUrl) {
			return isSafeLegacyProxyUrl(decoration.url) ? decoration.url : '';
		}
		if (!isValidRemoteDecorationUrl(decoration.rawUrl)) return '';
		return this.getProxiedUrl(decoration.rawUrl, 'avatar');
	}

	@bindThis
	public async remoteUserUpdate(user: MiUser): Promise<string> {
		const userHost = user.host ?? '';
		const instance = await this.instancesRepository.findOneBy({ host: userHost });
		const userHostUrl = `https://${user.host}`;
		const showUserApiUrl = `${userHostUrl}/api/users/show`;

		//TODO kmyblue互換方式の機能対応表現を使うようにする
		if (!instance || !['cheripia', 'yojo-art', 'misskey', 'cherrypick', 'sharkey'].includes(<string>instance.softwareName)) return 'ok';

		const res = await this.httpRequestService.send(showUserApiUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ 'username': user.username }),
			size: MAX_REMOTE_API_RESPONSE_SIZE,
		});

		const userData: any = await res.json();
		const userAvatarDecorations = Array.isArray(userData?.avatarDecorations) ? userData.avatarDecorations.slice(0, MAX_USER_REMOTE_DECORATIONS) : [];

		if (userAvatarDecorations.length === 0) {
			const updates = {} as Partial<MiUser>;
			updates.avatarDecorations = [];

			if (!(await this.usersRepository.update({ id: user.id, isDeleted: false }, updates)).affected) {
				return 'skip';
			}

			return 'ok';
		}

		const instanceHost = instance!.host;
		const decorationApiUrl = `https://${instanceHost}/api/get-avatar-decorations`;
		const allRes = await this.httpRequestService.send(decorationApiUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
			size: MAX_REMOTE_API_RESPONSE_SIZE,
		});

		const allDecorationsRaw: unknown = await allRes.json();
		const allDecorationsMap = new Map<string, { name?: unknown; description?: unknown }>();
		if (Array.isArray(allDecorationsRaw)) {
			const max = Math.min(allDecorationsRaw.length, MAX_REMOTE_DECORATIONS_CATALOG);
			for (let i = 0; i < max; i++) {
				const decoration = allDecorationsRaw[i];
				if (typeof decoration === 'object' && decoration !== null && typeof decoration.id === 'string' && decoration.id.length > 0) {
					allDecorationsMap.set(decoration.id, decoration);
				}
			}
		}

		const updates = {} as Partial<MiUser>;
		updates.avatarDecorations = [];

		for (const avatarDecoration of userAvatarDecorations) {
			if (typeof avatarDecoration !== 'object' || avatarDecoration === null) continue;
			const avatarDecorationId = avatarDecoration.id;
			if (typeof avatarDecorationId !== 'string' || avatarDecorationId.length === 0 || avatarDecorationId.length > 32) continue;
			if (!isValidRemoteDecorationUrl(avatarDecoration.url)) continue;

			const catalogEntry = allDecorationsMap.get(avatarDecorationId);
			// name/description は NOT NULL カラムのため、カタログ欠落時は空文字にする。
			// NUL は PostgreSQL の text/varchar に保存できないため除去する。
			const name = (typeof catalogEntry?.name === 'string' ? catalogEntry.name : '').replaceAll('\u0000', '').slice(0, MAX_DECORATION_NAME_LENGTH);
			const description = (typeof catalogEntry?.description === 'string' ? catalogEntry.description : '').replaceAll('\u0000', '').slice(0, MAX_DECORATION_DESCRIPTION_LENGTH);

			const existingDecoration = await this.avatarDecorationsRepository.findOneBy({
				host: userHost,
				remoteId: avatarDecorationId,
			});

			const decorationData = {
				name: name,
				description: description,
				url: avatarDecoration.url,
				remoteId: avatarDecorationId,
				host: userHost,
				rawUrl: avatarDecoration.url,
			};

			if (existingDecoration == null) {
				await this.create(decorationData);
				this.cacheRemote.delete();
			} else {
				await this.update(existingDecoration.id, decorationData);
				this.cacheRemote.delete();
			}

			const findDecoration = await this.avatarDecorationsRepository.findOneBy({
				host: userHost,
				remoteId: avatarDecorationId,
			});

			updates.avatarDecorations.push({
				id: findDecoration?.id ?? '',
				angle: avatarDecoration.angle ?? 0,
				flipH: avatarDecoration.flipH ?? false,
				offsetX: avatarDecoration.offsetX ?? 0,
				offsetY: avatarDecoration.offsetY ?? 0,
				scale: avatarDecoration.scale ?? 1,
				opacity: avatarDecoration.opacity ?? 1,
			});
		}
		if (!(await this.usersRepository.update({ id: user.id, isDeleted: false }, updates)).affected) {
			return 'skip';
		}
		return 'ok';
	}

	@bindThis
	public async delete(id: MiAvatarDecoration['id'], moderator?: MiUser): Promise<void> {
		const avatarDecoration = await this.avatarDecorationsRepository.findOneByOrFail({ id });

		await this.avatarDecorationsRepository.delete({ id: avatarDecoration.id });
		this.globalEventService.publishInternalEvent('avatarDecorationDeleted', avatarDecoration);

		if (moderator) {
			this.moderationLogService.log(moderator, 'deleteAvatarDecoration', {
				avatarDecorationId: avatarDecoration.id,
				avatarDecoration: avatarDecoration,
			});
		}
	}

	@bindThis
	public async getAll(scope: 'local' | 'withRemote' | 'remoteOnly', flushCache = false): Promise<MiAvatarDecoration[]> {
		if (flushCache) {
			if (scope === 'local' || scope === 'withRemote') {
				this.cache.delete();
			}
			if (scope === 'withRemote' || scope === 'remoteOnly') {
				this.cacheRemote.delete();
			}
		}

		switch (scope) {
			case 'local':
				return this.cache.fetch(() => this.avatarDecorationsRepository.find({
					where: {
						host: IsNull(),
					},
				}));

			case 'withRemote':
				return [
					...await this.cache.fetch(() => this.avatarDecorationsRepository.find({ where: { host: IsNull() } })),
					...await this.cacheRemote.fetch(() => this.avatarDecorationsRepository.find({ where: { host: Not(IsNull()) } })),
				];

			case 'remoteOnly':
				return this.cacheRemote.fetch(() => this.avatarDecorationsRepository.find({
					where: { host: Not(IsNull()) },
				}));
		}
	}

	@bindThis
	private async fetchRemoteDecorations(id: string): Promise<string | null> {
		const decoration = await this.avatarDecorationsRepository.findOneBy({ id });
		if (decoration == null) return null;
		if (!decoration.host) return null;

		const instance = await this.instancesRepository.findOneBy({ host: decoration.host });
		if (!instance) return null;

		if (!['cheripia', 'yojo-art', 'misskey', 'cherrypick', 'sharkey'].includes(<string>instance.softwareName)) {
			return null;
		}

		const decorationApiUrl = `https://${instance.host}/api/get-avatar-decorations`;

		try {
			const res = await this.httpRequestService.send(decorationApiUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({}),
				size: MAX_REMOTE_API_RESPONSE_SIZE,
			});

			const allDecorations: unknown = await res.json();
			if (!Array.isArray(allDecorations)) return null;
			const remoteDecoration = allDecorations
				.slice(0, MAX_REMOTE_DECORATIONS_CATALOG)
				.find((d: any) => typeof d === 'object' && d !== null && d.id === decoration.remoteId);

			if (isValidRemoteDecorationUrl(remoteDecoration?.url)) {
				return remoteDecoration.url;
			}
		} catch (e) {
			return null;
		}
		return null;
	}

	@bindThis
	public async getRawUrl(decoration: MiAvatarDecoration): Promise<string | null> {
		if (decoration.rawUrl && isValidRemoteDecorationUrl(decoration.rawUrl)) return decoration.rawUrl;

		const remoteUrl = await this.fetchRemoteDecorations(decoration.id);
		if (isValidRemoteDecorationUrl(remoteUrl)) {
			await this.update(decoration.id, { rawUrl: remoteUrl });
			return remoteUrl;
		}
		return null;
	}

	@bindThis
	public checkDuplicate(url: string, name: string): Promise<boolean> {
		return this.avatarDecorationsRepository.exists({ where: { url, name, host: IsNull() } });
	}

	@bindThis
	public dispose(): void {
		this.redisForSub.off('message', this.onMessage);
	}

	@bindThis
	public onApplicationShutdown(signal?: string | undefined): void {
		this.dispose();
	}
}
