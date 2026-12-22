/*
 * SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import { describe, expect, test, vi } from 'vitest';
import { Response } from 'node-fetch';
import type * as Redis from 'ioredis';
import type { Config } from '@/config.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import {
	emojis,
	emojisMany,
	fetch_remote_api,
	fetch_remote_emojis,
	MAX_REMOTE_API_RESPONSE_SIZE,
	MAX_REMOTE_EMOJI_COUNT,
	MAX_REMOTE_EMOJI_NAME_LENGTH,
	MAX_REMOTE_EMOJI_RESPONSE_SIZE,
	MAX_REMOTE_EMOJI_URL_LENGTH,
} from '@/misc/remote-api-utils.js';

const config = { userAgent: 'test-user-agent' } as Config;

function createHttpRequestStub(payload: unknown) {
	const send = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
		headers: { 'Content-Type': 'application/json' },
	}));
	return {
		httpRequestService: { send } as unknown as HttpRequestService,
		send,
	};
}

function createRedisStub(value: string | null) {
	const set = vi.fn();
	const expire = vi.fn();
	const exec = vi.fn().mockResolvedValue([]);
	const pipeline = vi.fn().mockReturnValue({ set, expire, exec });
	const get = vi.fn().mockResolvedValue(value);
	const del = vi.fn().mockResolvedValue(1);
	return {
		redis: { get, pipeline, del } as unknown as Redis.Redis,
		get,
		pipeline,
		set,
		expire,
		exec,
		del,
	};
}

describe('fetch_remote_emojis', () => {
	test('stores only valid https emoji entries and bounds the response size', async () => {
		const longName = 'n'.repeat(MAX_REMOTE_EMOJI_NAME_LENGTH + 1);
		const longUrl = 'https://example.com/' + 'a'.repeat(MAX_REMOTE_EMOJI_URL_LENGTH);
		const { httpRequestService, send } = createHttpRequestStub({
			emojis: [
				{ name: 'valid', url: 'https://example.com/valid.png' },
				{ name: 'attacker', url: '/flush' },
				{ name: 'javascript', url: 'javascript:alert(1)' },
				{ name: 'empty-host', url: 'https://' },
				{ name: 'userinfo', url: 'https://user:pass@example.com/a.png' },
				{ name: longName, url: 'https://example.com/long-name.png' },
				{ name: 'long-url', url: longUrl },
				{ name: 'not-string-url', url: 42 },
			],
		});
		const { redis, set, expire } = createRedisStub(null);

		const result = await fetch_remote_emojis(config, httpRequestService, redis, 'remote.example');

		expect([...result.entries()]).toEqual([
			['valid', 'https://example.com/valid.png'],
		]);
		expect(result.has('attacker')).toBe(false);
		expect(result.has('javascript')).toBe(false);
		expect(result.has('empty-host')).toBe(false);
		expect(result.has('userinfo')).toBe(false);
		expect(result.has(longName)).toBe(false);
		expect(result.has('long-url')).toBe(false);
		expect(result.has('not-string-url')).toBe(false);

		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith('https://remote.example/api/emojis', expect.objectContaining({
			method: 'GET',
		}));
		const sendOptions = send.mock.calls[0][1] as { size: number };
		expect(sendOptions.size).toBe(MAX_REMOTE_EMOJI_RESPONSE_SIZE);
		expect(MAX_REMOTE_EMOJI_RESPONSE_SIZE).toBe(30 * 1024 * 1024);
		expect(MAX_REMOTE_EMOJI_COUNT).toBe(100000);

		expect(set).toHaveBeenCalledTimes(1);
		expect(JSON.parse(set.mock.calls[0][1] as string)).toEqual({
			valid: 'https://example.com/valid.png',
		});
		expect(expire).toHaveBeenCalledWith('emojis:remote.example', 60 * 60);
	});

	test('validates an existing cached value', async () => {
		const { httpRequestService, send } = createHttpRequestStub({ emojis: [] });
		const { redis, pipeline } = createRedisStub(JSON.stringify({
			valid: 'https://example.com/valid.png',
			attacker: '/flush',
			javascript: 'javascript:alert(1)',
		}));

		const result = await fetch_remote_emojis(config, httpRequestService, redis, 'remote.example');

		expect([...result.entries()]).toEqual([
			['valid', 'https://example.com/valid.png'],
		]);
		expect(result.has('attacker')).toBe(false);
		expect(result.has('javascript')).toBe(false);
		expect(send).not.toHaveBeenCalled();
		expect(pipeline).not.toHaveBeenCalled();
	});
});

describe('emojis', () => {
	test('filters invalid URLs even if they are present in the cache', async () => {
		const { httpRequestService } = createHttpRequestStub({ emojis: [] });
		const { redis } = createRedisStub(JSON.stringify({
			valid: 'https://example.com/valid.png',
			attacker: '/flush',
			javascript: 'javascript:alert(1)',
		}));

		const result = await emojis(config, httpRequestService, redis, 'remote.example', ':valid: :attacker: :javascript:');

		expect(result).toEqual({
			valid: 'https://example.com/valid.png',
		});
	});

	test('skips Redis and HTTP calls when text contains no emoji codes or is non-string', async () => {
		const { httpRequestService, send } = createHttpRequestStub({
			emojis: [{ name: 'valid', url: 'https://example.com/valid.png' }],
		});
		const { redis, get } = createRedisStub(null);

		expect(await emojis(config, httpRequestService, redis, 'remote.example', 'hello world')).toEqual({});
		expect(await emojis(config, httpRequestService, redis, 'remote.example', 'time 12:34:56 and https://example.com:8080/path')).toEqual({});
		expect(await emojis(config, httpRequestService, redis, 'remote.example', 12345 as unknown as string)).toEqual({});
		expect(get).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	test('resolves adjacent, underscore-bounded, plus/minus, and mixed-case emoji names without matching prototype keys', async () => {
		const { httpRequestService } = createHttpRequestStub({ emojis: [] });
		const { redis } = createRedisStub(JSON.stringify({
			foo: 'https://example.com/foo.png',
			'+1': 'https://example.com/plus1.png',
			'bar-baz': 'https://example.com/bar-baz.png',
			FooBar: 'https://example.com/foobar.png',
		}));

		const result = await emojis(
			config,
			httpRequestService,
			redis,
			'remote.example',
			'こんにちは:foo::+1: _:bar-baz:_ :FooBar: :constructor: :__proto__:',
		);

		expect(result).toEqual({
			foo: 'https://example.com/foo.png',
			'+1': 'https://example.com/plus1.png',
			'bar-baz': 'https://example.com/bar-baz.png',
			FooBar: 'https://example.com/foobar.png',
		});
	});
});

describe('emojisMany', () => {
	test('skips Redis and HTTP calls when none of the texts contain emoji codes', async () => {
		const { httpRequestService, send } = createHttpRequestStub({ emojis: [] });
		const { redis, get } = createRedisStub(null);

		const result = await emojisMany(config, httpRequestService, redis, 'remote.example', [
			'plain text',
			null,
			123,
			'12:34:56',
		]);

		expect(result).toEqual([{}, {}, {}, {}]);
		expect(get).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	test('fetches cached emojis only once across multiple texts', async () => {
		const { httpRequestService, send } = createHttpRequestStub({ emojis: [] });
		const { redis, get } = createRedisStub(JSON.stringify({
			a: 'https://example.com/a.png',
			b: 'https://example.com/b.png',
			bad: 'javascript:alert(1)',
		}));

		const result = await emojisMany(config, httpRequestService, redis, 'remote.example', [
			'first :a:',
			'no emoji here',
			'second :b: :bad:',
		]);

		expect(result).toEqual([
			{ a: 'https://example.com/a.png' },
			{},
			{ b: 'https://example.com/b.png' },
		]);
		expect(get).toHaveBeenCalledTimes(1);
		expect(send).not.toHaveBeenCalled();
	});
});

describe('fetch_remote_api', () => {
	test('bounds the response size', async () => {
		const { httpRequestService, send } = createHttpRequestStub({ ok: true });

		await fetch_remote_api(config, httpRequestService, 'remote.example', '/api/users/clips', { limit: 10 });

		expect(send).toHaveBeenCalledTimes(1);
		const sendOptions = send.mock.calls[0][1] as { size: number; method: string };
		expect(sendOptions.method).toBe('POST');
		expect(sendOptions.size).toBeLessThanOrEqual(MAX_REMOTE_API_RESPONSE_SIZE);
	});
});

describe('fetch_remote_emojis cache and deduplication', () => {
	test('discards a non-object cached JSON value and refetches', async () => {
		const { httpRequestService, send } = createHttpRequestStub({
			emojis: [{ name: 'valid', url: 'https://example.com/valid.png' }],
		});
		const { redis, del } = createRedisStub('[]');

		const result = await fetch_remote_emojis(config, httpRequestService, redis, 'remote.example');

		expect(del).toHaveBeenCalledWith('emojis:remote.example');
		expect(send).toHaveBeenCalledTimes(1);
		expect(result.get('valid')).toBe('https://example.com/valid.png');
	});

	test('deduplicates concurrent HTTP fetches for the same host', async () => {
		let resolveResponse!: (res: Response) => void;
		const send = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => {
			resolveResponse = resolve;
		}));
		const httpRequestService = { send } as unknown as HttpRequestService;
		const { redis } = createRedisStub(null);

		const p1 = fetch_remote_emojis(config, httpRequestService, redis, 'concurrent.example');
		const p2 = fetch_remote_emojis(config, httpRequestService, redis, 'concurrent.example');

		await vi.waitFor(() => {
			expect(send).toHaveBeenCalledTimes(1);
		});
		resolveResponse(new Response(JSON.stringify({
			emojis: [{ name: 'ok', url: 'https://example.com/ok.png' }],
		}), { headers: { 'Content-Type': 'application/json' } }));

		const [r1, r2] = await Promise.all([p1, p2]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(r1.get('ok')).toBe('https://example.com/ok.png');
		expect(r2.get('ok')).toBe('https://example.com/ok.png');
	});
});
