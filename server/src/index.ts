import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { compress } from 'hono/compress';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get } from './db.js';
import { groupAccess } from './groupedEpisodes.js';
import { authRequired, eventContext, isMember, loadEvent, sessionUser, type EventRow, type Env } from './auth.js';
import { HttpError } from './util.js';
import { attachRealtime } from './realtime.js';
import { seed } from './seed.js';
import { startScheduler } from './scheduler.js';
import { authRoutes } from './routes/auth.js';
import { episodeRoutes } from './routes/episodes.js';
import { teamRoutes } from './routes/teams.js';
import { assignmentRoutes } from './routes/assignments.js';
import { progressRoutes } from './routes/progress.js';
import { ledgerRoutes } from './routes/ledger.js';
import { announcementRoutes } from './routes/announcements.js';
import { adminRoutes } from './routes/admin.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { eventListRoutes, eventInfoRoutes } from './routes/events.js';
import { userRoutes, systemRoutes } from './routes/admin.js';
import { fileRoutes } from './routes/episodes.js';
import { wxRoutes, contentCheck } from './wxsec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC_DIR = process.env.PUBLIC_DIR ?? path.resolve(__dirname, '..', 'public');

const seeded = seed();
console.log(`[seed] events=${seeded.events} episodes=${seeded.episodes} teams=${seeded.teams}`);

const app = new Hono<Env>();
// Do not log signed callback queries or temporary image tickets.
const logRequest = logger();
app.use((c, next) => c.req.path.startsWith('/api/wx/') ? next() : logRequest(c, next));
app.use(compress()); // gzip/br: JSON and JS shrink to roughly a quarter
// hashed static assets can be cached forever
app.use('/assets/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'public, max-age=31536000, immutable');
});

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  console.error('[error] unhandled:', err);
  return c.json({ error: '服务器内部错误' }, 500);
});

const api = new Hono<Env>();
api.route('/auth', authRoutes);
api.route('/wx', wxRoutes); // WeChat content security: image links for the checker and its verdict push
api.get('/wx/filing', (c) => c.json({ number: process.env.WX_FILING_NUMBER?.trim() || '' }));
api.get('/health', (c) => c.json({ ok: true, time: new Date().toISOString() }));

// Before entering an event: event list / join, account management, system backups
const secured = new Hono<Env>();
secured.use('*', authRequired);
secured.use('*', contentCheck); // mini program writes: WeChat checks the text first
secured.route('/', eventListRoutes);
secured.route('/', userRoutes);
secured.route('/', systemRoutes);
secured.route('/', fileRoutes);
// Inside an event: /api/events/:hash/..., every data route hangs off the event
const inEvent = new Hono<Env>();
inEvent.use('*', eventContext);
inEvent.route('/', eventInfoRoutes);
inEvent.route('/', episodeRoutes);
inEvent.route('/', teamRoutes);
inEvent.route('/', assignmentRoutes);
inEvent.route('/', progressRoutes);
inEvent.route('/', ledgerRoutes);
inEvent.route('/', announcementRoutes);
inEvent.route('/', adminRoutes);
inEvent.route('/', dashboardRoutes);
secured.route('/events/:hash', inEvent);
api.route('/', secured);
app.route('/api', api);
app.notFound((c) => (c.req.path.startsWith('/api/') ? c.json({ error: '接口不存在' }, 404) : c.text('Not found', 404)));

// During the private rollout, serve the separate client only to members of the eligible event.
// The normal frontend has no private chunks, and a guessed asset URL still requires a live session.
const privateDir = process.env.PRIVATE_UI_DIR;
if (privateDir) {
  const clientHtml = fs.readFileSync(path.join(privateDir, 'index.html'), 'utf8');
  const clientFiles = serveStatic({
    root: path.relative(process.cwd(), privateDir),
    rewriteRequestPath: p => p.slice('/_ui'.length),
  });
  app.get('/_ui/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const user = await sessionUser(c);
    if (!user) return c.notFound();
    if (process.env.GROUPED_EPISODES_PUBLIC !== '1') {
      const code = process.env.GROUPED_EPISODE_CODE?.trim();
      const event = code && get<EventRow>('SELECT * FROM events WHERE invite_code=?', code);
      if (!event || !isMember(user, event)) return c.notFound();
    }
    return clientFiles(c, next);
  });
  app.get('/e/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    const event = loadEvent(c.req.path.split('/')[2] ?? '');
    if (event && groupAccess(event.invite_code)) {
      const user = await sessionUser(c);
      if (user && isMember(user, event)) return c.html(clientHtml);
    }
    await next();
  });
}

// Static front end (production: the web build is copied into server/public)
if (fs.existsSync(PUBLIC_DIR)) {
  const rel = path.relative(process.cwd(), PUBLIC_DIR);
  app.use('/*', serveStatic({ root: rel }));
  app.get('/*', (c) => {
    if (c.req.path.startsWith('/api/')) return c.notFound();
    return c.html(fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8'));
  });
}

// Default '::' listens on IPv6 and, with bindv6only=0 (Linux default), IPv4 as well.
// Behind Nginx set HOST=127.0.0.1 so only the proxy can reach the app.
const HOST = process.env.HOST ?? '::';
const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(`[server] listening on ${HOST}:${info.port} (static: ${fs.existsSync(PUBLIC_DIR) ? PUBLIC_DIR : 'none, dev mode'})`);
});
attachRealtime(server as any);
startScheduler();
