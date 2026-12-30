import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { api } from '@/api';
import { useAuth } from './auth';
import { useUi } from './ui';
import { legName, hasDuelQueue, requiresDuelResult, type Leg, type DtDuel, type DuelQueue, type ShopItem, type CutoffUse, type TwistEffect, type Cutoff, type Announcement, type Assignment, type Episode, type LedgerEntry, type Penalty, type PitstopRow, type Progress, type TrProgress, type Team, type User, type ItemLogEntry } from '@/types';


export const useRace = defineStore('race', () => {
  const auth = useAuth();
  const epKey = () => `crp.currentEpisodeId.${auth.event.hash || 'none'}`;
  const episodes = ref<Episode[]>([]);
  const teams = ref<Team[]>([]);
  const users = ref<User[]>([]);
  const announcements = ref<Announcement[]>([]);
  const currentEpisodeId = ref<number>(0);
  const assignments = ref<Assignment[]>([]);
  const progress = ref<Progress[]>([]);
  const trProgress = ref<TrProgress[]>([]);
  const penalties = ref<Penalty[]>([]);
  const pitstop = ref<PitstopRow[]>([]);
  const ledger = ref<LedgerEntry[]>([]);
  const itemLog = ref<ItemLogEntry[]>([]);
  const shopItems = ref<ShopItem[]>([]);
  const cutoffUses = ref<CutoffUse[]>([]);
  const effects = ref<TwistEffect[]>([]);
  const dtDuels = ref<DtDuel[]>([]);
  const duelQueues = ref<DuelQueue[]>([]);
  function duelState(teamId: number, leg: Leg): { label: string; proof?: { duelId: number } } | null {
    const p = progressOf(teamId, leg.id);
    if (!requiresDuelResult(leg, p) || !p?.arrived_at) return null;
    if (p.completed_at) {
      const won = dtDuels.value.some(d => d.queued && d.leg_id === leg.id && d.winner_team_id === teamId);
      return { label: won ? '已对抗通过' : '已通过' };
    }
    if (currentEpisode.value?.status !== 'running' || stoppedLabel(teamId, leg.id)) return null;
    const match = dtDuels.value.find(d => d.queued && d.leg_id === leg.id && d.winner_team_id === null && (d.team_a_id === teamId || d.team_b_id === teamId));
    if (match) {
      const rival = match.team_a_id === teamId ? match.team_b_id : match.team_a_id;
      return { label: '对抗中 · ' + (teamById.value.get(rival)?.label ?? '对手'), proof: { duelId: match.id } };
    }
    const q = duelQueues.value.find(q => q.leg_id === leg.id && q.last_team_id === teamId);
    if (q?.pass_at) {
      const sec = Math.ceil((Date.parse(q.pass_at) - auth.nowMs) / 1000);
      if (sec <= 0) return { label: '末队等待自动通过' };
      return { label: `末队等待 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒` };
    }
    if (leg.type === 'DT' && !p.detour_choice) return { label: '待选绕道' };
    return { label: '等待对手' };
  }
  /** Twist effects that delayed the start of a team's leg (missile / 让路 / 让行), in the order they ran */
  const effectsOn = (teamId: number, legId: number) => effects.value.filter((e) => e.status === 'hit' && e.mode === 'delay_start' && e.target_team_id === teamId && e.leg_id === legId).sort((a, b) => (a.wait_from ?? '').localeCompare(b.wait_from ?? ''));
  /** The last of them (its end is when the team may start) */
  const effectOn = (teamId: number, legId: number) => effectsOn(teamId, legId).at(-1) ?? null;
  /** The hit team answers a twist effect (shield / reflect / accept), after confirming; used by the pop-up and the current leg card */
  async function answerTwist(effectId: number, ans: 'shield' | 'reflect' | 'accept') {
    const ui = useUi();
    const text = { shield: '使用护盾挡下这次作用', reflect: '使用反弹，把作用转给使用者', accept: '不使用护盾或反弹，原地等待' }[ans];
    if (!(await ui.confirm('确认', `${text}？`))) return;
    try { await api(`/effects/${effectId}/answer`, { method: 'POST', body: { answer: ans } }); await Promise.all([loadProgress(), loadTeams(), loadLedger(), loadAnnouncements()]); }
    catch (e) { ui.error(e); }
  }
  /** A 回转 that sent the team back to this detour leg (its new completion shows in red) */
  const uturnOn = (teamId: number, legId: number) => effects.value.find((e) => e.status === 'hit' && e.mode === 'uturn' && e.target_team_id === teamId && e.leg_id === legId) ?? null;
  /** Task start on a leg: the start time (after any twist wait) + the penalties waited out there (sudden death) */
  function taskStart(teamId: number, legId: number): string | null {
    const p = progressOf(teamId, legId);
    if (!p?.arrived_at) return null;
    return p.settle_min ? new Date(new Date(p.arrived_at).getTime() + p.settle_min * 60000).toISOString() : p.arrived_at;
  }
  /** Still waiting on the spot (a twist effect, then the penalties settled there): the time it ends */
  function waitingUntil(teamId: number, legId: number): string | null {
    const t = auth.nowMs;
    const e = effectOn(teamId, legId);
    if (e?.wait_until && new Date(e.wait_until).getTime() > t) return e.wait_until;
    const p = progressOf(teamId, legId);
    const s = taskStart(teamId, legId);
    return p?.settle_min && !p.completed_at && s && new Date(s).getTime() > t ? s : null;
  }
  /** What the team is waiting for (see waitingUntil): the twist card, or the settlement */
  function waitLabel(teamId: number, legId: number): string {
    const e = effectOn(teamId, legId);
    return e?.wait_until && new Date(e.wait_until).getTime() > auth.nowMs ? `「${e.item_name}」` : '结算补时罚时';
  }
  /**
   * A team's status as an episode saw it: an elimination or withdrawal in a later episode does not count there (a finished
   * episode's tables stay as they were). The stop episode is the elimination leg's, or for a withdrawal the first locked leg's;
   * a withdrawal with nothing locked counts everywhere.
   */
  function statusIn(teamId: number, episodeId: number | null | undefined): Team['status'] {
    const t = teamById.value.get(teamId);
    if (!t || t.status === 'alive') return 'alive';
    const stopLeg = t.status === 'eliminated' ? t.eliminated_leg_id : t.locked_from_leg_id;
    const stopEp = stopLeg ? legById.value.get(stopLeg)?.episode_id : null;
    const order = (id: number | null | undefined) => episodes.value.findIndex((e) => e.id === id);
    return stopEp != null && episodeId != null && order(stopEp) > order(episodeId) ? 'alive' : t.status;
  }
  /** A team out of the race at this leg's episode: its unfinished legs show this instead of running (e.g. eliminated on arrival at a sudden-death leg) */
  function stoppedLabel(teamId: number, legId: number): string | null {
    const s = statusIn(teamId, legById.value.get(legId)?.episode_id);
    return s === 'eliminated' ? '已淘汰' : s === 'withdrawn' ? '已退赛' : null;
  }
  /** The start was moved (twist wait or settlement): shown in red */
  const startDelayed = (teamId: number, legId: number) => !!effectOn(teamId, legId) || !!progressOf(teamId, legId)?.settle_min;
  /** Net penalty minutes recorded on a leg for a team (reverts included as their negative rows) */
  const legPenalty = (teamId: number, legId: number) => penalties.value.reduce((s, x) => (x.team_id === teamId && x.leg_id === legId ? s + x.minutes : s), 0);
  const loaded = ref(false);

  const currentEpisode = computed(() => episodes.value.find((e) => e.id === currentEpisodeId.value) ?? episodes.value[0] ?? null);
  const routeGroups = computed(() => new Map(currentEpisode.value?.group_selection?.picks.map(p => [p.team_id, p.route_group])));
  function teamLegs(teamId: number) {
    const ep = currentEpisode.value;
    if (!ep?.grouped) return ep?.legs ?? [];
    const group = routeGroups.value.get(teamId);
    return group ? ep.legs.filter(l => l.route_group === group || l.type === 'PS') : [];
  }
  function onRoute(teamId: number, legId: number) {
    if (!currentEpisode.value?.grouped) return true;
    const group = routeGroups.value.get(teamId);
    const leg = legById.value.get(legId);
    return !!group && !!leg && leg.episode_id === currentEpisode.value.id && (leg.type === 'PS' || leg.route_group === group);
  }
  function sameRoute(teamId: number, otherId: number) {
    if (!currentEpisode.value?.grouped) return true;
    const group = routeGroups.value.get(teamId);
    return !!group && group === routeGroups.value.get(otherId);
  }
  function teamsForLeg(legId?: number) {
    if (!currentEpisode.value?.grouped) return teams.value;
    return teams.value.filter(t => legId ? onRoute(t.id, legId)
      : routeGroups.value.has(t.id) && (!currencyLegIds.value || currencyLegIds.value.some(id => onRoute(t.id, id))));
  }
  const aliveTeams = computed(() => teams.value.filter((t) => t.status === 'alive'));
  const myAssignment = computed(() => assignments.value.find((a) => a.user_id === auth.user?.id) ?? null);
  const teamById = computed(() => new Map(teams.value.map((t) => [t.id, t])));
  const legById = computed(() => new Map(episodes.value.flatMap((e) => e.legs).map((l) => [l.id, l])));
  /** Leg order across the event (episode order × leg order), used to find legs after elimination / withdrawal */
  const legOrderIndex = computed(() => new Map(episodes.value.flatMap((e) => e.legs).map((l, i) => [l.id, i])));
  /** Whether a leg is locked for a team: legs after elimination or withdrawal cannot be recorded and show no actions */
  function isLocked(teamId: number, legId: number) {
    const t = teamById.value.get(teamId);
    if (!t?.locked_from_leg_id) return false;
    const from = legOrderIndex.value.get(t.locked_from_leg_id), cur = legOrderIndex.value.get(legId);
    return from !== undefined && cur !== undefined && cur >= from;
  }
  /** The last episode: its pit stop is labelled "finish" */
  const lastEpisodeId = computed(() => episodes.value[episodes.value.length - 1]?.id ?? 0);
  const isLastEpisode = (episodeId?: number | null) => (episodeId ?? currentEpisode.value?.id) === lastEpisodeId.value;

  function progressOf(teamId: number, legId: number) {
    return progress.value.find((p) => p.team_id === teamId && p.leg_id === legId) ?? null;
  }
  function trProgressOf(teamId: number, taskId: number) {
    return trProgress.value.find((p) => p.team_id === teamId && p.task_id === taskId) ?? null;
  }

  // Episode status locks: admins ignore status, so both are always false for them
  /** Current episode not started (and not admin): no records, money or penalties */
  const episodePending = computed(() => !auth.isAdmin && currentEpisode.value?.status === 'pending');
  /** Current episode finished (and not admin): everything is locked, admin only */
  const episodeFinished = computed(() => !auth.isAdmin && currentEpisode.value?.status === 'finished');
  /** Team eliminated / withdrawn (and not admin): all of its records are locked, admin only */
  function teamLocked(teamId: number) {
    if (auth.isAdmin) return false;
    const t = teamById.value.get(teamId);
    return !!t && t.status !== 'alive';
  }
  /** Unified reason for being locked: episode finished / team eliminated or withdrawn */
  function lockReason(teamId?: number): string | null {
    if (episodeFinished.value) return '赛段已结束，只有管理员可以修改';
    if (teamId !== undefined && teamLocked(teamId)) return `该队伍已${teamById.value.get(teamId)?.status === 'withdrawn' ? '退赛' : '淘汰'}，只有管理员可以修改`;
    return null;
  }
  /** Time records (regular buttons): admin any; host any; follow only its team; stations never; nobody after the episode ends */
  function canRecord(teamId: number, legId: number) {
    if (!onRoute(teamId, legId)) return false;
    if (auth.isAdmin) return true;
    if (episodeFinished.value || teamLocked(teamId)) return false;
    if (auth.isHost) return true;
    const a = myAssignment.value;
    return !!a && a.role === 'follow' && a.team_id === teamId;
  }
  /** Edit records (dialog): admin any; host any time except before start; follow only its team while running */
  function canEdit(teamId: number) {
    if (auth.isAdmin) return true;
    if (episodePending.value || episodeFinished.value || teamLocked(teamId)) return false;
    if (auth.isHost) return true;
    const a = myAssignment.value;
    return !!a && a.role === 'follow' && a.team_id === teamId;
  }
  /** Penalties / credits: host; this episode's stations any team on their own legs (see currencyLegIds); follow only its team (host only after the episode ends) */
  const canManagePenalty = computed(() => auth.isAdmin || (!episodeFinished.value && (auth.isHost || myAssignment.value?.role === 'station' || myAssignment.value?.role === 'follow')));
  function canManagePenaltyFor(teamId: number) {
    if (auth.isAdmin) return true;
    if (episodeFinished.value || teamLocked(teamId)) return false;
    if (auth.isHost) return true;
    const a = myAssignment.value;
    return a?.role === 'station' || (a?.role === 'follow' && a.team_id === teamId);
  }
  /** Revert penalties / money: only the author or a host */
  function canRevert(authorId: number | null | undefined, teamId?: number) {
    if (auth.isAdmin) return true;
    if (episodeFinished.value || (teamId !== undefined && teamLocked(teamId))) return false;
    if (auth.isHost) return true;
    return !!authorId && authorId === auth.user?.id;
  }
  /** Money: host any; follow only its team (host only after the episode ends); stations none */
  const canAdjustCurrency = computed(() => auth.isAdmin || (!episodeFinished.value && (auth.isHost || myAssignment.value?.role === 'follow' || (myAssignment.value?.role === 'station' && (myAssignment.value.leg_ids?.length ?? 0) > 0))));
  /** Legs selectable for money and penalty operations: stations only their own legs with no "other"; other roles all legs + other */
  const currencyLegIds = computed<number[] | null>(() => (!auth.isHost && myAssignment.value?.role === 'station' ? (myAssignment.value.leg_ids ?? []) : null));
  /** Elimination rights: host, or the pit-stop station of this episode; independent of episode status */
  const canEliminate = computed(() => {
    if (auth.isHost) return true;
    const a = myAssignment.value;
    if (!a || a.role !== 'station' || !a.leg_ids?.length) return false;
    return currentEpisode.value?.legs.some((l) => a.leg_ids.includes(l.id) && l.type === 'PS') ?? false;
  });
  function canAdjustCurrencyFor(teamId: number) {
    if (auth.isAdmin) return true;
    if (episodeFinished.value || teamLocked(teamId)) return false;
    if (auth.isHost) return true;
    const a = myAssignment.value;
    if (a?.role === 'station') return (a.leg_ids?.length ?? 0) > 0; // station: any team, legs restricted
    return a?.role === 'follow' && a.team_id === teamId;
  }

  /**
   * Roadblock person options: member names by team size, unnamed ones shown as 成员1 / 成员2.
   * Roadblock limit: after picking someone, their count minus the team's minimum must not exceed the setting; options over it are hidden.
   * saved = the person already stored in this record (subtracted before counting), selected = the current value (always kept)
   */
  function memberOptions(teamId: number, saved?: string | null, selected?: string | null): string[] {
    const t = teamById.value.get(teamId);
    const size = Math.max(1, auth.event.teamSize || 1, t?.members.length ?? 0);
    const all = Array.from({ length: size }, (_, i) => t?.members[i] || `成员${i + 1}`);
    const counts: Record<string, number> = {};
    for (const m of all) counts[m] = t?.rbCounts?.[m] ?? 0;
    if (saved && counts[saved] !== undefined) counts[saved] = Math.max(0, counts[saved]! - 1);
    const gap = Math.max(0, auth.event.rbGap ?? 2);
    const ok = all.filter((m) => {
      const others = all.filter((x) => x !== m).map((x) => counts[x] ?? 0);
      const min = others.length ? Math.min(...others) : counts[m]!;
      return (counts[m]! + 1) - min <= gap;
    });
    for (const v of [saved, selected]) if (v && !ok.includes(v)) ok.push(v); // saved / selected values are always visible
    return ok;
  }
  /** Cutoffs: a team's use count / next availability (ms); null = the team is not on this leg (same rule as the server) */
  function cutoffUseCount(teamId: number, cutoffId: number) {
    return cutoffUses.value.filter((u) => u.team_id === teamId && u.cutoff_id === cutoffId).length;
  }
  function cutoffReadyAt(teamId: number, leg: { id: number }, cf: Cutoff): number | null {
    const p = progressOf(teamId, leg.id);
    if (!p?.arrived_at || p.completed_at) return null;
    let ready = new Date(taskStart(teamId, leg.id)!).getTime() + cf.start_min * 60000; // from the task start: waiting is not part of it
    const last = cutoffUses.value.filter((u) => u.team_id === teamId && u.cutoff_id === cf.id).map((u) => new Date(u.used_at).getTime()).sort((a, b) => b - a)[0];
    if (last !== undefined) ready = Math.max(ready, last + cf.interval_min * 60000);
    return ready;
  }
  /** After an episode starts, leg structure (add / delete / order / type / elimination / cutoffs) is admin only */
  const structureEditable = computed(() => auth.isAdmin || currentEpisode.value?.status === 'pending');
  /** A side quest follows its main leg: parent = previous leg; branch = next leg (if it is a side quest) */
  function parentOf(legId: number) {
    const ep = currentEpisode.value; if (!ep) return null;
    const i = ep.legs.findIndex((l) => l.id === legId);
    return i > 0 && ep.legs[i]!.type === 'SQ' ? ep.legs[i - 1]! : null;
  }
  function branchOf(legId: number) {
    const ep = currentEpisode.value; if (!ep) return null;
    const i = ep.legs.findIndex((l) => l.id === legId);
    const n = i >= 0 ? ep.legs[i + 1] : undefined;
    return n && n.type === 'SQ' && ep.legs[i]!.type !== 'SQ' ? n : null;
  }
  /** Whether the side quest is locked for a team: once the main leg completes, ordinary crew cannot edit it */
  function branchLocked(teamId: number, legId: number) {
    const parent = parentOf(legId); if (!parent) return false;
    return !!progressOf(teamId, parent.id)?.completed_at && !auth.isHost;
  }
  /** Extra info required before completion: returns what is missing, null when complete */
  function extraMissing(leg: { id?: number; type: string }, p: { detour_choice?: string | null; roadblock_by?: string | null; ff_result?: string | null; target_team_id?: number | null } | null, teamId?: number): string | null {
    if (leg.type === 'DT' && !p?.detour_choice) return '先填写绕道选择';
    if (leg.type === 'RB' && !p?.roadblock_by) return '先填写路障完成人';
    if (leg.type === 'FF' && !p?.ff_result) return '先填写快进结果';
    if (leg.type === 'Union') {
      // Union: both teams must pick each other before completion
      if (!p?.target_team_id) return '先选择合作队伍';
      if (leg.id !== undefined && teamId !== undefined && progressOf(p.target_team_id, leg.id)?.target_team_id !== teamId) return '等待合作队伍选择本队';
    }
    return null;
  }
  /** Order check matching the server: returns why recording is blocked, null when allowed */
  const MANDATORY_TYPES = new Set(['SL', 'RI', 'TI', 'DT', 'RB', 'Union', 'Shuffle', 'Trap', 'TR', 'PS']);
  function blockReason(teamId: number, legId: number): string | null {
    const ep = currentEpisode.value;
    if (!ep) return null;
    if (!auth.isAdmin) {
      if (ep.status === 'pending') return '赛段尚未开始';
      if (ep.status !== 'running' && !auth.isHost) return '赛段已结束';
    }
    const route = teamLegs(teamId);
    const idx = route.findIndex((l) => l.id === legId);
    if (idx < 0) return '本队不经过该环节';
    const self = route[idx];
    { const w = waitingUntil(teamId, legId); if (w) return `${waitLabel(teamId, legId)}原地等待中，${new Date(w).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 后可记录`; }
    if (self?.type === 'SQ') {
      // Side quest: can be entered while the main leg runs, mandatory legs are not checked
      const parent = parentOf(legId); const pp = parent ? progressOf(teamId, parent.id) : null;
      if (!pp?.arrived_at) return '主线还没有开始';
      if (parent && waitingUntil(teamId, parent.id)) return '主线还在原地等待，开始后才能进入支线';
      if (pp.completed_at) return auth.isHost ? null : '主线已完成';
      return null;
    }
    const br = branchOf(legId);
    if (br) { const bp = progressOf(teamId, br.id); if (bp?.arrived_at && !bp.completed_at) return '支线进行中，先结束支线'; }
    const missing: string[] = [];
    for (let i = 0; i < idx; i++) {
      const l = route[i]!;
      const p = progressOf(teamId, l.id);
      if (l.type === 'FF' && p?.ff_result === 'success') return null;
      if (!MANDATORY_TYPES.has(l.type) && !hasDuelQueue(l)) continue;
      if (!p?.completed_at) missing.push(legName(l));
    }
    return missing.length ? `先完成：${missing.join('、')}` : null;
  }
  function canUploadTo(legId: number) {
    return auth.isHost || (myAssignment.value?.role === 'station' && (myAssignment.value.leg_ids ?? []).includes(legId));
  }

  let episodeRequest = 0;
  let lastAppliedEpisode = 0;
  async function loadEpisodes() {
    const request = ++episodeRequest;
    const result = await api('/episodes');
    if (request < lastAppliedEpisode) return;
    lastAppliedEpisode = request;
    episodes.value = result.episodes;
    if (!loaded.value) {
      // First load: default to the running episode (the later one while a continuous episode overlaps its predecessor); otherwise the last selection, otherwise the first. After that only the user switches.
      const running = [...episodes.value].reverse().find((e) => e.status === 'running');
      if (running) selectEpisode(running.id);
      else if (!episodes.value.some((e) => e.id === currentEpisodeId.value) && episodes.value[0]) selectEpisode(episodes.value[0].id);
    } else if (!episodes.value.some((e) => e.id === currentEpisodeId.value) && episodes.value[0]) {
      selectEpisode(episodes.value[0].id);
    }
  }
  async function loadTeams() { teams.value = (await api('/teams')).teams; }
  async function loadShopItems() { try { shopItems.value = (await api('/shop/items')).items; } catch { shopItems.value = []; } }
  async function loadUsers() { users.value = (await api('/members')).users; }
  // Unread announcements: the last read id is stored on the account, consistent across devices
  const lastReadId = ref<number>(0);
  // Own posts are never unread; hosts also see the system messages sent to one team's follows, but those count (and pop up) only for the team they follow themselves
  // a.mine: a system notice to a team this account follows, in any episode (hosts can be scheduled as follows too)
  const countsAsUnread = (a: Announcement) => a.id > lastReadId.value && a.author_id !== auth.user?.id && (!a.audience.startsWith('follow:') || a.mine);
  // Pop-up: unread system notices (departure, twist cards) for the team this account follows.
  // Acknowledged ones are remembered on this device, because the read mark is a single id that must not skip older unread announcements
  const ACK_KEY = 'crp.ackedDepartureNotices';
  const loadAcked = () => { try { return new Set<number>(JSON.parse(localStorage.getItem(ACK_KEY) ?? '[]')); } catch { return new Set<number>(); } };
  const ackedPopups = ref(loadAcked());
  const popupAnnouncements = computed(() => announcements.value.filter((a) => a.audience.startsWith('follow:') && countsAsUnread(a) && !ackedPopups.value.has(a.id)).sort((a, b) => a.id - b.id));
  async function loadAnnouncements() {
    const d = await api('/announcements');
    announcements.value = d.announcements;
    lastReadId.value = Math.max(lastReadId.value, Number(d.lastReadId ?? 0));
  }
  /** Acknowledge the pop-up; the read mark moves up to just before the first other unread announcement */
  async function dismissPopup() {
    const shown = popupAnnouncements.value.map((a) => a.id);
    ackedPopups.value = new Set([...ackedPopups.value, ...shown]);
    try { localStorage.setItem(ACK_KEY, JSON.stringify([...ackedPopups.value].slice(-200))); } catch { /* memory only */ }
    const otherUnread = announcements.value.filter((a) => countsAsUnread(a) && !ackedPopups.value.has(a.id)).map((a) => a.id);
    const max = Math.min(Math.max(0, ...shown), otherUnread.length ? Math.min(...otherUnread) - 1 : Infinity);
    if (max > lastReadId.value) {
      lastReadId.value = max;
      try { await api('/announcements/read', { method: 'POST', body: { id: max } }); } catch { /* sync next time */ }
    }
  }
  const unreadAnnouncements = computed(() => announcements.value.filter(countsAsUnread).length);
  async function markAnnouncementsRead() {
    const max = Math.max(0, ...announcements.value.map((a) => a.id));
    if (max > lastReadId.value) {
      lastReadId.value = max;
      try { await api('/announcements/read', { method: 'POST', body: { id: max } }); } catch { /* sync next time */ }
    }
  }
  async function loadAssignments() {
    if (!currentEpisode.value) return;
    const id = currentEpisode.value.id;
    const d = await api(`/episodes/${id}/assignments`);
    if (currentEpisode.value?.id !== id) return;
    assignments.value = d.assignments;
  }
  let progressRequest = 0;
  let lastAppliedProgress = 0;
  async function loadProgress() {
    if (!currentEpisode.value) return;
    const id = currentEpisode.value.id;
    const request = ++progressRequest;
    const d = await api(`/episodes/${id}/progress`);
    if (currentEpisode.value?.id !== id || request < lastAppliedProgress) return;
    lastAppliedProgress = request;
    dtDuels.value = d.dtDuels ?? []; duelQueues.value = d.duelQueues ?? []; trProgress.value = d.trProgress ?? [];
    progress.value = d.progress; penalties.value = d.penalties; pitstop.value = d.pitstop; cutoffUses.value = d.cutoffUses ?? []; effects.value = d.effects ?? [];
  }
  async function loadLedger() {
    if (!currentEpisode.value) return;
    const id = currentEpisode.value.id;
    const [l, i] = await Promise.all([api(`/ledger?episodeId=${id}`), api(`/item-log?episodeId=${id}`)]);
    if (currentEpisode.value?.id !== id) return;
    ledger.value = l.ledger; itemLog.value = i.items;
  }
  const loadItemLog = loadLedger;
  async function loadEpisodeScoped() {
    await Promise.all([loadAssignments(), loadProgress(), loadLedger()]);
  }
  async function loadAll() {
    await Promise.all([loadEpisodes(), loadTeams(), loadUsers(), loadAnnouncements(), loadShopItems()]);
    await loadEpisodeScoped();
    loaded.value = true;
  }
  /** Switching events: clear the previous event's data */
  function reset() {
    lastAppliedProgress = ++progressRequest;
    lastAppliedEpisode = ++episodeRequest;
    loaded.value = false;
    episodes.value = []; teams.value = []; users.value = []; announcements.value = [];
    assignments.value = []; progress.value = []; trProgress.value = []; dtDuels.value = []; duelQueues.value = []; effects.value = []; penalties.value = []; pitstop.value = []; ledger.value = [];
    lastReadId.value = 0;
    currentEpisodeId.value = Number(localStorage.getItem(epKey()) ?? 0) || 0;
  }

  function selectEpisode(id: number) {
    if (id === currentEpisodeId.value) return;
    // Do not let records from the previous episode remain visible while the
    // new episode is loading. Besides being confusing in the matrix, stale
    // pit-stop rows could otherwise be exported under the new episode title.
    lastAppliedProgress = ++progressRequest;
    assignments.value = [];
    progress.value = [];
    trProgress.value = [];
    penalties.value = [];
    pitstop.value = [];
    ledger.value = [];
    itemLog.value = [];
    cutoffUses.value = [];
    effects.value = [];
    dtDuels.value = [];
    duelQueues.value = [];
    currentEpisodeId.value = id;
    localStorage.setItem(epKey(), String(id));
  }
  watch(currentEpisodeId, () => {
    if (!loaded.value) return;
    loadEpisodeScoped().catch((e) => useUi().error(e));
  });

  /** Live invalidation notice */
  async function invalidate(scope: string, episodeId: number | null) {
    const mine = !episodeId || episodeId === currentEpisode.value?.id;
    switch (scope) {
      case 'episodes': await loadEpisodes(); if (mine) await loadAssignments(); break;
      case 'teams':
        await loadTeams();
        if (episodes.value.some(e => e.grouped && e.status === 'pending')) await loadEpisodes();
        break;
      case 'assignments': if (mine) await loadAssignments(); break;
      case 'progress': case 'pitstop':
        await Promise.all([mine ? loadProgress() : Promise.resolve(), loadTeams()]);
        if (episodes.value.some(e => e.grouped && e.status === 'pending' && (!episodeId || e.group_rank_episode_id === episodeId))) await loadEpisodes();
        break;
      case 'ledger': await loadTeams(); if (mine) await loadLedger(); break;
      case 'announcements': await loadAnnouncements(); break;
      case 'admin': await Promise.all([loadUsers(), loadEpisodes(), loadTeams(), loadShopItems()]); break;
    }
  }

  return {
    episodes, teams, users, announcements, shopItems, loadShopItems, unreadAnnouncements, markAnnouncementsRead, popupAnnouncements, dismissPopup, effects, effectsOn, effectOn, uturnOn, answerTwist, waitingUntil, waitLabel, statusIn, stoppedLabel, taskStart, startDelayed, legPenalty, currentEpisodeId, currentEpisode, assignments, progress, trProgress, dtDuels, duelQueues, duelState, penalties, pitstop, ledger, loaded,
    routeGroups, teamLegs, onRoute, sameRoute, teamsForLeg, aliveTeams, myAssignment, teamById, legById, lastEpisodeId, isLastEpisode, progressOf, trProgressOf, isLocked, teamLocked, lockReason, structureEditable, cutoffUses, cutoffUseCount, cutoffReadyAt, parentOf, branchOf, branchLocked, canRecord, canEdit, canAdjustCurrency, canAdjustCurrencyFor, currencyLegIds, canManagePenalty, canManagePenaltyFor, canRevert, canEliminate, episodePending, episodeFinished, canUploadTo, blockReason, extraMissing, memberOptions,
    loadAll, reset, loadEpisodes, loadTeams, loadUsers, loadAnnouncements, loadAssignments, loadProgress, loadLedger, loadItemLog, itemLog, selectEpisode, invalidate,
  };
});
