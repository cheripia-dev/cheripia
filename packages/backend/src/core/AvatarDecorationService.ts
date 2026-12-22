/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import promiseLimit from 'promise-limit';
import * as Redis from 'ioredis';
import { DataSource, IsNull, Not } from 'typeorm';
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

// TODO:
// 1. checkDuplicateする => done
// 2. リモートのデコレーションをproxy通してないメディアURLで保存できるようにする => プロキシのURLだと403になるので必須
// 3. AvatarDecorationsEntityServiceを作ってpackする
// 4. リモートユーザーのデコレーションを適宜fetchできる関数とAPIを作る => remoteDecorationsFromAp として実装
// 5. remoteUserUpdateの処理をAPIfetchの部分とアップデートの部分に分ける => APub版(remoteDecorationsFromAp)と旧API版(remoteUserUpdate)の分岐で対応
// 6. するか迷う: MiAvatarDecorationのカラムにdescriptionの他にライセンス欄を追加する
// 7. するか迷う: APubでデコレーションを配信する? => PersonのOrderedCollection(_yojoart_decorations)として実装(プル型)
// 8. avatar-decorationのjson-schemaを作る => packするためには必要

// リモート配信値の数値をi/updateのparamDefと同じ保存範囲(angle ±0.5回転、offsetX/Y ±0.25、scale 0.5-1.5、opacity 0.1-1)に収めるための補助関数。
// NaN/Infinity等の非有限値は既定値へフォールバックする
const toFiniteNumber = (v: unknown, def: number): number => (typeof v === 'number' && Number.isFinite(v)) ? v : def;
const clampNumber = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), max);

// リモートデコレーション定義の孤児行クリーンアップ(定期cleanジョブから呼ばれる)の設定。
// リモート由来の行が無制限に増えること自体は、リモートユーザーが無制限に添付や投稿を作成できるのと同じで仕様互換なので上限を設けない。
// 削除対象は「どのユーザーからも参照されなくなった行」のみとし、保持期間内の行は取り込み処理と並行して間もなく参照され始める可能性があるため触らない。
// 未参照行はフェッチ成功(再取り込み)のあったホストでしか発生しないため、フェッチ成功時にホストをRedisセットへマークし、
// ジョブはマークされたホストのみ処理する。変更の無いホストはジョブの対象外。
const CLEANUP_HOSTS_REDIS_KEY = 'avatarDecorationCleanup:hosts';
const CLEANUP_HOSTS_POP_SIZE = 100;
// 1回の実行で処理するホスト数の上限(超過分はセットに残り次回以降に処理)
const CLEANUP_MAX_HOSTS_PER_RUN = 1000;
const REMOTE_DECORATION_CLEANUP_RETENTION_MS = 1000 * 60 * 60 * 24 * 7; // 7日
const REMOTE_DECORATION_CLEANUP_BATCH_SIZE = 500;
// ホスト1件あたりの削除バッチ数上限(到達時は未処理としてホストを再マークする)
const REMOTE_DECORATION_CLEANUP_MAX_BATCHES_PER_HOST = 20;

// クリーンアップ実行中に「参照されている定義行id」の集合をmaterializeするヘルパーテーブル(UNLOGGED、実行ごとに作成/削除)。
// 参照判定をインラインの副クエリにすると、ユーザーテーブル全スキャン+jsonb展開がクエリごとに再実行され、
// 10万ユーザー・マーク済みホスト1000のベンチで1クエリ5.6秒×約4000クエリ=1実行約2時間になったため、実行中に1回だけ展開する
const CLEANUP_REFERENCED_IDS_TABLE = 'gc_avatar_decoration_referenced_ids';
const NOT_REFERENCED_BY_HELPER_SQL = `NOT EXISTS (SELECT 1 FROM "${CLEANUP_REFERENCED_IDS_TABLE}" r WHERE r.id = decoration."id")`;

