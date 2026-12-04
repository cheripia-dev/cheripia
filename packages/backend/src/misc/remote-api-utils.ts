/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, yojo-art team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import Redis from 'ioredis';
import type { Config } from '@/config.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { checkHttps } from '@/misc/check-https.js';
import { MiUser } from '@/models/User.js';

export const MAX_REMOTE_API_RESPONSE_SIZE = 4 * 1024 * 1024;
export const MAX_REMOTE_EMOJI_RESPONSE_SIZE = 30 * 1024 * 1024;
export const MAX_REMOTE_EMOJI_COUNT = 100000;
export const MAX_REMOTE_EMOJI_NAME_LENGTH = 128;
export const MAX_REMOTE_EMOJI_URL_LENGTH = 2048;

const REMOTE_EMOJI_CODE_REGEXP = /(?<=^|[^a-z0-9]):([a-z0-9_+-]+):(?=$|[^a-z0-9])/gi;
const inFlightEmojiFetches = new Map<string, Promise<Map<string, string>>>();

export type FetchRemoteApiOpts = {
	/** リモートで割り当てられているid */
	userId?: string,
	limit?: number,
	sinceId?: string,
	untilId?: string,
};

function isValidRemoteEmojiUrl(url: string): boolean {
	if (!checkHttps(url)) return false;
	try {
		const parsed = new URL(url);
		const isAllowedProtocol = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && process.env.NODE_ENV !== 'production');
		return isAllowedProtocol && parsed.hostname !== '' && parsed.username === '' && parsed.password === '';
	} catch {
		return false;
	}
}

function isValidRemoteEmojiEntry(entry: unknown): entry is { name: string, url: string } {
	if (typeof entry !== 'object' || entry === null) return false;
	const { name, url } = entry as { name?: unknown, url?: unknown };
	if (typeof name !== 'string' || name.length < 1 || name.length > MAX_REMOTE_EMOJI_NAME_LENGTH) return false;
	if (typeof url !== 'string' || url.length < 1 || url.length > MAX_REMOTE_EMOJI_URL_LENGTH) return false;
	return isValidRemoteEmojiUrl(url);
}

function parseRemoteEmojis(entries: unknown): Map<string, string> {
	const parsed = new Map<string, string>();
	if (!Array.isArray(entries)) return parsed;
	// 巨大な配列でも走査量を固定する。重複や不正エントリもこの上限に含める。
	const max = Math.min(entries.length, MAX_REMOTE_EMOJI_COUNT);
	for (let i = 0; i < max; i++) {
		const entry = entries[i];
		if (!isValidRemoteEmojiEntry(entry)) continue;
		parsed.set(entry.name, entry.url);
	}
	return parsed;
}

function extractRemoteEmojiNames(text: unknown): Set<string> {
	const names = new Set<string>();
	if (typeof text !== 'string' || text.length === 0) return names;
	for (const match of text.matchAll(REMOTE_EMOJI_CODE_REGEXP)) {
		const name = match[1];
		if (name.length <= MAX_REMOTE_EMOJI_NAME_LENGTH) {
			names.add(name);
		}
	}
	return names;
}

function parseCachedEmojiRecord(cacheValue: string): Record<string, unknown> | null {
	try {
		const cached: unknown = JSON.parse(cacheValue);
		if (typeof cached !== 'object' || cached === null || Array.isArray(cached)) {
			return null;
		}
		return cached as Record<string, unknown>;
	} catch {
		return null;
	}
}

function pickValidCachedEmojis(
	cached: Record<string, unknown>,
	onlyNames: ReadonlySet<string>,
): Map<string, string> {
	const parsed = new Map<string, string>();
	for (const name of onlyNames) {
		if (!Object.hasOwn(cached, name)) continue;
		const entry = { name, url: cached[name] };
		if (isValidRemoteEmojiEntry(entry)) {
			parsed.set(entry.name, entry.url);
		}
	}
	return parsed;
}

export async function emojis(
	config: Config,
	httpRequestService: HttpRequestService,
	redisForRemoteApis: Redis.Redis,
	host: string,
	text: string,
):Promise<{ [k: string]: string }> {
	const candidateNames = extractRemoteEmojiNames(text);
	if (candidateNames.size === 0) {
		return {};
	}
	const result = new Map<string, string>();
	let remote_emojis: Map<string, string>;
	try {
		remote_emojis = await fetch_remote_emojis(config, httpRequestService, redisForRemoteApis, host, candidateNames);
	} catch {
		// 絵文字の取得失敗でノート/Clip 全体の表示を失敗させない
		return {};
	}
	for (const key of candidateNames) {
		const value = remote_emojis.get(key);
		if (value !== undefined && isValidRemoteEmojiUrl(value)) {
			result.set(key, value);
		}
	}
	return Object.fromEntries(result);
}

export async function emojisMany(
	config: Config,
	httpRequestService: HttpRequestService,
	redisForRemoteApis: Redis.Redis,
	host: string,
	texts: readonly unknown[],
):Promise<{ [k: string]: string }[]> {
	const perTextNames = texts.map(text => extractRemoteEmojiNames(text));
	const allNames = new Set<string>();
	for (const names of perTextNames) {
		for (const name of names) {
			allNames.add(name);
		}
	}
	if (allNames.size === 0) {
		return texts.map(() => ({}));
	}
	let remote_emojis: Map<string, string>;
	try {
		remote_emojis = await fetch_remote_emojis(config, httpRequestService, redisForRemoteApis, host, allNames);
	} catch {
		return texts.map(() => ({}));
	}
	return perTextNames.map(names => {
		if (names.size === 0) return {};
		const result = new Map<string, string>();
		for (const key of names) {
			const value = remote_emojis.get(key);
			if (value !== undefined && isValidRemoteEmojiUrl(value)) {
				result.set(key, value);
			}
		}
		return Object.fromEntries(result);
	});
}

