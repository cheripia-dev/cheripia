/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { channel } from '../../.storybook/fakes.js';
import MkChannelPreview from './MkChannelPreview.vue';
import type { StoryObj } from '@storybook/vue3';
export const Default = {
	render(args) {
		return {
			components: {
				MkChannelPreview,
			},
			setup() {
				return {
					args,
				};
			},
			computed: {
				props() {
					return {
						...this.args,
					};
				},
			},
			template: '<MkChannelPreview v-bind="props" />',
		};
	},
	args: {
		channel: channel(),
	},
	parameters: {
		layout: 'fullscreen',
	},
	decorators: [
		() => ({
			template: '<div style="display: flex; align-items: center; justify-content: center; height: 100vh"><div style="max-width: 700px; width: 100%; margin: 3rem"><story/></div></div>',
		}),
	],
} satisfies StoryObj<typeof MkChannelPreview>;

export const RequestPending = {
	render: Default.render,
	args: {
		// cheripia: フォローリクエストが保留中のリモートチャンネル
		channel: {
			...channel('remotechannel', 'Remote Channel'),
			host: 'remote.example.com',
			actorId: 'somechannelactorid',
			isFollowing: true,
			isLocked: true,
			hasPendingFollowRequestFromYou: true,
		},
	},
	decorators: Default.decorators,
	parameters: {
		layout: 'fullscreen',
	},
} satisfies StoryObj<typeof MkChannelPreview>;