// 上記ヘルパーテーブルはpublicスキーマの固定名なので、cleanジョブが同時実行されると後発のDROP/CREATEが
// 先発の参照id集合を壊し、まだ参照されている定義行を孤児として削除し得る
// (BullMQのstalled再配送、admin/queue/retry-jobで失敗したcleanを実行中のものと重ねた場合)。
// pg_try_advisory_lock(key1, key2)のkey1はint32、key2はint32扱いなので符号の範囲内に収まる値を使っている
const CLEANUP_ADVISORY_LOCK_KEY1 = 740_000_001;
const CLEANUP_ADVISORY_LOCK_KEY2 = 740_000_002;

// 参照id集合の展開はuser.idのキーセットページングでチャンク分割する。
// 単一INSERTだと10万ユーザーで6.4秒かかり、プール接続のstatement_timeout(postgres.tsで10秒)に
// ユーザー約16万規模で抵触しcleanジョブが落ち始める。2万ユーザー/チャンクなら
// 1ステートメント約1.3秒で余裕を持ちつつ、総時間は線形なので変わらない。
// (テストでチャンク境界の挙動を検証できるようフィールドにしてある)
const CLEANUP_REFERENCED_CHUNK_USERS_DEFAULT = 20000;

// (host, rawUrl)をキーにリモート定義行の作成/取得をするヘルパーが受け取るペイロード。
// hostとrawUrlはUNIQUEインデックスのキーなので必須
type RemoteDecorationPayload = Omit<Partial<MiAvatarDecoration>, 'id' | 'host' | 'rawUrl'> & { host: string, rawUrl: string };

/**
 * メモリキャッシュが保持するアバターデコレーション定義行の集合で、idをキーとするハッシュテーブル。
 * ユーザーが装備している数件だけを引く呼び出し側(pack / renderDecorations)は、
 * 配列をスキャンせずここでO(1)に引く。行をその場で追加・削除してはいけない
 * (テーブル全体は寿命の経過かcreate/update/deleteイベントでまとめて破棄される)。
 */
export type AvatarDecorationIndex = Map<MiAvatarDecoration['id'], MiAvatarDecoration>;

