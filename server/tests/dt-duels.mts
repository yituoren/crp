import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { AuthUser, Env, EventRow } from '../src/auth.js';

const scratch = mkdtempSync(join(tmpdir(), 'crp-dt-duels-'));
process.env.DATA_DIR = scratch;
const { db, get, all, run, now } = await import('../src/db.js');
const { withEvent } = await import('../src/auth.js');
const { HttpError } = await import('../src/util.js');
const { episodeRoutes } = await import('../src/routes/episodes.js');
const { progressRoutes } = await import('../src/routes/progress.js');
const { exportEvent, parseEventFile, importEvent } = await import('../src/eventTransfer.js');

try {
  const event = (hash: string) => {
    const id = run("INSERT INTO events(hash,name,currency_mode,created_at) VALUES (?,?,'coin',?)", hash, hash, now()).lastInsertRowid;
    return get<EventRow>('SELECT * FROM events WHERE id=?', id)!;
  };
  const home = event('test-duels'), away = event('other');
  const episode = (ev: EventRow) => Number(run("INSERT INTO episodes(event_id,code,name) VALUES (?,'EP1','Episode')", ev.id).lastInsertRowid);
  const ep = episode(home), otherEp = episode(away);
  const leg = (epId: number) => Number(run("INSERT INTO legs(episode_id,type,name,detour_a,detour_b) VALUES (?,'DT','Fork','徒步','骑行')", epId).lastInsertRowid);
  const dt = leg(ep), otherLeg = leg(ep), foreignLeg = leg(otherEp);
  function team(name: string, choice: string | null, arrived = true, ev = home) {
    const id = Number(run('INSERT INTO teams(event_id,code,name,currency) VALUES (?,?,?,500)', ev.id, name, name).lastInsertRowid);
    run('INSERT INTO progress(episode_id,leg_id,team_id,arrived_at,detour_choice,updated_at) VALUES (?,?,?,?,?,?)',
      ev === home ? ep : otherEp, ev === home ? dt : foreignLeg, id, arrived ? now() : null, choice, now());
    return id;
  }
  const a1 = team('a1', '徒步'), a2 = team('a2', '徒步'), a3 = team('a3', '徒步');
  const b1 = team('b1', '骑行'), b2 = team('b2', '骑行');
  const reserved = team('uturn', '回转'), undecided = team('none', null), enRoute = team('away', '徒步', false);
  const foreign = team('foreign', '徒步', true, away);
  const uid = Number(run("INSERT INTO users(username,password_hash,display_name,created_at) VALUES ('judge','unused','judge',?)", now()).lastInsertRowid);
  const user: AuthUser = { id: uid, username: 'judge', displayName: 'judge', role: 'host' };
  const app = new Hono<Env>();
  app.use('*', (c, next) => { c.set('event', home); c.set('user', user); return withEvent(home, next); });
  app.onError((err, c) => { if (err instanceof HttpError) return c.json({ error: err.message }, err.status); throw err; });
  app.route('/', episodeRoutes);
  app.route('/', progressRoutes);
  async function request(method: string, path: string, data?: object) {
    return app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
  }
  async function expectStatus(response: Promise<Response>, expected: number) {
    const r = await response;
    const json = await r.json();
    assert.equal(r.status, expected, JSON.stringify(json));
    return json;
  }
  const endpoint = `/legs/${dt}/dt-duels`;
  const pair = (teamAId: number, teamBId: number) => request('POST', endpoint, { teamAId, teamBId });
  const judge = (id: number, winnerTeamId: number, previousWinnerTeamId: number | null) =>
    request('PUT', `${endpoint}/${id}`, { winnerTeamId, previousWinnerTeamId });
  const rules = (data: object) => request('PUT', `/legs/${dt}`, data);
  type Match = { id: number; group_key: string; group_label: string; winner_team_id: number | null };
  async function records(): Promise<Match[]> {
    return (await expectStatus(request('GET', `/episodes/${ep}/progress`), 200)).dtDuels;
  }

  assert.equal(get('SELECT dt_group_duel FROM legs WHERE id=?', dt)!.dt_group_duel, 0);
  user.role = 'admin'; await expectStatus(pair(a1, a2), 400);
  user.role = 'host'; await expectStatus(rules({ dt_group_duel: true }), 200);
  await expectStatus(rules({ description: 'legacy client save' }), 200);
  await expectStatus(pair(a1, a2), 403);
  run("UPDATE episodes SET status='running' WHERE id=?", ep);
  await expectStatus(rules({ dt_group_duel: false }), 403);

  user.role = 'crew';
  await expectStatus(pair(a1, a2), 403);
  run("INSERT INTO assignments(episode_id,user_id,role,team_id) VALUES (?,?,'follow',?)", ep, uid, a1);
  await expectStatus(pair(a1, a2), 403);
  run("UPDATE assignments SET role='station',leg_ids=? WHERE user_id=?", JSON.stringify([otherLeg]), uid);
  await expectStatus(pair(a1, a2), 403);
  run('UPDATE assignments SET leg_ids=? WHERE user_id=?', JSON.stringify([otherLeg, dt]), uid);

  for (const invalid of [a1, b1, reserved, undecided, enRoute, foreign]) await expectStatus(pair(a1, invalid), 400);
  await expectStatus(request('POST', `/legs/${foreignLeg}/dt-duels`, { teamAId: a1, teamBId: a2 }), 404);
  run("UPDATE teams SET status='withdrawn' WHERE id=?", a3);
  await expectStatus(pair(a1, a3), 400);
  run("UPDATE teams SET status='alive' WHERE id=?", a3);
  const unchangedTeams = all('SELECT id,currency,status,eliminated_leg_id FROM teams ORDER BY id');
  const unchangedTimes = all('SELECT id,arrived_at,completed_at FROM progress ORDER BY id');

  // Different judges submitting the same pair in either order must create only one match.
  const [first, retry] = await Promise.all([expectStatus(pair(a1, a2), 200), expectStatus(pair(a2, a1), 200)]);
  const id = first.id;
  assert.equal(retry.id, id);
  await expectStatus(pair(a2, a3), 400);
  const other = await expectStatus(pair(b1, b2), 200);
  assert.deepEqual((await records()).map(r => [r.id, r.group_key, r.group_label, r.winner_team_id]),
    [[other.id, 'B', '骑行', null], [id, 'A', '徒步', null]]);
  await expectStatus(judge(id, b1, null), 400);

  // Both teams changing together must still invalidate the original group.
  run("UPDATE progress SET detour_choice='骑行' WHERE team_id IN (?,?)", a1, a2);
  await expectStatus(judge(id, a1, null), 400);
  run("UPDATE progress SET detour_choice='徒步' WHERE team_id IN (?,?)", a1, a2);
  assert.equal((await records()).find(r => r.id === id)?.winner_team_id, null);
  const missingPrecondition = await request('PUT', `${endpoint}/${id}`, { winnerTeamId: a1 });
  assert.ok([400, 409].includes(missingPrecondition.status));

  const competing = await Promise.all([judge(id, a1, null), judge(id, a2, null)]);
  assert.deepEqual(competing.map(r => r.status).sort(), [200, 409]);
  const winner = (await records()).find(r => r.id === id)?.winner_team_id;
  assert.ok(winner === a1 || winner === a2);
  const loser = winner === a1 ? a2 : a1;
  await expectStatus(judge(id, winner, null), 200);
  assert.equal(get("SELECT COUNT(*) AS n FROM audit_logs WHERE target_type='dt_duel' AND action='update' AND target_id=?", String(id))!.n, 1);
  await expectStatus(judge(id, loser, winner), 200);
  assert.equal((await records()).find(r => r.id === id)?.winner_team_id, loser);
  await expectStatus(request('DELETE', `/legs/${otherLeg}/dt-duels/${id}`), 404);
  user.role = 'host'; await expectStatus(request('DELETE', `${endpoint}/${other.id}`), 200);
  assert.deepEqual(all('SELECT id,currency,status,eliminated_leg_id FROM teams ORDER BY id'), unchangedTeams);
  assert.deepEqual(all('SELECT id,arrived_at,completed_at FROM progress ORDER BY id'), unchangedTimes);
  for (const table of ['currency_ledger', 'penalties', 'item_log']) assert.equal(get(`SELECT count(*) AS n FROM ${table}`)!.n, 0);

  // Restore as a new event: IDs change but the winning team and the recorded group must remain intact.
  const imported = importEvent(parseEventFile(exportEvent(home.id)), user);
  const copy = get(`SELECT l.dt_group_duel,d.group_label,t.name AS winner FROM dt_duels d JOIN episodes e ON e.id=d.episode_id
    JOIN legs l ON l.id=d.leg_id JOIN teams t ON t.id=d.winner_team_id WHERE e.event_id=? AND t.event_id=e.event_id AND l.episode_id=e.id`, imported.id)!;
  assert.equal(copy.dt_group_duel, 1); assert.equal(copy.group_label, '徒步'); assert.equal(copy.winner, get('SELECT name FROM teams WHERE id=?', loser)!.name);

  run("UPDATE episodes SET status='finished' WHERE id=?", ep);
  await expectStatus(request('DELETE', `${endpoint}/${id}`), 403);
  user.role = 'admin';
  await expectStatus(rules({ type: 'TI', dt_group_duel: false }), 200);
  assert.equal((await records()).find(r => r.id === id)?.group_label, '徒步');
  await expectStatus(request('DELETE', `${endpoint}/${id}`), 200);
  await expectStatus(rules({ type: 'DT', dt_group_duel: true }), 200);
  await expectStatus(pair(b1, b2), 200);
  await expectStatus(request('POST', `/episodes/${ep}/reset`, {}), 200);
  assert.deepEqual(await records(), []);
  assert.equal(get('SELECT dt_group_duel FROM legs WHERE id=?', dt)!.dt_group_duel, 1);
  console.log('DT group duel lifecycle, permissions, concurrent updates, transfer and reset passed.');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
