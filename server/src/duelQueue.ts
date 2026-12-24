// A queued FO has one lane; a queued detour has a separate lane per choice.
import { all, get, now, run, tx } from './db.js';
import { completeDuelTeam, undoDuelCompletion } from './duelProgress.js';
import { SYSTEM_USER } from './episodeStart.js';
import { recomputeEliminations } from './elimination.js';
import { taskStartMs } from './progressCore.js';
import { nextTeamLeg, type RouteGroup } from './teamRoute.js';
import { audit, bad, HttpError, notify } from './util.js';

type GroupKey = 'A' | 'B' | 'FO';
export interface DuelRow {
  id: number; episode_id: number; leg_id: number; group_key: GroupKey; group_label: string;
  team_a_id: number; team_b_id: number; winner_team_id: number | null; queued: number; decided_at: string | null; final_pair_known_at: string | null;
}
interface QueueLeg {
  route_group: RouteGroup | null;
  id: number; name: string; event_id: number; episode_id: number; sort: number; type: string; detour_a: string; detour_b: string; duel_wait_min: number;
}
interface Runner {
  id: number; arrived_at: string | null; settle_min: number | null; detour_choice: string | null; in_branch: number; branch_end: string | null;
}
interface LastWait {
  team_id: number; started_at: string; pass_at: string; passed_at: string | null; announcement_id: number | null;
}

const queueLegs = (episodeId: number) => all<QueueLeg>(
  "SELECT l.*,e.event_id FROM legs l JOIN episodes e ON e.id=l.episode_id WHERE l.episode_id = ? AND l.duel_wait_min IS NOT NULL AND (l.type = 'FO' OR (l.type = 'DT' AND l.dt_group_duel = 1)) ORDER BY l.sort,l.id", episodeId);

function lanes(leg: QueueLeg): { key: GroupKey; label: string }[] {
  return leg.type === 'FO' ? [{ key: 'FO', label: '对抗' }] : [{ key: 'A', label: leg.detour_a || 'A' }, { key: 'B', label: leg.detour_b || 'B' }];
}

// An unfinished team's choice may still be unknown. It can then be the next opponent for either DT lane.
function contenders(leg: QueueLeg) {
  return all<Runner>(
    `SELECT t.id, p.arrived_at, p.settle_min, p.detour_choice,
       (sq.arrived_at IS NOT NULL AND sq.completed_at IS NULL) AS in_branch, sq.completed_at AS branch_end
     FROM episodes e JOIN teams t ON t.event_id = e.event_id
     LEFT JOIN progress p ON p.team_id = t.id AND p.leg_id = ?
     LEFT JOIN legs next ON next.type = 'SQ' AND next.id = (SELECT id FROM legs WHERE episode_id=e.id AND sort>? AND route_group IS ? ORDER BY sort,id LIMIT 1)
     LEFT JOIN progress sq ON sq.team_id = t.id AND sq.leg_id = next.id
     WHERE e.id = ? AND t.status = 'alive' AND p.completed_at IS NULL
       AND (e.grouped = 0 OR EXISTS (SELECT 1 FROM episode_groups g WHERE g.episode_id=e.id AND g.team_id=t.id AND g.route_group=?))
       AND NOT EXISTS (SELECT 1 FROM pitstop_results ps WHERE ps.team_id = t.id AND ps.episode_id = e.id AND ps.checkin_at IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM progress pp JOIN legs l ON l.id = pp.leg_id
         WHERE pp.team_id = t.id AND pp.episode_id = e.id AND
           ((l.sort > ? AND l.type != 'SQ' AND (pp.arrived_at IS NOT NULL OR pp.completed_at IS NOT NULL)) OR
            (l.sort < ? AND l.type = 'FF' AND pp.ff_result = 'success' AND pp.completed_at IS NOT NULL)))
     ORDER BY p.arrived_at, p.id, t.id`, leg.id, leg.sort, leg.route_group, leg.episode_id, leg.route_group, leg.sort, leg.sort);
}

function groupOf(leg: QueueLeg, r: Runner) {
  if (leg.type === 'FO') return 'FO';
  if (!r.arrived_at || !r.detour_choice) return null;
  if (r.detour_choice === '回转') return 'uturn';
  if (r.detour_choice === (leg.detour_a || 'A')) return 'A';
  if (r.detour_choice === (leg.detour_b || 'B')) return 'B';
  return null;
}

