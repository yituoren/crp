<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useAuth } from '@/stores/auth';
import { useRace } from '@/stores/race';
import { fmtTime, fmtTimeSec, fmtDurMs, fmtPenMin } from '@/utils/time';
import { legName, endLabel, startLabel, hasStart, typeCode, hasDuelQueue, type Leg, type LegType, type Team } from '@/types';
import { exportProgressXlsx, type ExportCell, type ExportGroup, type ExportRow } from '@/utils/progressExport';
import { useUi } from '@/stores/ui';
import EpSelector from '@/components/EpSelector.vue';
import LegTag from '@/components/LegTag.vue';
import PenaltyPanel from '@/components/PenaltyPanel.vue';
import TeamStatus from '@/components/TeamStatus.vue';

const auth = useAuth();
const race = useRace();
const ep = computed(() => race.currentEpisode);
const groupFilter = ref('');
watch([() => ep.value?.id, () => ep.value?.grouped], () => { groupFilter.value = ''; });
const allLegs = computed(() => {
  const list = ep.value?.legs ?? [];
  return groupFilter.value && ep.value?.grouped ? list.filter(l => l.route_group === groupFilter.value || l.type === 'PS') : list;
});
/** Matrix column groups: side quests join the main leg's group instead of forming their own */
const legs = computed(() => allLegs.value.filter((l) => l.type !== 'SQ'));
const branchOf = (l: { id: number }) => { const i = allLegs.value.findIndex((x) => x.id === l.id); const n = allLegs.value[i + 1]; return n && n.type === 'SQ' ? n : null; };

// durations of running legs use the app clock (server time, every second)
const now = computed(() => auth.nowMs);

