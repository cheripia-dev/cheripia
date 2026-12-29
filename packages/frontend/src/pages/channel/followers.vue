<!--
SPDX-FileCopyrightText: syuilo and misskey-project, cheripia team
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps_m">
	<section v-if="canManage && channel.isLocked" class="_gaps">
		<div :class="$style.sectionTitle"><i class="ti ti-user-clock ti-fw"></i><span>{{ i18n.ts._channel.pendingFollowers }}</span></div>
		<MkPagination :paginator="requestsPaginator">
			<template #empty><MkResult type="empty" :text="i18n.ts.noFollowRequests"/></template>
			<template #default="{ items }">
				<div class="_gaps">
					<div v-for="req in items" :key="req.id" class="_panel" :class="$style.user">
						<MkAvatar :class="$style.avatar" :user="req.follower" indicator link preview/>
						<div :class="$style.body">
							<div :class="$style.name">
								<MkA v-user-preview="req.follower.id" :class="$style.nameLink" :to="userPage(req.follower)"><MkUserName :user="req.follower"/></MkA>
								<p :class="$style.acct">@{{ acct(req.follower) }}</p>
							</div>
							<div :class="$style.commands">
								<MkButton rounded primary @click="accept(req.follower)"><i class="ti ti-check"></i> {{ i18n.ts.accept }}</MkButton>
								<MkButton rounded danger @click="reject(req.follower)"><i class="ti ti-x"></i> {{ i18n.ts.reject }}</MkButton>
							</div>
						</div>
					</div>
				</div>
			</template>
		</MkPagination>
	</section>

	<MkRemoteCaution v-if="remoteUrl != null" :href="remoteUrl"/>

	<section class="_gaps">
		<div :class="$style.sectionTitle"><i class="ti ti-users ti-fw"></i><span>{{ i18n.ts.followers }}</span></div>
		<!-- actorId が無い旧チャンネルはフォロワーが存在しないのと同じなので API を呼ばず空を表示する -->
		<MkPagination v-if="channel.actorId" :paginator="followersPaginator">
			<template #empty><MkResult type="empty" :text="i18n.ts._channel.noFollowers"/></template>
			<template #default="{ items }">
				<div class="_gaps">
					<div v-for="following in items" :key="following.id" class="_panel" :class="$style.user">
						<MkAvatar :class="$style.avatar" :user="following.follower!" indicator link preview/>
						<div :class="$style.body">
							<div :class="$style.name">
								<MkA v-user-preview="following.follower!.id" :class="$style.nameLink" :to="userPage(following.follower!)"><MkUserName :user="following.follower!"/></MkA>
								<p :class="$style.acct">@{{ acct(following.follower!) }}</p>
							</div>
							<div v-if="canManage" :class="$style.commands">
								<MkButton rounded danger @click="remove(following.follower!)"><i class="ti ti-user-minus"></i> {{ i18n.ts._channel.removeFollower }}</MkButton>
							</div>
						</div>
					</div>
				</div>
			</template>
		</MkPagination>
		<MkResult v-else type="empty" :text="i18n.ts._channel.noFollowers"/>
	</section>
</div>
</template>

<script lang="ts" setup>
import { computed, markRaw, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import { acct, userPage } from '@@/js/user.js';
import MkRemoteCaution from '@/components/MkRemoteCaution.vue';
import MkPagination from '@/components/MkPagination.vue';
import MkButton from '@/components/MkButton.vue';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { i18n } from '@/i18n.js';
import { $i, iAmModerator } from '@/i.js';
import { Paginator } from '@/utility/paginator.js';

const props = defineProps<{
	channel: Misskey.entities.Channel;
}>();

const canManage = computed(() => {
	if (props.channel.host != null) return false;
	if ($i == null) return false;
	return $i.id === props.channel.userId || iAmModerator;
});

// リモートチャンネルのフォロワー情報は不完全なため、リモートインスタンス上のチャンネルアクターのプロフィールページへのリンクを出す
// 取得に失敗した場合は補助機能なのでリンクを出さないままにする (リトライしない)
const remoteUrl = ref<string | null>(null);

watch([() => props.channel.host, () => props.channel.actorId], async ([host, actorId], _old, onCleanup) => {
	remoteUrl.value = null;
	if (host == null || actorId == null) return;
	let canceled = false;
	onCleanup(() => { canceled = true; });
	const actor = await misskeyApi('users/show', { userId: actorId }).catch(() => null);
	if (canceled) return;
	remoteUrl.value = actor?.url ?? actor?.uri ?? null;
}, { immediate: true });

const requestsPaginator = markRaw(new Paginator('channels/followers/requests', {
	limit: 10,
	computedParams: computed(() => ({ channelId: props.channel.id })),
}));

const followersPaginator = markRaw(new Paginator('users/followers', {
	limit: 20,
	computedParams: computed(() => ({ userId: props.channel.actorId! })),
}));

async function reloadAll(): Promise<void> {
	await Promise.all([
		requestsPaginator.reload(),
		// actorId が無いチャンネルはフォロワー一覧を持たないため、失敗リクエストを飛ばさないようガードする
		props.channel.actorId ? followersPaginator.reload() : Promise.resolve(),
	]);
}

async function accept(user: Misskey.entities.UserLite): Promise<void> {
	await os.apiWithDialog('channels/followers/accept', { channelId: props.channel.id, userId: user.id });
	await reloadAll();
}

async function reject(user: Misskey.entities.UserLite): Promise<void> {
	const { canceled } = await os.confirm({
		type: 'question',
		text: i18n.tsx.rejectFollowRequestConfirm({ name: user.name || user.username }),
	});

	if (canceled) return;

	await os.apiWithDialog('channels/followers/reject', { channelId: props.channel.id, userId: user.id });
	await reloadAll();
}

async function remove(user: Misskey.entities.UserLite): Promise<void> {
	const { canceled } = await os.confirm({
		type: 'warning',
		text: i18n.tsx._channel.removeFollowerConfirm({ name: user.name || user.username }),
	});

	if (canceled) return;

	await os.apiWithDialog('channels/followers/remove', { channelId: props.channel.id, userId: user.id });
	await reloadAll();
}
</script>

<style lang="scss" module>
.sectionTitle {
	display: flex;
	align-items: center;
	gap: 6px;
	font-weight: bold;
}

.user {
	display: flex;
	padding: 16px;

	> .avatar {
		display: block;
		flex-shrink: 0;
		margin: 0 12px 0 0;
		width: 42px;
		height: 42px;
		border-radius: 8px;
	}

	> .body {
		display: flex;
		width: calc(100% - 54px);
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;

		> .name {
			flex: 1 1 50%;
			min-width: 0;

			> .nameLink,
			> .acct {
				display: block;
				white-space: nowrap;
				text-overflow: ellipsis;
				overflow: hidden;
				margin: 0;
			}

			> .nameLink {
				line-height: 24px;
			}

			> .acct {
				line-height: 16px;
				opacity: 0.7;
			}
		}

		> .commands {
			display: flex;
			gap: 8px;
		}
	}
}
</style>