export async function fetch_remote_emojis(
	config: Config,
	httpRequestService: HttpRequestService,
	redisForRemoteApis: Redis.Redis,
	host: string,
	onlyNames?: ReadonlySet<string>,
):Promise<Map<string, string>> {
	const cache_key = 'emojis:' + host;
	const cache_value = await redisForRemoteApis.get(cache_key);
	if (cache_value !== null) {
		//ステータス格納
		if (cache_value.startsWith('__')) {
			if (cache_value === '__SKIP_FETCH') return new Map();
			//未定義のステータス
			return new Map();
		}
		const cached = parseCachedEmojiRecord(cache_value);
		if (cached !== null) {
			if (onlyNames !== undefined) {
				return pickValidCachedEmojis(cached, onlyNames);
			}
			return parseRemoteEmojis(Object.entries(cached).map(([name, url]) => ({ name, url })));
		}
		await redisForRemoteApis.del(cache_key).catch(() => {});
	}
	const existingFetch = inFlightEmojiFetches.get(host);
	if (existingFetch !== undefined) {
		return await existingFetch;
	}
	const url = 'https://' + host + '/api/emojis';
	const fetchPromise = (async () => {
		try {
			const res = await httpRequestService.send(url, {
				method: 'GET',
				headers: {
					Accept: 'application/json',
					'User-Agent': config.userAgent,
				},
				timeout: 30 * 1000,
				size: MAX_REMOTE_EMOJI_RESPONSE_SIZE,
			});
			const text = await res.text();
			const parsed = parseRemoteEmojis(JSON.parse(text)?.emojis);
			const redisPipeline = redisForRemoteApis.pipeline();
			redisPipeline.set(cache_key, JSON.stringify(Object.fromEntries(parsed)));
			redisPipeline.expire(cache_key, 60 * 60);
			await redisPipeline.exec();
			return parsed;
		} catch {
			// 失敗を短時間キャッシュして、同一ホストへの連続リクエストを抑える
			try {
				const redisPipeline = redisForRemoteApis.pipeline();
				redisPipeline.set(cache_key, '__SKIP_FETCH');
				redisPipeline.expire(cache_key, 5 * 60);
				await redisPipeline.exec();
			} catch {
				// ignore
			}
			return new Map<string, string>();
		}
	})().finally(() => {
		inFlightEmojiFetches.delete(host);
	});
	inFlightEmojiFetches.set(host, fetchPromise);
	return await fetchPromise;
}
export async function fetch_remote_api(
	config: Config, httpRequestService: HttpRequestService, host: string, endpoint: string, opts: FetchRemoteApiOpts,
) {
	const url = 'https://' + host + endpoint;
	const sinceIdRemote = opts.sinceId ? opts.sinceId.split('@')[0] : undefined;
	const untilIdRemote = opts.untilId ? opts.untilId.split('@')[0] : undefined;
	const res = await httpRequestService.send(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json; charset=utf-8',
			'User-Agent': config.userAgent,
		},
		body: JSON.stringify({
			userId: opts.userId,
			limit: opts.limit,
			sinceId: sinceIdRemote,
			untilId: untilIdRemote,
		}),
		timeout: 30 * 1000,
		size: MAX_REMOTE_API_RESPONSE_SIZE,
	});
	return await res.text();
}
/** userがリモートで割り当てられているidを取得 */
export async function fetch_remote_user_id(
	config:Config,
	httpRequestService: HttpRequestService,
	redisForRemoteApis: Redis.Redis,
	user:MiUser,
) {
	//ローカルのIDからリモートのIDを割り出す
	const cache_key = 'remote-userId:' + user.id;
	const id = await redisForRemoteApis.get(cache_key);
	if (id !== null) {
		if (id === '__NOT_MISSKEY') {
			return null;
		}
		if (id === '__INTERVAL') {
			return null;
		}
		//アクセス時に有効期限を更新
		redisForRemoteApis.expire(cache_key, 7 * 24 * 60 * 60);
		return id;
	}
	try {
		const url = 'https://' + user.host + '/api/users/show';
		const res = await httpRequestService.send(url, {
			method: 'POST',
			headers: {
				'User-Agent': config.userAgent,
				'Content-Type': 'application/json; charset=utf-8',
			},
			body: JSON.stringify({
				username: user.username,
			}),
			timeout: 30 * 1000,
			size: MAX_REMOTE_API_RESPONSE_SIZE,
		});
		const text = await res.text();
		const json = JSON.parse(text);
		if (json.id != null) {
			const redisPipeline = redisForRemoteApis.pipeline();
			redisPipeline.set(cache_key, json.id);
			//キャッシュ期限1週間
			redisPipeline.expire(cache_key, 7 * 24 * 60 * 60);
			await redisPipeline.exec();
			return json.id as string;
		}
	} catch {
		const redisPipeline = redisForRemoteApis.pipeline();
		redisPipeline.set(cache_key, '__INTERVAL');
		redisPipeline.expire(cache_key, 60 * 60);
		await redisPipeline.exec();
	}
	return null;
}