/** Time spent on the side quest (subtracted from the main leg): actual when ended, otherwise until now (or the main leg's end) */
function branchElapsed(teamId: number, legId: number, mainEndMs: number | null): number {
  const br = branchOf({ id: legId }); if (!br) return 0;
  const bp = race.progressOf(teamId, br.id); if (!bp?.arrived_at) return 0;
  const s = new Date(bp.arrived_at).getTime();
  const e = bp.completed_at ? new Date(bp.completed_at).getTime() : (mainEndMs ?? now.value);
  return Math.max(0, e - s);
}
/** A twist effect (missile) in force on this leg, or penalties waited out here (sudden death): its start time shows in red */
function hitTitle(teamId: number, legId: number) {
  // a reflected effect's source is the team that reflected it
  const lines = race.effectsOn(teamId, legId).map((e) => `${e.item_name}${e.reflected_from_id ? '（被反弹）' : ''}：来自 ${e.source_name}，原地等待 ${e.wait_min} 分钟`);
  const p = race.progressOf(teamId, legId);
  if (p?.settle_min && p.arrived_at) lines.push(`结算前面环节的补时罚时：${fmtTime(p.arrived_at)} 到达，原地等待 ${fmtDurMs(p.settle_min * 60000)}`);
  return lines.join('\n');
}
/** Durations include the penalties and credits recorded on the leg itself */
function penTitle(teamId: number, legId: number) {
  const m = race.legPenalty(teamId, legId);
  return m ? `含本环节${m > 0 ? '罚时' : '补时'} ${fmtDurMs(Math.abs(m) * 60000)}` : '';
}
/** A 回转 sent the team back to this detour: its new completion time shows in red */
function uturnTitle(teamId: number, legId: number) {
  const e = race.uturnOn(teamId, legId);
  return e ? `${e.item_name}：来自 ${e.source_name}（${e.note}）` : '';
}
type MxCell = { start: string; end: string; dur: string; cls: string; ms?: number };
function cell(teamId: number, legId: number, single: boolean, isPs = false): MxCell {
  const p = race.progressOf(teamId, legId);
  // single-column legs only look at the end time (completed_at)
  if (single) return p?.completed_at ? { start: (isPs ? fmtTimeSec : fmtTime)(p.completed_at), end: '-', dur: '-', cls: 'mx-done' } : { start: '-', end: '-', dur: '-', cls: '' };
  if (!p || !p.arrived_at) return { start: '-', end: p?.completed_at ? fmtTime(p.completed_at) : '-', dur: '-', cls: p?.completed_at ? 'mx-done' : '' };
  // the task start: after a twist wait and the penalties settled here
  const start = race.taskStart(teamId, legId)!;
  const startMs = new Date(start).getTime();
  const pen = race.legPenalty(teamId, legId) * 60000;
  if (p.completed_at) { const endMs = new Date(p.completed_at).getTime(); const ms = endMs - startMs - branchElapsed(teamId, legId, endMs) + pen; return { start: fmtTime(start), end: (isPs ? fmtTimeSec : fmtTime)(p.completed_at), dur: fmtDurMs(ms), ms, cls: 'mx-done' }; }
  const stop = race.stoppedLabel(teamId, legId);
  if (stop) return { start: fmtTime(start), end: stop, dur: '-', cls: '' }; // out of the race before finishing: no running time
  if (finished.value) return { start: fmtTime(start), end: '未完成', dur: '-', cls: '' }; // a finished episode no longer runs
  // Twist or settlement delays postpone the task start; time spent in a duel queue is part of the leg.
  if (race.waitingUntil(teamId, legId)) return { start: fmtTime(start), end: '等待中', dur: '-', cls: 'mx-arrived' };
  const ms = Math.max(0, now.value - startMs - branchElapsed(teamId, legId, null)) + pen;
  const waiting = race.duelQueues.some(q => q.leg_id === legId && (q.last_team_id === teamId || q.team_ids.includes(teamId)));
  return { start: fmtTime(start), end: waiting ? '等待中' : '进行中', dur: fmtDurMs(ms), ms, cls: 'mx-arrived' };
}
/** Side quest columns: start / end / duration */
function branchCell(teamId: number, legId: number): MxCell {
  const br = branchOf({ id: legId }); const bp = br ? race.progressOf(teamId, br.id) : null;
  if (!bp?.arrived_at) return { start: '-', end: '-', dur: '-', cls: '' };
  const s = new Date(bp.arrived_at).getTime();
  const pen = race.legPenalty(teamId, br!.id) * 60000;
  const stop = bp.completed_at ? null : race.stoppedLabel(teamId, legId) ?? (finished.value ? '未完成' : null);
  if (stop) return { start: fmtTime(bp.arrived_at), end: stop, dur: '-', cls: '' };
  const ms = (bp.completed_at ? new Date(bp.completed_at).getTime() : now.value) - s + pen;
  return { start: fmtTime(bp.arrived_at), end: bp.completed_at ? fmtTime(bp.completed_at) : '进行中', dur: fmtDurMs(ms), ms, cls: bp.completed_at ? 'mx-done' : 'mx-arrived' };
}
/** Manual DT matches can record several wins for one team. Keep opponents in match order. */
const defeatedByLeg = computed(() => {
  const byLeg = new Map<number, Map<number, Set<string>>>();
  for (const d of [...race.dtDuels].sort((a, b) => a.id - b.id)) {
    const winners = byLeg.get(d.leg_id) ?? new Map<number, Set<string>>();
    byLeg.set(d.leg_id, winners);
    if (d.winner_team_id === null) continue;
    const loser = d.team_a_id === d.winner_team_id ? d.team_b_id : d.team_a_id;
    const code = race.teamById.get(loser)?.code;
    if (!code) continue;
    const opponents = winners.get(d.winner_team_id) ?? new Set<string>();
    opponents.add(code);
    winners.set(d.winner_team_id, opponents);
  }
  return byLeg;
});
/** Legs with extra info get extra columns at the end of the group; pit stops get "penalty" and "final" */
function extraCols(l: Leg): string[] {
  if (l.type === 'TR') return (l.tr_tasks ?? []).map((t, i) => `TI${i + 1} · ${t.name}`);
  if (l.type === 'DT') return l.dt_group_duel || defeatedByLeg.value.has(l.id) ? ['绕道选择', '战胜队伍'] : ['绕道选择'];
  if (l.type === 'FO' && (hasDuelQueue(l) || defeatedByLeg.value.has(l.id))) return ['战胜队伍'];
  if (l.type === 'RB') return ['完成人'];
  if (l.type === 'FF') return ['快进结果'];
  if (l.type === 'UT' || l.type === 'YD') return ['施加对象'];
  if (l.type === 'Union') return ['合作队伍'];
  if (l.type === 'PS') return ep.value?.grouped ? ['罚时', '结算', '组内排名'] : ['罚时', '结算'];
  return [];
}
const extraCol = (l: Leg) => extraCols(l).length > 0;
function extraVal(teamId: number, l: Leg, i = 0): string {
  if (l.type === 'TR') {
    const p = race.trProgressOf(teamId, l.tr_tasks?.[i]?.id ?? -1);
    if (!p?.arrived_at) return '-';
    if (p.completed_at) return `${fmtTime(p.arrived_at)} → ${fmtTime(p.completed_at)}`;
    return `${fmtTime(p.arrived_at)} · 进行中`;
  }
  if (l.type === 'FO' || (l.type === 'DT' && i === 1)) return Array.from(defeatedByLeg.value.get(l.id)?.get(teamId) ?? []).join('、');
  if (l.type === 'PS') {
    const r = race.pitstop.find((x) => x.team_id === teamId);
    if (i === 2) return r?.group_rank?.toString() ?? '-';
    if (i === 0) return !r || !r.penalty_minutes ? '-' : fmtPenMin(r.penalty_minutes);
    return r?.final_time ? fmtTimeSec(r.final_time) : '-';
  }
  const p = race.progressOf(teamId, l.id);
  if (!p) return '-';
  if (l.type === 'DT') return p.detour_choice || '-';
  if (l.type === 'RB') return p.roadblock_by || '-';
  if (l.type === 'FF') return p.ff_result === 'success' ? '成功' : p.ff_result === 'fail' ? '失败' : '-';
  if (l.type === 'UT' || l.type === 'YD' || l.type === 'Union') return p.target_team_id ? race.teamById.get(p.target_team_id)?.label ?? '-' : '-';
  return '-';
}
/** Cell contents: start / end / duration */
const isSingleCol = (l: { type: string }) => !hasStart(l.type as LegType);
const colspanOf = (l: Leg) => (isSingleCol(l) ? 1 : 3) + (branchOf(l) ? 3 : 0) + extraCols(l).length;
/** The latest record of a team: how long ago while the episode runs; a finished episode shows the time itself (the table no longer changes) */
function lastAgo(teamId: number): string {
  let last = 0;
  for (const l of legs.value) {
    const p = race.progressOf(teamId, l.id);
    for (const t of [p?.arrived_at, p?.completed_at]) if (t) last = Math.max(last, new Date(t).getTime());
  }
  if (!last) return '';
  if (finished.value) return `最后记录 ${fmtTime(new Date(last).toISOString())}`;
  const m = Math.max(0, Math.floor((now.value - last) / 60000));
  return `${m} 分钟前`;
}

