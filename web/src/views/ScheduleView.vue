<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { api } from '@/api';
import { useAuth } from '@/stores/auth';
import { useRace } from '@/stores/race';
import LegTag from '@/components/LegTag.vue';
import { legName } from '@/types';
import { useUi } from '@/stores/ui';
import EpSelector from '@/components/EpSelector.vue';
import MultiSelect from '@/components/MultiSelect.vue';

const auth = useAuth();
const race = useRace();
const ui = useUi();
const ep = computed(() => race.currentEpisode);

interface RowForm { userId: number; role: 'crew' | 'follow' | 'station' | 'live'; teamId: number | ''; legIds: number[] }
const form = reactive<{ rows: RowForm[] }>({ rows: [] });

function rebuild() {
  form.rows = race.users.filter((u) => !u.disabled).map((u) => {
    const a = race.assignments.find((x) => x.user_id === u.id);
    return { userId: u.id, role: (a?.role ?? 'crew') as RowForm['role'], teamId: a?.team_id ?? '', legIds: [...(a?.leg_ids ?? [])] };
  });
}
watch(() => [race.assignments, race.users, ep.value?.id], rebuild, { immediate: true, deep: true });

const userById = computed(() => new Map(race.users.map((u) => [u.id, u])));
const roleLabel: Record<string, [string, string]> = { admin: ['管理员', 'badge-host'], host: ['主办', 'badge-host'], follow: ['跟队', 'badge-follow'], station: ['站点', 'badge-station'], live: ['直播员', 'badge-live'], crew: ['机动', 'badge-crew'] };
function displayRole(userId: number) {
  const a = race.assignments.find((x) => x.user_id === userId);
  if (a) return roleLabel[a.role]!;
  const r = userById.value.get(userId)?.role;
  return r === 'admin' ? roleLabel.admin! : r === 'host' ? roleLabel.host! : roleLabel.crew!;
}
function assignOf(userId: number) {
  return race.assignments.find((x) => x.user_id === userId) ?? null;
}
function assignText(userId: number) {
  const a = assignOf(userId);
  if (!a) return '-';
  if (a.role === 'follow') {
    const group = a.team_id ? race.routeGroups.get(a.team_id) : null;
    return (group ? `${group} 组 · ` : '') + (a.team_name ?? '?');
  }
  if (a.role === 'live') return '全赛段（只读）';
  return a.leg_ids?.length ? '' : '?';
}
/** Legs a station covers (with type, for the tags in the table) */
function stationLegs(userId: number) {
  const a = assignOf(userId);
  if (!a || a.role !== 'station') return [];
  return (a.leg_ids ?? []).map((id) => race.legById.get(id)).filter((l): l is NonNullable<typeof l> => !!l);
}
const conflicts = computed(() => {
  const seen = new Map<number, number>();
  const dup: number[] = [];
  for (const r of form.rows) if (r.role === 'follow' && r.teamId) { const n = (seen.get(Number(r.teamId)) ?? 0) + 1; seen.set(Number(r.teamId), n); if (n > 1) dup.push(Number(r.teamId)); }
  return [...new Set(dup)].map((id) => race.teamById.get(id)?.label ?? id);
});
const unassignedTeams = computed(() => race.aliveTeams.filter((t) => !form.rows.some((r) => r.role === 'follow' && Number(r.teamId) === t.id)).map((t) => t.label));

const legOptions = computed(() => (ep.value?.legs ?? []).filter((x) => x.needs_staff).map((l) => ({ value: l.id, label: legName(l), tag: l.type })));
async function save() {
  if (!ep.value) return;
  for (const r of form.rows) {
    if (r.role === 'follow' && !r.teamId) { ui.toast(`${userById.value.get(r.userId)?.displayName} 是跟队但没选队伍`, 'error'); return; }
    if (r.role === 'station' && !r.legIds.length) { ui.toast(`${userById.value.get(r.userId)?.displayName} 是站点但没选环节，至少选一个`, 'error'); return; }
  }
  try {
    await api(`/episodes/${ep.value.id}/assignments`, { method: 'PUT', body: { items: form.rows } });
    await race.loadAssignments();
    ui.toast('排班已保存并同步');
  } catch (e) { ui.error(e); }
}
async function copyPrev() {
  if (!ep.value) return;
  const idx = race.episodes.findIndex((e) => e.id === ep.value!.id);
  const prev = race.episodes[idx - 1];
  if (!prev) { ui.toast('没有上一赛段', 'error'); return; }
  if (!(await ui.confirm('复制排班', `用 ${prev.code} 的跟队安排覆盖 ${ep.value.code} 当前排班？（站点需重新指定）`))) return;
  try { await api(`/episodes/${ep.value.id}/assignments/copy-from/${prev.id}`, { method: 'POST' }); await race.loadAssignments(); ui.toast('已复制'); } catch (e) { ui.error(e); }
}
</script>

<template>
  <EpSelector />
  <div class="card card-table">
    <div class="card-header">
      <span>排班表</span>
      <div v-if="auth.isHost" class="flex">
        <button class="btn btn-tonal" @click="copyPrev"><Icon name="content_copy" size="18" />复制上一赛段跟队</button>
        <button class="btn" @click="save">保存排班</button>
      </div>
    </div>
    <div v-if="!race.users.length" class="empty-state">暂无注册幕后</div>
    <div v-else class="scroll-table">
      <table class="table sched-table">
        <thead><tr><th style="width: 22%">幕后</th><th style="width: 12%" class="c">角色</th><th style="width: 26%">分配详情</th><th v-if="auth.isHost" style="min-width: 290px" class="c">编辑</th></tr></thead>
        <tbody>
          <tr v-for="r in form.rows" :key="r.userId">
            <td><strong>{{ userById.get(r.userId)?.displayName }}</strong></td>
            <td class="c"><span class="badge" :class="displayRole(r.userId)[1]">{{ displayRole(r.userId)[0] }}</span></td>
            <td class="wrap">{{ assignText(r.userId) }}<div v-for="l in stationLegs(r.userId)" :key="l.id" class="sched-leg"><LegTag :type="l.type" /> {{ legName(l) }}</div></td>
            <td v-if="auth.isHost" class="c">
              <div class="flex" style="gap: 6px">
                <MSelect v-model="r.role" sm style="width: 96px; flex: none" :options="[{ value: 'crew', label: '机动' }, { value: 'follow', label: '跟队' }, { value: 'station', label: '站点' }, { value: 'live', label: '直播员' }]" />
                <MSelect v-if="r.role === 'follow'" v-model="r.teamId" sm style="width: 160px; max-width: 100%; flex: none" placeholder="选择队伍" :options="race.teams.map((t) => ({ value: t.id, label: `${race.routeGroups.has(t.id) ? race.routeGroups.get(t.id) + ' 组 · ' : ''}${t.label}${t.status !== 'alive' ? '（已淘汰）' : ''}` }))" />
                <MultiSelect v-else-if="r.role === 'station'" v-model="r.legIds" :options="legOptions" placeholder="选择环节（可多选）" style="width: 160px; max-width: 100%; flex: none" />
                <span v-else class="text-xs text-gray" style="width: 160px; flex: none">{{ r.role === 'live' ? '全赛段只读' : '无需分配' }}</span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="auth.isHost" class="mt-2 text-sm">
      <div v-if="conflicts.length" class="alert alert-warning">以下队伍被分配了多个跟队：{{ conflicts.join('、') }}</div>
      <div v-if="unassignedTeams.length" class="alert alert-info">尚无跟队的存活队伍：{{ unassignedTeams.join('、') }}</div>
    </div>
  </div>
</template>
