import { Hono } from 'hono';
import { all, get, run, tx, now } from '../db.js';
import { hostOnly, canRecordProgress, canManagePenalty, getAssignment, isHostRole, type Env, isAdminRole } from '../auth.js';
import { recomputeEliminations } from '../elimination.js';
import { audit, body, str, int, intParam, isoOrNull, notify, bad, notFound, forbidden, editLockReason, currencyMode } from '../util.js';
import { teamLabelMap } from './teams.js';
import { addLedgerEntry, revertLedgerEntry } from './ledger.js';
import { episodeInEvent } from './episodes.js';
import { prevEndTime, emptyProgress, chainAfterComplete, upsertProgress, chainedStart, taskStartMs, pitstopNet, branchLegOf, unchainAfterUndo } from '../progressCore.js';
import { twistAfterComplete, listEffects, answerOptions, answerEffect, assertCanAnswer, type Effect } from '../twist.js';
import { finishQueuedDuel, undoQueuedDuel, listDuelQueues, syncDuelEpisode } from '../duelQueue.js';
import { hasDuelPass, usesDuelQueue } from '../duelProgress.js';
import { dtDuelRoutes, listDtDuels } from './dtDuels.js';
import { assertSameRoute, assertTeamLeg, nextTeamLeg, teamLegs, type RouteGroup } from '../teamRoute.js';

export const progressRoutes = new Hono<Env>();
progressRoutes.route('/', dtDuelRoutes);

/** Only these leg types are mandatory for every team; Fast Forward / Speed Bump / U-Turn / Yield / Face Off affect some teams only */
const MANDATORY_TYPES = new Set(['SL', 'RI', 'TI', 'DT', 'RB', 'Union', 'Shuffle', 'Trap', 'TR', 'PS']);

/**
 * Check that every mandatory leg before this one is completed before the team records here.
 * Returns the names of unfinished legs (empty = ok). After a successful Fast Forward later legs are not required.
 */
export function missingPrerequisites(episodeId: number, teamId: number, legId: number, queuedOnly = false): string[] {
  const legs = teamLegs(episodeId, teamId);
  const idx = legs.findIndex((l) => l.id === legId);
  if (idx <= 0) return [];
  const prog = new Map(all('SELECT leg_id, completed_at, ff_result FROM progress WHERE episode_id = ? AND team_id = ?', episodeId, teamId).map((p) => [p.leg_id, p]));
  const missing: string[] = [];
  for (let i = 0; i < idx; i++) {
    const l = legs[i]!;
    const p = prog.get(l.id);
    if (l.type === 'FF' && p?.ff_result === 'success') {
      if (!l.route_group) return [];
      if (p.completed_at) return missing; // skip only the remaining legs on this route
    }
    if (!usesDuelQueue(l) && (queuedOnly || !MANDATORY_TYPES.has(l.type))) continue;
    if (!p?.completed_at) missing.push(l.type === 'RI' ? `→ ${l.name}` : l.name);
  }
  return missing;
}

function assertNoLaterCompletion(episodeId: number, teamId: number, legId: number, checkManual: boolean) {
  const later = all(
    `SELECT l.name FROM progress p JOIN legs l ON l.id = p.leg_id
     WHERE p.episode_id = ? AND p.team_id = ? AND l.sort > (SELECT sort FROM legs WHERE id = ?)
       AND p.completed_at IS NOT NULL AND l.type != 'SQ'`, episodeId, teamId, legId);
  if (later.length) throw bad(`后面的环节已有记录（${later.map((r) => r.name).join('、')}），请先撤销后面的`);
  // A manual pit-stop check-in is stored separately from the normal progress rows.
  if (checkManual && get('SELECT 1 FROM pitstop_results WHERE episode_id=? AND team_id=? AND checkin_at IS NOT NULL', episodeId, teamId)) {
    throw bad('请先撤销中继站签到，再撤销前面的环节');
  }
}

export function listCutoffUses(episodeId: number) {
  return all('SELECT * FROM cutoff_uses WHERE episode_id = ? ORDER BY used_at, id', episodeId);
}
/** When a team's cutoff becomes available next (ms); null = the team is not currently on this leg */
function cutoffReadyAt(teamId: number, leg: { id: number; episode_id: number }, cf: { id: number; start_min: number; interval_min: number }): number | null {
  const p = get<{ arrived_at: string | null; completed_at: string | null; settle_min: number }>('SELECT arrived_at, completed_at, settle_min FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', leg.episode_id, teamId, leg.id);
  if (!p?.arrived_at || p.completed_at) return null;
  let ready = taskStartMs(p)! + cf.start_min * 60000; // counted from the task start: waiting is not part of it
  const last = get<{ used_at: string }>('SELECT used_at FROM cutoff_uses WHERE team_id = ? AND cutoff_id = ? ORDER BY used_at DESC, id DESC LIMIT 1', teamId, cf.id);
  if (last) ready = Math.max(ready, new Date(last.used_at).getTime() + cf.interval_min * 60000);
  return ready;
}

