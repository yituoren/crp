import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Env, EventRow } from '../src/auth.js';

const scratch = mkdtempSync(join(tmpdir(), 'crp-cutoff-edit-'));
process.env.DATA_DIR = scratch;
const { db, run, get, all, now } = await import('../src/db.js');
const { withEvent } = await import('../src/auth.js');
const { HttpError } = await import('../src/util.js');
const { episodeRoutes } = await import('../src/routes/episodes.js');
const { progressRoutes } = await import('../src/routes/progress.js');

try {
  const eventId = Number(run("INSERT INTO events(hash,name,currency_mode,created_at) VALUES ('cut-test','test','coin',?)", now()).lastInsertRowid);
  const event = get<EventRow>('SELECT * FROM events WHERE id=?', eventId)!;
  const ep = Number(run("INSERT INTO episodes(event_id,code,name) VALUES (?,'CUT','test')", eventId).lastInsertRowid);
  const leg = Number(run("INSERT INTO legs(episode_id,type,name) VALUES (?,'TI','task')", ep).lastInsertRowid);
  const teamId = Number(run("INSERT INTO teams(event_id,code,name,currency) VALUES (?,'T','test',1000)", eventId).lastInsertRowid);
  run('INSERT INTO progress(episode_id,team_id,leg_id,arrived_at,updated_at) VALUES (?,?,?,?,?)', ep, teamId, leg, '2020-01-01T00:00:00Z', now());

  let role: 'host' | 'crew' | 'admin' = 'host';
  const app = new Hono<Env>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  app.use('*', (c, next) => {
    c.set('user', { id: 0, username: 'test', displayName: 'test', role });
    c.set('event', event);
    return withEvent(event, next);
  });
  app.route('/', episodeRoutes);
  app.route('/', progressRoutes);
  async function request(path: string, body: object, expected = 200, method = 'PUT') {
    const response = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, expected, `${role} ${method} ${path}: ${await response.text()}`);
  }
  const save = (items: object[], expected = 200) => request(`/legs/${leg}/cutoffs`, { items }, expected);
  const original = { name: 'hint', start_min: 0, interval_min: 0, cost: 2 };
  await save([original]);
  run("UPDATE episodes SET status='running' WHERE id=?", ep);
  const { id } = get('SELECT id FROM leg_cutoffs WHERE leg_id=?', leg)!;
  const use = () => request(`/cutoffs/${id}/use`, { teamId }, 200, 'POST');
  await use();
  const changed = { id, name: 'clue', start_min: 1, interval_min: 5, cost: 3 };
  await save([changed, { ...original, name: 'skip' }]);
  await request(`/cutoffs/${id}/use`, { teamId }, 400, 'POST');
  await save([{ ...changed, interval_min: 0 }]);
  await use();
  await request(`/legs/${leg}`, { type: 'RI' }, 403);
  role = 'crew';
  await save([], 403);
  role = 'host';
  await save([]);
  assert.equal(get('SELECT id FROM leg_cutoffs WHERE leg_id=?', leg), undefined);
  const history = all('SELECT cutoff_name, delta FROM cutoff_uses JOIN currency_ledger ON ledger_id=currency_ledger.id WHERE cutoff_id=? ORDER BY cutoff_uses.id', id);
  assert.deepEqual(history.map(row => [row.cutoff_name, row.delta]), [['hint', -200], ['clue', -300]]);
  assert.equal(get('SELECT currency FROM teams WHERE id=?', teamId)?.currency, 500);

  run("UPDATE episodes SET status='finished' WHERE id=?", ep);
  await save([original], 403);
  role = 'admin';
  await save([original]);
  console.log('Cutoff edit permissions and historical charges passed.');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