// ---- Standings: live ranks ----
// Teams at the pit stop come first by check-in + net penalty (server rank); the rest by progress depth (which leg, started or completed), ties by the latest record time (earlier first); unstarted teams in team order; withdrawn teams last and unranked
const finalRank = computed(() => new Map(race.pitstop.map(r => [r.team_id, ep.value?.grouped ? r.group_rank : r.rank])));
/**
 * Teams shown in this episode: a team that was eliminated or withdrew in an earlier episode is left out; in the episode
 * where it stopped it still shows (greyed, later legs empty). The stop leg is the elimination leg, or for a withdrawal
 * the first locked leg; a withdrawal after the last leg (nothing locked) keeps the team everywhere.
 */
const epIndex = computed(() => new Map(race.episodes.map((e, i) => [e.id, i])));
const finished = computed(() => ep.value?.status === 'finished');
/** A team's status as this episode saw it: an elimination or withdrawal in a later episode does not show here */
const statusHere = (t: Team) => race.statusIn(t.id, ep.value?.id);
/** The episode a team stopped in (elimination leg, or the first locked leg of a withdrawal); null while racing or when nothing is locked */
function stopEpisodeIndex(t: Team): number | null {
  const stopLeg = t.status === 'eliminated' ? t.eliminated_leg_id : t.status === 'withdrawn' ? t.locked_from_leg_id : null;
  const stopEp = stopLeg ? race.legById.get(stopLeg)?.episode_id : null;
  return stopEp == null ? null : epIndex.value.get(stopEp) ?? null;
}
const visibleTeams = computed(() => {
  const cur = epIndex.value.get(ep.value?.id ?? 0) ?? 0;
  return race.teams.filter((t) => {
    if (ep.value?.grouped && groupFilter.value && race.routeGroups.get(t.id) !== groupFilter.value) return false;
    const i = stopEpisodeIndex(t);
    return i === null || i >= cur;
  });
});
function progressKey(teamId: number): { depth: number; t: number } {
  let depth = 0, t = 0;
  legs.value.forEach((l, i) => {
    const p = race.progressOf(teamId, l.id);
    if (p?.completed_at && 2 * i + 2 > depth) { depth = 2 * i + 2; t = new Date(p.completed_at).getTime(); }
    if (p?.arrived_at && 2 * i + 1 > depth) { depth = 2 * i + 1; t = new Date(p.arrived_at).getTime(); }
  });
  return { depth, t };
}
const orderedTeams = computed(() => {
  const idx = new Map(race.teams.map((t, i) => [t.id, i]));
  const key = new Map(visibleTeams.value.map((t) => [t.id, progressKey(t.id)]));
  return [...visibleTeams.value].sort((a, b) => {
    if (ep.value?.grouped) {
      const group = (race.routeGroups.get(a.id) ?? 'Z').localeCompare(race.routeGroups.get(b.id) ?? 'Z');
      if (group) return group;
      // The finish order includes teams eliminated at the common pit stop.
      const ra = finalRank.value.get(a.id), rb = finalRank.value.get(b.id);
      if (ra || rb) return (ra ?? Infinity) - (rb ?? Infinity);
    }
    const wa = statusHere(a) !== 'alive' ? 1 : 0, wb = statusHere(b) !== 'alive' ? 1 : 0; // teams out of the race in this episode go last, unranked
    if (wa !== wb) return wa - wb;
    const ra = finalRank.value.get(a.id) ?? null, rb = finalRank.value.get(b.id) ?? null;
    if (ra && rb) return ra - rb;
    if (ra || rb) return ra ? -1 : 1;
    const ka = key.get(a.id)!, kb = key.get(b.id)!;
    if (ka.depth !== kb.depth) return kb.depth - ka.depth;
    if (ka.t !== kb.t) return ka.t - kb.t;
    return idx.get(a.id)! - idx.get(b.id)!;
  });
});
const rankOf = computed(() => {
  const ranks = new Map<number, number>();
  let n = 0;
  let lastGroup: string | undefined;
  for (const t of orderedTeams.value) {
    const group = race.routeGroups.get(t.id);
    if (ep.value?.grouped && !group) continue;
    if (group !== lastGroup) { n = 0; lastGroup = group; }
    const finish = ep.value?.grouped ? finalRank.value.get(t.id) : null;
    if (finish || statusHere(t) === 'alive') {
      n++;
      ranks.set(t.id, finish ?? n);
    }
  }
  return ranks;
});
function teamPrefix(id: number) {
  if (!ep.value?.grouped) return '';
  const group = race.routeGroups.get(id);
  return group ? `${group} 组 · ` : '待选组 · ';
}
/** Cell background by column kind: times, durations / penalties, task details, blanks */
type CellKind = 'time' | 'dur' | 'extra';
const kindCls = (text: string, kind: CellKind) => (!text || text === '-' ? 'mx2-c-blank' : `mx2-c-${kind}`);
/** Extra columns: pit stop penalty counts as a duration, the settled time as a time, the rest are task details */
const extraKind = (l: { type: string }, i: number): CellKind => (l.type === 'PS' ? (i === 0 ? 'dur' : 'time') : 'extra');

