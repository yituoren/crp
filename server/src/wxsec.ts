// WeChat checks mini program text before saving and images before publication.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { all, get, run, now, tx, UPLOAD_DIR } from './db.js';
import { signMediaTicket, readMediaTicket, type Env } from './auth.js';
import { bad, notify } from './util.js';

const APPID = process.env.WX_APPID ?? '';
const SECRET = process.env.WX_SECRET ?? '';
/** The Token entered for message push in the mini program's admin console (Development settings → Message push) */
const PUSH_TOKEN = process.env.WX_PUSH_TOKEN ?? '';
const enabled = () => !!(APPID && SECRET);

/** msg_sec_check scenes: 1 profile, 3 forum (everything else in an event) */
export const SCENE_PROFILE = 1;
const SCENE_FORUM = 3;
/** msg_sec_check takes at most 2500 characters per call */
const CHUNK = 2500;
const RISKY_TEXT = '内容含有违规信息，请修改后再提交';

export const fromMiniProgram = (c: Context) => c.req.header('x-client') === 'mp' || /^Bearer\s/i.test(c.req.header('authorization') ?? '');
const openidOfUser = (userId: number) => get<{ wx_openid: string | null }>('SELECT wx_openid FROM users WHERE id = ?', userId)?.wx_openid ?? null;

// ---------- access token ----------
// stable_token: fetching it does not invalidate the token other callers hold
let cached: { token: string; until: number } | null = null;
async function accessToken(force = false): Promise<string> {
  if (!force && cached && cached.until > Date.now()) return cached.token;
  const r = await fetch('https://api.weixin.qq.com/cgi-bin/stable_token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credential', appid: APPID, secret: SECRET, force_refresh: force }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`stable_token HTTP ${r.status}`);
  const d = await r.json() as { access_token?: string; expires_in?: number; errcode?: number; errmsg?: string };
  if (!d.access_token) throw new Error(`stable_token ${d.errcode}: ${d.errmsg}`);
  cached = { token: d.access_token, until: Date.now() + Math.max(60, (d.expires_in ?? 7200) - 300) * 1000 };
  return cached.token;
}

