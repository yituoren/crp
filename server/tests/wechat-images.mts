import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';

const scratch = mkdtempSync(join(tmpdir(), 'crp-wechat-images-'));
Object.assign(process.env, { DATA_DIR: scratch, WX_APPID: 'test', WX_SECRET: 'test', WX_PUSH_TOKEN: 'test' });
const { db, run, get, UPLOAD_DIR } = await import('../src/db.js');
const { episodeRoutes, fileRoutes, loadEpisodes } = await import('../src/routes/episodes.js');
const { wxRoutes } = await import('../src/wxsec.js');
const { HttpError } = await import('../src/util.js');
const originalFetch = globalThis.fetch;
try {
  const eventId = Number(run("INSERT INTO events(hash,name,created_at) VALUES ('image-test','test',datetime('now'))").lastInsertRowid);
  const episodeId = Number(run("INSERT INTO episodes(event_id,code,name) VALUES (?,'MEDIA','test')", eventId).lastInsertRowid);
  const leg = Number(run("INSERT INTO legs(episode_id,type,name) VALUES (?,'DT','test')", episodeId).lastInsertRowid);
  const id = Number(run("INSERT INTO users(username,display_name,password_hash,wx_openid,created_at) VALUES ('tester','test','test','openid',datetime('now'))").lastInsertRowid);
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    throw err;
  });
  app.use('*', async (c, next) => {
    c.set('user', { id, username: 'tester', role: 'admin' });
    c.set('event', get('SELECT * FROM events WHERE id=?', eventId));
    await next();
  });
  app.route('/', episodeRoutes).route('/', fileRoutes).route('/api/wx', wxRoutes);
  let trace = 'pass-test';
  let ticketPath = '';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHash('sha1').update(['test', timestamp, 'nonce'].sort().join('')).digest('hex');
  const endpoint = `/api/wx/push?timestamp=${timestamp}&nonce=nonce&signature=${signature}`;
  const push = (body: object, url = endpoint) => app.request(url, { method: 'POST', body: JSON.stringify(body) });
  const verdict = (suggest: string) => ({ Event: 'wxa_media_check', trace_id: trace, result: { suggest } });
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('stable_token')) return Response.json({ access_token: 'test' });
    if (String(url).includes('msg_sec_check')) return Response.json({ errcode: 0, result: { suggest: 'pass' } });
    assert.match(String(url), /media_check_async/);
    ticketPath = new URL(JSON.parse(String(init?.body)).media_url).pathname;
    if (trace === 'failed') return Response.json({ errcode: 123 });
    return Response.json({ errcode: 0, trace_id: trace });
  };
  const image = new Uint8Array([255, 216, 255, 217]);
  function upload(data = image, mini = true) {
    const form = new FormData();
    form.set('file', new File([data], 'photo.pdf', { type: 'application/pdf' }));
    return app.request(`/legs/${leg}/attachments`, { method: 'POST', headers: mini ? { 'X-Client': 'mp' } : {}, body: form });
  }
  const visible = () => loadEpisodes(eventId)[0].legs[0].attachments.length;
  const response = await upload();
  assert.equal(response.status, 202);
  const pending = await response.json();
  assert.equal(pending.pending, true);
  const download = '/files/' + pending.id;
  assert.equal(visible(), 0);
  assert.equal((await app.request(download)).status, 404);
  assert.equal((await app.request(ticketPath)).status, 200);
  assert.equal((await push(verdict('pass'), '/api/wx/push')).status, 403);
  assert.equal((await push({ Encrypt: 'ciphertext' })).status, 400);
  assert.equal((await push(verdict('unknown'))).status, 400);
  assert.equal(visible(), 0);
  assert.equal((await push(verdict('pass'))).status, 200);
  assert.equal((await push(verdict('pass'))).status, 200);
  assert.equal(visible(), 1);
  assert.equal((await app.request(download)).status, 200);
  assert.equal((await app.request(ticketPath)).status, 404);
  for (const outcome of ['review', 'risky']) {
    trace = outcome;
    assert.equal((await upload()).status, 202);
    assert.equal((await push(verdict(outcome))).status, 200);
    assert.equal(visible(), 1);
    assert.equal(readdirSync(UPLOAD_DIR).length, 1);
  }
  trace = 'failed';
  assert.equal((await upload()).status, 503);
  assert.equal(readdirSync(UPLOAD_DIR).length, 1);
  assert.equal((await upload(Buffer.from('%PDF-1.7'))).status, 200);
  assert.equal((await upload(image, false)).status, 200);
  assert.equal(visible(), 3);
  console.log('WeChat image review checks passed.');
} finally {
  globalThis.fetch = originalFetch;
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}