@Injectable()
export class AvatarDecorationService implements OnApplicationShutdown {
	public cache: MemorySingleCache<AvatarDecorationIndex>;
	// リモート定義行の索引。全ホストを1個のテーブルに載せるとメモリが際限なく増えるためhost単位のKVキャッシュ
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
					// payloadには変更された行そのものが載っているので、そのhostの索引だけを捨てる(他のhostは保持)。
					// bodyなし(null)のavatarDecorationDeletedはローリングデプロイ中の旧プロセス
					// (host単位キャッシュ導入前)から届くので、影響hostを特定できない場合は全リモート索引を捨てる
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
	public async remoteUserUpdate(user: MiUser, resolver?: Resolver): Promise<string> {
		if (user.decorationsUri != null) {
			// ActorにOrderedCollectionを公開しているインスタンスはAPub版を優先する(旧API方式是fallback)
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
			// remoteIdはPostgreSQLのvarcharに保存するため、NULを含むidはここで除外する
			// (保存するとINSERT/UPDATEが例外になり、このユーザーの取り込み全体が失敗する)
			if (typeof avatarDecorationId !== 'string' || avatarDecorationId.length === 0 || avatarDecorationId.length > 32 || avatarDecorationId.includes('\u0000')) continue;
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

			// (host, rawUrl)のUNIQUEインデックスにより、同一画像URLが別のremoteIdで登録されると挿入が競合する。
			// その場合は既存行をそのまま参照する。定義行はそのhostの全ユーザーで共有されるため、
			// 既存行のremoteIdは上書きしない(他ユーザーの参照行を壊す)
			let definition = existingDecoration;
			if (definition == null) {
				definition = (await this.createRemoteDecorationIfAbsent(decorationData)).decoration;
				if (definition == null) continue;
			} else {
				// フィールドが実際に変更された場合にのみ定義行を書き換える(無意味なupdatedAt更新とキャッシュ破棄を省く)。
				// 旧API方式のname/descriptionは未取得(undefined)のときUPDATEでも書き換えられないため、現在の値と同じとみなして比較する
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
						// (host, rawUrl)のUNIQUE制約に違反: 同じ画像URLの行が既に存在する。
						// 失敗せずにその既存行へ集約し、既に存在していた行のremoteIdは上書きしない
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
	 * 検索は(host, md5(rawUrl))のハッシュ式インデックスに一致させるため、比較の両側でmd5()を適用する
	 * (生のrawUrl等値検索では式インデックスが使われない。NULLの扱いはfindOneByの等値検索と同一の意味: md5(NULL)=NULLは等値不成立)。
	 * インデックスはUNIQUEなので高々1行だが、重複が残りうる環境でも同じ行を選ぶようid昇順で取得する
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
	 * リモートデコレーション定義行を(host, rawUrl)キーで取得し、無ければ作成する。
	 * 最初に検索し、既存が無かったときだけINSERT ... ON CONFLICT DO NOTHINGで作成する。
	 * 検索だけを重複排除に使うと、同一(host, rawUrl)の並行取り込みで後発のSELECTが先発のコミット前に走るため
	 * 両方が「既存なし」と判定して重複した定義行が作られる。挿入をON CONFLICT DO NOTHINGにすると、
	 * 後発の挿入はUNIQUEインデックス(host, md5(rawUrl))で無視され、その後の検索は先発のコミット後に見えるので
	 * 必ず1行に収束する。
	 * 作成に成功した場合のみinserted=trueを返し、ここでavatarDecorationCreatedイベントとキャッシュ破棄を発行する。
	 * 競合直後に行が消えた等の稀なケースでは最大3回まで再試行し、取得できなければdecorationをnullで返す
	 * (呼び出し側はその項目をスキップする。例外は投げない)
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
	 * 配信側はorderedItemsにitemをinlineで載せるが、firstページ参照形にも一応対応する。
	 * 配信値の単位系はIApDecorationのコメント通りアイコン基準(angleはradian)なので、
	 * 取り込み時にjsonb保存単位の系(angleは回転比1=1周、offset/scaleは既定描画サイズ=アイコン一辺の2倍基準)へ逆変換する。
	 * デコレーション定義の重複排除は(host, rawUrl=画像URL)キーで行う(旧API方式の(host, remoteId)キーとは別に管理される)。
	 * rawUrlは無制限長のtextなのでDB上のインデックスは(host, md5(rawUrl))のUNIQUEハッシュ式インデックスで、検索もmd5()を適用して一致させる。
	 * 定義行の作成はON CONFLICT DO NOTHING(createRemoteDecorationIfAbsent)なので、並行取り込みで重複行が作られない(models/AvatarDecoration.ts参照)。
	 * 項目の解決(1st pass)とDB書き込み(2nd pass)を分離し、文字列URI項目の解決失敗が1件でもあれば
	 * DBへ書き込む前に更新全体をスキップして既存装備を保持する(部分結果で上書きし装備を消失させない)。
	 */
	@bindThis
	public async remoteDecorationsFromAp(user: MiUser, resolver: Resolver): Promise<string> {
		if (user.host == null || user.uri == null) return 'skip';
		if (user.decorationsUri == null) return 'skip';

		const collection = await resolver.resolveOrderedCollection(user.decorationsUri);

		// collection.id は連合先の未信頼 JSON。getApId/new URL が例外を投げないよう tryGetApId で解決する。
		// id が在るのに解決・パースできない(数値・配列・相対URL等)場合は仕様に従わない応答として
		// origin 不一致と同じ安全側でスキップし、id 欠落(null)は従来どおり検証不要で続行する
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

		// 1st pass: 文字列URI項目をオブジェクトへ解決するだけ。DB書き込みは一切行わない
		// (スキップになった回の他項目分の定義行が作られず、孤児行も発生しない)
		// 装着数の上限はi/updateのアバターデコレーション上限(16)に合わせる
		const rawItems = toArray(items ?? []).slice(0, 16);
		// 重複URIを1回だけ解決し、小さな並行数で外部HTTPを待つ(直列だと最大16×5秒かかる)。
		// Resolverは同一インスタンスで解決済みのURIを拒否するため、重複排除は失敗扱いを避けるためにも必要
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
			// 同一URIの重複項目は同じ装備を二重に追加しないよう1件目だけを使う
			if (seenStringUris.has(rawItem)) continue;
			seenStringUris.add(rawItem);
			// resolveのreject(通信・一時的障害)も解決不能なnull返却もどちらも失敗として計上する。
			// 送信件側の削除と一時的障害を区別できないため安全側で失敗扱いにする
			const resolved = resolvedByUri.get(rawItem) ?? null;
			if (resolved == null) resolveFailures++;
			else resolvedItems.push(resolved);
		}

		// 解決失敗した項目が1件でもある場合、「送信件目が項目を外した」のか「一時的な解決失敗」なのかが区別できず、
		// 解決できた部分だけの配列で上書きすると装備が消失する。よってDB書き込み前に更新全体をスキップし既存装備を保持する
		// (コレクション取得自体の失敗が例外で上位に伝播しユーザーを更新しない挙動と整合。空コレクションは失敗0件なので従来どおり[]で解除)
		if (resolveFailures > 0) return 'skip: partial resolve failed';

		const userHost = user.host;
		const updates = {} as Partial<MiUser>;
		updates.avatarDecorations = [];

		// 2nd pass: (host, md5(rawUrl))重複排除で定義行の作成/更新と装備情報の組み立て
		for (const item of resolvedItems) {
			if (!isDecoration(item)) continue;

			// flipVは保存先が無い為未対応。required_propertiesに未対応プロパティが宣言されたitemは取り込まない
			const supportedProperties = ['image', 'angle', 'flipH', 'offsetX', 'offsetY', 'scale', 'opacity'];
			// required_propertiesは未信頼入力。toArrayで正規化し、配列でない単一値(JSON-LDで1要素配列が
			// 文字列へcompactされた場合等)も1要素の配列として扱う。文字列でない要素や未対応プロパティが
			// 1つでもあれば、その項目は必須宣言を満たせないためスキップする
			const requiredProperties: unknown[] = toArray(item.required_properties as unknown);
			if (requiredProperties.some(p => typeof p !== 'string' || p === 'flipV' || !supportedProperties.includes(p))) continue;

			const image = item.image;
			const imageUrl = typeof image === 'string' ? image : image?.url;
			if (typeof imageUrl !== 'string') continue;

			// 定義行の URL は旧 API 方式(remoteUserUpdate)と同一の検証を通す。
			// userinfo(user:pass@)付き URL や NUL 混在 URL は、pack 時のプロキシ URL 生成で
			// 認証情報を流用される恐れがあるため、url カラム varchar(1024) 制約と併せ item ごと除外する
			if (!isValidRemoteDecorationUrl(imageUrl)) continue;

			// name/description はリモート配信の未信頼JSON。PostgreSQLのtext/varcharに保存できない
			// NUL(U+0000)は旧API方式(remoteUserUpdate)と同じく除去してから保存する。
			// NULを残したままのINSERT/UPDATEは例外になり、そのアクター全体の取り込みが毎回失敗する
			const name = (typeof image === 'object' && typeof image.name === 'string' ? image.name : undefined) ??
				(typeof item.name === 'string' ? item.name : undefined);
			const description = (typeof image === 'object' && typeof image.summary === 'string' ? image.summary : undefined) ??
				(typeof item.summary === 'string' ? item.summary : undefined);

			// idが文字列idを持たない値(数値・配列等)の場合getApIdはthrowするためtryGetApIdで解決し、判定不能ならremoteIdなしで続行する
			// remoteId(NULを含み得るitem.idの値)も、NULを含む場合はPostgreSQLに保存できないのでremoteIdなしで保存する
			const apId = tryGetApId(item.id);

			const decorationData = {
				name: truncate(name?.replaceAll('\u0000', ''), 256) ?? '',
				description: truncate(description?.replaceAll('\u0000', ''), 2048) ?? '',
				url: imageUrl,
				rawUrl: imageUrl,
				host: userHost,
				remoteId: apId != null && !apId.includes('\u0000') && apId.length <= 32 ? apId : null,
			};

			// 定義行の取得と作成は1つのヘルパー(createRemoteDecorationIfAbsent)で行う。
			// 挿入は(host, md5(rawUrl))UNIQUEインデックスに対するON CONFLICT DO NOTHINGなので、
			// 同一hostの並行アクター更新は重複行を作らず必ず1行に収束する(models/AvatarDecoration.ts参照)
			const { decoration, inserted } = await this.createRemoteDecorationIfAbsent(decorationData);
			if (decoration == null) continue;

			if (!inserted) {
				// 定義行は(host, rawUrl)で同一hostの複数ユーザーに共有されるため、差分が無い行への
				// 無意味なUPDATE(updatedAt書き換え+全プロセス向けのcache invalidate event)をスキップする
				const changed =
					decorationData.name !== decoration.name ||
					decorationData.description !== decoration.description ||
					decorationData.url !== decoration.url;
				if (changed) {
					// remoteIdはアイテム単位の値で共有行の属性ではない。上書きすると旧API方式が
					// (host, remoteId)で共有行を引けなくなるため、name/description/urlだけを更新する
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
	 * 定期クリーンアップ(cleanUnusedRemoteDecorations)の処理対象ホストをマークする。
	 * リモートユーザーの取り込み成功時にのみ付与され、変更の無いホストは定期ジョブから外れる。
	 * 取り込みでユーザーの参照が書き換わった可能性があるため、定義行差分の有無にかかわらずマークする
	 * (コレクションから項目が消えた場合、旧定義行は更新されずupdatedAt等のシグナルも残らない)。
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
	 * 取り込み成功のあったリモートホストについて、どのユーザーからも参照されなくなった
	 * デコレーション定義行を削除する(定期cleanジョブ用)。
	 * remoteDecorationsFromAp / remoteUserUpdate では、配信コレクションから項目が消えたり
	 * URLが差し替えられたりした旧定義行を明示的に削除しないため、放置すると未使用行が残り続ける。
	 * 行が増えること自体はリモート由来の添付や投稿と同様に仕様互換なので上限は設けず、
	 * 参照が切れた孤児行のみを保持期間(7日)経過後に削除する。
	 * 変更の無い(マークのない)ホストはジョブから外れる。マークはリモートユーザーの取り込み成功時のみ付与される。
	 * マーク済みホストが0件の実行では、参照id集合のmaterialize(ユーザーテーブルの全件スキャン)を行わずに終了する。
	 * 参照判定は、実行開始時に1回だけ展開する参照id集合のヘルパーテーブル(UNLOGGED)に対する反対結合で行い、
	 * (host, rawUrl)キーで同一hostの複数ユーザーに共有された定義行は、参照しているユーザーが1人でもいれば削除されない。
	 * ヘルパーテーブルは固定名のpublicテーブルなので、セッション単位のadvisory lockで実行全体を排他し、
	 * lockを取得できなかった実行(別のcleanが走っている)は何もしずに0を返す。
	 * クリーンアップの全クエリは、ヘルパーテーブルを所有する同一のmaster接続(runner)で実行する。
	 * ヘルパーテーブルはUNLOGGEDでスタンバイへ複製されず、queryRunnerを渡さないSelectQueryBuilderは
	 * replicaから読む(dbReplications有効時)ため、runner未指定のSELECTはヘルパーテーブルを参照できない。
	 * 参照id集合は実行開始時点のスナップショットなので、実行中に保持期間超の行が改めて参照された場合、参照された直後に
	 * 削除され得る(窓は実行時間分。10万ユーザーで数秒)。削除されたidはuser.avatarDecorationsに残るが、
	 * UserEntityServiceは存在しないidを黙って除外するため、影響は次回アクター更新までそのユーザーのデコレーションが
	 * 表示されないことに留まる。バッチごとに現在の参照集合を再確認するとユーザーテーブル全行のjsonb展開を
	 * バッチ数分繰り返すことになり、ヘルパーテーブルで回避したはずのコストが戻るため、この競合は意図的に許容している。
	 * ローカル行(hostがnull)は管理画面で管理者が運用する対象なので、ホストマークが付かないため対象外。
	 * 保持期間内の未参照行が残ったホストは、次回以降のジョブで処理できるよう再マークする。
	 * 処理途中で失敗した場合も、完全に処理できなかったホストはセットへ戻し、次回の実行で再試行する。
	 * @returns 削除した行数
	 */
	@bindThis
	public async cleanUnusedRemoteDecorations(): Promise<number> {
		const cutoff = this.idService.gen(Date.now() - REMOTE_DECORATION_CLEANUP_RETENTION_MS);

		// 処理対象のマーク済みホストがいない場合、参照id集合のmaterialize(ユーザーテーブルの全件スキャン)をスキップする。
		// ホストのspopはこのチェックより後に走るので、ジョブが異常終了してもマーク済みホストは失われない
		if ((await this.redisClient.scard(CLEANUP_HOSTS_REDIS_KEY)) === 0) return 0;

		// 実行中に1回だけ参照id集合をmaterializeする。
		// インライン副クエリだとユーザーテーブル全スキャンがクエリごとに再実行され大規模インスタンスで破綻する(定数コメントのベンチ参照)。
		// ヘルパーテーブルは固定名なので、実行の先頭でセッション単位のadvisory lockを取り、
		// すでに別のcleanがヘルパーテーブルを作っている場合は触らずに0を返す
		const runner = this.db.createQueryRunner();
		let locked = false;
		// 固定名のヘルパーテーブルは前実行の残骸(異常終了)を冒頭のDROP/CREATEで作り直す。
		// lockを取れずに終了する経路では、同時実行中の他実行のテーブルを壊さないようDROPしない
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

			// 参照id集合をチャンク分割で展開する(単一INSERTでのstatement_timeout抵触回避)。
			// チャンクをまたいで参照されるidはヘルパーテーブルの主キーに対するON CONFLICT DO NOTHINGで重複排除する。
			// ループ中に追加されたユーザー(idは生成時刻順で末尾に積まれる)は後続チャンクで拾われる。
			let lastUserId = '';
			for (;;) {
				// チャンク境界をINSERTの前に一度だけ確定し、INSERTには同じ範囲条件(id > lastUserId AND id <= boundary)を付ける。
				// 2文がREAD COMMITTEDの別スナップショットで走るため、境界をINSERT後に求めてしまうと、
				// その間にチャンク内のユーザーが削除されたとき次の境界が未スキャンのユーザーを越えて後ろへずれ、
				// そのユーザーの参照idが集合に載らずに孤児判定で削除され得る。
				// 削除されたユーザー自身は参照を持たないので、その範囲から消えても影響しない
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

			// 処理対象ホストを先にすべて取り出してから処理する。
			// 処理中に再マークしたホストを同じ実行でspopし直すと、保持期間内の行があるホストで空回りするため
			// 再マークは全ホストの処理後にまとめて行う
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

				// 各プロセスのhost単位リモートキャッシュを無効化するため、影響hostを載せた専用イベントを発行する(行は載せない)。
				// 行ごとに発行すると1実行で最大1000万件のRedis PUBLISHになる
				if (deletedInHost > 0) this.globalEventService.publishInternalEvent('remoteAvatarDecorationsInvalidated', { host });

				// 保持期間内(取り込み処理と並行中の可能性あり)やバッチ上限で未削除の未参照行が残る場合は、
				// 次回以降のジョブで処理できるようホストを再マークする(LIMIT 1で存在確認のみ)
				const pending = await this.avatarDecorationsRepository.createQueryBuilder('decoration', runner)
					.select('decoration.id', 'id')
					.where('decoration.host = :host', { host })
					.andWhere(NOT_REFERENCED_BY_HELPER_SQL)
					.limit(1)
					.getRawMany<{ id: string }>();
				if (pending.length > 0) pendingHosts.push(host);

				// このホストは処理し終えたので、失敗時の再登録対象から外す
				const requeueIndex = requeueHosts.indexOf(host);
				if (requeueIndex !== -1) requeueHosts.splice(requeueIndex, 1);
			}

			if (pendingHosts.length > 0) await this.redisClient.sadd(CLEANUP_HOSTS_REDIS_KEY, ...pendingHosts);

			return totalDeleted;
		} finally {
			// 途中で失敗した場合、spop済みで処理しきれなかったホストをセットへ戻す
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
	 * デコレーション定義行をidをキーとするハッシュテーブルへ展開する。
	 * 展開はキャッシュを埋めるとき(hostならTTL切れ/無効化後、localなら既定30分に1回)だけ走る。
	 * 単純な配列のままにすると、pack / renderDecorations を呼ぶたびに装備数 × 定義行数をスキャンすることになる。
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

	/**
	 * 1ホストのリモート定義行だけから索引を作り、host単位のKVキャッシュに保持する。
	 * where: { host } は既存の (host, md5(rawUrl)) 式インデックスの先頭列で引ける。
	 */
	@bindThis
	private fetchHostIndex(host: string): Promise<AvatarDecorationIndex> {
		return this.remoteCacheByHost.fetch(host, async () => this.toIndex(
			await this.avatarDecorationsRepository.find({ where: { host } }),
		));
	}

	/**
	 * デコレーション定義行の変更が影響するhostのキャッシュだけを無効化する。
	 * ローカル行(hostがnull)はcacheのみ、リモート行はそのhostのエントリだけ捨てる(他のhostの索引は保持)。
	 * リモート側の無効化はこのヘルパーに集約し、host指定漏れが起きないようにする。
	 */
	@bindThis
	private invalidateDecorationCache(host: MiAvatarDecoration['host']): void {
		if (host == null) {
			this.cache.delete();
		} else {
			this.remoteCacheByHost.delete(host);
		}
	}

	/**
	 * 全ホストのリモート索引を捨てる。
	 * 影響するhostを特定できない無効化(ローリングデプロイ中の旧プロセスからのbodyなしイベント、
	 * getAll(flushCache=true) の remote系scope)でのみ使う過剰なフォールバック。
	 */
	@bindThis
	private flushAllRemoteCache(): void {
		for (const [host] of this.remoteCacheByHost.entries) {
			this.remoteCacheByHost.delete(host);
		}
	}

	/**
	 * 指定scopeで、渡したidを持つ定義行のみを含むハッシュテーブルを返す。
	 * 検索コストは定義行数に関わらずO(ids)なので、一部だけを引く呼び出し側は
	 * getAll()で配列を実体化せずこちらを使うこと。
	 * 未知のid(削除済みの行、別のscopeの行)は除外され、重複idは1エントリに集約する。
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
	 * scopeの全デコレーション定義行を配列として返す。
	 * 集合全体を列挙する呼び出し側(管理画面やget-avatar-decorations)向けで、
	 * 呼び出しのたびにキャッシュ済みのハッシュテーブルから新しい配列を実体化する。
	 * 一部だけを引く呼び出し側はgetDecorationsByIds()を使うこと。
	 * @deprecated remoteOnly / withRemote は非推奨。host単位のキャッシュが導入されたため、
	 * remote系scopeはキャッシュを使わず全リモート行を直接DBから実体化する(行数は無制限でコストが高い)。
	 * 本番の呼び出し箇所は local のみを使うこと。
	 */
	@bindThis
	public async getAll(scope: 'local' | 'withRemote' | 'remoteOnly', flushCache = false): Promise<MiAvatarDecoration[]> {
		if (flushCache) {
			if (scope === 'local' || scope === 'withRemote') {
				this.cache.delete();
			}
			if (scope === 'withRemote' || scope === 'remoteOnly') {
				this.flushAllRemoteCache();
			}
		}

		switch (scope) {
			case 'local':
				return Array.from((await this.fetchLocalIndex()).values());

			case 'withRemote':
				return [
					...Array.from((await this.fetchLocalIndex()).values()),
					...await this.avatarDecorationsRepository.find({ where: { host: Not(IsNull()) } }),
				];

			case 'remoteOnly':
				return await this.avatarDecorationsRepository.find({ where: { host: Not(IsNull()) } });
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
			// rawUrlの無い旧リモート行(host, rawUrlのUNIQUEインデックスではNULL行は制約対象外)へ
			// 後からURLを書き込むと、同じhostに同じURLの行が既に存在してunique_violationになり得る。
			// 呼び出し側(admin copy)はURLだけを必要とし、rawUrlの保存は次回取得時の再試行に任せて
			// 複製キーエラーだけ握りつぶす(他のエラーは従来どおり投げる)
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
