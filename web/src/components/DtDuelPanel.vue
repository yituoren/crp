<script setup lang="ts">
import { computed, ref } from 'vue';
import { api } from '@/api';
import { useAuth } from '@/stores/auth';
import { useRace } from '@/stores/race';
import { useUi } from '@/stores/ui';
import { hasDuelQueue, type DtDuel, type Leg } from '@/types';

const props = defineProps<{ leg: Leg }>();
const race = useRace();
const auth = useAuth();
const ui = useUi();
const teamAId = ref<number | null>(null);
const teamBId = ref<number | null>(null);
const busy = ref(false);
const automatic = computed(() => hasDuelQueue(props.leg));
const manual = computed(() => !automatic.value && props.leg.type === 'DT' && !!props.leg.dt_group_duel);
const queues = computed(() => race.duelQueues.filter(q => q.leg_id === props.leg.id));
const groupName = (key: string, label: string) => key === 'FO' ? '对抗' : key === label ? key + ' 组' : key + ' 组 · ' + label;
function waitRemaining(at: string) {
  const sec = Math.max(0, Math.ceil((Date.parse(at) - auth.nowMs) / 1000));
  return sec ? `剩余 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : '等待自动通过';
}
const duels = computed(() => race.dtDuels.filter(d => d.leg_id === props.leg.id));
const canManage = computed(() => {
  if (race.currentEpisode?.id !== props.leg.episode_id) return false;
  if (auth.isAdmin) return true;
  const a = race.myAssignment;
  return race.currentEpisode.status === 'running' && (auth.isHost || (a?.episode_id === props.leg.episode_id && a.role === 'station' && a.leg_ids.includes(props.leg.id)));
});

const candidates = computed(() => {
  const busyTeams = new Set(duels.value.filter(d => d.winner_team_id === null).flatMap(d => [d.team_a_id, d.team_b_id]));
  const a = props.leg.detour_a || 'A';
  const b = props.leg.detour_b || 'B';
  return race.aliveTeams.filter(team => race.onRoute(team.id, props.leg.id)).flatMap(team => {
    const p = race.progressOf(team.id, props.leg.id);
    const choice = p?.detour_choice;
    if (!p?.arrived_at || !choice || choice === '回转' || a === b || busyTeams.has(team.id)) return [];
    const group = choice === a ? 'A' : choice === b ? 'B' : null;
    return group ? [{ value: team.id, label: `${team.label} · ${group} 组（${choice}）`, group }] : [];
  });
});
const first = computed(() => candidates.value.find(t => t.value === teamAId.value));
const opponents = computed(() => candidates.value.filter(t => t.group === first.value?.group && t.value !== teamAId.value));
const validPair = computed(() => !!first.value && opponents.value.some(t => t.value === teamBId.value));
const teamLabel = (id: number) => race.teamById.get(id)?.label ?? `队伍 #${id}`;

async function change(method: 'POST' | 'PUT' | 'DELETE', duelId?: number, body?: object) {
  if (busy.value || !canManage.value) return;
  busy.value = true;
  try {
    await api(`/legs/${props.leg.id}/dt-duels${duelId === undefined ? '' : '/' + duelId}`, { method, body, retries: 0 });
    if (method === 'POST') { teamAId.value = null; teamBId.value = null; }
  } catch (e) { ui.error(e); }
  // A conflicting edit or lost response may already have changed the standings.
  try { await race.loadProgress(); }
  catch (e) { ui.error(e); }
  finally { busy.value = false; }
}
async function recordWinner(d: DtDuel, id: number) {
  if (id === d.winner_team_id) return;
  if (d.winner_team_id !== null && !(await ui.confirm('更正胜方', `将胜方由「${teamLabel(d.winner_team_id)}」改为「${teamLabel(id)}」？`))) return;
  await change('PUT', d.id, { winnerTeamId: id, previousWinnerTeamId: d.winner_team_id });
}
async function remove(d: DtDuel) {
  if (await ui.confirm('撤销对局', `撤销「${teamLabel(d.team_a_id)}」与「${teamLabel(d.team_b_id)}」的这场对决？`, { danger: true, okText: '撤销' })) {
    await change('DELETE', d.id);
  }
}
</script>

<template>
  <section v-if="automatic || manual || duels.length" class="card">
    <div class="card-header">{{ leg.type === 'FO' ? '对抗' : '组内对决' }}</div>
    <template v-if="automatic">
      <p class="text-sm text-gray">胜方通过，败方等待下一队。末队等待 {{ leg.duel_wait_min }} 分钟后自动通过。</p>
      <div v-for="q in queues" :key="q.group_key" class="queue">
        <strong>{{ groupName(q.group_key, q.group_label) }}</strong>
        <div v-if="q.pass_at && q.last_team_id" class="text-sm">末队 {{ teamLabel(q.last_team_id) }} · {{ waitRemaining(q.pass_at) }}</div>
        <div v-else class="text-sm text-gray">{{ q.team_ids.length ? '等待出场：' + q.team_ids.map(teamLabel).join('、') : '暂无排队队伍' }}</div>
      </div>
    </template>
    <div v-if="manual && canManage" class="mb-2">
      <div class="flex">
        <MSelect :model-value="first?.value" outlined placeholder="选择队伍" :options="candidates" :disabled="busy"
          @update:model-value="teamAId = Number($event); teamBId = null" />
        <MSelect :model-value="validPair ? teamBId : null" outlined placeholder="选择同组对手" :options="opponents" :disabled="!first || busy"
          @update:model-value="teamBId = Number($event)" />
        <button class="btn btn-sm" :disabled="!validPair || busy" @click="change('POST', undefined, { teamAId, teamBId })">安排对决</button>
      </div>
      <p v-if="!candidates.length" class="text-sm text-gray mt-1">暂无可配对队伍。队伍到达本环节并选择绕道选项后，可参加组内对决。</p>
      <p v-else-if="first && !opponents.length" class="text-sm text-gray mt-1">本组暂无可配对的对手。</p>
    </div>
    <div v-if="!duels.length" class="text-sm text-gray">暂无对局记录</div>
    <ul v-else class="dt-duels">
      <li v-for="d in duels" :key="d.id" class="flex-between">
        <div>
          <div class="text-xs text-gray">{{ groupName(d.group_key, d.group_label) }}</div>
          <strong>{{ teamLabel(d.team_a_id) }} 对 {{ teamLabel(d.team_b_id) }}</strong>
          <div class="text-sm">{{ d.winner_team_id === null ? (d.queued ? '对抗中' : '待记录胜方') : `胜方：${teamLabel(d.winner_team_id)}` }}</div>
        </div>
        <div v-if="canManage && !d.queued" class="flex">
          <MSelect :model-value="null" sm :placeholder="d.winner_team_id === null ? '记录胜方' : '更正胜方'" :disabled="busy"
            :options="[d.team_a_id, d.team_b_id].map(id => ({ value: id, label: teamLabel(id) }))" @update:model-value="recordWinner(d, Number($event))" />
          <button class="btn btn-sm btn-text btn-text-danger" :disabled="busy" @click="remove(d)">撤销</button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.queue { margin: 10px 0; }
.dt-duels { list-style: none; padding: 0; margin: 0; }
.dt-duels > li { padding: 8px 0; }
.dt-duels > li + li { border-top: 1px solid var(--gray-200); }
</style>