// ---- Export (.xlsx): the on-screen columns plus a rank per leg, teams in number order, full team labels ----
const ui = useUi();
/** Rank on a leg by the time it was finished (pit stop: settled time = check-in + net penalty); equal times share a rank */
function legRanks(l: { id: number; type: string }): Map<number, number> {
  const done: { id: number; t: number }[] = [];
  for (const tm of visibleTeams.value) {
    if (!race.onRoute(tm.id, l.id)) continue;
    const fin = l.type === 'PS' ? race.pitstop.find((x) => x.team_id === tm.id)?.final_time ?? race.progressOf(tm.id, l.id)?.completed_at : race.progressOf(tm.id, l.id)?.completed_at;
    if (fin) done.push({ id: tm.id, t: new Date(fin).getTime() });
  }
  done.sort((a, b) => a.t - b.t);
  const m = new Map<number, number>();
  done.forEach((x, i) => m.set(x.id, i > 0 && x.t === done[i - 1]!.t ? m.get(done[i - 1]!.id)! : i + 1));
  return m;
}
const exporting = ref(false);
async function exportXlsx() {
  const e = ep.value; if (!e) return;
  const cellOf = (text: string, hit = false, ms?: number): ExportCell => ({ text, hit, ms: text === '-' ? undefined : ms });
  const groups: ExportGroup[] = legs.value.map((l) => {
    const br = branchOf(l);
    const subs = isSingleCol(l)
      ? [{ label: endLabel(l.type) }]
      : [{ label: startLabel(l.type) }, ...(br ? [{ label: '支线开始', branch: true }, { label: '支线结束', branch: true }, { label: '支线用时', branch: true }] : []), { label: endLabel(l.type) }, { label: '用时' }];
    // the current rank (after this leg) is the last column of every leg group
    const columns = extraCols(l).map(label => ({ label }));
    if (!(e.grouped && l.type === 'PS')) columns.push({ label: e.grouped ? '组内排名' : '当前排名' });
    return { title: `${typeCode(l.type)} · ${legName(l)}${br ? `　/　SQ · ${legName(br)}` : ''}`, type: l.type, subs: [...subs, ...columns] };
  });
  const ranks = legs.value.map((l) => legRanks(l));
  // teams in number order (race.teams is sorted by number), only those shown in this episode
  const rows: ExportRow[] = visibleTeams.value.map((t) => ({
    label: teamPrefix(t.id) + t.full_label,
    groups: legs.value.map((l, li) => {
      const isPs = l.type === 'PS';
      if (!race.onRoute(t.id, l.id)) return groups[li]!.subs.map(() => cellOf(''));
      const r = ranks[li]!.get(t.id);
      const tail = extraCols(l).map((_, i) => cellOf(extraVal(t.id, l, i)));
      if (!(e.grouped && isPs)) tail.push(cellOf(r ? String(r) : '-'));
      const hit = race.startDelayed(t.id, l.id);
      if (isSingleCol(l)) { const c = cell(t.id, l.id, true, isPs); return [cellOf(c.start, hit), ...tail]; }
      const c = cell(t.id, l.id, false, isPs); const b = branchCell(t.id, l.id);
      return [
        cellOf(c.start, hit),
        ...(branchOf(l) ? [cellOf(b.start), cellOf(b.end), cellOf(b.dur, false, b.ms)] : []),
        cellOf(c.end, !!race.uturnOn(t.id, l.id)), cellOf(c.dur, false, c.ms),
        ...tail,
      ];
    }),
  }));
  const day = new Date(now.value).toISOString().slice(0, 10);
  exporting.value = true;
  const scope = e.grouped && groupFilter.value ? `_${groupFilter.value}组` : '';
  try { await exportProgressXlsx({ title: `${e.code}${scope} 进度结算`, groups, rows }, `${auth.event.name}_${e.code}${scope}_进度结算_${day}.xlsx`); }
  catch (err) { ui.error(err); }
  finally { exporting.value = false; }
}
</script>

