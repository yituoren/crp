import { all, get, type Row } from './db.js';
import type { RouteGroup } from './groupedEpisodes.js';
import { bad, notFound } from './util.js';

export type { RouteGroup };
type RouteLeg = Row & {
  id: number; episode_id: number; sort: number; type: string; name: string; route_group: RouteGroup | null;
  can_eliminate: number; eliminate_count: number; duel_wait_min: number | null; dt_group_duel: number;
};

// A shared pit stop belongs to both routes, but never to a team that has not picked a route.
const routeQuery = `FROM legs l
  JOIN episodes e ON e.id = l.episode_id
  JOIN teams t ON t.event_id = e.event_id AND t.id = ?
  LEFT JOIN episode_groups g ON g.episode_id = e.id AND g.team_id = t.id
  WHERE e.id = ? AND (e.grouped = 0 OR
    (g.route_group IS NOT NULL AND (l.type = 'PS' OR l.route_group = g.route_group)))`;

export function teamLegs(episodeId: number, teamId: number) {
  return all<RouteLeg>(`SELECT l.* ${routeQuery} ORDER BY l.sort, l.id`, teamId, episodeId);
}

export function nextTeamLeg(episodeId: number, teamId: number, sort: number) {
  return get<RouteLeg>(`SELECT l.* ${routeQuery} AND l.sort > ? AND l.type != 'SQ' ORDER BY l.sort, l.id LIMIT 1`,
    teamId, episodeId, sort);
}

/** Also used for entries without a specific leg, e.g. a manual pit-stop check-in. */
export function assertTeamLeg(episodeId: number, teamId: number, legId: number | null) {
  const row = get<{ grouped: number; status: string; route_group: RouteGroup | null; leg_id: number | null; leg_type: string | null; leg_group: RouteGroup | null }>(
    `SELECT e.grouped, e.status, g.route_group, l.id AS leg_id, l.type AS leg_type, l.route_group AS leg_group
     FROM episodes e JOIN teams t ON t.event_id = e.event_id AND t.id = ?
     LEFT JOIN episode_groups g ON g.episode_id = e.id AND g.team_id = t.id
     LEFT JOIN legs l ON l.episode_id = e.id AND l.id = ? WHERE e.id = ?`, teamId, legId, episodeId);
  if (!row) throw notFound('队伍不存在');
  if (legId !== null && !row.leg_id) throw notFound('环节不存在');
  if (!row.grouped) return null;
  if (row.status === 'pending') throw bad('请先开始赛段');
  if (!row.route_group) throw bad('该队尚未选择本赛段的路线');
  if (legId !== null && row.leg_type !== 'PS' && row.leg_group !== row.route_group) throw bad('该环节不在本队的路线中');
  return row.route_group;
}

export function assertSameRoute(episodeId: number, route: RouteGroup | null, targetId: number) {
  if (route !== assertTeamLeg(episodeId, targetId, null)) {
    throw bad('只能选择本组的队伍');
  }
}
