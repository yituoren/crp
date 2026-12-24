import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Env, EventRow } from '../src/auth.js';

const scratch = mkdtempSync(join(tmpdir(), 'crp-team-route-'));
process.env.DATA_DIR = scratch;
process.env.GROUPED_EPISODE_CODE = 'test-group';
const { db, run, get, now } = await import('../src/db.js');
const { withEvent } = await import('../src/auth.js');
const { HttpError } = await import('../src/util.js');
const { progressRoutes } = await import('../src/routes/progress.js');
const { dashboardRoutes } = await import('../src/routes/dashboard.js');
const { ledgerRoutes } = await import('../src/routes/ledger.js');
const { teamLegs } = await import('../src/teamRoute.js');
const { finalRanking } = await import('../src/progressCore.js');
const { settleTwists } = await import('../src/twist.js');

try {
  const insert = (sql: string, ...args: (number | string | null)[]) => Number(run(sql, ...args).lastInsertRowid);
  const eventId = insert("INSERT INTO events(hash,name,invite_code,currency_mode,created_at) VALUES ('route','Route','test-group','coin',?)", now());
  const event = get<EventRow>('SELECT * FROM events WHERE id=?', eventId)!;
  const hostId = insert("INSERT INTO users(username,password_hash,display_name,created_at) VALUES ('host','unused','Host',?)", now());
  const first = insert("INSERT INTO episodes(event_id,code,name,status,sort) VALUES (?,'EP1','First','finished',1)", eventId);
  const ep = insert("INSERT INTO episodes(event_id,code,name,status,sort,grouped,group_rank_episode_id) VALUES (?,'EP2','Split','running',2,1,?)", eventId, first);
  function leg(sort: number, type: string, route: string | null, wait: number | null = null) {
    return insert('INSERT INTO legs(episode_id,sort,type,name,route_group,duel_wait_min) VALUES(?,?,?,?,?,?)', ep, sort, type, type, route, wait);
  }
  const ti = leg(1, 'TI', 'A'), sq = leg(2, 'SQ', 'A'), fo = leg(3, 'FO', 'A', 0);
  const ri = leg(4, 'RI', 'B'), dt = leg(5, 'DT', 'B'), ps = leg(6, 'PS', null);
  const cutoff = insert("INSERT INTO leg_cutoffs(leg_id,name,created_at) VALUES (?,'free',?)", ti, now());
  function team(order: number, group: string | null) {
    const id = insert('INSERT INTO teams(event_id,code,name,sort) VALUES (?,?,?,?)', eventId, String(order), String(order), -order);
    if (group) run('INSERT INTO episode_groups(episode_id,team_id,route_group,pick_order) VALUES (?,?,?,?)', ep, id, group, order);
    return id;
  }
  const a1 = team(1, 'A'), b1 = team(2, 'B'), a2 = team(3, 'A'), b2 = team(4, 'B'), unassigned = team(5, null);
  const app = new Hono<Env>();
  app.use('*', (c, next) => {
    c.set('event', event);
    c.set('user', { id: hostId, username: 'host', displayName: 'Host', role: 'host' });
    return withEvent(event, next);
  });
  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    throw error;
  });
  app.route('/', progressRoutes);
  app.route('/', ledgerRoutes);
  app.route('/', dashboardRoutes);
  async function request(method: string, path: string, data?: object, expected = 200) {
    const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
    const result = await response.json() as any;
    assert.equal(response.status, expected, JSON.stringify({ path, data, result }));
    return result;
  }
  const send = (teamId: number, legId: number, action: string, data = {}, status = 200) =>
    request('POST', '/progress', { episodeId: ep, teamId, legId, action, ...data }, status);
  const progress = (team: number, leg: number) => get('SELECT * FROM progress WHERE team_id=? AND leg_id=?', team, leg);
  const recent = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();

  // The pick sequence follows the first day's displayed rank, including ties in team order.
  const tied = recent(90);
  for (const id of [a1, b1]) run('INSERT INTO pitstop_results(episode_id,team_id,checkin_at) VALUES (?,?,?)', first, id, tied);
  assert.deepEqual(finalRanking(first, true).slice(0, 2), [b1, a1]);
  assert.deepEqual(finalRanking(first).slice(0, 2), [a1, b1]);
  assert.deepEqual(teamLegs(ep, a1).map(l => l.id), [ti, sq, fo, ps]);
  assert.deepEqual(teamLegs(ep, b1).map(l => l.id), [ri, dt, ps]);
  assert.deepEqual(teamLegs(ep, unassigned), []);
  await send(unassigned, ps, 'arrive', {}, 400);
  await send(b1, ti, 'arrive', {}, 400);
  await request('PUT', `/progress/${ep}/${a1}/${ri}`, { arrivedAt: recent(5) }, 400);
  await request('PUT', `/episodes/${ep}/pitstop/${b1}`, { checkinAt: recent(2) }, 400);
  await request('POST', `/episodes/${ep}/penalties`, { teamId: b1, legId: fo, minutes: 1 }, 400);
  await request('POST', '/ledger', { episodeId: ep, teamId: b1, legId: ti, delta: 1 }, 400);
  await request('POST', `/cutoffs/${cutoff}/use`, { teamId: b1 }, 400);

  // A's last duel must not wait for B or chain into B's first leg, even on correction.
  await send(a1, ti, 'arrive', { at: recent(30) });
  await send(a1, ti, 'target', { value: b1 }, 400);
  await send(a1, sq, 'arrive', { at: recent(28) });
  await send(a1, ti, 'complete', { at: recent(25) }, 400);
  await send(a1, sq, 'complete', { at: recent(26) });
  await send(a1, ti, 'complete', { at: recent(25) });
  await send(a2, ti, 'complete', { at: recent(22) });
  const match = () => get('SELECT id FROM dt_duels WHERE leg_id=? AND winner_team_id IS NULL', fo)!.id;
  await send(a1, fo, 'complete', { duelId: match(), at: recent(15) });
  const end = progress(a1, fo)!.completed_at;
  for (const id of [a1, a2]) {
    assert.equal(progress(id, ps)!.arrived_at, end);
    assert.equal(progress(id, ri), undefined);
  }
  assert.match(get('SELECT content FROM announcements WHERE audience=?', `follow:${ep}:${a2}`)!.content, /下一环节：PS/);
  await send(a1, fo, 'undo_complete');
  assert.equal(progress(a2, ps)!.arrived_at, null);
  assert.equal(progress(a1, ps)!.arrived_at, null);
  await send(a1, fo, 'complete', { duelId: match(), at: recent(14) });
  await send(a1, ps, 'complete', { at: recent(10) });
  await send(a2, ps, 'complete', { at: recent(9) });

  // A check-in on A must not expire a pending missile in B.
  const missile = insert("INSERT INTO twist_effects(episode_id,item_name,kind,source_team_id,status,created_at) VALUES (?,'飞弹','missile',?,'pending',?)", ep, b1, now());
  withEvent(event, settleTwists);
  assert.equal(get('SELECT status FROM twist_effects WHERE id=?', missile)!.status, 'pending');
  await send(b2, ri, 'complete', { at: recent(12) });
  assert.equal(get('SELECT target_team_id FROM twist_effects WHERE id=?', missile)!.target_team_id, b2);
  await send(b1, ri, 'complete', { at: recent(11) });
  await send(b1, dt, 'detour', { value: 'A' });
  await send(b1, dt, 'complete', { at: recent(8) });
  assert.equal(progress(b1, ps)!.arrived_at, progress(b1, dt)!.completed_at);
  await request('PUT', `/episodes/${ep}/pitstop/${b1}`, { checkinAt: recent(5) });
  await send(b1, dt, 'undo_complete', {}, 400);
  await request('PUT', `/progress/${ep}/${b1}/${dt}`, { arrivedAt: recent(11), completedAt: null }, 400);
  await request('POST', `/episodes/${ep}/penalties`, { teamId: a1, legId: ti, minutes: 3 });
  const dashboard = await request('GET', `/dashboard/${ep}`);
  assert.deepEqual(dashboard.pitstop.map((r: any) => [r.route_group, r.group_rank]),
    [[null, null], ['B', null], ['A', 1], ['B', 1], ['A', 2]]);
  const ordinary = await request('GET', `/dashboard/${first}`);
  assert.equal('grouped' in ordinary.episode, false);
  assert.equal('group_rank' in ordinary.pitstop[0], false);
  assert.equal('route_group' in ordinary.teams[0], false);
  console.log('Team routes, shared finish, duel timing, twist isolation and group standings passed.');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