<template>
  <EpSelector />

  <!-- Progress matrix -->
  <div class="card card-table">
    <div class="card-header"><span>进度结算</span>
      <MSelect v-if="ep?.grouped" v-model="groupFilter" sm :options="[{ value: '', label: '全部路线' }, { value: 'A', label: 'A 组' }, { value: 'B', label: 'B 组' }]" />
      <button v-if="legs.length" class="btn btn-text btn-sm" :disabled="exporting" @click="exportXlsx"><Icon name="download" size="16" />{{ exporting ? '导出中…' : '导出表格' }}</button></div>
    <div v-if="!legs.length" class="empty-state">本赛段没有需要记录的环节</div>
    <div v-else class="matrix-scroll">
      <table class="table mx2">
        <thead>
          <tr>
            <th class="mx2-team" rowspan="2">队伍</th>
            <th v-for="l in legs" :key="l.id" :colspan="colspanOf(l)" class="mx2-leg mx2-first mx2-last">
              <span class="mx2-leg-title"><LegTag :type="l.type" /><span>{{ legName(l) }}</span></span>
              <span v-if="branchOf(l)" class="mx2-leg-title mx2-leg-branch"><LegTag type="SQ" /><span>{{ legName(branchOf(l)!) }}</span></span>
            </th>
          </tr>
          <tr>
            <template v-for="l in legs" :key="l.id">
              <th v-if="isSingleCol(l)" class="mx2-sub mx2-first" :class="{ 'mx2-last': !extraCol(l) }">{{ endLabel(l.type) }}</th>
              <template v-else>
                <th class="mx2-sub mx2-first">{{ startLabel(l.type) }}</th>
                <template v-if="branchOf(l)"><th class="mx2-sub mx2-branch" :title="legName(branchOf(l)!)">支线开始</th><th class="mx2-sub mx2-branch">支线结束</th><th class="mx2-sub mx2-branch">支线用时</th></template>
                <th class="mx2-sub">{{ endLabel(l.type) }}</th><th class="mx2-sub" :class="{ 'mx2-last': !extraCol(l) }">用时</th>
              </template>
              <th v-for="(c, i) in extraCols(l)" :key="c" class="mx2-sub" :class="{ 'mx2-last': i === extraCols(l).length - 1 }">{{ c }}</th>
            </template>
          </tr>
        </thead>
        <tbody>
          <tr v-for="t in orderedTeams" :key="t.id">
            <td class="mx2-team">
              <div class="flex" style="gap: 6px; flex-wrap: nowrap"><span v-if="rankOf.get(t.id)" class="mx2-rank" :class="'rank-' + rankOf.get(t.id)">#{{ rankOf.get(t.id) }}</span><strong><span class="mx2-team-full">{{ t.full_label }}</span><span class="mx2-team-short">{{ t.name }}</span></strong><TeamStatus :status="statusHere(t)" class="mx2-team-status" /></div>
              <div class="text-xs text-gray mx2-team-ago">{{ teamPrefix(t.id) }}{{ lastAgo(t.id) || '尚无记录' }}</div>
            </td>
            <template v-for="l in legs" :key="l.id">
              <td v-if="!race.onRoute(t.id, l.id)" :colspan="colspanOf(l)" class="mx2-cell mx2-first mx2-last mx2-c-blank" title="本队不经过本环节">—</td>
              <template v-else>
                <template v-if="isSingleCol(l)">
                  <td class="mx2-cell mx2-first" :class="[cell(t.id, l.id, true, l.type === 'PS').cls, kindCls(cell(t.id, l.id, true, l.type === 'PS').start, 'time'), { 'mx2-last': !extraCol(l), 'mx2-hit': race.startDelayed(t.id, l.id) }]" :title="hitTitle(t.id, l.id)">{{ cell(t.id, l.id, true, l.type === 'PS').start }}</td>
                </template>
                <template v-else>
                  <td class="mx2-cell mx2-first" :class="[cell(t.id, l.id, false, l.type === 'PS').cls, kindCls(cell(t.id, l.id, false, l.type === 'PS').start, 'time'), { 'mx2-hit': race.startDelayed(t.id, l.id) }]" :title="hitTitle(t.id, l.id)">{{ cell(t.id, l.id, false, l.type === 'PS').start }}</td>
                  <template v-if="branchOf(l)">
                    <td class="mx2-cell mx2-branch" :class="[branchCell(t.id, l.id).cls, kindCls(branchCell(t.id, l.id).start, 'time')]">{{ branchCell(t.id, l.id).start }}</td>
                    <td class="mx2-cell mx2-branch" :class="[branchCell(t.id, l.id).cls, kindCls(branchCell(t.id, l.id).end, 'time')]">{{ branchCell(t.id, l.id).end }}</td>
                    <td class="mx2-cell mx2-branch" :class="[branchCell(t.id, l.id).cls, kindCls(branchCell(t.id, l.id).dur, 'dur')]" :title="penTitle(t.id, branchOf(l)!.id)">{{ branchCell(t.id, l.id).dur }}</td>
                  </template>
                  <td class="mx2-cell" :class="[cell(t.id, l.id, false, l.type === 'PS').cls, kindCls(cell(t.id, l.id, false, l.type === 'PS').end, 'time'), { 'mx2-hit': !!race.uturnOn(t.id, l.id) }]" :title="uturnTitle(t.id, l.id)">{{ cell(t.id, l.id, false, l.type === 'PS').end }}</td>
                  <td class="mx2-cell" :class="[cell(t.id, l.id, false, l.type === 'PS').cls, kindCls(cell(t.id, l.id, false, l.type === 'PS').dur, 'dur'), { 'mx2-last': !extraCol(l) }]" :title="penTitle(t.id, l.id)">{{ cell(t.id, l.id, false, l.type === 'PS').dur }}</td>
                </template>
                <td v-for="(c, i) in extraCols(l)" :key="c" class="mx2-cell mx2-extra" :class="[kindCls(extraVal(t.id, l, i), extraKind(l, i)), { 'mx2-last': i === extraCols(l).length - 1 }]">{{ extraVal(t.id, l, i) }}</td>
              </template>
            </template>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- Penalties and credits -->
  <PenaltyPanel />

</template>