/** Use a cutoff once: hosts any team, follows their own. The team must be on the leg with the countdown elapsed; coin mode charges the configured cost, even into debt */
progressRoutes.post('/cutoffs/:id/use', async (c) => {
  const cutoffId = intParam(c, 'id');
  const user = c.get('user');
  const b = await body(c);
  const teamId = int(b.teamId, 0);
  const cf = get<any>('SELECT * FROM leg_cutoffs WHERE id = ?', cutoffId);
  if (!cf) throw notFound('熔断不存在');
  const leg = get<any>('SELECT * FROM legs WHERE id = ?', cf.leg_id);
  if (!leg) throw notFound('环节不存在');
  const episode = episodeInEvent(c, leg.episode_id);
  const team = get<{ id: number; status: string; currency: number; event_id: number }>('SELECT * FROM teams WHERE id = ?', teamId);
  if (!team || team.event_id !== c.get('event').id) throw notFound('队伍不存在');
  if (!isAdminRole(user.role) && episode.status === 'pending') throw bad(`${episode.code} 尚未开始`);
  { const r = editLockReason(user, episode as { status: string; code: string }, team); if (r) throw forbidden(r); }
  if (!canRecordProgress(user, episode.id, teamId, leg.id)) throw forbidden('只有主办或该队伍的跟队可以使用熔断');
  assertTeamLeg(episode.id, teamId, leg.id);
  const ready = cutoffReadyAt(teamId, leg, cf);
  if (ready === null) throw bad('该队伍不在此环节进行中');
  const nowMs = Date.now();
  if (nowMs < ready - 2000) throw bad(`熔断尚未就绪，还需 ${Math.ceil((ready - nowMs) / 1000)} 秒`);
  let ledgerId: number | null = null;
  // a cutoff may put the team in debt: the balance can go negative
  if (cf.cost > 0 && currencyMode() === 'coin') {
    ledgerId = addLedgerEntry({ episodeId: episode.id, teamId, delta: -cf.cost, reason: `熔断：${cf.name}`, legId: leg.id, kind: 'cutoff', user });
  }
  const r = run(
    'INSERT INTO cutoff_uses(episode_id, leg_id, team_id, cutoff_id, cutoff_name, used_at, used_by, used_by_name, ledger_id) VALUES (?,?,?,?,?,?,?,?,?)',
    episode.id, leg.id, teamId, cf.id, cf.name, now(), user.id, user.displayName, ledgerId,
  );
  audit(user, 'cutoff_use', 'team', teamId, undefined, { cutoff: cf.name, leg: leg.name, ledgerId });
  notify('progress', episode.id);
  if (ledgerId) { notify('ledger', episode.id); notify('teams'); }
  return c.json({ id: Number(r.lastInsertRowid) });
});

/** Delete a cutoff use (host): the charge is reverted as well */
progressRoutes.delete('/cutoff-uses/:id', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const user = c.get('user');
  const u = get<any>('SELECT * FROM cutoff_uses WHERE id = ?', id);
  if (!u) throw notFound('使用记录不存在');
  const episode = episodeInEvent(c, u.episode_id);
  { const r = editLockReason(user, episode as { status: string; code: string }, get<{ status: string }>('SELECT status FROM teams WHERE id = ?', u.team_id)); if (r) throw forbidden(r); }
  if (u.ledger_id) revertLedgerEntry(u.ledger_id, user);
  run('DELETE FROM cutoff_uses WHERE id = ?', id);
  audit(user, 'cutoff_use_delete', 'team', u.team_id, u);
  notify('progress', episode.id);
  if (u.ledger_id) { notify('ledger', episode.id); notify('teams'); }
  return c.json({ ok: true });
});

export function listProgress(episodeId: number) { return all('SELECT * FROM progress WHERE episode_id = ? ORDER BY id', episodeId); }
export function listTrTaskProgress(episodeId: number) { return all('SELECT p.*, t.leg_id, t.sort AS task_sort, t.name AS task_name FROM tr_task_progress p JOIN tr_tasks t ON t.id=p.task_id WHERE p.episode_id=? ORDER BY t.leg_id, t.sort, t.id, p.team_id', episodeId); }
export function listPenalties(episodeId: number) {
  const labels = teamLabelMap();
  return all(
    `SELECT p.*, t.name AS team_name, COALESCE(u.display_name, CASE WHEN p.applied_by = 0 THEN '系统' END) AS applied_by_name, l.name AS leg_name
     FROM penalties p JOIN teams t ON t.id = p.team_id LEFT JOIN users u ON u.id = p.applied_by LEFT JOIN legs l ON l.id = p.leg_id
     WHERE p.episode_id = ? ORDER BY p.id DESC`,
    episodeId,
  ).map((r) => ({ ...r, team_name: labels.get(r.team_id) ?? r.team_name }));
}

progressRoutes.get('/episodes/:id/progress', (c) => {
  const episodeId = intParam(c, 'id');
  episodeInEvent(c, episodeId);
  return c.json({ progress: listProgress(episodeId), trProgress: listTrTaskProgress(episodeId), penalties: listPenalties(episodeId), pitstop: pitstopRows(episodeId), cutoffUses: listCutoffUses(episodeId), effects: effectsFor(episodeId), dtDuels: listDtDuels(episodeId), duelQueues: listDuelQueues(episodeId) });
});

/** Twist effects of the episode, each with the answers its target can still give (shield / reflect) */
function effectsFor(episodeId: number) {
  return listEffects(episodeId).map((e) => ({ ...e, options: answerOptions(e) }));
}
/** The hit team answers a twist effect: { answer: 'shield' | 'reflect' | 'accept' } */
progressRoutes.post('/effects/:id/answer', async (c) => {
  const user = c.get('user');
  const ef = get<Effect>('SELECT * FROM twist_effects WHERE id = ?', intParam(c, 'id'));
  if (!ef) throw notFound('记录不存在');
  const episode = episodeInEvent(c, ef.episode_id);
  { const r = editLockReason(user, episode as { status: string; code: string }, get<{ status: string }>('SELECT status FROM teams WHERE id = ?', ef.target_team_id)); if (r) throw forbidden(r); }
  assertCanAnswer(user, ef, isHostRole(user.role), getAssignment(ef.episode_id, user.id)?.role === 'follow' ? getAssignment(ef.episode_id, user.id)!.team_id : null);
  const { answer } = await body(c);
  if (!['shield', 'reflect', 'accept'].includes(answer)) throw bad('未知操作');
  answerEffect(ef, answer, user);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  return c.json({ ok: true });
});

