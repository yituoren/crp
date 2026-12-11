// Queued duels use the normal completion hooks, including the chained start and any twist at the next leg.
import { get } from './db.js';
import { branchLegOf, chainAfterComplete, chainedStart, taskStartMs, unchainAfterUndo, upsertProgress } from './progressCore.js';
import { twistAfterComplete } from './twist.js';
import { bad } from './util.js';

export function usesDuelQueue(leg: { type: string; dt_group_duel?: number; duel_wait_min?: number | null }) {
  return leg.duel_wait_min != null && (leg.type === 'FO' || (leg.type === 'DT' && !!leg.dt_group_duel));
}

/** A previously recorded automatic completion stays tied to its result if the leg settings change. */
export function hasDuelPass(legId: number, teamId: number, at?: string | null) {
  return !!at && !!get(`SELECT 1 FROM dt_duels WHERE leg_id=? AND winner_team_id=? AND queued=1 AND decided_at=?
    UNION ALL SELECT 1 FROM duel_waits WHERE leg_id=? AND team_id=? AND passed_at=? LIMIT 1`, legId, teamId, at, legId, teamId, at);
}

export function completeDuelTeam(episodeId: number, teamId: number, legId: number, at: string, userId: number) {
  const leg = get<{ id: number; episode_id: number; sort: number; type: string }>('SELECT id,type,sort,episode_id FROM legs WHERE id=? AND episode_id=?', legId, episodeId)!;
  const p = get('SELECT * FROM progress WHERE episode_id=? AND team_id=? AND leg_id=?', episodeId, teamId, legId);
  const start = p?.arrived_at ? taskStartMs({ arrived_at: p.arrived_at, settle_min: p.settle_min }) : null;
  if (!p || start === null || Date.parse(at) < start) throw bad('队伍尚未开始这个环节');
  if (p.completed_at) throw bad('队伍已通过本环节，请刷新查看');
  const branch = branchLegOf(leg);
  if (branch && get('SELECT 1 FROM progress WHERE leg_id=? AND team_id=? AND arrived_at IS NOT NULL AND completed_at IS NULL', branch.id, teamId)) {
    throw bad('请先结束正在进行的支线');
  }
  upsertProgress(episodeId, teamId, legId, { ...p, completed_at: at }, userId);
  chainAfterComplete(episodeId, teamId, leg.sort, at, userId, leg.type);
  twistAfterComplete(episodeId, teamId, leg, at);
}

// A correction may remove the automatic start of the next leg, but must preserve later work by race staff.
export function undoDuelCompletion(episodeId: number, teamId: number, legId: number, at: string, userId: number) {
  const leg = get('SELECT sort,type FROM legs WHERE id=? AND episode_id=?', legId, episodeId)!;
  const p = get('SELECT * FROM progress WHERE episode_id=? AND team_id=? AND leg_id=?', episodeId, teamId, legId);
  if (!p || p.completed_at !== at) throw bad('该队完成记录已变动，请先核对');
  const next = get("SELECT id,sort FROM legs WHERE episode_id=? AND sort>? AND type!='SQ' ORDER BY sort,id LIMIT 1", episodeId, leg.sort);
  const nextStart = next ? chainedStart(episodeId, teamId, next.id, at, false) : null;
  const later = get(`SELECT 1 FROM progress p JOIN legs l ON l.id=p.leg_id
    WHERE p.episode_id=? AND p.team_id=? AND l.sort>? AND
    (p.completed_at>? OR (l.type='SQ' AND l.sort>? AND p.arrived_at IS NOT NULL)
      OR (l.type!='SQ' AND (p.completed_at IS NOT NULL OR p.detour_choice IS NOT NULL
      OR p.roadblock_by IS NOT NULL OR p.ff_result IS NOT NULL OR p.target_team_id IS NOT NULL OR p.note!=''
      OR (p.arrived_at IS NOT NULL AND (p.leg_id!=? OR p.arrived_at!=?))))) LIMIT 1`,
    episodeId, teamId, leg.sort, at, next?.sort ?? null, next?.id ?? -1, nextStart);
  const result = get('SELECT 1 FROM pitstop_results WHERE episode_id=? AND team_id=? AND checkin_at IS NOT NULL', episodeId, teamId);
  const effect = get(`SELECT 1 FROM twist_effects WHERE episode_id=? AND
    (source_team_id=? OR target_team_id=?) AND status NOT IN ('pending','cancelled') AND
    (leg_id=? OR leg_id=? OR point_leg_id=?) AND resolved_at>=? LIMIT 1`, episodeId, teamId, teamId, legId, next?.id ?? -1, next?.id ?? -1, at);
  if (later || result || effect) throw bad('后续环节已有记录或道具结算，请先处理后续记录');
  upsertProgress(episodeId, teamId, legId, { ...p, completed_at: null }, userId);
  unchainAfterUndo(episodeId, teamId, leg.sort, at, userId, leg.type);
}
