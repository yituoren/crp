import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { AuthUser, Env, EventRow } from '../src/auth.js';

const scratch = mkdtempSync(join(tmpdir(), 'crp-duel-queue-'));
process.env.DATA_DIR = scratch;
const { db, get, run, now } = await import('../src/db.js');
const { withEvent } = await import('../src/auth.js');
const { HttpError } = await import('../src/util.js');
const { progressRoutes } = await import('../src/routes/progress.js');
const { syncDuelEpisode } = await import('../src/duelQueue.js');

try {
  function event(hash: string) {
    const id = Number(run('INSERT INTO events(hash,name,created_at) VALUES (?,?,?)', hash, hash, now()).lastInsertRowid);
    return get<EventRow>('SELECT * FROM events WHERE id=?', id)!;
  }
  const ev = event('duel-queue');
  const ep = Number(run("INSERT INTO episodes(event_id,code,name,status) VALUES (?,'EP1','Race','running')", ev.id).lastInsertRowid);
  const dt = Number(run("INSERT INTO legs(episode_id,sort,type,name,dt_group_duel,duel_wait_min,detour_a,detour_b) VALUES (?,1,'DT','Fork',1,2,'骑行','划船')", ep).lastInsertRowid);
  const branch = Number(run("INSERT INTO legs(episode_id,sort,type,name) VALUES (?,2,'SQ','side')", ep).lastInsertRowid);
  const fo = Number(run("INSERT INTO legs(episode_id,sort,type,name,duel_wait_min) VALUES (?,3,'FO','Face off',3)", ep).lastInsertRowid);
  const foBranch = Number(run("INSERT INTO legs(episode_id,sort,type,name) VALUES (?,4,'SQ','FO side quest')", ep).lastInsertRowid);
  const next = Number(run("INSERT INTO legs(episode_id,sort,type,name) VALUES (?,5,'RI','Next')", ep).lastInsertRowid);
  const teams = new Map<number, AuthUser>();
  function user(name: string, role: AuthUser['role']): AuthUser {
    const id = Number(run('INSERT INTO users(username,password_hash,display_name,created_at) VALUES (?,?,?,?)', name, 'unused', name, now()).lastInsertRowid);
    return { id, username: name, displayName: name, role };
  }
  function addTeam(name: string) {
    const id = Number(run('INSERT INTO teams(event_id,code,name,currency) VALUES (?,?,?,800)', ev.id, name, name).lastInsertRowid);
    const follow = user(name, 'crew');
    run("INSERT INTO assignments(episode_id,user_id,role,team_id) VALUES (?,?,'follow',?)", ep, follow.id, id);
    teams.set(id, follow);
    return id;
  }
  const one = addTeam('01'), two = addTeam('02'), three = addTeam('03'), four = addTeam('04');
  const host = user('host-test', 'host'), station = user('station-test', 'crew');
  run("INSERT INTO assignments(episode_id,user_id,role,leg_id) VALUES (?,?,'station',?)", ep, station.id, dt);

  const app = new Hono<Env>();
  const users = new Map([host, station, ...teams.values()].map(u => [String(u.id), u]));
  app.use('*', (c, proceed) => {
    c.set('event', ev);
    c.set('user', users.get(c.req.header('test-user')!)!);
    return withEvent(ev, proceed);
  });
  app.onError((e, c) => { if (e instanceof HttpError) return c.json({ error: e.message }, e.status); throw e; });
  app.route('/', progressRoutes);
  const request = (method: string, path: string, by: AuthUser, data?: object) =>
    app.request(path, { method, headers: { 'test-user': String(by.id), 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
  const send = (teamId: number, legId: number, action: string, values: object = {}, by = teams.get(teamId)!) =>
    request('POST', '/progress', by, { episodeId: ep, teamId, legId, action, ...values });
  async function check(resp: Promise<Response>, status = 200) {
    const r = await resp;
    const data = await r.json() as any;
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  }
  const snapshot = () => check(request('GET', `/episodes/${ep}/progress`, host));
  const active = (leg: number, key: string) => get('SELECT * FROM dt_duels WHERE leg_id=? AND group_key=? AND winner_team_id IS NULL', leg, key);
  const row = (team: number, leg: number) => get('SELECT * FROM progress WHERE team_id=? AND leg_id=?', team, leg);
  const wait = (team: number) => get('SELECT * FROM duel_waits WHERE leg_id=? AND team_id=?', dt, team);
  const tick = (at: string) => withEvent(ev, () => syncDuelEpisode(ep, at));
  const recent = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
  const arrive = async (team: number, at: string, choice: string) => {
    await check(send(team, dt, 'arrive', { at }));
    await check(send(team, dt, 'detour', { value: choice }));
  };
  await arrive(one, recent(10), '骑行');
  assert.equal(active(dt, 'A'), undefined);
  assert.equal(wait(one), undefined, 'unknown future arrivals keep the lane open');
  await arrive(two, recent(9), '骑行');
  const first = active(dt, 'A')!;
  assert.deepEqual([first.team_a_id, first.team_b_id], [one, two]);
  await arrive(three, recent(8), '骑行');
  await arrive(four, recent(7), '划船');
  assert.ok(wait(four)?.pass_at);
  const queueA = (await snapshot()).duelQueues.find((q: any) => q.leg_id === dt && q.group_key === 'A');
  assert.deepEqual(queueA.team_ids, [three]);
  await check(send(two, dt, 'complete', { duelId: first.id }, station), 403);
  await check(send(two, dt, 'complete', { duelId: first.id }, teams.get(one)), 403);
  await check(request('PUT', `/legs/${dt}/dt-duels/${first.id}`, host, { winnerTeamId: two, previousWinnerTeamId: null }), 400);
  await check(send(three, next, 'complete'), 400);
  await check(send(one, dt, 'complete', { duelId: first.id, at: recent(12) }), 400);
  // A side quest temporarily prevents judging the match; it keeps both opponents and their turn id.
  await check(send(two, branch, 'arrive', { at: recent(5) }));
  await check(send(one, dt, 'complete', { duelId: first.id }), 400);
  assert.equal(active(dt, 'A')?.id, first.id);
  await check(send(two, branch, 'complete', { at: recent(4) }));
  const firstEnd = recent(2);
  const responses = await Promise.all([two, one].map(t => send(t, dt, 'complete', { duelId: first.id, at: firstEnd })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const winner = get('SELECT winner_team_id FROM dt_duels WHERE id=?', first.id)!.winner_team_id;
  const loser = winner === one ? two : one;
  assert.equal(row(winner, fo)?.arrived_at, firstEnd);
  assert.equal(row(loser, dt)?.completed_at, null);
  assert.equal(active(fo, 'FO'), undefined);
  const second = active(dt, 'A')!;
  assert.deepEqual([second.team_a_id, second.team_b_id], [loser, three]);
  await check(send(three, dt, 'complete', { duelId: second.id, at: recent(3) }), 400);
  const end = recent(1);
  await check(send(three, dt, 'complete', { duelId: second.id, at: end }));
  assert.equal(wait(loser)?.started_at, end, 'the final loser waits from the opponent’s completion');
  assert.deepEqual([active(fo, 'FO')?.team_a_id, active(fo, 'FO')?.team_b_id], [winner, three]);
  await check(send(loser, dt, 'complete'), 400);
  await check(send(winner, dt, 'undo_complete', {}, host), 400);
  const due = wait(loser)!.pass_at;
  tick(due); tick(due);
  assert.equal(row(loser, dt)?.completed_at, due);
  assert.equal(row(loser, fo)?.arrived_at, due);
  const notice = wait(loser)!.announcement_id;
  assert.equal(get('SELECT audience FROM announcements WHERE id=?', notice)?.audience, `follow:${ep}:${loser}`);
  assert.match(get('SELECT content FROM announcements WHERE id=?', notice)!.content, /Face off/);
  assert.equal(get('SELECT COUNT(*) AS n FROM announcements WHERE audience=?', `follow:${ep}:${loser}`)?.n, 1);
  // Undo may retract the next leg's chained start only while its own side quest has not begun.
  await check(send(three, foBranch, 'arrive'));
  await check(send(three, dt, 'undo_complete', {}, host), 400);
  assert.equal(row(loser, dt)?.completed_at, due);
  await check(send(three, foBranch, 'undo_arrive', {}, host));
  // Undo the immediately preceding result: its dependent automatic pass and notification disappear atomically.
  await check(send(three, dt, 'undo_complete', {}, host));
  assert.equal(row(loser, dt)?.completed_at, null);
  assert.equal(row(three, dt)?.completed_at, null);
  assert.equal(get('SELECT 1 FROM announcements WHERE id=?', notice), undefined);
  assert.deepEqual([active(dt, 'A')?.team_a_id, active(dt, 'A')?.team_b_id], [loser, three]);
  // When another team only chooses B after the final A match was formed, a backdated win cannot start the wait before that choice.
  const fifth = addTeam('05');
  users.set(String(teams.get(fifth)!.id), teams.get(fifth)!);
  await check(send(fifth, dt, 'arrive', { at: recent(1) }));
  assert.equal(active(dt, 'A')?.final_pair_known_at, null);
  await check(send(fifth, dt, 'detour', { value: '划船' }));
  const cap = active(dt, 'A')!.final_pair_known_at;
  assert.ok(cap && cap > end);
  await check(send(three, dt, 'complete', { duelId: active(dt, 'A')!.id, at: end }));
  assert.equal(wait(loser)?.started_at, cap);
  assert.deepEqual([active(dt, 'B')?.team_a_id, active(dt, 'B')?.team_b_id], [four, fifth]);
  await check(send(three, next, 'complete'), 400);
  const foMatch = active(fo, 'FO')!;
  await check(send(three, fo, 'complete', { duelId: foMatch.id }));
  assert.equal(row(three, next)?.arrived_at, row(three, fo)?.completed_at);
  assert.equal(row(winner, fo)?.completed_at, null);
  assert.equal(get('SELECT COUNT(*) AS n FROM currency_ledger')?.n, 0);
  assert.equal(get('SELECT COUNT(*) AS n FROM penalties')?.n, 0);
  assert.equal(get('SELECT COUNT(*) AS n FROM twist_effects')?.n, 0);
  console.log('Duel queue HTTP actions, FIFO, group separation, stale requests, timed passage and undo passed.');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
