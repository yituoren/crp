import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'crp-group-elimination-'));
process.env.DATA_DIR = scratch;
const { db, run, all, get } = await import('../src/db.js');
const { recomputeEliminations } = await import('../src/elimination.js');
const { episodeRoutes } = await import('../src/routes/episodes.js');
const { Hono } = await import('hono');
const { HttpError } = await import('../src/util.js');

try {
  const eventId = Number(run("INSERT INTO events(hash,name,created_at) VALUES ('group-test','test',datetime('now'))").lastInsertRowid);
  const ep = Number(run("INSERT INTO episodes(event_id,code,name,status) VALUES (?,'GROUP','test','running')", eventId).lastInsertRowid);
  const dt = Number(run("INSERT INTO legs(episode_id,sort,type,name,detour_a,detour_b) VALUES (?,1,'DT','group','走路','骑车')", ep).lastInsertRowid);
  const ps = Number(run("INSERT INTO legs(episode_id,sort,type,name) VALUES (?,2,'PS','finish')", ep).lastInsertRowid);
  run('UPDATE episodes SET eliminate_dt_leg_id=?, eliminate_a_count=1, eliminate_b_count=2 WHERE id=?', dt, ep);
  const ids: number[] = [];
  const time = (n: number) => `2026-11-25T10:${String(n).padStart(2, '0')}:00Z`;
  for (let i = 0; i < 5; i++) {
    const id = Number(run('INSERT INTO teams(event_id,code,name) VALUES (?,?,?)', eventId, `G${i}`, `G${i}`).lastInsertRowid);
    ids.push(id);
    run('INSERT INTO progress(episode_id,team_id,leg_id,detour_choice,updated_at) VALUES (?,?,?,?,?)', ep, id, dt, i < 2 ? '走路' : '骑车', time(0));
    run('INSERT INTO pitstop_results(episode_id,team_id,checkin_at) VALUES (?,?,?)', ep, id, time([1,5,2,3,4][i]));
  }
  const expect = (indexes: number[], label: string) => {
    recomputeEliminations(eventId);
    assert.deepEqual(all<{ id: number }>("SELECT id FROM teams WHERE event_id=? AND status='eliminated' ORDER BY id", eventId).map(r => r.id), indexes.map(i => ids[i]).sort((a,b) => a-b), label);
  };
  expect([1,3,4], 'independent groups using actual DT labels');
  run('UPDATE pitstop_results SET checkin_at=NULL WHERE team_id=?', ids[4]);
  expect([], 'wait for every check-in');
  run('UPDATE pitstop_results SET checkin_at=? WHERE team_id=?', time(4), ids[4]);
  for (const choice of [null, '回转', 'unknown']) {
    run('UPDATE progress SET detour_choice=? WHERE team_id=?', choice, ids[4]);
    expect([], 'wait for missing or ambiguous choice');
  }
  run("UPDATE progress SET detour_choice='骑车' WHERE team_id=?", ids[4]);
  run('INSERT INTO penalties(episode_id,team_id,minutes,applied_at) VALUES (?,?,10,?)', ep, ids[0], time(0));
  expect([0,3,4], 'penalty changes group ranking');
  run('DELETE FROM penalties WHERE episode_id=?', ep);
  run("UPDATE progress SET detour_choice='骑车' WHERE team_id=?", ids[1]);
  expect([0,1,4], 'choice changes recompute membership and allow a whole group to be eliminated');
  run('UPDATE episodes SET eliminate_a_count=0, eliminate_b_count=9 WHERE id=?', ep);
  expect([1,2,3,4], 'zero quota and oversized quota do not spill over');
  run("UPDATE teams SET status='withdrawn' WHERE id=?", ids[1]);
  expect([2,3,4], 'withdrawn team excluded');
  run("UPDATE episodes SET status='finished' WHERE id=?", ep);
  run('UPDATE episodes SET eliminate_b_count=1 WHERE id=?', ep);
  expect([2,3,4], 'finished results stay locked');
  run("UPDATE episodes SET status='running' WHERE id=?", ep);
  expect([4], 'reopening recomputes');
  run('UPDATE episodes SET eliminate_dt_leg_id=NULL, eliminate_count=1 WHERE id=?', ep);
  expect([4], 'normal elimination remains available');

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  let role = 'admin';
  app.use('*', async (c, next) => {
    c.set('user', { id: 0, username: 'test', role });
    c.set('event', get('SELECT * FROM events WHERE id=?', eventId));
    await next();
  });
  app.route('/', episodeRoutes);
  const request = (path: string, body: object, method = 'PUT') => app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const settings = { eliminateCount: 0, eliminateDtLegId: dt, eliminateACount: 1, eliminateBCount: 1 };
  assert.equal((await request(`/episodes/${ep}`, settings)).status, 200, 'save valid grouping');
  for (const patch of [{ eliminateACount: -1 }, { eliminateBCount: 1.5 }, { eliminateACount: '' }, { eliminateDtLegId: ps }, { eliminateCount: 1 }, { eliminateACount: 0, eliminateBCount: 0 }]) {
    assert.equal((await request(`/episodes/${ep}`, { ...settings, ...patch })).status, 400, 'reject invalid settings');
  }
  assert.equal((await request(`/legs/${dt}`, { type: 'TI' })).status, 400, 'protect grouped DT type');
  assert.equal((await request(`/legs/${dt}`, { detour_a: 'changed' })).status, 400, 'protect grouped DT options');
  assert.equal((await request(`/legs/${dt}`, {}, 'DELETE')).status, 400, 'protect grouped DT deletion');
  role = 'host';
  assert.equal((await request(`/episodes/${ep}`, { ...settings, eliminateACount: 2 })).status, 403, 'running structure remains admin-only');
  assert.equal((await request(`/episodes/${ep}`, { name: 'updated' })).status, 200, 'unrelated partial updates preserve grouping');
  run("UPDATE episodes SET status='pending' WHERE id=?", ep);
  assert.equal((await request(`/episodes/${ep}`, { ...settings, eliminateACount: 2 })).status, 200, 'host can configure pending episode');
  console.log('Group elimination regression checks passed.');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
