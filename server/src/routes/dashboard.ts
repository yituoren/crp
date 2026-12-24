import { Hono } from 'hono';
import { all, fromCents } from '../db.js';
import type { Env } from '../auth.js';
import { intParam, fmtMoneyServer } from '../util.js';
import { pitstopRows } from './progress.js';
import { teamLabelMap } from './teams.js';
import { episodeInEvent } from './episodes.js';

export const dashboardRoutes = new Hono<Env>();



dashboardRoutes.get('/dashboard/:episodeId', (c) => {
  const episodeId = intParam(c, 'episodeId');
  const episode = episodeInEvent(c, episodeId);
  const { grouped, group_rank_episode_id, odd_eliminate_rank, ...ordinaryEpisode } = episode;
  const legs = all(`SELECT id, sort, type, name, record_mode, needs_staff${grouped ? ', route_group' : ''} FROM legs WHERE episode_id = ? ORDER BY sort, id`, episodeId);
  const groups = new Map(grouped ? all('SELECT team_id, route_group FROM episode_groups WHERE episode_id=?', episodeId).map(g => [g.team_id, g.route_group]) : []);
  const labels = teamLabelMap();
  const teams = all<any>('SELECT id, code, name, status, currency FROM teams WHERE event_id = ? ORDER BY sort, id', c.get('event').id).map((t): any => ({ ...t, label: labels.get(t.id) ?? t.name }));
  const progress = all('SELECT * FROM progress WHERE episode_id = ?', episodeId);
  const legIndex = new Map(legs.map((l, i) => [l.id, i]));
  const nowMs = Date.now();

  const byTeam = new Map<number, any[]>();
  for (const p of progress) {
    if (!byTeam.has(p.team_id)) byTeam.set(p.team_id, []);
    byTeam.get(p.team_id)!.push(p);
  }

  const teamRows: any[] = teams.map((t) => {
    const ps = byTeam.get(t.id) ?? [];
    let current: any = null; // the furthest leg with a start record
    let lastActivity: string | null = null;
    for (const p of ps) {
      const stamp = p.completed_at ?? p.arrived_at;
      if (stamp && (!lastActivity || stamp > lastActivity)) lastActivity = stamp;
      if (p.arrived_at && (!current || (legIndex.get(p.leg_id) ?? -1) > (legIndex.get(current.leg_id) ?? -1))) current = p;
    }
    const currentLeg = current ? legs[legIndex.get(current.leg_id)!] : null;
    const staleMin = lastActivity ? Math.floor((nowMs - new Date(lastActivity).getTime()) / 60000) : null;
    const finished = currentLeg?.type === 'PS' && !!current?.completed_at;
    return {
      ...t,
      ...(grouped ? { route_group: groups.get(t.id) ?? null } : {}),
      currency: fromCents(t.currency),
      currentLeg: currentLeg ? { id: currentLeg.id, name: currentLeg.name, type: currentLeg.type, arrived: current.arrived_at, completed: current.completed_at } : null,
      lastActivity,
      staleMinutes: staleMin,
      finished,
    };
  });

  const alerts: { level: string; text: string; teamId?: number }[] = [];
  for (const t of teamRows) {
    if (t.status === 'alive' && t.currency < 0) alerts.push({ level: 'urgent', text: `${t.label} 余额为负（${fmtMoneyServer(Math.round(t.currency * 100))}）`, teamId: t.id });
  }

  return c.json({
    episode: grouped ? episode : ordinaryEpisode,
    legs,
    teams: teamRows,
    progress,
    pitstop: pitstopRows(episodeId),
    alerts,
    serverTime: new Date().toISOString(),
  });
});