/**
 * Record an action. action:
 *  arrive | complete | undo_arrive | undo_complete | detour | roadblock | ff | note
 */
async function recordTrTask(c: any, b: any, user: any, episodeId: number, teamId: number, legId: number, action: string) {
  const leg = get<any>("SELECT * FROM legs WHERE id=? AND episode_id=? AND type='TR'", legId, episodeId);
  if (!leg) return false;
  const taskId = int(b.taskId ?? b.trTaskId, 0);
  if (!taskId) throw bad('巡回记录缺少子任务');
  const task = get<any>("SELECT * FROM tr_tasks WHERE id=? AND leg_id=? AND type='TI'", taskId, legId);
  if (!task) throw notFound('巡回子任务不存在');
  const episode = get<{status:string;code:string}>('SELECT status,code FROM episodes WHERE id=?', episodeId)!;
  if (!isAdminRole(user.role) && episode.status === 'pending') throw bad(`${episode.code} 尚未开始，开始赛段后才能记录`);
  assertTeamLeg(episodeId, teamId, legId);
  const missing = ['arrive', 'complete'].includes(action) ? missingPrerequisites(episodeId, teamId, legId) : [];
  if (missing.length) throw bad(`该队伍还没有完成前面的环节：${missing.join('、')}`);
  const team = get<{status:string}>('SELECT status FROM teams WHERE id=? AND event_id=?', teamId, c.get('event').id);
  if (!team) throw notFound('队伍不存在');
  if (!canRecordProgress(user, episodeId, teamId, legId)) throw forbidden('你没有该队伍/站点的记录权限');
  const lock = editLockReason(user, episode, team); if (lock) throw forbidden(lock);
  if (['undo_arrive','undo_complete'].includes(action) && !isHostRole(user.role)) throw forbidden('撤销记录仅主办可操作');
  if (!['arrive','complete','undo_arrive','undo_complete','note'].includes(action)) throw bad('未知巡回动作');
  const before = get<any>('SELECT * FROM tr_task_progress WHERE episode_id=? AND team_id=? AND task_id=?', episodeId, teamId, taskId);
  const parent = get<any>('SELECT * FROM progress WHERE episode_id=? AND team_id=? AND leg_id=?', episodeId, teamId, legId);
  if (parent?.completed_at && ['arrive', 'complete', 'note'].includes(action)) throw bad('巡回已完成，不能再记录子任务');
  if (action === 'undo_arrive' && before?.completed_at) throw bad('请先撤销巡回任务完成');
  if (action === 'undo_complete') throw bad('巡回子任务完成不能单独撤销，请联系主办处理');
  let t = now(); const at = isoOrNull(b.at); if (at) { if (new Date(at).getTime() > Date.now()+120000) throw bad('记录时间不能晚于当前时间'); t=at; }
  const parentStart = parent?.arrived_at ?? prevEndTime(episodeId, teamId, leg.sort);
  if (parentStart && new Date(t).getTime() < new Date(parentStart).getTime()) throw bad(`巡回任务时间不能早于巡回开始时间（${parentStart}）`);
  const cur = before ?? { arrived_at:null, completed_at:null, note:'' }; const next = {...cur};
  if (action === 'arrive') { if (cur.arrived_at) return true; next.arrived_at=t; }
  else if (action === 'complete') { if (cur.completed_at) return true; if (!cur.arrived_at) next.arrived_at=t; next.completed_at=t; }
  else if (action === 'undo_arrive') { next.arrived_at=null; next.completed_at=null; }
  else if (action === 'note') next.note=str(b.value,1000);
  tx(() => {
    let pp = parent;
    if (!pp && action !== 'undo_arrive') { const start = prevEndTime(episodeId, teamId, leg.sort); upsertProgress(episodeId,teamId,legId,{...emptyProgress(),arrived_at:start ?? t},user.id); pp=get<any>('SELECT * FROM progress WHERE episode_id=? AND team_id=? AND leg_id=?',episodeId,teamId,legId); }
    if (action === 'undo_arrive' && parent && !parent.completed_at) upsertProgress(episodeId,teamId,legId,{...parent,arrived_at:null},user.id);
    run(`INSERT INTO tr_task_progress(episode_id,team_id,task_id,arrived_at,completed_at,note,recorded_by,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(episode_id,team_id,task_id) DO UPDATE SET arrived_at=excluded.arrived_at,completed_at=excluded.completed_at,note=excluded.note,recorded_by=excluded.recorded_by,updated_at=excluded.updated_at`,episodeId,teamId,taskId,next.arrived_at,next.completed_at,next.note ?? '',user.id,now());
    if (action === 'complete') { const n=get<{n:number}>('SELECT COUNT(*) AS n FROM tr_task_progress WHERE episode_id=? AND team_id=? AND task_id IN (SELECT id FROM tr_tasks WHERE leg_id=?) AND completed_at IS NOT NULL',episodeId,teamId,legId)!.n; const total=get<{n:number}>('SELECT COUNT(*) AS n FROM tr_tasks WHERE leg_id=?',legId)!.n; if(n >= Math.min(leg.tr_required_count || total,total) && !(pp?.completed_at)){ const end=next.completed_at!; upsertProgress(episodeId,teamId,legId,{...(pp ?? emptyProgress()),arrived_at:pp?.arrived_at ?? next.arrived_at ?? end,completed_at:end},user.id); chainAfterComplete(episodeId,teamId,leg.sort,end,user.id,'TR'); } }
  });
  audit(user,'progress:tr-task','tr_task_progress',`${episodeId}/${teamId}/${taskId}`,before,next); notify('progress',episodeId); return true;
}