/** A configuration change must preserve teams already waiting here, including teams currently paused on a side quest. */
export function hasDuelQueueMembers(legId: number) {
  const ep = get<{ id: number }>("SELECT e.id FROM episodes e JOIN legs l ON l.episode_id=e.id WHERE l.id=? AND e.status='running'", legId);
  const leg = ep && queueLegs(ep.id).find(l => l.id === legId);
  if (!leg) return false;
  return contenders(leg).some(r => {
    const group = groupOf(leg, r);
    return !!r.arrived_at && !!group && group !== 'uturn';
  });
}

function laneState(leg: QueueLeg, key: GroupKey, runners: Runner[], at: string) {
  const possible = runners.filter(r => groupOf(leg, r) === null || groupOf(leg, r) === key);
  const members = possible.filter(r => r.arrived_at && groupOf(leg, r) === key);
  const last = get<DuelRow>('SELECT * FROM dt_duels WHERE leg_id = ? AND group_key = ? AND queued = 1 AND winner_team_id IS NOT NULL ORDER BY id DESC LIMIT 1', leg.id, key);
  const loser = last && (last.winner_team_id === last.team_a_id ? last.team_b_id : last.team_a_id);
  const instant = Date.parse(at);
  const ready = members.filter(r => !r.in_branch && taskStartMs(r)! <= instant).map(r => r.id);
  // A previous round's loser holds the court, even if later arrivals are backdated.
  const incumbent = loser ? ready.indexOf(loser) : -1;
  if (incumbent > 0) {
    ready.splice(incumbent, 1);
    ready.unshift(loser!);
  }
  const active = get<DuelRow>('SELECT * FROM dt_duels WHERE leg_id = ? AND group_key = ? AND queued = 1 AND winner_team_id IS NULL ORDER BY id LIMIT 1', leg.id, key);
  const wait = get<LastWait>('SELECT * FROM duel_waits WHERE leg_id = ? AND group_key = ? AND passed_at IS NULL', leg.id, key);
  const incumbentPaused = members.some(r => r.id === loser) && !ready.includes(loser!);
  return { possible, members, ready, incumbentPaused, active, wait };
}

export function listDuelQueues(episodeId: number) {
  const at = now();
  return queueLegs(episodeId).flatMap(leg => {
    const runners = contenders(leg);
    return lanes(leg).map(({ key, label }) => {
      const { ready, active, wait } = laneState(leg, key, runners, at);
      return { leg_id: leg.id, group_key: key, group_label: label,
        team_ids: ready.filter(id => !active || (id !== active.team_a_id && id !== active.team_b_id)),
        last_team_id: wait && !wait.passed_at ? wait.team_id : null, pass_at: wait && !wait.passed_at ? wait.pass_at : null };
    });
  });
}

interface DecidedRound { legId: number; key: GroupKey; confirmedAt: string }

