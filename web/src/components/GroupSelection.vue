<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/api';
import { useAuth } from '@/stores/auth';
import { useRace } from '@/stores/race';
import { useUi } from '@/stores/ui';
import type { Episode, RouteGroup } from '@/types';

const props = defineProps<{ episode: Episode }>();
const auth = useAuth();
const race = useRace();
const ui = useUi();
const busy = ref(false);
const selection = computed(() => props.episode.group_selection);
const pending = computed(() => props.episode.status === 'pending');
const source = computed(() => race.episodes.find(e => e.id === props.episode.group_rank_episode_id));
const next = computed(() => selection.value?.next_team_id);
const last = computed(() => selection.value?.picks.at(-1));
const oddTurn = computed(() => {
  const s = selection.value;
  return !!s && s.order.length % 2 === 1 && s.picks.length === s.order.length - 1 && next.value === s.order.at(-1);
});
const canPick = computed(() => {
  const a = race.myAssignment;
  return pending.value && !!next.value && !selection.value?.blocked &&
    (auth.isHost || (a?.episode_id === props.episode.id && a.role === 'follow' && a.team_id === next.value));
});
const groups = computed(() => (['A', 'B'] as const).map(group => {
  const picks = selection.value?.picks.filter(p => p.route_group === group) ?? [];
  const capacity = selection.value?.capacity ?? 0;
  const full = !oddTurn.value && picks.length >= capacity;
  const quota = group === 'A' ? props.episode.eliminate_a_count : props.episode.eliminate_b_count;
  return { group, picks, capacity, full, quota };
}));
const label = (id: number) => race.teamById.get(id)?.label ?? '未知队伍';

async function choose(group?: RouteGroup) {
  const teamId = group ? next.value : last.value?.team_id;
  if (!teamId || busy.value) return;
  const id = props.episode.id;
  const message = group ? `确认让「${label(teamId)}」选择 ${group} 组？` : `撤销「${label(teamId)}」的选组，让这支队伍重新选择？`;
  if (!(await ui.confirm(group ? '确认选组' : '撤销选组', message))) return;
  if (race.currentEpisode?.id !== id || (group ? next.value : last.value?.team_id) !== teamId) {
    ui.toast('选组顺序已更新，请重新确认', 'error');
    return;
  }
  busy.value = true;
  try {
    await api(`/episodes/${id}/groups`, { method: group ? 'POST' : 'DELETE', body: { teamId, group }, retries: 0 });
    ui.toast(group ? `${label(teamId)} 已选择 ${group} 组` : '已撤销最后一次选组');
  } catch (e) {
    ui.error(e);
  } finally {
    try { await race.loadEpisodes(); } catch (e) { ui.error(e); }
    busy.value = false;
  }
}
</script>

<template>
  <div v-if="selection" class="card">
    <div class="card-header">
      <span>分组赛段 · {{ selection.ready ? '选组完成' : '按名次选组' }}</span>
      <button v-if="pending && auth.isHost && last" class="btn btn-text btn-sm" :disabled="busy" @click="choose()"><Icon name="undo" size="16" />撤销最后一次选组</button>
    </div>
    <p v-if="selection.blocked && pending" class="alert alert-warning">{{ selection.blocked }}</p>
    <template v-else-if="pending && next">
      <p class="mb-1">轮到 <strong>{{ label(next) }}</strong> 选组<span v-if="oddTurn">，两组已平分，最后一队可以任选一组</span></p>
      <p v-if="selection.order.length" class="text-xs text-gray mb-2">按 {{ source?.code }} 结算名次依次选择　{{ selection.order.map(id => race.teamById.get(id)?.code).join(' → ') }}</p>
    </template>
    <div class="grid grid-2">
      <div v-for="g in groups" :key="g.group" class="group-roster">
        <div class="flex-between">
          <strong>{{ g.group }} 组</strong>
          <span class="text-sm text-gray">{{ g.picks.length }}{{ !selection.ready && !oddTurn ? ' / ' + g.capacity : '' }} 队 · 淘汰 {{ g.quota }} 队</span>
        </div>
        <div class="text-sm mt-1">
          <span v-if="!g.picks.length" class="text-gray">暂无队伍</span>
          <span v-for="(pick, i) in g.picks" :key="pick.team_id">{{ i ? '、' : '' }}{{ label(pick.team_id) }}{{ pick.is_odd ? '（末队）' : '' }}</span>
        </div>
        <button v-if="canPick" class="btn btn-sm mt-2" :disabled="busy || g.full" @click="choose(g.group)">{{ g.full ? g.group + ' 组已满' : '选择 ' + g.group + ' 组' }}</button>
      </div>
    </div>
    <p v-if="episode.odd_eliminate_rank && (selection.order.length % 2 || !selection.order.length)" class="text-xs text-gray mt-2">
      奇数队的最后一队在组内排第 {{ episode.odd_eliminate_rank }} 名或更靠后时额外淘汰，已占本组淘汰名额时只计一次。
    </p>
  </div>
</template>

<style scoped>
.group-roster { background: var(--surface-2); border-radius: 12px; padding: 12px 16px; overflow-wrap: anywhere; }
</style>