function completeTrParent(c: any, b: any, user: any, episodeId: number, teamId: number, legId: number) {
  const leg=get<any>("SELECT * FROM legs WHERE id=? AND episode_id=? AND type='TR'",legId,episodeId); if(!leg) throw notFound('环节不存在');
  const ep=get<any>('SELECT status,code FROM episodes WHERE id=?',episodeId)!; if(!isAdminRole(user.role)&&ep.status==='pending') throw bad(`${ep.code} 尚未开始，开始赛段后才能记录`);
  const team=get<any>('SELECT status FROM teams WHERE id=? AND event_id=?',teamId,c.get('event').id); if(!team) throw notFound('队伍不存在');
  if(!canRecordProgress(user,episodeId,teamId,legId)) throw forbidden('你没有该队伍/站点的记录权限'); const lock=editLockReason(user,ep,team);if(lock)throw forbidden(lock);
  const p=get<any>('SELECT * FROM progress WHERE episode_id=? AND team_id=? AND leg_id=?',episodeId,teamId,legId); if(p?.completed_at)return;
  const total=get<{n:number}>('SELECT COUNT(*) AS n FROM tr_tasks WHERE leg_id=?',legId)!.n; const req=Math.min(leg.tr_required_count||total,total); const done=get<{n:number}>('SELECT COUNT(*) AS n FROM tr_task_progress WHERE episode_id=? AND team_id=? AND task_id IN (SELECT id FROM tr_tasks WHERE leg_id=?) AND completed_at IS NOT NULL',episodeId,teamId,legId)!.n; if(done<req)throw bad(`还需完成 ${req-done} 个巡回任务`);
  let t=now();const at=isoOrNull(b.at);if(at){if(new Date(at).getTime()>Date.now()+120000)throw bad('记录时间不能晚于当前时间');t=at;}
  tx(()=>{const pp=p??{...emptyProgress(),arrived_at:prevEndTime(episodeId,teamId,leg.sort)??t};upsertProgress(episodeId,teamId,legId,{...pp,arrived_at:pp.arrived_at??t,completed_at:t},user.id);chainAfterComplete(episodeId,teamId,leg.sort,t,user.id,'TR');});notify('progress',episodeId);return true;
}

