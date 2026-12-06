import { defineConfig, mergeConfig } from 'vitest/config';
import { getConfig } from './vite.config.js';

// NOTE: note.test.ts は upstream テストを含む丸ごとコピー（重複許容）
export default mergeConfig(getConfig(), defineConfig({
	test: {
		include: ['./test/unit-cheripia/**/*.test.ts'],
		environment: 'happy-dom',
		setupFiles: ['./test/setup.unit.ts'],
		deps: {
			optimizer: {
				web: {
					include: [
						// XXX: misskey-dev/browser-image-resizer has no "type": "module"
						'browser-image-resizer',
					],
				},
			},
		},
		includeSource: ['src/**/*.ts'],
	},
}));
