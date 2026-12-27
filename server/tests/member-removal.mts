import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import { Hono } from 'hono';
import type { Env } from '../src/auth.js';

const dir = mkdtempSync(join(tmpdir(), 'crp-member-removal-'));
process.env.DATA_DIR = dir;
const { db, run, get, all, now, UPLOAD_DIR } = await import('../src/db.js');
const { HttpError } = await import('../src/util.js');
const { authRequired, eventContext, joinEvent } = await import('../src/auth.js');
const { authRoutes } = await import('../src/routes/auth.js');
const { eventListRoutes, eventInfoRoutes } = await import('../src/routes/events.js');
const { assignmentRoutes } = await import('../src/routes/assignments.js');
const { episodeRoutes, fileRoutes } = await import('../src/routes/episodes.js');

try {
  const app = new Hono<Env>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  app.route('/auth', authRoutes);
  app.use('*', authRequired);
  app.route('/', eventListRoutes).route('/', fileRoutes);
  const inEvent = new Hono<Env>();
  inEvent.use('*', eventContext);
  inEvent.route('/', eventInfoRoutes).route('/', assignmentRoutes).route('/', episodeRoutes);
  app.route('/events/:hash', inEvent);

  // Keep the same login cookies throughout removal, reapplication and approval.
  const insert = (sql: string, ...values: (string | number)[]) => Number(run(sql, ...values).lastInsertRowid);
  const cookies = new Map<number, string>();
  const password = 'fixture-password';
  const digest = bcrypt.hashSync(password, 4);
  async function user(name: string, role = 'crew') {
    const id = insert('INSERT INTO users(username,display_name,password_hash,role,created_at) VALUES (?,?,?,?,?)', name, name, digest, role, now());
    const login = await app.request('/auth/login', { method: 'POST', body: JSON.stringify({ username: name, password }) });
    assert.equal(login.status, 200);
    cookies.set(id, login.headers.get('set-cookie')!.split(';')[0]);
    return id;
  }
  const owner = await user('owner'), host = await user('host'), admin = await user('admin', 'admin');
  const crew = await user('crew'), peer = await user('peer'), outsider = await user('outsider');
  async function api(actor: number, method: string, path: string, data?: object, expect: number | 'deny' = 200) {
    const res = await app.request(path, {
      method, headers: { cookie: cookies.get(actor)!, 'content-type': 'application/json' },
      body: data && JSON.stringify(data),
    });
    assert.match(res.headers.get('content-type') ?? '', /application\/json/, `${method} ${path}: ${res.status}`);
    const result = await res.json() as any;
    const label = `${method} ${path} as #${actor}: ${res.status} ${JSON.stringify(result)}`;
    if (expect === 'deny') assert.ok([400, 403, 404, 409].includes(res.status), label);
    else assert.equal(res.status, expect, label);
    return result;
  }

  const code = 'race-one';
  const race = (await api(owner, 'POST', '/events', { name: 'one', inviteCode: code })).event;
  const other = (await api(crew, 'POST', '/events', { name: 'two', inviteCode: 'race-two' })).event;
  const base = '/events/' + race.hash;
  const remove = (actor: number, target: number, expect: number | 'deny' = 200) =>
    api(actor, 'DELETE', base + '/members/' + target, undefined, expect);
  const memberIds = async () => (await api(owner, 'GET', base + '/members')).users.map((u: { id: number }) => u.id);
  const apply = () => api(crew, 'POST', '/events/join', { code, hash: race.hash });
  const approve = (id: number, expect = 200) => api(host, 'POST', base + '/join-requests/' + id + '/approve', undefined, expect);
  const pendingId = async () => {
    const { requests } = await api(host, 'GET', base + '/join-requests');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].user_id, crew);
    return requests[0].id;
  };
  joinEvent(host, race.id, 'host');
  joinEvent(peer, race.id);
  joinEvent(admin, race.id); // A global admin may also have an explicit crew row.
  joinEvent(outsider, other.id, 'host');
  await apply();
  const original = await pendingId();
  await approve(original);
  const before = await memberIds();
  for (const target of [owner, host, admin, outsider]) await remove(host, target, 'deny');
  await remove(admin, host, 'deny');
  await remove(peer, crew, 403);
  await remove(outsider, crew, 403);
  assert.deepEqual(await memberIds(), before);

  const episode = (eventId: number, code: string) =>
    insert('INSERT INTO episodes(event_id,code,name) VALUES (?,?,?)', eventId, code, code);
  const first = episode(race.id, 'A'), second = episode(race.id, 'B'), elsewhere = episode(other.id, 'C');
  const team = insert("INSERT INTO teams(event_id,code,name) VALUES (?,'T1','01')", race.id);
  const leg = insert("INSERT INTO legs(episode_id,type,name) VALUES (?,'TI','Task')", first);
  const schedule = base + '/episodes/' + first + '/assignments';
  const stale = { items: [{ userId: crew, role: 'follow', teamId: team }, { userId: peer, role: 'live' }] };
  await api(host, 'PUT', schedule, stale);
  run("INSERT INTO assignments(episode_id,user_id,role,leg_id) VALUES (?,?,'station',?)", second, crew,
    insert("INSERT INTO legs(episode_id,type,name) VALUES (?,'PS','Finish')", second));
  run("INSERT INTO assignments(episode_id,user_id,role) VALUES (?,?,'live')", elsewhere, crew);
  const progress = insert('INSERT INTO progress(episode_id,team_id,leg_id,recorded_by,updated_at) VALUES (?,?,?,?,?)', first, team, leg, crew, now());
  writeFileSync(join(UPLOAD_DIR, 'clue.txt'), 'clue');
  const file = insert(`INSERT INTO attachments(leg_id,filename,mime,path,size,uploaded_by,created_at)
    VALUES (?,'clue.txt','text/plain','clue.txt',4,?,?)`, leg, crew, now());
  const download = () => app.request('/files/' + file, { headers: { cookie: cookies.get(crew)! } });
  const originalFile = await download();
  assert.match(originalFile.headers.get('cache-control') ?? '', /no-store/);
  assert.equal(await originalFile.text(), 'clue');

  // A stale pending request must not be usable to silently restore membership.
  const old = insert('INSERT INTO event_join_requests(event_id,user_id,created_at) VALUES (?,?,?)', race.id, crew, now());
  assert.equal((await remove(host, crew)).ok, true);
  assert.deepEqual(await memberIds(), before.filter((id: number) => id !== crew));
  assert.equal(get("SELECT user_id FROM audit_logs WHERE event_id=? AND action='remove_member' AND target_id=?", race.id, String(crew))?.user_id, host);
  assert.equal(get('SELECT status FROM event_join_requests WHERE id=?', original)?.status, 'approved');
  assert.equal(get('SELECT status FROM event_join_requests WHERE id=?', old)?.status, 'rejected');
  await approve(old, 400);
  assert.equal((await download()).status, 403);
  // Host rights elsewhere cannot be used to modify this event's attachments.
  await api(crew, 'DELETE', '/events/' + other.hash + '/attachments/' + file, undefined, 404);
  await api(crew, 'POST', '/events/' + other.hash + '/legs/' + leg + '/attachments', {}, 404);
  assert.equal(get('SELECT recorded_by FROM progress WHERE id=?', progress)?.recorded_by, crew);
  assert.equal((await api(crew, 'GET', '/events/' + other.hash + '/info')).event.myRole, 'host');
  const assignments = () => all('SELECT episode_id FROM assignments WHERE user_id=?', crew).map(r => r.episode_id);
  assert.deepEqual(assignments(), [elsewhere]);
  assert.deepEqual((await api(host, 'GET', schedule)).assignments.map((a: { user_id: number }) => a.user_id), [peer]);
  await api(host, 'PUT', schedule, stale, 'deny');
  assert.deepEqual(assignments(), [elsewhere]);
  // An imported schedule can still contain somebody absent from this race.
  run("INSERT INTO assignments(episode_id,user_id,role) VALUES (?,?,'live')", second, outsider);
  await api(host, 'POST', schedule + '/copy-from/' + second, undefined, 'deny');
  assert.deepEqual((await api(host, 'GET', schedule)).assignments.map((a: { user_id: number }) => a.user_id), [peer]);
  const listed = await api(crew, 'GET', '/events');
  assert.deepEqual(listed.mine.map((e: { id: number }) => e.id), [other.id]);
  const ev = listed.all.find((e: { id: number }) => e.id === race.id);
  assert.equal(ev.joined, false);
  assert.equal(ev.pending, false);
  const blocked = async () => assert.equal((await api(crew, 'GET', base + '/info', undefined, 403)).code, 'EVENT_MEMBERSHIP_REQUIRED');
  await blocked();
  await api(crew, 'POST', '/events/join', { code: 'wrong', hash: race.hash }, 400);
  const { event } = await apply();
  assert.equal(event.joined, false);
  assert.equal(event.pending, true);
  await blocked();
  await remove(host, crew, 'deny'); // A stale click must not cancel the new application.
  const fresh = await pendingId();
  assert.notEqual(fresh, original);
  await approve(fresh);
  assert.equal((await api(crew, 'GET', base + '/info')).event.myRole, 'crew');
  assert.equal(await (await download()).text(), 'clue');
  assert.deepEqual(assignments(), [elsewhere], 'approval does not revive old assignments');
  assert.equal((await remove(admin, crew)).ok, true);
  await blocked();
  assert.deepEqual(all('PRAGMA foreign_key_check'), []);
  console.log('Member removal, event isolation, file access and reapplication passed.');
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