progressRoutes.post('/progress', async (c) => {
  const user = c.get('user');
  const b = await body(c);
  const episodeId = int(b.episodeId), teamId = int(b.teamId), legId = int(b.legId);
  let action = String(b.action ?? '');
  if (!episodeId || !teamId || !legId) throw bad('缺少赛段/队伍/环节');
  episodeInEvent(c, episodeId);
  const leg = get<any>('SELECT * FROM legs WHERE id = ? AND episode_id = ?', legId, episodeId);
  if (!leg) throw notFound('环节不存在');
  if (leg.type === 'TR') { if (b.taskId === undefined && b.trTaskId === undefined) { if (action !== 'complete') throw bad('巡回记录需要选择子任务'); completeTrParent(c,b,user,episodeId,teamId,legId); return c.json({ok:true}); } await recordTrTask(c,b,user,episodeId,teamId,legId,action); return c.json({ok:true}); }
  if (action === 'single') action = 'complete'; // old-client compatibility: every leg records start / end
  const route = assertTeamLeg(episodeId, teamId, legId);
  const episode = get<{ status: string; code: string }>('SELECT status, code FROM episodes WHERE id = ?', episodeId)!;
  if (!isAdminRole(user.role) && episode.status === 'pending') throw bad(`${episode.code} 尚未开始，开始赛段后才能记录`);
  { const r = editLockReason(user, episode, null); if (r) throw forbidden(r); }
  if (['arrive', 'complete'].includes(action) && leg.type !== 'SQ') {
    const missing = missingPrerequisites(episodeId, teamId, legId);
    if (missing.length) throw bad(`该队伍还没有完成前面的环节：${missing.join('、')}`);
  }
  if (['target', 'detour', 'roadblock', 'ff'].includes(action)) {
    const cur = get('SELECT arrived_at, completed_at FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, legId);
    if (!cur?.arrived_at) throw bad('请先记录开始，再填写环节信息');
    if (cur.completed_at) throw bad('已记录完成，环节信息请通过“修改记录”修改');
  }
  if (['undo_arrive', 'undo_complete'].includes(action)) {
    assertNoLaterCompletion(episodeId, teamId, legId, !!route && leg.type !== 'SQ' && leg.type !== 'PS');
  }
  const team = get<{ status: string }>('SELECT status FROM teams WHERE id=? AND event_id=?', teamId, c.get('event').id);
  if (!team) throw notFound('队伍不存在');
  if (!canRecordProgress(user, episodeId, teamId, legId)) throw forbidden('你没有该队伍/站点的记录权限');
  // eliminated / withdrawn teams: only admins may change their records
  { const r = editLockReason(user, null, team); if (r) throw forbidden(r); }
  if (['undo_arrive', 'undo_complete'].includes(action) && !isHostRole(user.role)) throw forbidden('撤销记录仅主办可操作');

  const before = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, legId);
  if (action === 'undo_arrive' && before?.completed_at && (usesDuelQueue(leg) || hasDuelPass(legId, teamId, before.completed_at))) {
    throw bad('请先撤销本队通过对决的记录');
  }
  if (usesDuelQueue(leg) && leg.type === 'DT' && action === 'detour') validateQueueChoice(leg, before?.detour_choice, str(b.value, 100));
  // Side quest: can only be entered while the main leg runs; after the main leg completes ordinary crew cannot edit it. Main leg: cannot complete while a side quest runs
  if (leg.type === 'SQ' && ['arrive', 'complete'].includes(action)) {
    const parent = parentLegOf(leg);
    const pp = parent ? get('SELECT arrived_at, completed_at FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, parent.id) : null;
    if (!pp?.arrived_at) throw bad('主线还没有开始，不能进入支线');
    if (pp.completed_at && !isHostRole(user.role)) throw forbidden('主线已记录完成，支线不能再修改');
    if (action === 'complete' && !before?.arrived_at) throw bad('请先记录开始支线');
  }
  if (action === 'complete' && leg.type !== 'SQ') {
    const br = branchLegOf(leg);
    const bp = br ? get('SELECT arrived_at, completed_at FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, br.id) : null;
    if (bp?.arrived_at && !bp.completed_at) throw bad('支线进行中，请先记录结束支线');
  }
  // Record time: the client shows a form defaulting to server time; the future is not allowed
  let t = now();
  const at = isoOrNull(b.at);
  if (at) {
    if (new Date(at).getTime() > Date.now() + 2 * 60 * 1000) throw bad('记录时间不能晚于当前时间');
    t = at;
  }
  // a side quest cannot start before its main leg does (e.g. while the team waits there because of a twist card)
  if (leg.type === 'SQ' && action === 'arrive') {
    const parent = parentLegOf(leg);
    const ps = parent ? taskStartMs(get('SELECT arrived_at, settle_min FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, parent.id)) : null;
    if (ps && new Date(t).getTime() < ps) throw bad('主线还在原地等待，开始后才能进入支线');
  }
  const cur = before ?? {
    arrived_at: null, completed_at: null, detour_choice: null, roadblock_by: null, ff_result: null, target_team_id: null, note: '',
  };
  const next = { ...cur };
  let already = false; // Idempotent: repeated clicks / retries do not error and keep the first time
  switch (action) {
    case 'arrive':
      if (cur.arrived_at) already = true;
      else next.arrived_at = t;
      break;
    case 'complete':
      if (cur.completed_at) already = true;
      else {
        // legs with extra info must have it filled before completion
        if (leg.type === 'DT' && !cur.detour_choice) throw bad('请先填写绕道选择');
        if (leg.type === 'RB' && !cur.roadblock_by) throw bad('请先填写路障完成人');
        if (leg.type === 'FF' && !cur.ff_result) throw bad('请先填写快进结果');
        if (leg.type === 'Union') {
          // Union: both teams must pick each other first; either side's completion records both
          if (!cur.target_team_id) throw bad('请先选择合作队伍');
          assertTeamLeg(episodeId, cur.target_team_id, legId);
          const mate = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, cur.target_team_id, legId);
          if (!mate || mate.target_team_id !== teamId) throw bad('合作队伍尚未选择本队，双方互选后才能记录完成');
        }
        // start time = the previous completed leg's end time (empty for the first leg); a side quest's start comes from "start side quest" and is not chained
        if (!next.arrived_at && leg.type !== 'SQ') next.arrived_at = prevEndTime(episodeId, teamId, leg.sort);
        const startMs = taskStartMs(next);
        if (startMs !== null && new Date(t).getTime() < startMs) {
          // a start in the future is a wait on the spot: a twist card's (missile / 让路 / 让行; name the card), then the penalties settled here
          const nowMs = Date.now();
          const card = next.arrived_at! > now() ? get<{ item_name: string }>("SELECT item_name FROM twist_effects WHERE episode_id = ? AND target_team_id = ? AND leg_id = ? AND status = 'hit' AND mode = 'delay_start' ORDER BY wait_until DESC LIMIT 1", episodeId, teamId, legId)?.item_name : null;
          if (startMs > nowMs) throw bad(next.arrived_at! > now() ? `「${card ?? 'twist 卡'}」原地等待中，开始时间还没到，不能记录` : `结算前面环节的补时罚时，原地等待中（${next.settle_min} 分钟），开始时间还没到，不能记录`);
          throw bad(`完成时间不能早于开始时间（${new Date(startMs).toISOString()}）`);
        }
        next.completed_at = t;
      }
      break;
    case 'undo_arrive':
      next.arrived_at = null;
      next.completed_at = null;
      break;
    case 'target': {
      const tid = int(b.value, 0);
      if (tid) assertSameRoute(episodeId, route, tid);
      next.target_team_id = tid || null;
      break;
    }
    case 'undo_complete':
      next.completed_at = null;
      break;
    case 'detour':
      next.detour_choice = str(b.value, 100) || null;
      break;
    case 'roadblock':
      next.roadblock_by = str(b.value, 100) || null;
      break;
    case 'ff':
      next.ff_result = ['success', 'fail'].includes(b.value) ? b.value : null;
      break;
    case 'note':
      next.note = str(b.value, 1000);
      break;
    default:
      throw bad('未知动作');
  }
  if (!already) {
    tx(() => {
      if (action === 'undo_complete' && undoQueuedDuel(episodeId, teamId, legId, user.id)) return;
      if (action === 'complete' && usesDuelQueue(leg) &&
          finishQueuedDuel(episodeId, teamId, legId, t, user.id, { duelId: b.duelId })) return;
      upsertProgress(episodeId, teamId, legId, next, user.id);
      if (action === 'complete') chainAfterComplete(episodeId, teamId, leg.sort, next.completed_at, user.id, leg.type);
      if (action === 'complete' && next.completed_at) twistAfterComplete(episodeId, teamId, leg, next.completed_at);
      if (action === 'complete' && leg.type === 'Union' && next.target_team_id) {
        // the partner team is completed at the same time; both continue separately afterwards
        const mate = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, next.target_team_id, legId);
        if (mate && !mate.completed_at) {
          const mateNext = { ...mate, arrived_at: mate.arrived_at ?? prevEndTime(episodeId, mate.team_id, leg.sort), completed_at: next.completed_at };
          upsertProgress(episodeId, mate.team_id, legId, mateNext, user.id);
          chainAfterComplete(episodeId, mate.team_id, leg.sort, next.completed_at, user.id);
          twistAfterComplete(episodeId, mate.team_id, leg, next.completed_at);
          audit(user, 'progress:complete', 'progress', `${episodeId}/${mate.team_id}/${legId}`, mate, mateNext);
        }
      }
      if (action === 'undo_complete' && cur.completed_at) unchainAfterUndo(episodeId, teamId, leg.sort, cur.completed_at, user.id, leg.type);
    });
    audit(user, `progress:${action}`, 'progress', `${episodeId}/${teamId}/${legId}`, before, next);
    notify('progress', episodeId);
    if (recomputeEliminations(c.get('event').id)) notify('teams');
    syncDuelEpisode(episodeId);
  }
  const progress = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, legId);
  return c.json({ progress, already });
});

function validateQueueChoice(leg: { detour_a: string; detour_b: string }, previous: string | null, choice: string | null) {
  if (previous === choice) return;
  if (previous === '回转' || (choice && choice !== (leg.detour_a || 'A') && choice !== (leg.detour_b || 'B'))) {
    throw bad('请选择本环节的有效绕道选项，回转由系统记录');
  }
}
function parentLegOf(leg: { id: number; episode_id: number; sort: number; type: string }) {
  if (leg.type !== 'SQ') return null;
  return get<{ id: number; type: string }>(`SELECT id, type FROM legs WHERE episode_id = ? AND sort < ?
    AND route_group IS (SELECT route_group FROM legs WHERE id = ?) ORDER BY sort DESC, id DESC LIMIT 1`, leg.episode_id, leg.sort, leg.id) ?? null;
}
/** When an edit changes the end time: if the next leg's start still equals the old value (or is empty), move it to the new one */
function rechainAfterEdit(episodeId: number, teamId: number, sort: number, oldEnd: string | null, newEnd: string | null, userId: number, legType = '') {
  if (oldEnd === newEnd || legType === 'SQ') return;
  const nextLeg = nextTeamLeg(episodeId, teamId, sort);
  if (!nextLeg) return;
  const np = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, nextLeg.id) ?? emptyProgress();
  if (np.completed_at) return;
  if (np.arrived_at && np.arrived_at !== chainedStart(episodeId, teamId, nextLeg.id, oldEnd, false)) return; // the next leg's start was edited by hand: leave it
  upsertProgress(episodeId, teamId, nextLeg.id, { ...np, arrived_at: chainedStart(episodeId, teamId, nextLeg.id, newEnd) }, userId);
}

