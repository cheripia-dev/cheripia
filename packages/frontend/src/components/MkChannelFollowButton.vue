<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<button
	class="_button"
	:class="[$style.root, { [$style.wait]: wait, [$style.active]: isFollowing || hasPendingFollowRequestFromYou, [$style.full]: full }]"
	:disabled="wait"
	@click="onClick"
>
	<template v-if="!wait">
		<template v-if="hasPendingFollowRequestFromYou && channel.isLocked">
			<span v-if="full" :class="$style.text">{{ i18n.ts.followRequestPending }}</span><i class="ti ti-hourglass-empty"></i>
		</template>
		<template v-else-if="hasPendingFollowRequestFromYou && !channel.isLocked">
			<!-- つまりリモートフォローの場合。 -->
			<span v-if="full" :class="$style.text">{{ i18n.ts.processing }}</span><MkLoading :em="true" :colored="false"/>
		</template>
		<template v-else-if="isFollowing">
			<span v-if="full" :class="$style.text">{{ i18n.ts.youFollowing }}</span><i class="ti ti-minus"></i>
		</template>
		<template v-else-if="!isFollowing && channel.isLocked">
			<span v-if="full" :class="$style.text">{{ i18n.ts.followRequest }}</span><i class="ti ti-plus"></i>
		</template>
		<template v-else>
			<span v-if="full" :class="$style.text">{{ i18n.ts.follow }}</span><i class="ti ti-plus"></i>
		</template>
	</template>
	<template v-else>
		<span v-if="full" :class="$style.text">{{ i18n.ts.processing }}</span><MkLoading :em="true" :colored="false"/>
	</template>
</button>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import * as Misskey from 'misskey-js';
import { host } from '@@/js/config.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { useStream } from '@/stream.js';
import { i18n } from '@/i18n.js';
import { pleaseLogin } from '@/utility/please-login.js';
import { prefer } from '@/preferences.js';
import { haptic } from '@/utility/haptic.js';

/** cheripia: channels/follow の ALREADY_FOLLOWING の識別子 */
const alreadyFollowingErrorId = '7db31665-651e-40c1-8e6e-28e9ad829a2d';

const props = withDefaults(defineProps<{
	channel: Misskey.entities.Channel;
	full?: boolean;
}>(), {
	full: false,
});

// cheripia: チャンネルのフォローはチャンネルアカウントのフォローとして処理されるため、
// channels API の isFollowing はフォローリクエストが保留中も true で返る。
// 表示の判別には hasPendingFollowRequestFromYou と isLocked (チャンネルアカウントの承認制) を使う。
const isFollowing = ref(props.channel.isFollowing ?? false);
const hasPendingFollowRequestFromYou = ref(props.channel.hasPendingFollowRequestFromYou ?? false);
const wait = ref(false);
const connection = useStream().useChannel('main');

function onFollowChange(user: Misskey.entities.UserDetailed): void {
	if (props.channel.actorId == null || user.id !== props.channel.actorId) return;
	isFollowing.value = user.isFollowing ?? false;
	hasPendingFollowRequestFromYou.value = user.hasPendingFollowRequestFromYou ?? false;
}

async function onClick() {
	const isLoggedIn = await pleaseLogin({
		openOnRemote: props.channel.actorId == null ? undefined : {
			type: 'lookup',
			url: `https://${host}/users/${props.channel.actorId}`,
		},
	});
	if (!isLoggedIn) return;

	wait.value = true;

	haptic();

	try {
		if (hasPendingFollowRequestFromYou.value) {
			// cheripia: 保留中のリクエストに対する unfollow はリクエストの取り消しになる
			const { canceled } = await os.confirm({
				type: 'question',
				text: i18n.tsx.cancelFollowRequestConfirm({ name: props.channel.name }),
				okText: i18n.ts.yes,
				cancelText: i18n.ts.no,
			});

			if (canceled) {
				wait.value = false;
				return;
			}

			await misskeyApi('channels/unfollow', {
				channelId: props.channel.id,
			});
			// cheripia: channels API はリクエスト保留中も isFollowing: true を返すため、
			// 取り消し後は isFollowing も戻す必要がある (unfollow は unfollow イベントを発行しない)。
			isFollowing.value = false;
			hasPendingFollowRequestFromYou.value = false;
		} else if (isFollowing.value) {
			const { canceled } = await os.confirm({
				type: 'warning',
				text: i18n.tsx.unfollowConfirm({ name: props.channel.name }),
			});

			if (canceled) {
				wait.value = false;
				return;
			}

			await misskeyApi('channels/unfollow', {
				channelId: props.channel.id,
			});
			isFollowing.value = false;
		} else {
			if (prefer.s.alwaysConfirmFollow) {
				const { canceled } = await os.confirm({
					type: 'question',
					text: i18n.tsx.followConfirm({ name: props.channel.name }),
				});

				if (canceled) {
					wait.value = false;
					return;
				}
			}

			try {
				await misskeyApi('channels/follow', {
					channelId: props.channel.id,
				});
			} catch (err) {
				// 既にフォロー済み (リクエストが保留中も含む) はそのまま状態を反映する
				const apiError = err as { id?: string };
				if (apiError.id !== alreadyFollowingErrorId) {
					throw err;
				}
			}

			// cheripia: 自動承認や既フォロー時もあるため、フォロー後の状態はサーバーに問い合わせる
			const updated = await misskeyApi('channels/show', {
				channelId: props.channel.id,
			});
			isFollowing.value = updated.isFollowing ?? false;
			hasPendingFollowRequestFromYou.value = updated.hasPendingFollowRequestFromYou ?? false;
		}
	} catch (err) {
		console.error(err);
	} finally {
		wait.value = false;
	}
}

onMounted(() => {
	connection.on('follow', onFollowChange);
	connection.on('unfollow', onFollowChange);
});

onBeforeUnmount(() => {
	connection.dispose();
});
</script>

<style lang="scss" module>
.root {
	position: relative;
	display: inline-block;
	font-weight: bold;
	color: var(--MI_THEME-accent);
	background: transparent;
	border: solid 1px var(--MI_THEME-accent);
	padding: 0;
	height: 31px;
	font-size: 16px;
	border-radius: 32px;
	background: #fff;

	&.full {
		padding: 0 8px 0 12px;
		font-size: 14px;
	}

	&:not(.full) {
		width: 31px;
	}

	&:focus-visible {
		outline-offset: 2px;
	}

	&:hover {
		//background: mix($primary, #fff, 20);
	}

	&:active {
		//background: mix($primary, #fff, 40);
	}

	&.active {
		color: var(--MI_THEME-fgOnAccent);
		background: var(--MI_THEME-accent);

		&:hover {
			background: hsl(from var(--MI_THEME-accent) h s calc(l + 10));
			border-color: hsl(from var(--MI_THEME-accent) h s calc(l + 10));
		}

		&:active {
			background: hsl(from var(--MI_THEME-accent) h s calc(l - 10));
			border-color: hsl(from var(--MI_THEME-accent) h s calc(l - 10));
		}
	}

	&.wait {
		cursor: wait !important;
		opacity: 0.7;
	}
}

.text {
	margin-right: 6px;
}
</style>
