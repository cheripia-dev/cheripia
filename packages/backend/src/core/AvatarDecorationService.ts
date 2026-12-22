/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import promiseLimit from 'promise-limit';
import * as Redis from 'ioredis';
import { DataSource, IsNull } from 'typeorm';
import type { AvatarDecorationsRepository, InstancesRepository, UsersRepository, MiAvatarDecoration, MiUser } from '@/models/_.js';
import { IdService } from '@/core/IdService.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { MemoryKVCache, MemorySingleCache } from '@/misc/cache.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import { ModerationLogService } from '@/core/ModerationLogService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { appendQuery, query } from '@/misc/prelude/url.js';
import { isDecoration, tryGetApId } from '@/core/activitypub/type.js';
import type { IObject } from '@/core/activitypub/type.js';
import { toArray } from '@/misc/prelude/array.js';
import { truncate } from '@/misc/truncate.js';
import { isDuplicateKeyValueError } from '@/misc/is-duplicate-key-value-error.js';
import type { Resolver } from '@/core/activitypub/ApResolverService.js';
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

// TODO: AvatarDecorationsEntityServiceを作ってpackする
// TODO: MiAvatarDecorationにライセンス列を追加するかどうか検討する
// TODO: avatar-decorationのjson-schemaを作る(packするために必要)

const toFiniteNumber = (v: unknown, def: number): number => (typeof v === 'number' && Number.isFinite(v)) ? v : def;
const clampNumber = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), max);

const CLEANUP_HOSTS_REDIS_KEY = 'avatarDecorationCleanup:hosts';
const CLEANUP_HOSTS_POP_SIZE = 100;
const CLEANUP_MAX_HOSTS_PER_RUN = 1000;
const REMOTE_DECORATION_CLEANUP_RETENTION_MS = 1000 * 60 * 60 * 24 * 7; // 7日
const REMOTE_DECORATION_CLEANUP_BATCH_SIZE = 500;
const REMOTE_DECORATION_CLEANUP_MAX_BATCHES_PER_HOST = 20;

// クリーンアップ実行中に「参照されている定義行id」の集合を1回だけmaterializeするヘルパーテーブル(UNLOGGED、実行ごとに作成/削除)
const CLEANUP_REFERENCED_IDS_TABLE = 'gc_avatar_decoration_referenced_ids';
const NOT_REFERENCED_BY_HELPER_SQL = `NOT EXISTS (SELECT 1 FROM "${CLEANUP_REFERENCED_IDS_TABLE}" r WHERE r.id = decoration."id")`;

// ヘルパーテーブルは固定名なので、pg advisory lockでcleanジョブの同時実行を互いに排他する(keyはint32範囲の値)
const CLEANUP_ADVISORY_LOCK_KEY1 = 740_000_001;
const CLEANUP_ADVISORY_LOCK_KEY2 = 740_000_002;

// 参照id集合の展開はuser.idのキーセットページングでチャンク分割する(単一INSERTだとプール接続のstatement_timeoutに抵触し得る)
const CLEANUP_REFERENCED_CHUNK_USERS_DEFAULT = 20000;

type RemoteDecorationPayload = Omit<Partial<MiAvatarDecoration>, 'id' | 'host' | 'rawUrl'> & { host: string, rawUrl: string };

/**
 * idをキーとするデコレーション定義行のハッシュテーブル。
 * 行をその場で追加・削除してはいけない(テーブル全体はTTL切れかcreate/update/deleteイベントでまとめて破棄される)。
 */
export type AvatarDecorationIndex = Map<MiAvatarDecoration['id'], MiAvatarDecoration>;

@Injectable()
export class AvatarDecorationService implements OnApplicationShutdown {
	public cache: MemorySingleCache<AvatarDecorationIndex>;
	public remoteCacheByHost: MemoryKVCache<AvatarDecorationIndex>;
	// cleanUnusedRemoteDecorationsの参照id展開チャンクサイズ(ユーザー数)。テストで小さくできる
	public cleanupReferencedChunkUsers = CLEANUP_REFERENCED_CHUNK_USERS_DEFAULT;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,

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
		this.cache = new MemorySingleCache<AvatarDecorationIndex>(1000 * 60 * 30); // 30min
		this.remoteCacheByHost = new MemoryKVCache<AvatarDecorationIndex>(1000 * 60 * 30); // 30min