function syncLane(leg: QueueLeg, key: GroupKey, label: string, runners: Runner[], at: string, decided?: DecidedRound): boolean {
  const { possible, members, ready, incumbentPaused, active, wait } = laneState(leg, key, runners, at);
  let changed = false;
  if (active) {
    if (active.group_label === label && [active.team_a_id, active.team_b_id].every(id => members.some(r => r.id === id))) {
      if (possible.length === 2 && !active.final_pair_known_at) {
        run('UPDATE dt_duels SET final_pair_known_at=? WHERE id=?', at, active.id);
      } else if (possible.length > 2 && active.final_pair_known_at) {
        run('UPDATE dt_duels SET final_pair_known_at=NULL WHERE id=?', active.id);
      }
      return false;
    }
    run('DELETE FROM dt_duels WHERE id = ?', active.id);
    changed = true;
  }

  const isLast = possible.length === 1 && ready.length === 1;
  if (wait && (!isLast || wait.team_id !== ready[0])) {
    run('DELETE FROM duel_waits WHERE leg_id = ? AND group_key = ? AND passed_at IS NULL', leg.id, key);
    changed = true;
  }
  if (ready.length >= 2 && !incumbentPaused) {
    const knownSince = possible.length === 2 ? new Date(Math.max(...members.map(r => taskStartMs(r)!))).toISOString() : null;
    run('INSERT INTO dt_duels(episode_id,leg_id,group_key,group_label,team_a_id,team_b_id,queued,final_pair_known_at) VALUES (?,?,?,?,?,?,1,?)',
      leg.episode_id, leg.id, key, label, ready[0], ready[1], knownSince);
    return true;
  }
  if (!isLast) return changed;

  const teamId = ready[0]!;
  const sameWait = wait?.team_id === teamId;
  const confirmedAt = decided?.legId === leg.id && decided.key === key ? decided.confirmedAt : at;
  const started = sameWait ? wait.started_at : confirmedAt;
  const deadline = new Date(Date.parse(started) + leg.duel_wait_min * 60000).toISOString();
  if (!sameWait || deadline !== wait.pass_at) {
    run(`INSERT INTO duel_waits(episode_id,leg_id,group_key,team_id,started_at,pass_at,passed_at) VALUES (?,?,?,?,?,?,NULL)
         ON CONFLICT(leg_id,group_key,team_id) DO UPDATE SET started_at=excluded.started_at, pass_at=excluded.pass_at, passed_at=NULL, announcement_id=NULL`,
      leg.episode_id, leg.id, key, teamId, started, deadline);
    changed = true;
  }
  if (Date.parse(deadline) <= Date.parse(at)) {
    completeDuelTeam(leg.episode_id, teamId, leg.id, deadline, SYSTEM_USER.id);
    const next = nextTeamLeg(leg.episode_id, teamId, leg.sort);
    const startedNext = next && get('SELECT 1 FROM progress WHERE leg_id=? AND team_id=? AND arrived_at IS NOT NULL', next.id, teamId);
    const destination = startedNext ? `下一环节：${next.name}。` : '';
    const notice = run('INSERT INTO announcements(content,level,created_by,created_at,audience,event_id) VALUES (?,?,?,?,?,?)',
      `本队在「${leg.name}」的末队等待已结束，已自动通过该环节。${destination}`, 'info', SYSTEM_USER.displayName, at,
      `follow:${leg.episode_id}:${teamId}`, leg.event_id);
    run('UPDATE duel_waits SET passed_at=?, announcement_id=? WHERE leg_id=? AND group_key=? AND team_id=?', deadline, Number(notice.lastInsertRowid), leg.id, key, teamId);
    audit(SYSTEM_USER, 'duel:timeout', 'leg', leg.id, undefined, { group: key, teamId, started, deadline });
    if (recomputeEliminations(leg.event_id)) notify('teams');
    notify('announcements');
    return true;
  }
  return changed;
}

/** Also run after progress writes; scheduled ticks recover pending deadlines after a process restart. */
export function syncDuelEpisode(episodeId: number, at = now(), decided?: DecidedRound) {
  if (get('SELECT status FROM episodes WHERE id = ?', episodeId)?.status !== 'running') return;
  let changed = false;
  tx(() => {
    for (const leg of queueLegs(episodeId)) {
      for (const { key, label } of lanes(leg)) {
        if (syncLane(leg, key, label, contenders(leg), at, decided)) changed = true;
      }
    }
  });
  if (changed) notify('progress', episodeId);
}

/** The caller owns the transaction. A prospective next match may be discarded, but never silently undo a later judged round. */
function undoQueuedResult(duel: DuelRow, userId: number) {
  if (!duel.winner_team_id || !duel.decided_at) throw bad('该对局尚未判胜');
  const { leg_id: legId, group_key: key, episode_id: ep } = duel;
  if (get('SELECT 1 FROM dt_duels WHERE leg_id=? AND group_key=? AND queued=1 AND id>? AND winner_team_id IS NOT NULL', legId, key, duel.id)) {
    throw bad('本组后面已有判胜记录，请先撤销后续对局结果');
  }
  const loser = duel.team_a_id === duel.winner_team_id ? duel.team_b_id : duel.team_a_id;
  const wait = get<LastWait>('SELECT * FROM duel_waits WHERE leg_id=? AND group_key=? AND team_id=?', legId, key, loser);
  if (wait && wait.started_at >= duel.decided_at) {
    if (wait.passed_at) undoDuelCompletion(ep, loser, legId, wait.passed_at, userId);
    run('DELETE FROM duel_waits WHERE leg_id=? AND group_key=? AND team_id=?', legId, key, loser);
    if (wait.announcement_id) notify('announcements');
  }
  undoDuelCompletion(ep, duel.winner_team_id, legId, duel.decided_at, userId);
  run('DELETE FROM dt_duels WHERE leg_id=? AND group_key=? AND queued=1 AND id>? AND winner_team_id IS NULL', legId, key, duel.id);
}

interface ExpectedTurn { duelId?: number }
const staleTurn = () => new HttpError(409, '当前对局已变化，请刷新后确认');

