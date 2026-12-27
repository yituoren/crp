import { all, get, run } from './db.js';
import { bad, notFound } from './util.js';
import { finalRanking, previousEpisode } from './progressCore.js';

export type RouteGroup = 'A' | 'B';
export type GroupEpisode = {
  id: number; event_id: number; status: string; sort: number;
  grouped: number; group_rank_episode_id: number | null; odd_eliminate_rank: number | null;
};
type Pick = { team_id: number; route_group: RouteGroup; pick_order: number; is_odd: number };

export function groupAccess(code: string | undefined) {
  const secret = process.env.GROUPED_EPISODE_CODE?.trim();
  return process.env.GROUPED_EPISODES_PUBLIC === '1' || (!!secret && code === secret);
}

export function requireGroupAccess(eventId: number) {
  // Check after reading the request body, so changing an invitation revokes stale requests.
  if (!groupAccess(get('SELECT invite_code FROM events WHERE id=?', eventId)?.invite_code)) throw notFound('接口不存在');
}

export const isRouteGroup = (v: unknown): v is RouteGroup => v === 'A' || v === 'B';

/** Snapshot actual predecessors before moving or deleting a stage, ignoring legacy choices. */
export function lockedGroupPredecessors(eventId: number) {
  const locked = all<{ id: number; event_id: number; sort: number }>(`SELECT id, event_id, sort FROM episodes e
    WHERE event_id=? AND grouped=1 AND (status!='pending' OR EXISTS
      (SELECT 1 FROM episode_groups WHERE episode_id=e.id))`, eventId);
  return new Map(locked.map(ep => [ep.id, previousEpisode(ep)?.id]));
}

/** Keep the legacy ID for readers of backups. Never take it as input for ranking. */
export function syncGroupPredecessors(eventId: number, locked?: Map<number, number | undefined>) {
  const episodes = all<{ id: number; grouped: number; group_rank_episode_id: number | null }>(
    'SELECT id, grouped, group_rank_episode_id FROM episodes WHERE event_id=? ORDER BY sort,id', eventId);
  episodes.forEach((ep, index) => {
    if (!ep.grouped) return;
    const prev = episodes[index - 1];
    if (!prev) throw bad('第一个赛段不能设为分组赛段');
    if (locked?.has(ep.id) && locked.get(ep.id) !== prev.id) {
      throw bad('分组赛段已选组或已开始，不能更换它的上一赛段');
    }
    if (prev.id === ep.group_rank_episode_id) return;
    run('UPDATE episodes SET group_rank_episode_id=? WHERE id=?', prev.id, ep.id);
  });
}

export function groupSettings(before: GroupEpisode, body: Record<string, any>, sort: number) {
  const grouped = body.grouped === undefined ? before.grouped : Number(body.grouped);
  if (grouped || before.grouped || body.oddEliminateRank != null) requireGroupAccess(before.event_id);
  if (body.grouped !== undefined && ![true, false, 0, 1].includes(body.grouped)) throw bad('赛段模式无效');
  let source: number | null = null;
  let rank: number | null = null;
  if (grouped) {
    source = previousEpisode({ ...before, sort })?.id ?? null;
    if (!source) throw bad('第一个赛段不能设为分组赛段');
    rank = body.oddEliminateRank === undefined ? before.odd_eliminate_rank : body.oddEliminateRank;
    if (rank !== null && (!Number.isSafeInteger(rank) || rank < 1)) throw bad('排名惩罚的起始名次必须是正整数');
  } else if (body.oddEliminateRank != null) {
    throw bad('单一赛段不能设置分组排名规则');
  }
  if (grouped !== before.grouped || source !== before.group_rank_episode_id) {
    if (before.status !== 'pending' || get('SELECT 1 FROM progress WHERE episode_id=? LIMIT 1', before.id)) {
      throw bad('已有比赛记录，请先重置赛段再切换模式或调整顺序');
    }
    if (get('SELECT 1 FROM episode_groups WHERE episode_id=?', before.id)) throw bad('请先按倒序撤销已选组的队伍');
  }
  return { grouped, group_rank_episode_id: source, odd_eliminate_rank: rank };
}

export function groupPicks(id: number) {
  return all<Pick>('SELECT team_id,route_group,pick_order,is_odd FROM episode_groups WHERE episode_id=? ORDER BY pick_order', id);
}