		this.redisForSub.on('message', this.onMessage);
	}

	@bindThis
	private async onMessage(_: string, data: string): Promise<void> {
		const obj = JSON.parse(data);

		if (obj.channel === 'internal') {
			const { type } = obj.message as GlobalEvents['internal']['payload'];
			switch (type) {
				case 'avatarDecorationCreated':
				case 'avatarDecorationUpdated':
				case 'avatarDecorationDeleted': {
					// 変更されたhostの索引だけを捨てる(他のhostは保持)。bodyなしイベントは旧プロセスから届くもので、影響hostを特定できないため全リモート索引を捨てる
					const body = (obj.message as { body?: { host: MiAvatarDecoration['host'] } | null }).body;
					if (body == null) this.flushAllRemoteCache();
					else this.invalidateDecorationCache(body.host);
					break;
				}
				case 'remoteAvatarDecorationsInvalidated': {
					const { body } = obj.message as { type: 'remoteAvatarDecorationsInvalidated', body: { host: string } };
					this.invalidateDecorationCache(body.host);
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
	 * リモート行は配信時にrawUrlからメディアプロキシURLを生成する。
	 * rawUrlの無い旧行はurl自体がプロキシURLなので、二重プロキシを避けてそのまま返す。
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
	public async remoteUserUpdate(user: MiUser, resolver?: Resolver): Promise<string> {
		if (user.decorationsUri != null) {
			if (resolver == null) return 'skip: prefer remoteDecorationsFromAp';
			return this.remoteDecorationsFromAp(user, resolver);
		}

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

			await this.markHostForDecorationCleanup(userHost);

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
			// remoteIdはvarcharに保存するため、NULを含むidは除外する(保存するとINSERT/UPDATEが例外になり、このユーザーの取り込み全体が失敗する)
			if (typeof avatarDecorationId !== 'string' || avatarDecorationId.length === 0 || avatarDecorationId.length > 32 || avatarDecorationId.includes('\u0000')) continue;
			if (!isValidRemoteDecorationUrl(avatarDecoration.url)) continue;

			const catalogEntry = allDecorationsMap.get(avatarDecorationId);
			// name/descriptionはNOT NULLのためカタログ欠落時は空文字にする。NULはPostgreSQLに保存できないため除去する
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

			// (host, rawUrl)のUNIQUEインデックスで競合した場合は既存行をそのまま参照する(行はhostの全ユーザーで共有されるためremoteIdは上書きしない)
			let definition = existingDecoration;
			if (definition == null) {
				definition = (await this.createRemoteDecorationIfAbsent(decorationData)).decoration;
				if (definition == null) continue;
			} else {
				// フィールドが実際に変更された場合のみ定義行を書き換える(無意味なupdatedAt更新とキャッシュ破棄を省く)
				const changed =
					(decorationData.name ?? definition.name) !== definition.name ||
					(decorationData.description ?? definition.description) !== definition.description ||
					decorationData.url !== definition.url ||
					decorationData.rawUrl !== definition.rawUrl ||
					decorationData.remoteId !== definition.remoteId;
				if (changed) {
					try {
						await this.update(definition.id, decorationData);
						this.invalidateDecorationCache(userHost);
					} catch (err) {
						// (host, rawUrl)のUNIQUE違反: 失敗せずに既存行へ集約し、既存行のremoteIdは上書きしない
						if (!isDuplicateKeyValueError(err)) throw err;
						definition = (await this.createRemoteDecorationIfAbsent(decorationData)).decoration;
						if (definition == null) continue;
					}
				}
			}

			updates.avatarDecorations.push({
				id: definition.id,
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
		await this.markHostForDecorationCleanup(userHost);
		return 'ok';
	}

	/**
	 * (host, rawUrl)でリモート定義行を検索する。
	 * 比較の両側でmd5()を適用して(host, md5(rawUrl))式インデックスに一致させる(生rawUrlの等値検索では式インデックスが使われない)。
	 * id昇順で取るため、重複が残った環境でも常に同じ行を選ぶ。
	 */
	@bindThis
	private findRemoteDecorationByRawUrl(host: string, rawUrl: string): Promise<MiAvatarDecoration | null> {
		return this.avatarDecorationsRepository.createQueryBuilder('decoration')
			.where('decoration.host = :host', { host })
			.andWhere('md5(decoration.rawUrl) = md5(:rawUrl)', { rawUrl })
			.orderBy('decoration.id', 'ASC')
			.getOne();
	}

	/**
	 * リモート定義行を(host, rawUrl)で取得し、無いときだけINSERT ... ON CONFLICT DO NOTHINGで作成する。
	 * 挿入をON CONFLICTにすることで、並行取り込みでもUNIQUEインデックス(host, md5(rawUrl))により必ず1行に収束する。
	 * 作成成功時のみinserted=trueで、avatarDecorationCreatedイベントとキャッシュ破棄を発行する。
	 * 最大3回再試行し、取得できない場合は例外を投げずdecoration=nullで返す。
	 */
	@bindThis
	private async createRemoteDecorationIfAbsent(data: RemoteDecorationPayload): Promise<{ decoration: MiAvatarDecoration | null, inserted: boolean }> {
		const found = await this.findRemoteDecorationByRawUrl(data.host, data.rawUrl);
		if (found != null) return { decoration: found, inserted: false };

		for (let attempt = 0; attempt < 3; attempt++) {
			const insertResult = await this.avatarDecorationsRepository.createQueryBuilder()
				.insert()
				.values({ id: this.idService.gen(), ...data })
				.orIgnore(true)
				.returning(['id'])
				.execute();

			const insertedIds = insertResult.raw as { id: string }[];
			if (insertedIds.length > 0) {
				const created = await this.avatarDecorationsRepository.findOneBy({ id: insertedIds[0].id });
				if (created != null) {
					this.globalEventService.publishInternalEvent('avatarDecorationCreated', created);
					this.invalidateDecorationCache(created.host);
					return { decoration: created, inserted: true };
				}
			}

			const existing = await this.findRemoteDecorationByRawUrl(data.host, data.rawUrl);
			if (existing != null) return { decoration: existing, inserted: false };
		}

		return { decoration: null, inserted: false };
	}

	/**
	 * Actorに公開されたOrderedCollection(decorationsUri)からリモートアバターデコレーションを取り込む。
	 * inlineのorderedItems形が主だがfirstページ参照形にも対応する。
	 * 配信値はAP単位系(angleはradian、offset/scaleは既定描画サイズ=アイコン一辺の2倍基準)で、jsonb保存単位(アイコン基準)へ逆変換する。
	 * 定義行の重複排除は(host, rawUrl)キー(createRemoteDecorationIfAbsent、旧API方式の(host, remoteId)とは別に管理)。
	 * 文字列URI項目の解決失敗が1件でもある場合は、DBへ書き込む前に更新全体をスキップして既存装備を保持する。
	 */
	@bindThis
	public async remoteDecorationsFromAp(user: MiUser, resolver: Resolver): Promise<string> {
		if (user.host == null || user.uri == null) return 'skip';
		if (user.decorationsUri == null) return 'skip';

		const collection = await resolver.resolveOrderedCollection(user.decorationsUri);

		// collection.idは未信頼JSON。tryGetApIdで解決し、idがあるのに解決・パースできない場合は安全側でスキップする(id欠落は従来どおり続行)
		if (collection.id != null) {
			const collectionId = tryGetApId(collection.id);
			let collectionUrl: URL | null = null;
			if (collectionId != null) {
				try {
					collectionUrl = new URL(collectionId);
				} catch {
					collectionUrl = null;
				}
			}
			if (collectionUrl == null) return 'skip: invalid collection id';
			if (collectionUrl.origin !== new URL(user.uri).origin) {
				return 'skip: collection origin mismatch';
			}
		}

		let items = collection.orderedItems;

		if (items == null && collection.first != null) {
			const page = await resolver.resolveOrderedCollectionPage(collection.first);
			// partOf も未信頼 JSON。id が解決できないページはコレクション所属を検証できないため不一致扱いでスキップ
			if (page.partOf == null || tryGetApId(page.partOf) !== tryGetApId(user.decorationsUri)) {
				return 'skip: page partOf mismatch';
			}
			items = page.orderedItems ?? page.items;
		}

		// 1st pass: 文字列URI項目をオブジェクトへ解決するだけ。DB書き込みは一切行わない。装備数の上限16はi/updateに合わせる
		const rawItems = toArray(items ?? []).slice(0, 16);
		// 重複URIは1回だけ解決する(Resolverは同一インスタンスで解決済みのURIの再解決を拒否するため、重複排除は失敗回避にも必要)
		const stringUris = [...new Set(rawItems.filter((x): x is string => typeof x === 'string'))];
		const resolveLimit = promiseLimit<IObject | null>(2);
		const resolvedByUri = new Map<string, IObject | null>();
		await Promise.all(stringUris.map(uri => resolveLimit(async () => {
			const resolved = await resolver.resolve(uri).catch(() => null);
			resolvedByUri.set(uri, resolved);
			return resolved;
		})));

		const resolvedItems: IObject[] = [];
		const seenStringUris = new Set<string>();
		let resolveFailures = 0;
		for (const rawItem of rawItems) {
			if (typeof rawItem !== 'string') {
				// inline項目の配列要素がnull等の不正値内容は解決失敗に数えない(恒久的な不正がスキップで更新を止め続けるのを防ぐ)
				if (rawItem != null) resolvedItems.push(rawItem);
				continue;
			}
			if (seenStringUris.has(rawItem)) continue;
			seenStringUris.add(rawItem);
			// resolveのrejectも解決不能なnull返却もどちらも失敗として計上する(送信件側の削除と一時的障害は区別できないため安全側)
			const resolved = resolvedByUri.get(rawItem) ?? null;
			if (resolved == null) resolveFailures++;
			else resolvedItems.push(resolved);
		}

		if (resolveFailures > 0) return 'skip: partial resolve failed';

		const userHost = user.host;
		const updates = {} as Partial<MiUser>;
		updates.avatarDecorations = [];

		// 2nd pass: 定義行の作成/更新と装備情報の組み立て(DB書き込み)
		for (const item of resolvedItems) {
			if (!isDecoration(item)) continue;

			// flipVは保存先が無いため未対応。required_propertiesに未対応プロパティが宣言されたitemは取り込まない
			const supportedProperties = ['image', 'angle', 'flipH', 'offsetX', 'offsetY', 'scale', 'opacity'];
			// required_propertiesは未信頼入力。toArrayで正規化し、配列でない単一値(JSON-LDでcompactされた場合等)も1要素として扱う
			const requiredProperties: unknown[] = toArray(item.required_properties as unknown);
			if (requiredProperties.some(p => typeof p !== 'string' || p === 'flipV' || !supportedProperties.includes(p))) continue;

			const image = item.image;
			const imageUrl = typeof image === 'string' ? image : image?.url;
			if (typeof imageUrl !== 'string') continue;

			// 画像URLは旧API方式(remoteUserUpdate)と同様の検証を通す(userinfo付きURL等はpack時のプロキシURL生成で認証情報を流用される恐れがあるためitemごと除外)
			if (!isValidRemoteDecorationUrl(imageUrl)) continue;

			// name/descriptionは未信頼JSON。NUL(U+0000)はPostgreSQLに保存できないため旧API方式と同じく除去する(残すとINSERT/UPDATEが例外になり取り込み全体が失敗する)
			const name = (typeof image === 'object' && typeof image.name === 'string' ? image.name : undefined) ??
				(typeof item.name === 'string' ? item.name : undefined);
			const description = (typeof image === 'object' && typeof image.summary === 'string' ? image.summary : undefined) ??
				(typeof item.summary === 'string' ? item.summary : undefined);

			// idが文字列でない値(数値・配列等)の場合getApIdはthrowするためtryGetApIdで解決し、判定不能かNULを含む場合はremoteIdなしで保存する
			const apId = tryGetApId(item.id);

			const decorationData = {
				name: truncate(name?.replaceAll('\u0000', ''), 256) ?? '',
				description: truncate(description?.replaceAll('\u0000', ''), 2048) ?? '',
				url: imageUrl,
				rawUrl: imageUrl,
				host: userHost,
				remoteId: apId != null && !apId.includes('\u0000') && apId.length <= 32 ? apId : null,
			};

			const { decoration, inserted } = await this.createRemoteDecorationIfAbsent(decorationData);
			if (decoration == null) continue;

			if (!inserted) {
				const changed =
					decorationData.name !== decoration.name ||
					decorationData.description !== decoration.description ||
					decorationData.url !== decoration.url;
				if (changed) {
					// remoteIdはアイテム単位の値で共有行の属性ではないため上書きせず、name/description/urlだけを更新する(上書きすると旧API方式の(host, remoteId)検索が壊れる)
					await this.update(decoration.id, {
						name: decorationData.name,
						description: decorationData.description,
						url: decorationData.url,
					});
					this.invalidateDecorationCache(userHost);
				}
			}

			const rawAngle = toFiniteNumber(item.angle, 0) / (Math.PI * 2);
			updates.avatarDecorations.push({
				id: decoration.id,
				// angle は1周周期で正規化してから保存(i/updateの保存可能域[-0.5, 0.5]に揃える)
				angle: rawAngle - Math.round(rawAngle),
				flipH: item.flipH === true,
				offsetX: clampNumber(toFiniteNumber(item.offsetX, 0) / 2, -0.25, 0.25),
				offsetY: clampNumber(toFiniteNumber(item.offsetY, 0) / 2, -0.25, 0.25),
				scale: clampNumber(toFiniteNumber(item.scale, 2) / 2, 0.5, 1.5),
				opacity: clampNumber(toFiniteNumber(item.opacity, 1), 0.1, 1),
			});
		}

		if (!(await this.usersRepository.update({ id: user.id, isDeleted: false }, updates)).affected) {
			return 'skip';
		}

		await this.markHostForDecorationCleanup(userHost);

		return 'ok';
	}

	/**
	 * 定期クリーンアップ(cleanUnusedRemoteDecorations)の処理対象hostをマークする。
	 * 定義行差分の有無にかかわらずマークする(コレクションから消えた項目はupdatedAt等のシグナルを残さない)。
	 */
	@bindThis
	private async markHostForDecorationCleanup(host: string | null): Promise<void> {
		if (host == null) return;
		await this.redisClient.sadd(CLEANUP_HOSTS_REDIS_KEY, host);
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

	/**
	 * 取り込み成功のマークのあったリモートhostについて、どのユーザーからも参照されなくなった
	 * 定義行を保持期間(7日)経過後に削除する(定期cleanジョブ用)。マークのないhostは対象外。
	 * 参照id集合は実行ごとに固定名のUNLOGGEDヘルパーテーブルへ展開し、advisory lockで実行全体を排他する。
	 * lockを取れない実行とマーク0件の実行はmaterializeせずに0を返す。
	 * 保持期間内の行や処理しきれなかったhostは再マークして次回以降に処理する。
	 * @returns 削除した行数
	 */
	@bindThis
	public async cleanUnusedRemoteDecorations(): Promise<number> {
		const cutoff = this.idService.gen(Date.now() - REMOTE_DECORATION_CLEANUP_RETENTION_MS);

		// マーク済みhostが0件ならmaterialize(ユーザーテーブル全スキャン)せずに終了する。spopはこの後なので、異常終了してもマークは失われない
		if ((await this.redisClient.scard(CLEANUP_HOSTS_REDIS_KEY)) === 0) return 0;

		// 実行の先頭でadvisory lockを取り、参照id集合を1回だけmaterializeする(別のcleanが実行中なら触らず0を返す)
		const runner = this.db.createQueryRunner();
		let locked = false;
		// lockを取れずに終了する経路では、同時実行中の他実行のヘルパーテーブルを壊さないようDROPしない
		let ownsHelperTable = false;
		// Redisからspopしたホストを覚えておき、途中で失敗したときはfinallyで未処理分をセットへ戻す
		const requeueHosts: string[] = [];
		try {
			const lock = await runner.query(`SELECT pg_try_advisory_lock(${CLEANUP_ADVISORY_LOCK_KEY1}, ${CLEANUP_ADVISORY_LOCK_KEY2}) AS "acquired"`) as { acquired: boolean }[];
			if (lock[0]?.acquired !== true) return 0;
			locked = true;
			ownsHelperTable = true;

			await runner.query(`DROP TABLE IF EXISTS "${CLEANUP_REFERENCED_IDS_TABLE}"`);
			await runner.query(`CREATE UNLOGGED TABLE "${CLEANUP_REFERENCED_IDS_TABLE}" (id text PRIMARY KEY)`);

			// チャンクをまたいで参照されるidはヘルパーテーブル主キーのON CONFLICT DO NOTHINGで重複排除する。ループ中に追加されたユーザーは後続チャンクで拾われる
			let lastUserId = '';
			for (;;) {
				// チャンク境界はINSERT前に一度だけ確定し、2つのステートメントに同じ範囲条件を付ける。READ COMMITTEDの別スナップショットで走るため、INSERT後に境界を求めると削除でずれて未スキャンユーザーの参照idが孤児判定され得る
				const next = (await runner.query(`
					SELECT max("chunk"."id") AS "id" FROM (
						SELECT "u"."id" FROM "user" "u"
						WHERE "u"."id" > $1 ORDER BY "u"."id" ASC LIMIT $2
					) chunk`, [lastUserId, this.cleanupReferencedChunkUsers])) as { id: string | null }[];
				if (next[0] == null || next[0].id == null) break;
				const boundary = next[0].id;

				await runner.query(`
					INSERT INTO "${CLEANUP_REFERENCED_IDS_TABLE}" (id)
					SELECT DISTINCT elem ->> 'id' FROM (
						SELECT "u"."avatarDecorations" FROM "user" "u"
						WHERE "u"."id" > $1 AND "u"."id" <= $2
					) chunk, jsonb_array_elements(chunk."avatarDecorations") AS elem
					WHERE (elem ->> 'id') IS NOT NULL
					ON CONFLICT DO NOTHING`, [lastUserId, boundary]);

				lastUserId = boundary;
			}

			// 対象hostは処理前にすべてspopする。再マークは全host処理後に行う(同一実行でspopし直すと保持期間内の行があるhostで空回りする)
			const hosts: string[] = [];
			for (let popped = 0; popped < CLEANUP_MAX_HOSTS_PER_RUN;) {
				const batch = await this.redisClient.spop(CLEANUP_HOSTS_REDIS_KEY, CLEANUP_HOSTS_POP_SIZE);
				if (batch.length === 0) break;
				hosts.push(...batch);
				requeueHosts.push(...batch);
				popped += batch.length;
			}

			let totalDeleted = 0;
			const pendingHosts: string[] = [];

			for (const host of hosts) {
				let deletedInHost = 0;
				for (let batch = 0; batch < REMOTE_DECORATION_CLEANUP_MAX_BATCHES_PER_HOST; batch++) {
					const orphans = await this.avatarDecorationsRepository.createQueryBuilder('decoration', runner)
						.where('decoration.host = :host', { host })
						.andWhere('decoration.id < :cutoff', { cutoff })
						.andWhere(NOT_REFERENCED_BY_HELPER_SQL)
						.orderBy('decoration.id', 'ASC')
						.limit(REMOTE_DECORATION_CLEANUP_BATCH_SIZE)
						.getMany();

					if (orphans.length === 0) break;

					// DeleteQueryBuilderはエイリアス接頭辞を無効にするため、主キーはエイリアスなしで指定する
					await this.avatarDecorationsRepository.createQueryBuilder('decoration', runner)
						.delete()
						.where('id IN (:...ids)', { ids: orphans.map(x => x.id) })
						.execute();

					totalDeleted += orphans.length;
					deletedInHost += orphans.length;
				}

				// 行ではなく影響hostのみを載せた専用イベントで、各プロセスのhost単位リモートキャッシュを無効化する(行ごとだとRedis PUBLISHが過剰になる)
				if (deletedInHost > 0) this.globalEventService.publishInternalEvent('remoteAvatarDecorationsInvalidated', { host });

				// 保持期間内やバッチ上限で未参照行が残ったhostは再マークする(LIMIT 1は存在確認のみ)
				const pending = await this.avatarDecorationsRepository.createQueryBuilder('decoration', runner)
					.select('decoration.id', 'id')
					.where('decoration.host = :host', { host })
					.andWhere(NOT_REFERENCED_BY_HELPER_SQL)
					.limit(1)
					.getRawMany<{ id: string }>();
				if (pending.length > 0) pendingHosts.push(host);

				const requeueIndex = requeueHosts.indexOf(host);
				if (requeueIndex !== -1) requeueHosts.splice(requeueIndex, 1);
			}

			if (pendingHosts.length > 0) await this.redisClient.sadd(CLEANUP_HOSTS_REDIS_KEY, ...pendingHosts);

			return totalDeleted;
		} finally {
			if (requeueHosts.length > 0) {
				await this.redisClient.sadd(CLEANUP_HOSTS_REDIS_KEY, ...requeueHosts).catch(() => {});
			}
			if (ownsHelperTable) {
				await runner.query(`DROP TABLE IF EXISTS "${CLEANUP_REFERENCED_IDS_TABLE}"`).catch(() => {});
			}
			if (locked) {
				await runner.query(`SELECT pg_advisory_unlock(${CLEANUP_ADVISORY_LOCK_KEY1}, ${CLEANUP_ADVISORY_LOCK_KEY2})`).catch(() => {});
			}
			await runner.release();
		}
	}

	/**
	 * 定義行をidキーのハッシュテーブルへ展開する(展開はキャッシュを埋めるときだけ。
	 * 配列のままならpack / renderDecorationsのたびに装備数×行数をスキャンする)。
	 */
	@bindThis
	private toIndex(rows: MiAvatarDecoration[]): AvatarDecorationIndex {
		return new Map(rows.map(row => [row.id, row]));
	}

	@bindThis
	private fetchLocalIndex(): Promise<AvatarDecorationIndex> {
		return this.cache.fetch(async () => this.toIndex(
			await this.avatarDecorationsRepository.find({ where: { host: IsNull() } }),
		));
	}

	@bindThis
	private fetchHostIndex(host: string): Promise<AvatarDecorationIndex> {
		return this.remoteCacheByHost.fetch(host, async () => this.toIndex(
			await this.avatarDecorationsRepository.find({ where: { host } }),
		));
	}

	@bindThis
	private invalidateDecorationCache(host: MiAvatarDecoration['host']): void {
		if (host == null) {
			this.cache.delete();
		} else {
			this.remoteCacheByHost.delete(host);
		}
	}

	// 影響hostを特定できない無効化(bodyなしイベント)専用の過剰なフォールバック
	@bindThis
	private flushAllRemoteCache(): void {
		for (const [host] of this.remoteCacheByHost.entries) {
			this.remoteCacheByHost.delete(host);
		}
	}

	/**
	 * 指定scopeの索引から、渡したidを持つ定義行のみをO(ids)で返す。
	 * 未知のidは除外され、重複idは集約される。一部だけを引く呼び出し側はgetAll()で配列を実体化しないこと。
	 */
	@bindThis
	public async getDecorationsByIds(
		scope: 'local' | { host: string },
		ids: readonly MiAvatarDecoration['id'][],
	): Promise<AvatarDecorationIndex> {
		if (ids.length === 0) return new Map();

		const index = scope === 'local' ? await this.fetchLocalIndex() : await this.fetchHostIndex(scope.host);
		const found: AvatarDecorationIndex = new Map();
		for (const id of ids) {
			if (found.has(id)) continue;
			const row = index.get(id);
			if (row != null) found.set(id, row);
		}
		return found;
	}

	/**
	 * ローカル(hostがnull)の全定義行を配列で返す(公開カタログ列挙向け)。
	 * リモート行は行数上限が無いので列挙しない(管理画面はrepositoryを直接ページングする)。
	 */
	@bindThis
	public async getAll(): Promise<MiAvatarDecoration[]> {
		return Array.from((await this.fetchLocalIndex()).values());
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
			// rawUrlの無い旧リモート行へのrawUrl後書き込みは、同じhostに同じURLの行があるとunique_violationになり得る。重複キーエラーだけ握りつぶす(他のエラーは従来どおり投げる)
			try {
				await this.update(decoration.id, { rawUrl: remoteUrl });
			} catch (err) {
				if (!isDuplicateKeyValueError(err)) throw err;
			}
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
		this.remoteCacheByHost.dispose();
	}

	@bindThis
	public onApplicationShutdown(signal?: string | undefined): void {
		this.dispose();
	}
}
