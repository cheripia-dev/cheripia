/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import type { LogBackend } from '@/logging/LogBackend.js';
import type { AccessLogRecord, LogRecord, LogRecordInput } from '@/logging/types.js';
import { LogManager } from '@/logging/LogManager.js';

function createInput(level: LogRecordInput['level'] = 'info'): LogRecordInput {
	return {
		level,
		message: 'message',
		context: [
			{ name: 'queue', color: 'red' },
			{ name: 'deliver', color: 'blue' },
		],
	};
}

/** 実行環境を固定したLogManagerと、出力確認用の関数を作成します。 */
function createManager(options: {
	quiet?: boolean;
	verbose?: boolean;
	nodeEnv?: string;
	isPrimary?: boolean;
	workerId?: number | null;
	normalizationProfile?: 'standard' | 'detailed';
	configuration?: {
		level?: 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'off';
		domains?: Record<string, 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'off'>;
		access?: {
			statusClasses?: ('2xx' | '3xx' | '4xx' | '5xx')[];
			bodies?: { request?: boolean; response?: boolean; maxBytes?: number };
		};
	};
} = {}) {
	const write = vi.fn<LogBackend['write']>();
	const writeAccess = vi.fn<(record: AccessLogRecord) => void>();
	const manager = new LogManager({ write, writeAccess }, {
		now: () => new Date('2025-01-02T03:04:05.678Z'),
		getProcessInfo: () => ({
			processId: 1234,
			isPrimary: options.isPrimary ?? true,
			workerId: options.workerId ?? null,
		}),
		isQuiet: () => options.quiet ?? false,
		isVerbose: () => options.verbose ?? false,
		getNodeEnv: () => options.nodeEnv ?? 'development',
	}, {
		normalizationProfile: options.normalizationProfile,
	});
	if (options.configuration) manager.configure(options.configuration);

	return { manager, write, writeAccess };
}

describe('LogManager dedupeKey', () => {
	test('does not register a backend with a known dedupeKey twice', () => {
		const { manager, write } = createManager();

		class CloudLikeBackend implements LogBackend {
			public readonly dedupeKey = 'cloudLike';
			public readonly records: LogRecord[] = [];
			public write(record: LogRecord): void { this.records.push(record); }
		}
		const added = new CloudLikeBackend();
		const duplicate = new CloudLikeBackend();

		manager.addBackend(added);
		manager.addBackend(duplicate);
		manager.write(createInput());

		expect(write).toHaveBeenCalledOnce();
		expect(added.records).toHaveLength(1);
		expect(duplicate.records).toHaveLength(0);
	});

	test('registers backends without a dedupeKey independently', () => {
		const { manager, write } = createManager();
		const first = vi.fn<LogBackend['write']>();
		const second = vi.fn<LogBackend['write']>();

		manager.addBackend({ write: first });
		manager.addBackend({ write: second });
		manager.write(createInput());

		expect(write).toHaveBeenCalledOnce();
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledOnce();
	});
});