/** Edit a record: hosts any; follows may edit existing records of their own team in a running episode (cannot clear times or set the future) */
progressRoutes.put('/progress/:episodeId/:teamId/:legId', async (c) => {
  const episodeId = intParam(c, 'episodeId'), teamId = intParam(c, 'teamId'), legId = intParam(c, 'legId');
  const b = await body(c);
  episodeInEvent(c, episodeId);
  const user = c.get('user');
  const legRow = get<{ id: number; episode_id: number; sort: number; type: string; duel_wait_min: number | null; dt_group_duel: number; detour_a: string; detour_b: string }>(
    'SELECT * FROM legs WHERE id = ? AND episode_id = ?', legId, episodeId);
  if (!legRow) throw notFound('环节不存在');
  const before = get('SELECT * FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, legId);
  const next = {
    arrived_at: isoOrNull(b.arrivedAt),
    completed_at: isoOrNull(b.completedAt),
    detour_choice: str(b.detourChoice, 100) || null,
    roadblock_by: str(b.roadblockBy, 100) || null,
    ff_result: ['success', 'fail'].includes(b.ffResult) ? b.ffResult : null,
    target_team_id: int(b.targetTeamId, 0) || null,
    note: str(b.note, 1000),
    settle_min: before?.settle_min ?? 0, // kept up to date by the settlement
  };
  const episodeRow = get('SELECT status, code FROM episodes WHERE id = ?', episodeId)!;
  if (episodeRow.status === 'pending' && !isAdminRole(user.role)) throw bad(`${episodeRow.code} 尚未开始，开始赛段后才能操作`);
  const teamRow = get<{ status: string }>('SELECT status FROM teams WHERE id=? AND event_id=?', teamId, c.get('event').id);
  if (!teamRow) throw notFound('队伍不存在');
  { const r = editLockReason(user, episodeRow as { status: string; code: string }, teamRow); if (r) throw forbidden(r); }
  if (!isHostRole(user.role)) {
    if (!canRecordProgress(user, episodeId, teamId, legId)) throw forbidden('只能修改所跟队伍的记录');
    if (!before) throw bad('还没有记录，请先记录');
    if ((before.arrived_at && !next.arrived_at) || (before.completed_at && !next.completed_at)) throw bad('跟队不能清空已有时间，如需撤销请联系主办');
    const limit = Date.now() + 2 * 60 * 1000;
    for (const t of [next.arrived_at, next.completed_at]) if (t && new Date(t).getTime() > limit) throw bad('记录时间不能晚于当前时间');
  }
  if (next.arrived_at && next.completed_at && next.completed_at < next.arrived_at) throw bad('完成时间不能早于开始时间');
  const route = assertTeamLeg(episodeId, teamId, legId);
  if (next.target_team_id) assertSameRoute(episodeId, route, next.target_team_id);
  if (route && legRow.type !== 'SQ' && legRow.type !== 'PS' && before?.completed_at && !next.completed_at) {
    assertNoLaterCompletion(episodeId, teamId, legId, true);
  }
  const queueEnabled = usesDuelQueue(legRow);
  if (next.completed_at !== (before?.completed_at ?? null) && (queueEnabled || hasDuelPass(legId, teamId, before?.completed_at))) {
    throw bad('对决完成时间由胜方记录完成或末队自动通过产生，撤销请用「撤销完成」');
  }
  if (queueEnabled) {
    if (legRow.type === 'DT') validateQueueChoice(legRow, before?.detour_choice, next.detour_choice);
    if (before?.completed_at && before.detour_choice !== next.detour_choice) throw bad('请先撤销完成，再修改分组');
  }
  if (legRow.type !== 'SQ' && ((next.arrived_at && !before?.arrived_at) || (next.completed_at && !before?.completed_at))) {
    const missing = missingPrerequisites(episodeId, teamId, legId, !route);
    if (missing.length) throw bad(`请先完成前面的环节：${missing.join('、')}`);
  }
  if (legRow.type === 'SQ' && !isHostRole(user.role)) {
    const parent = parentLegOf(legRow);
    const pp = parent ? get('SELECT completed_at FROM progress WHERE episode_id = ? AND team_id = ? AND leg_id = ?', episodeId, teamId, parent.id) : null;
    if (pp?.completed_at) throw forbidden('主线已记录完成，支线不能再修改');
  }
  tx(() => {
    upsertProgress(episodeId, teamId, legId, next, user.id);
    rechainAfterEdit(episodeId, teamId, legRow.sort, before?.completed_at ?? null, next.completed_at, user.id, legRow.type);
    if (!before?.completed_at && next.completed_at) twistAfterComplete(episodeId, teamId, legRow, next.completed_at);
  });
  audit(user, 'progress:edit', 'progress', `${episodeId}/${teamId}/${legId}`, before, next);
  notify('progress', episodeId);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  syncDuelEpisode(episodeId);
  return c.json({ ok: true });
});

// ---------- Penalties ----------
/** Penalty: positive minutes add a penalty, negative minutes credit time. Hosts and this episode's station crew may do it */
progressRoutes.post('/episodes/:id/penalties', async (c) => {
  const episodeId = intParam(c, 'id');
  episodeInEvent(c, episodeId);
  const user = c.get('user');
  const b = await body(c);
  const teamId = int(b.teamId), minutes = int(b.minutes);
  if (!teamId || !minutes) throw bad('缺少队伍或罚时分钟数');
  if (!canManagePenalty(user, episodeId, teamId, int(b.legId, 0) || null)) throw forbidden('主办可操作所有队伍；跟队只能操作所跟队伍；站点只能记在自己驻守的环节上');
  const teamRow = get<{ status: string }>('SELECT status FROM teams WHERE id = ?', teamId);
  if (!teamRow) throw notFound('队伍不存在');
  const epRow = get<{ status: string; code: string }>('SELECT status, code FROM episodes WHERE id = ?', episodeId);
  if (!epRow) throw notFound('赛段不存在');
  if (epRow.status === 'pending' && !isAdminRole(user.role)) throw bad(`${epRow.code} 尚未开始，开始赛段后才能操作罚时`);
  { const r = editLockReason(user, epRow, teamRow); if (r) throw forbidden(r); }
  const legId = int(b.legId, 0) || null;
  assertTeamLeg(episodeId, teamId, legId);
  if (!legId && !isHostRole(user.role)) throw forbidden('“其他”环节的罚时/补时只能由主办操作，请选择具体环节');
  const r = run(
    'INSERT INTO penalties(episode_id, team_id, minutes, reason, applied_by, applied_at, leg_id) VALUES (?,?,?,?,?,?,?)',
    episodeId, teamId, minutes, str(b.reason, 200), user.id, now(), legId,
  );
  audit(user, 'create', 'penalty', Number(r.lastInsertRowid), undefined, { episodeId, teamId, minutes, reason: b.reason });
  notify('progress', episodeId);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  return c.json({ id: Number(r.lastInsertRowid) });
});

/** Revert a penalty / credit: only its author or a host */
progressRoutes.post('/penalties/:id/revert', (c) => {
  const id = intParam(c, 'id');
  const user = c.get('user');
  const orig = get('SELECT * FROM penalties WHERE id = ?', id);
  if (!orig) throw notFound('罚时记录不存在');
  episodeInEvent(c, orig.episode_id);
  if (!isHostRole(user.role) && orig.applied_by !== user.id) throw forbidden('只有发出这条记录的本人或主办可以撤销');
  { const r = editLockReason(user, get<{ status: string; code: string }>('SELECT status, code FROM episodes WHERE id = ?', orig.episode_id), get<{ status: string }>('SELECT status FROM teams WHERE id = ?', orig.team_id)); if (r) throw forbidden(r); }
  if (orig.reverted) throw bad('这条记录已经撤销过了');
  if (orig.reverts_id) throw bad('撤销记录本身不能再撤销');
  const newId = tx(() => {
    run('UPDATE penalties SET reverted = 1 WHERE id = ?', id);
    const r = run(
      'INSERT INTO penalties(episode_id, team_id, minutes, reason, applied_by, applied_at, reverts_id, leg_id) VALUES (?,?,?,?,?,?,?,?)',
      orig.episode_id, orig.team_id, -orig.minutes, `撤销：${orig.reason || (orig.minutes > 0 ? '罚时' : '补充时间')}`, user.id, now(), id, orig.leg_id ?? null,
    );
    return Number(r.lastInsertRowid);
  });
  audit(user, 'penalty_revert', 'penalty', id, { minutes: orig.minutes }, { revertId: newId });
  notify('progress', orig.episode_id);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  return c.json({ id: newId });
});

// ---------- Pit-stop results ----------
export function pitstopRows(episodeId: number) {
  const psLeg = get('SELECT id FROM legs WHERE episode_id = ? AND type = ? ORDER BY sort DESC LIMIT 1', episodeId, 'PS');
  const grouped = !!get('SELECT 1 FROM episodes WHERE id=? AND grouped=1', episodeId);
  const groups = new Map<number, RouteGroup>();
  const eliminatedBeforeFinish = new Set<number>();
  if (grouped) {
    for (const g of all('SELECT team_id, route_group FROM episode_groups WHERE episode_id=?', episodeId)) groups.set(g.team_id, g.route_group);
    for (const t of all("SELECT t.id FROM teams t JOIN legs l ON l.id=t.eliminated_leg_id WHERE l.episode_id=? AND l.type!='PS'", episodeId)) {
      eliminatedBeforeFinish.add(t.id);
    }
  }
  const labels = teamLabelMap();
  const teams = all<any>('SELECT id, code, name, status, eliminated_leg_id FROM teams WHERE event_id = (SELECT event_id FROM episodes WHERE id = ?) ORDER BY sort, id', episodeId).map((t): any => ({ ...t, name: labels.get(t.id) ?? t.name }));
  const results = new Map(all('SELECT * FROM pitstop_results WHERE episode_id = ?', episodeId).map((r) => [r.team_id, r]));
  const penalties = pitstopNet(episodeId); // what was waited out at sudden-death legs is settled already
  const psProgress = new Map<number, string | null>();
  if (psLeg) for (const p of all('SELECT team_id, completed_at FROM progress WHERE episode_id = ? AND leg_id = ?', episodeId, psLeg.id)) psProgress.set(p.team_id, p.completed_at);
  const rows = teams.map((t) => {
    const r = results.get(t.id);
    const checkin = r?.checkin_at ?? psProgress.get(t.id) ?? null;
    const pen = penalties.get(t.id) ?? 0;
    const finalMs = checkin ? new Date(checkin).getTime() + pen * 60000 : null;
    return {
      team_id: t.id, team_code: t.code, team_name: t.name, team_status: t.status,
      ...(grouped ? { route_group: groups.get(t.id) ?? null, group_rank: null as number | null } : {}),
      checkin_at: checkin, checkin_source: r?.checkin_at ? 'manual' : psProgress.get(t.id) ? 'progress' : null,
      penalty_minutes: pen, final_time: finalMs ? new Date(finalMs).toISOString() : null,
      rank: null as number | null, eliminated: !!psLeg && t.eliminated_leg_id === psLeg.id, note: r?.note ?? '',
    };
  });
  // Ranks are live: teams with a final time that are not withdrawn sort by it; check-ins, penalties and credits change ranks immediately
  const groupRanks = { A: 0, B: 0 };
  rows
    .filter((r) => r.final_time && r.team_status !== 'withdrawn' && (!grouped || (r.route_group && !eliminatedBeforeFinish.has(r.team_id))))
    .sort((a, b) => a.final_time!.localeCompare(b.final_time!) || (grouped ? a.team_id - b.team_id : 0))
    .forEach((r, i) => {
      r.rank = i + 1;
      if (r.route_group) r.group_rank = ++groupRanks[r.route_group];
    });
  return rows;
}

progressRoutes.get('/episodes/:id/pitstop', (c) => { episodeInEvent(c, intParam(c, 'id')); return c.json({ pitstop: pitstopRows(intParam(c, 'id')) }); });

progressRoutes.put('/episodes/:id/pitstop/:teamId', hostOnly, async (c) => {
  const episodeId = intParam(c, 'id'), teamId = intParam(c, 'teamId');
  const user = c.get('user');
  const b = await body(c);
  episodeInEvent(c, episodeId);
  const route = assertTeamLeg(episodeId, teamId, null);
  { const r = editLockReason(user, get<{ status: string; code: string }>('SELECT status, code FROM episodes WHERE id = ?', episodeId), get<{ status: string }>('SELECT status FROM teams WHERE id = ?', teamId)); if (r) throw forbidden(r); }
  const before = get('SELECT * FROM pitstop_results WHERE episode_id = ? AND team_id = ?', episodeId, teamId);
  const checkin = b.checkinAt === undefined ? (before?.checkin_at ?? null) : isoOrNull(b.checkinAt);
  if (route && checkin && checkin !== before?.checkin_at) {
    const ps = get("SELECT id FROM legs WHERE episode_id=? AND type='PS'", episodeId);
    if (!ps) throw bad('本赛段缺少中继站');
    const missing = missingPrerequisites(episodeId, teamId, ps.id);
    if (missing.length) throw bad(`请先完成前面的环节：${missing.join('、')}`);
  }
  const note = b.note === undefined ? (before?.note ?? '') : str(b.note, 300);
  run(
    `INSERT INTO pitstop_results(episode_id, team_id, checkin_at, rank, eliminated, note) VALUES (?,?,?,NULL,0,?)
     ON CONFLICT(episode_id, team_id) DO UPDATE SET checkin_at = excluded.checkin_at, note = excluded.note`,
    episodeId, teamId, checkin, note,
  );
  audit(user, 'update', 'pitstop', `${episodeId}/${teamId}`, before, { checkin, note });
  notify('pitstop', episodeId);
  notify('progress', episodeId);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  return c.json({ pitstop: pitstopRows(episodeId) });
});