export function groupSelection(ep: GroupEpisode) {
  const picks = groupPicks(ep.id);
  // After departure the original participants and the odd team's identity are fixed, even after eliminations.
  if (ep.status !== 'pending') {
    return { picks, order: picks.map(p => p.team_id), next_team_id: null, capacity: Math.floor(picks.length / 2), ready: true, blocked: null };
  }
  const source = previousEpisode(ep);
  const alive = new Set(all<{ id: number }>("SELECT id FROM teams WHERE event_id=? AND status='alive'", ep.event_id).map(t => t.id));
  const capacity = Math.floor(alive.size / 2);
  let blocked: string | null = null;
  let order: number[] = [];
  if (!source || source.status !== 'finished') blocked = '请先结束上一赛段';
  else if (!alive.size) blocked = '暂无可参与选组的队伍';
  else {
    const checked = all<{ team_id: number }>(`
      SELECT team_id FROM pitstop_results WHERE episode_id=? AND checkin_at IS NOT NULL
      UNION SELECT p.team_id FROM progress p JOIN legs l ON l.id=p.leg_id
        WHERE l.episode_id=? AND l.type='PS' AND p.completed_at IS NOT NULL`, source.id, source.id);
    if (checked.filter(t => alive.has(t.team_id)).length !== alive.size) blocked = '仍有参赛队伍缺少上一赛段的签到成绩';
    else order = finalRanking(source.id, true).filter(id => alive.has(id));
  }
  const isOddPick = (index: number) => order.length % 2 === 1 && index === order.length - 1;
  const counts = { A: 0, B: 0 };
  if (!blocked) {
    for (const [index, pick] of picks.entries()) {
      const extra = isOddPick(index);
      if (pick.pick_order !== index + 1 || order[index] !== pick.team_id || !!pick.is_odd !== extra ||
          (!extra && counts[pick.route_group] >= capacity)) {
        blocked = '排名或参赛名单已变动，请主办从最后一次选组开始撤销，直至顺序和名额符合要求';
        break;
      }
      counts[pick.route_group]++;
    }
  }
  return { picks, order, capacity, blocked, ready: !blocked && order.length === picks.length,
    next_team_id: blocked ? null : order[picks.length] ?? null };
}

export function saveGroupChoice(episodeId: number, teamId: number, choice: unknown, undo: boolean) {
  const ep = get<GroupEpisode>('SELECT * FROM episodes WHERE id=?', episodeId)!;
  requireGroupAccess(ep.event_id);
  if (!ep.grouped) throw bad('当前赛段未启用分组');
  if (ep.status !== 'pending') throw bad('只能在赛段开始前选组');
  const state = groupSelection(ep);
  if (undo) {
    if (state.picks.at(-1)?.team_id !== teamId) throw bad('只可撤销最后一次选组，请刷新后确认');
    run('DELETE FROM episode_groups WHERE episode_id=? AND team_id=?', episodeId, teamId);
    return;
  }
  if (!isRouteGroup(choice)) throw bad('请选择 A 组或 B 组');
  if (state.blocked) throw bad(state.blocked);
  const existing = state.picks.find(p => p.team_id === teamId);
  if (existing?.route_group === choice) return;
  if (teamId !== state.next_team_id) throw bad('请按上一赛段排名依次选组');
  const odd = state.order.length % 2 === 1 && state.picks.length === state.order.length - 1;
  if (!odd && state.picks.filter(p => p.route_group === choice).length >= state.capacity) throw bad('该组已满，请选择另一组');
  run('INSERT INTO episode_groups(episode_id,team_id,route_group,pick_order,is_odd) VALUES (?,?,?,?,?)',
    episodeId, teamId, choice, state.picks.length + 1, odd ? 1 : 0);
}

export function groupStartBlock(ep: GroupEpisode) {
  if (!ep.grouped) return null;
  if (!groupAccess(get('SELECT invite_code FROM events WHERE id=?', ep.event_id)?.invite_code)) return '当前比赛暂时无法开始该赛段';
  const state = groupSelection(ep);
  if (!state.ready) return state.blocked ?? '请先按排名完成全部队伍的选组';
  const legs = all('SELECT type,route_group FROM legs WHERE episode_id=?', ep.id);
  if (legs.filter(l => l.type === 'PS').length !== 1 ||
      !['A', 'B'].every(g => legs.some(l => l.route_group === g && l.type !== 'SQ'))) {
    return '请分别设置 A、B 两条路线，并保留一个共同中继站';
  }
  return null;
}

export function validateRouteStructure(episodeId: number) {
  const rows = all('SELECT type,route_group FROM legs WHERE episode_id=? ORDER BY sort,id', episodeId);
  if (rows.some(l => l.type !== 'PS' && !isRouteGroup(l.route_group)) ||
      rows.filter(l => l.type === 'PS').length !== 1 || rows.at(-1)?.type !== 'PS') throw bad('两组只能共用一个终点');
  const b = rows.findIndex(l => l.route_group === 'B');
  if (b >= 0 && rows.slice(b).some(l => l.route_group === 'A')) throw bad('请在各自路线内调整环节顺序');
}

export function arrangeRoutes(episodeId: number) {
  const rows = all(`SELECT id FROM legs WHERE episode_id=?
    ORDER BY CASE route_group WHEN 'A' THEN 1 WHEN 'B' THEN 2 ELSE 3 END, sort,id`, episodeId);
  rows.forEach((l, i) => run('UPDATE legs SET sort=? WHERE id=?', i + 1, l.id));
}
