import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { Env } from '../src/auth.js';

const scratch = mkdtempSync(join(tmpdir(), 'crp-wx-text-'));
process.env.DATA_DIR = scratch;
process.env.WX_APPID = 'test';
process.env.WX_SECRET = 'test';
const { db, get, run } = await import('../src/db.js');
const { signBindTicket } = await import('../src/auth.js');
const { HttpError } = await import('../src/util.js');
const { authRoutes } = await import('../src/routes/auth.js');
const { contentCheck } = await import('../src/wxsec.js');
const originalFetch = globalThis.fetch;
const sent: string[] = [];
const pass = { errcode: 0, result: { suggest: 'pass' } };
const risky = { errcode: 0, result: { suggest: 'risky' } };
let replies: unknown[] = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/stable_token')) return Response.json({ access_token: 'test' });
  assert.match(String(url), /msg_sec_check/);
  sent.push(JSON.parse(String(init?.body)).content);
  const reply = replies.shift();
  if (reply instanceof Error) throw reply;
  return reply instanceof Response ? reply : Response.json(reply ?? pass);
};

try {
  const id = Number(run("INSERT INTO users(username,password_hash,display_name,role,created_at,wx_openid) VALUES ('u','x','u','crew',datetime('now'),'wx')").lastInsertRowid);
  const app = new Hono<Env>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  app.route('/auth', authRoutes);
  app.use('*', async (c, next) => {
    c.set('user', { id, username: 'u', displayName: 'u', role: 'crew' });
    await next();
  });
  app.use('*', contentCheck);
  app.post('*', async c => c.json(await c.req.json()));
  const post = (path: string, body: object, headers: Record<string, string> = { 'X-Client': 'mp' }) =>
    app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });

  const secrets = { inviteCode: 'abc123', invite_code: 'abc123', password: 'abc123', ticket: 'abc123', hash: 'abc123' };
  assert.equal((await post('/events/join', { ...secrets, code: 'abc123', note: 'Hello' })).status, 200);
  assert.deepEqual(sent, ['Hello']);
  await post('/tips', { items: [{ code: '123', tip: '2026-01-01Ttext' }, { tip: '🙂' }] });
  assert.equal(sent.at(-1), '123\n2026-01-01Ttext\n🙂');
  const count = sent.length;
  await post('/progress', { action: 'complete', at: new Date().toISOString() });
  await post('/web', { content: 'web' }, {});
  assert.equal(sent.length, count);

  for (const failure of [risky, { errcode: 0, result: { suggest: 'review' } }, {}, { errcode: 1 }, new Error('offline'), Response.json(pass, { status: 500 })]) {
    replies = [failure];
    assert.equal((await post('/announcements', { content: 'Hello' }, { Authorization: 'Bearer test' })).status, 400);
  }
  replies = [pass, risky];
  assert.equal((await post('/notes', { note: 'a'.repeat(2499) + '🙂' })).status, 400);
  assert.equal(sent.at(-1), '🙂');
  run('UPDATE users SET wx_openid=NULL WHERE id=?', id);
  assert.equal((await post('/notes', { note: 'Hello' })).status, 400);

  const registration = { username: 'newuser', password: 'private123' };
  assert.equal((await post('/auth/register', registration)).status, 400);
  replies = [new Error('offline')];
  assert.equal((await post('/auth/wx-bind', { ...registration, register: true, ticket: await signBindTicket('wx') })).status, 400);
  assert.equal(sent.at(-1), 'newuser');
  assert.equal(get("SELECT id FROM users WHERE username='newuser'"), undefined);
  console.log('WeChat text moderation checks passed.');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