/** POST to a WeChat API with the access token; an expired or revoked token is refreshed once */
async function wxPost<T extends { errcode?: number; errmsg?: string }>(api: string, payload: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const token = await accessToken(attempt > 0);
    const r = await fetch(`https://api.weixin.qq.com${api}?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) throw new Error(`${api} HTTP ${r.status}`);
    const d = await r.json() as T;
    if (attempt === 0 && [40001, 40014, 42001].includes(d.errcode ?? 0)) continue;
    return d;
  }
}

// ---------- text ----------
const TEXT_UNAVAILABLE = '微信内容审核暂时不可用，未保存，请稍后重试';

/** Only an explicit pass allows a write. Review has no local moderation queue. */
async function checkChunk(content: string, openid: string, scene: number) {
  let verdict: string | undefined;
  try {
    const d = await wxPost<{ errcode?: number; result?: { suggest?: string } }>(
      '/wxa/msg_sec_check', { content, version: 2, scene, openid },
    );
    if (d.errcode !== 0) throw new Error(`msg_sec_check error ${d.errcode}`);
    verdict = d.result?.suggest;
  } catch {
    throw bad(TEXT_UNAVAILABLE);
  }
  if (verdict === 'risky') throw bad(RISKY_TEXT);
  if (verdict === 'review') throw bad('内容需进一步审核，未保存，请修改后再提交');
  if (verdict !== 'pass') throw bad(TEXT_UNAVAILABLE);
}

export async function assertTextOk(texts: string[], openid: string | null, scene = SCENE_FORUM) {
  const list = [...new Set(texts.map((t) => t.trim()).filter(Boolean))];
  if (!list.length) return;
  if (!enabled()) throw bad(TEXT_UNAVAILABLE);
  if (!openid) throw bad('当前账号未绑定微信，无法审核，请重新登录小程序');
  // Pack whole fields where possible and split oversized fields at Unicode character boundaries.
  let chunk = '';
  for (const text of list) {
    if (chunk && chunk.length + 1 + text.length > CHUNK) {
      await checkChunk(chunk, openid, scene);
      chunk = '';
    }
    if (chunk) chunk += '\n';
    for (const char of text) {
      if (chunk.length + char.length > CHUNK) {
        await checkChunk(chunk, openid, scene);
        chunk = '';
      }
      chunk += char;
    }
  }
  if (chunk) await checkChunk(chunk, openid, scene);
}

// Skip credentials and machine fields by name. User content may itself look like an enum or timestamp.
const PRIVATE_KEY = /password|ticket|token|secret|invite_?code|hash|openid/i;
const MACHINE_KEY = /^(action|status|role|kind|type|currencyMode|at|startAt|arrivedAt|completedAt|checkinAt|ffResult)$/;
function textsIn(value: unknown, joining: boolean, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) textsIn(item, joining, out);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (PRIVATE_KEY.test(key) || MACHINE_KEY.test(key) || (joining && key === 'code')) continue;
      textsIn(item, joining, out);
    }
  }
  return out;
}

/** Parse JSON just like the write routes, regardless of the caller's content-type header. */
export const contentCheck: MiddlewareHandler<Env> = async (c, next) => {
  if (!fromMiniProgram(c) || !['POST', 'PUT', 'PATCH'].includes(c.req.method)) return next();
  // Backups can include credentials and unreviewed files. Their import UI is web-only.
  if (/\/(events|system)\/import\/?$/.test(c.req.path)) throw bad('请在网页版导入备份');
  // Multipart attachments are checked by their own route.
  if (/\/legs\/\d+\/attachments\/?$/.test(c.req.path)) return next();
  let data: unknown;
  try { data = await c.req.json(); } catch { return next(); } // Empty bodies are allowed on some routes.
  const joining = /\/events\/join\/?$/.test(c.req.path);
  await assertTextOk(textsIn(data, joining), openidOfUser(c.get('user').id));
  return next();
};

// ---------- images ----------
/** WeChat uploads may have a generic MIME type. Only actual PDFs skip image review. */
export function miniAttachmentMime(data: Buffer): string {
  if (data.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString())) return 'image/gif';
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  throw bad('请上传 JPG、PNG、GIF、WebP 图片或 PDF 文件');
}

export async function checkAttachmentName(filename: string, userId: number, image: boolean) {
  const openid = openidOfUser(userId);
  if (!openid) throw bad('请重新登录微信后上传');
  if (image && (!enabled() || !PUSH_TOKEN)) throw bad('图片审核尚未配置，请联系管理员');
  await assertTextOk([filename], openid);
  return openid;
}

/** Only an explicit pass callback publishes an image. A failed submission can be retried by uploading again. */
export async function submitImage(attachmentId: number, openid: string) {
  const origin = process.env.WX_MEDIA_ORIGIN || 'https://cityrunproject.cn';
  const url = new URL('/api/wx/media/' + await signMediaTicket(attachmentId), origin).href;
  const d = await wxPost<{ errcode?: number; errmsg?: string; trace_id?: string }>(
    '/wxa/media_check_async', { media_url: url, media_type: 2, version: 2, scene: SCENE_FORUM, openid },
  );
  if (d.errcode !== 0 || typeof d.trace_id !== 'string' || !d.trace_id) throw new Error('WeChat rejected image submission');
  const result = run('UPDATE attachments SET wx_trace = ? WHERE id = ? AND wx_pending = 1', d.trace_id, attachmentId);
  if (!result.changes) throw new Error('Attachment removed during submission');
}

function discardImage(id: number, reason: string, label?: unknown) {
  const att = get('SELECT a.*, l.episode_id, e.event_id FROM attachments a JOIN legs l ON l.id = a.leg_id JOIN episodes e ON e.id = l.episode_id WHERE a.id = ?', id);
  if (!att) return;
  tx(() => {
    run('DELETE FROM attachments WHERE id = ?', id);
    run(
      'INSERT INTO audit_logs(user_id, username, action, target_type, target_id, before, after, created_at, event_id) VALUES (?,?,?,?,?,?,?,?,?)',
      null, '微信内容安全', 'delete', 'attachment', String(id),
      JSON.stringify({ legId: att.leg_id, uploadedBy: att.uploaded_by }), JSON.stringify({ reason, label }), now(), att.event_id,
    );
  });
  fs.rmSync(path.join(UPLOAD_DIR, att.path), { force: true });
  notify('episodes', att.episode_id);
}

/** Reclaim abandoned submissions on subsequent uploads, including after server restarts. */
export function expirePendingImages() {
  const cutoff = new Date(Date.now() - 24 * 3600000).toISOString();
  for (const row of all('SELECT id FROM attachments WHERE wx_pending = 1 AND created_at < ?', cutoff)) {
    discardImage(row.id, 'timeout');
  }
}

/** Message push requests are signed with the Token: sha1 of the sorted token, timestamp and nonce */
function signedByWeChat(c: Context): boolean {
  const { signature = '', timestamp = '', nonce = '' } = c.req.query();
  const expected = crypto.createHash('sha1').update([PUSH_TOKEN, timestamp, nonce].sort().join('')).digest('hex');
  return !!timestamp && !!nonce && /^[a-f0-9]{40}$/.test(signature) && crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export const wxRoutes = new Hono<Env>();

/** Public, short-lived link to an uploaded image, for WeChat to download it */
wxRoutes.get('/media/:ticket', async (c) => {
  const id = await readMediaTicket(c.req.param('ticket'));
  const att = id === null ? null : get('SELECT * FROM attachments WHERE id = ? AND wx_pending = 1', id);
  if (!att || !String(att.mime).startsWith('image/')) return c.json({ error: '链接无效或已过期' }, 404);
  const full = path.join(UPLOAD_DIR, att.path);
  if (!fs.existsSync(full)) return c.json({ error: '文件已丢失' }, 404);
  return c.body(fs.readFileSync(full), 200, { 'Content-Type': att.mime, 'Cache-Control': 'no-store' });
});

/** Message push: the URL check (GET echoes echostr) and the image verdicts (POST, plaintext JSON) */
wxRoutes.get('/push', (c) => {
  if (!PUSH_TOKEN || !signedByWeChat(c)) return c.text('forbidden', 403);
  return c.text(c.req.query('echostr') ?? '');
});
wxRoutes.post('/push', async (c) => {
  if (!PUSH_TOKEN || !signedByWeChat(c)) return c.text('forbidden', 403);
  let d: { Event?: string; trace_id?: string; errcode?: number; status_code?: number; result?: { suggest?: string; label?: unknown }; Encrypt?: string };
  try { d = await c.req.json(); } catch { return c.text('expected plaintext JSON', 400); }
  if (!d || typeof d !== 'object' || d.Encrypt || !d.Event) return c.text('expected plaintext JSON event', 400);
  if (d.Event !== 'wxa_media_check') return c.text('success');
  if (typeof d.trace_id !== 'string' || !d.trace_id) return c.text('missing trace_id', 400);
  const att = get('SELECT a.id, a.leg_id, a.wx_pending, l.episode_id FROM attachments a JOIN legs l ON l.id = a.leg_id WHERE a.wx_trace = ?', d.trace_id);
  if (!att) {
    // A fast callback can arrive while the upload request is still waiting for its trace ID.
    if (get('SELECT 1 FROM attachments WHERE wx_pending = 1 AND wx_trace IS NULL')) return c.text('retry', 503);
    return c.text('success');
  }
  const verdict = d.result?.suggest;
  if (d.errcode || d.status_code || !['pass', 'review', 'risky'].includes(verdict ?? '')) return c.text('invalid verdict', 400);
  if (verdict === 'pass') {
    if (att.wx_pending) {
      run('UPDATE attachments SET wx_pending = 0 WHERE id = ?', att.id);
      notify('episodes', att.episode_id);
    }
  } else {
    discardImage(att.id, verdict!, d.result?.label);
  }
  return c.text('success');
});
