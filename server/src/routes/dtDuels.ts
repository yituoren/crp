// Manual DT matches from legs without a queue; queued rounds are decided by the follow reporting completion.
import { Hono, type Context } from 'hono';
import { canManageStationLeg, isAdminRole, type Env } from '../auth.js';
import { all, get, run, tx } from '../db.js';
import { audit, bad, body, forbidden, HttpError, intParam, notFound, notify } from '../util.js';
import { legInEvent } from './episodes.js';
import type { DuelRow } from '../duelQueue.js';
import { assertTeamLeg } from '../teamRoute.js';

export const dtDuelRoutes = new Hono<Env>();

export function listDtDuels(episodeId: number) {
  return all<DuelRow>('SELECT * FROM dt_duels WHERE episode_id = ? ORDER BY id DESC', episodeId);
}

function editableLeg(c: Context<Env>) {
  const leg = legInEvent(c, intParam(c, 'id'));
  const user = c.get('user');
  if (!canManageStationLeg(user, leg.episode_id, leg.id)) throw forbidden('仅主办或本环节的站点人员可记录对决');
  const episode = get<{ status: string }>('SELECT status FROM episodes WHERE id = ?', leg.episode_id)!;
  if (!isAdminRole(user.role) && episode.status !== 'running') throw forbidden('仅可在赛段进行中记录对决');
  return leg;
}

function duelOnLeg(c: Context<Env>, legId: number) {
  const duel = get<DuelRow>('SELECT * FROM dt_duels WHERE leg_id = ? AND id = ?', legId, intParam(c, 'duelId'));
  if (!duel) throw notFound('本环节没有这场对决');
  return duel;
}

function sameGroup(leg: ReturnType<typeof editableLeg>, teamAId: number, teamBId: number, creating: boolean) {
  const teams = all<{ status: string; arrived_at: string | null; detour_choice: string | null }>(
    `SELECT t.status, p.arrived_at, p.detour_choice FROM teams t
     LEFT JOIN progress p ON p.team_id = t.id AND p.leg_id = ? AND p.episode_id = ?
     WHERE t.event_id = ? AND t.id IN (?, ?)`, leg.id, leg.episode_id, leg.event_id, teamAId, teamBId);
  if (teams.length !== 2) throw bad('请选择本场比赛的两支不同队伍');
  assertTeamLeg(leg.episode_id, teamAId, leg.id);
  assertTeamLeg(leg.episode_id, teamBId, leg.id);
  if (creating && teams.some(t => t.status !== 'alive')) throw bad('请选择仍在比赛的队伍');
  const label = teams[0]!.detour_choice;
  const a = leg.detour_a || 'A', b = leg.detour_b || 'B';
  if (leg.type !== 'DT' || teams.some(t => !t.arrived_at || t.detour_choice !== label) ||
      !label || label === '回转' || a === b || (label !== a && label !== b)) {
    throw bad(creating ? '两队须已到达这个 DT，且已选择相同的有效选项' : '两队的 DT 分组已变动，请撤销后重新配对');
  }
  return { key: label === a ? 'A' : 'B', label } as const;
}

dtDuelRoutes.post('/legs/:id/dt-duels', async (c) => {
  const { teamAId, teamBId } = await body(c) ?? {};
  if (![teamAId, teamBId].every(id => Number.isSafeInteger(id) && id > 0) || teamAId === teamBId) throw bad('请选择两支不同队伍');
  const leg = editableLeg(c);
  if (leg.duel_wait_min !== null) throw bad('对局由到达顺序自动安排');
  if (leg.type !== 'DT' || !leg.dt_group_duel) throw bad('本环节未启用组内对决');
  const id = tx(() => {
    const group = sameGroup(leg, teamAId, teamBId, true);
    const busy = get<DuelRow>(
      `SELECT * FROM dt_duels WHERE leg_id = ? AND winner_team_id IS NULL
       AND (team_a_id IN (?, ?) OR team_b_id IN (?, ?)) LIMIT 1`, leg.id, teamAId, teamBId, teamAId, teamBId);
    if (busy) {
      if ([teamAId, teamBId].includes(busy.team_a_id) && [teamAId, teamBId].includes(busy.team_b_id) &&
          busy.group_key === group.key && busy.group_label === group.label) return busy.id;
      throw bad('其中一队已有待判定的对局，请先记录胜方或撤销该对局');
    }
    const row = run('INSERT INTO dt_duels(episode_id,leg_id,group_key,group_label,team_a_id,team_b_id) VALUES (?,?,?,?,?,?)',
      leg.episode_id, leg.id, group.key, group.label, teamAId, teamBId);
    const id = Number(row.lastInsertRowid);
    audit(c.get('user'), 'create', 'dt_duel', id, undefined, { legId: leg.id, group: group.label, teamAId, teamBId });
    return id;
  });
  notify('progress', leg.episode_id);
  return c.json({ id });
});

dtDuelRoutes.put('/legs/:id/dt-duels/:duelId', async (c) => {
  const { winnerTeamId, previousWinnerTeamId } = await body(c) ?? {};
  if (previousWinnerTeamId !== null && !(Number.isSafeInteger(previousWinnerTeamId) && previousWinnerTeamId > 0)) {
    throw bad('请提供当前胜方，待判定的对局请传 null');
  }
  const leg = editableLeg(c);
  tx(() => {
    const duel = duelOnLeg(c, leg.id);
    if (duel.queued) throw bad('请由跟队记录本队完成，改判请由主办先撤销完成记录');
    if (winnerTeamId !== duel.team_a_id && winnerTeamId !== duel.team_b_id) throw bad('胜方必须是本场对决的其中一队');
    if (winnerTeamId === duel.winner_team_id) return;
    if (previousWinnerTeamId !== duel.winner_team_id) throw new HttpError(409, '胜方已变动，请刷新后再确认');
    if (duel.winner_team_id === null) {
      const group = sameGroup(leg, duel.team_a_id, duel.team_b_id, false);
      if (group.key !== duel.group_key || group.label !== duel.group_label) throw bad('两队的 DT 分组已变动，请撤销后重新配对');
    }
    run('UPDATE dt_duels SET winner_team_id = ? WHERE id = ?', winnerTeamId, duel.id);
    audit(c.get('user'), 'update', 'dt_duel', duel.id, duel, { winnerTeamId });
  });
  notify('progress', leg.episode_id);
  return c.json({ ok: true });
});

dtDuelRoutes.delete('/legs/:id/dt-duels/:duelId', (c) => {
  const leg = editableLeg(c);
  tx(() => {
    const duel = duelOnLeg(c, leg.id);
    if (duel.queued) throw bad('自动对局根据到达和完成记录生成，如需更正请修改对应的进度记录');
    run('DELETE FROM dt_duels WHERE id = ?', duel.id);
    audit(c.get('user'), 'delete', 'dt_duel', duel.id, duel);
  });
  notify('progress', leg.episode_id);
  return c.json({ ok: true });
});