/** A follow reports their own completion. The queued turn id prevents simultaneous clicks from deciding two different rounds. */
export function finishQueuedDuel(episodeId: number, teamId: number, legId: number, at: string, userId: number, expected: ExpectedTurn): boolean {
  const leg = queueLegs(episodeId).find(l => l.id === legId);
  if (!leg) return false;
  const p = get('SELECT detour_choice FROM progress WHERE leg_id=? AND team_id=?', legId, teamId);
  if (leg.type === 'DT' && p?.detour_choice === '回转') return false;
  const received = now();
  if (Date.parse(at) > Date.parse(received)) throw bad('对决完成时间不能晚于当前时间');

  tx(() => {
    syncDuelEpisode(episodeId, received);
    const runners = contenders(leg);
    const team = runners.find(r => r.id === teamId);
    const key = team && groupOf(leg, team);
    if (!team || !key || key === 'uturn') throw bad('请先到达对决环节，绕道队伍需要先确定选项');
    const { active, ready } = laneState(leg, key, runners, received);
    if (!ready.includes(teamId)) throw bad('本队当前尚不能完成对决');
    if (active && [active.team_a_id, active.team_b_id].includes(teamId)) {
      if (active.id !== expected.duelId) throw staleTurn();
      const other = runners.find(r => r.id === (teamId === active.team_a_id ? active.team_b_id : active.team_a_id));
      if (!other || !ready.includes(other.id)) throw bad('对手尚未就绪，暂不能记录完成');
      const previous = get<{ decided_at: string }>('SELECT decided_at FROM dt_duels WHERE leg_id=? AND group_key=? AND queued=1 AND winner_team_id IS NOT NULL ORDER BY id DESC LIMIT 1', legId, key);
      const earliest = Math.max(taskStartMs(team)!, taskStartMs(other)!,
        team.branch_end ? Date.parse(team.branch_end) : 0, other.branch_end ? Date.parse(other.branch_end) : 0,
        previous?.decided_at ? Date.parse(previous.decided_at) : 0);
      if (Date.parse(at) < earliest) throw bad('完成时间不能早于本场双方就绪或上一轮结束的时间');
      run('UPDATE dt_duels SET winner_team_id=?, decided_at=? WHERE id=?', teamId, at, active.id);
    } else if (expected.duelId !== undefined) {
      throw staleTurn();
    } else {
      throw bad('请等待本组对手或系统的末队自动放行');
    }
    completeDuelTeam(episodeId, teamId, legId, at, userId);
    const confirmedAt = active.final_pair_known_at && active.final_pair_known_at > at ? active.final_pair_known_at : at;
    syncDuelEpisode(episodeId, received, { legId, key, confirmedAt });
  });
  notify('progress', episodeId);
  return true;
}

/** Undo through the host's normal undo-completion action, along with any dependent, still-unplayed pairing. */
export function undoQueuedDuel(episodeId: number, teamId: number, legId: number, userId: number): boolean {
  const p = get<{ completed_at: string }>('SELECT completed_at FROM progress WHERE leg_id=? AND team_id=? AND episode_id=?', legId, teamId, episodeId);
  if (!p?.completed_at) return false;
  const duel = get<DuelRow>('SELECT * FROM dt_duels WHERE leg_id=? AND queued=1 AND winner_team_id=? AND decided_at=? ORDER BY id DESC LIMIT 1', legId, teamId, p.completed_at);
  const last = get<LastWait & { group_key: GroupKey }>('SELECT * FROM duel_waits WHERE leg_id=? AND team_id=? AND passed_at=?', legId, teamId, p.completed_at);
  if (!duel && !last) return false;

  tx(() => {
    if (duel) {
      undoQueuedResult(duel, userId);
      run('DELETE FROM dt_duels WHERE id=?', duel.id);
    } else if (last) {
      const leg = queueLegs(episodeId).find(l => l.id === legId);
      if (leg?.duel_wait_min === 0) throw bad('末队等待为 0 分钟，请先更正上场结果或等待设置');
      undoDuelCompletion(episodeId, teamId, legId, last.passed_at!, userId);
      run('DELETE FROM duel_waits WHERE leg_id=? AND group_key=? AND team_id=?', legId, last.group_key, teamId);
      if (last.announcement_id) notify('announcements');
    }
    syncDuelEpisode(episodeId);
  });
  notify('progress', episodeId);
  return true;
}
