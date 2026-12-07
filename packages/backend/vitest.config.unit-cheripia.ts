import { defineConfig, mergeConfig } from 'vitest/config';
import { baseConfig } from './vitest.config.js';

// NOTE: 以下のファイルは upstream テストを含む丸ごとコピー（重複許容）
// - entities/UserEntityService.ts
// - queue/processors/CheckModeratorsActivityProcessorService.ts
// - activitypub.ts
export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globalSetup: './test/setup.unit.ts',
			environment: './test/environment.unit.ts',
			include: ['test/unit-cheripia/**/*.ts'],
		},
	}),
);
