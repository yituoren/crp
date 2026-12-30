import { Hono, type Context } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx, now, UPLOAD_DIR, fromCents } from '../db.js';
import { fromMiniProgram, checkAttachmentName, miniAttachmentMime, submitImage, expirePendingImages } from '../wxsec.js';
import { hostOnly, canRecordProgress, canManageStationLeg, isAdminRole, isHostRole, isMember, membershipRequired, parseLegIds, type Env, type EventRow } from '../auth.js';
import { audit, body, str, int, intParam, notify, bad, notFound, forbidden, money, isoOrNull } from '../util.js';
import { startEpisodeNow, departurePlan, previousEpisode, startBlockedReason, type EpisodeRow } from '../episodeStart.js';
import { teamLabelMap } from './teams.js';
import { recomputeEliminations, lockFromAfterLastRecord } from '../elimination.js';
import { type GroupEpisode, arrangeRoutes, groupAccess, groupSelection, groupSettings, isRouteGroup, lockedGroupPredecessors, requireGroupAccess, saveGroupChoice, syncGroupPredecessors, validateRouteStructure } from '../groupedEpisodes.js';
import { hasDuelQueueMembers } from '../duelQueue.js';

export const LEG_TYPES = ['SL', 'RI', 'TI', 'DT', 'RB', 'FF', 'Union', 'Shuffle', 'UT', 'YD', 'SB', 'FO', 'Trap', 'TR', 'SQ', 'PS'] as const;
export type RecordMode = 'none' | 'single' | 'full';
/** Defaults per leg type: whether station crew is needed, record mode */
export const TYPE_DEFAULTS: Record<string, { staff: 0 | 1; mode: RecordMode }> = {
  SL: { staff: 1, mode: 'full' },   // Starting Line: departure
  RI: { staff: 1, mode: 'full' },     // Route Info: a station may be scheduled there too
  TI: { staff: 1, mode: 'full' },
  DT: { staff: 1, mode: 'full' },
  RB: { staff: 1, mode: 'full' },
  FF: { staff: 1, mode: 'full' },     // Fast Forward
  Union: { staff: 1, mode: 'full' },
  Shuffle: { staff: 1, mode: 'full' },  // Shuffle: everyone regroups and restarts; arrival / departure
  UT: { staff: 1, mode: 'full' },   // U-Turn: check-in + target team
  YD: { staff: 1, mode: 'full' },   // Yield: check-in + target team
  SB: { staff: 1, mode: 'full' },     // Speed Bump
  FO: { staff: 1, mode: 'full' },     // Face Off
  Trap: { staff: 1, mode: 'full' },
  TR: { staff: 1, mode: 'full' },     // Tour: non-linear TI tasks
  SQ: { staff: 1, mode: 'full' },     // Side quest: follows a main leg, can be entered while the main leg runs, the main leg's clock pauses meanwhile
  PS: { staff: 1, mode: 'full' },   // Pit Stop: check-in
};

/** A side quest must directly follow an ordinary main leg (not the Starting Line, a pit stop or another side quest) */
export function validateBranchPlacement(episodeId: number) {
  const legs = all('SELECT id, type, name, route_group FROM legs WHERE episode_id = ? ORDER BY sort, id', episodeId);
  legs.forEach((l, i) => {
    if (l.type !== 'SQ') return;
    const prev = legs[i - 1];
    if (!prev || prev.route_group !== l.route_group || ['SL', 'PS', 'SQ'].includes(prev.type)) throw bad(`支线「${l.name}」必须紧跟在一个主线环节之后`);
  });
}
export const episodeRoutes = new Hono<Env>();

const MAX_UPLOAD = 10 * 1024 * 1024;

/** Shop stock of legs: event item, price and remaining count (quantity minus purchases on that leg that are not reverted; null quantity = unlimited) */
export function shopStock(where: string, ...params: number[]) {
  return all<{ id: number; leg_id: number; item_id: number; name: string; price: number; quantity: number | null; sold: number }>(
    `SELECT s.id, s.leg_id, s.shop_item_id AS item_id, i.name, i.price, s.quantity,
       (SELECT COUNT(*) FROM currency_ledger c WHERE c.kind = 'shop' AND c.leg_id = s.leg_id AND c.item_id = s.shop_item_id AND c.reverts_id IS NULL AND c.reverted = 0) AS sold
     FROM leg_shop_items s JOIN shop_items i ON i.id = s.shop_item_id WHERE ${where} ORDER BY s.sort, s.id`, ...params,
  ).map((r) => ({ ...r, price: fromCents(r.price), remaining: r.quantity === null ? null : Math.max(0, r.quantity - r.sold) }));
}

export function loadEpisodes(eventId: number) {
  const episodes = all('SELECT * FROM episodes WHERE event_id = ? ORDER BY sort, id', eventId);
  const legs = all('SELECT l.* FROM legs l JOIN episodes e ON e.id = l.episode_id WHERE e.event_id = ? ORDER BY l.episode_id, l.sort, l.id', eventId);
  const atts = all('SELECT a.id, a.leg_id, a.filename, a.mime, a.size, a.uploaded_by, a.created_at FROM attachments a JOIN legs l ON l.id = a.leg_id JOIN episodes e ON e.id = l.episode_id WHERE e.event_id = ? AND a.wx_pending = 0 ORDER BY a.id', eventId);
  const attByLeg = new Map<number, any[]>();
  for (const a of atts) {
    if (!attByLeg.has(a.leg_id)) attByLeg.set(a.leg_id, []);
    attByLeg.get(a.leg_id)!.push({ ...a, url: `/api/files/${a.id}` });
  }
  const cutoffsByLeg = new Map<number, any[]>();
  for (const cf of all('SELECT c.* FROM leg_cutoffs c JOIN legs l ON l.id = c.leg_id JOIN episodes e ON e.id = l.episode_id WHERE e.event_id = ? ORDER BY c.sort, c.id', eventId)) {
    if (!cutoffsByLeg.has(cf.leg_id)) cutoffsByLeg.set(cf.leg_id, []);
    cutoffsByLeg.get(cf.leg_id)!.push({ id: cf.id, name: cf.name, start_min: cf.start_min, interval_min: cf.interval_min, cost: fromCents(cf.cost) });
  }
  const shopByLeg = new Map<number, any[]>();
  for (const it of shopStock('s.leg_id IN (SELECT l.id FROM legs l JOIN episodes e ON e.id = l.episode_id WHERE e.event_id = ?)', eventId)) {
    if (!shopByLeg.has(it.leg_id)) shopByLeg.set(it.leg_id, []);
    shopByLeg.get(it.leg_id)!.push(it);
  }
  const tipsByLeg = new Map<number, any[]>();
  for (const t of all('SELECT t.* FROM leg_tips t JOIN legs l ON l.id = t.leg_id JOIN episodes e ON e.id = l.episode_id WHERE e.event_id = ? ORDER BY t.sort, t.id', eventId)) {
    if (!tipsByLeg.has(t.leg_id)) tipsByLeg.set(t.leg_id, []);
    tipsByLeg.get(t.leg_id)!.push({ id: t.id, code: t.code, tip: t.tip });
  }
  const enabled = groupAccess(get('SELECT invite_code FROM events WHERE id=?', eventId)?.invite_code);
  const trByLeg = new Map<number, any[]>();
  for (const t of all('SELECT * FROM tr_tasks ORDER BY sort, id')) {
    if (!trByLeg.has(t.leg_id)) trByLeg.set(t.leg_id, []);
    trByLeg.get(t.leg_id)!.push(t);
  }
  const legsByEp = new Map<number, any[]>();
  for (const l of legs) {
    if (!legsByEp.has(l.episode_id)) legsByEp.set(l.episode_id, []);
    if (!enabled) delete l.route_group;
    legsByEp.get(l.episode_id)!.push({ ...l, tr_tasks: trByLeg.get(l.id) ?? [], attachments: attByLeg.get(l.id) ?? [], cutoffs: cutoffsByLeg.get(l.id) ?? [], shop: shopByLeg.get(l.id) ?? [], tips: tipsByLeg.get(l.id) ?? [] });
  }
  return episodes.filter(e => !e.grouped || enabled).map((e, index) => {
    if (!enabled) {
      delete e.grouped;
      delete e.group_rank_episode_id;
      delete e.odd_eliminate_rank;
    } else if (e.grouped) {
      e.group_rank_episode_id = episodes[index - 1]?.id ?? null;
      e.group_selection = groupSelection(e as GroupEpisode);
    }
    return { ...e, budget: fromCents(e.budget), legs: legsByEp.get(e.id) ?? [] };
  });
}

/** The episode must belong to the current event */
export function episodeInEvent(c: Context, id: number) {
  const ep = get<EpisodeRow & Record<string, any>>('SELECT * FROM episodes WHERE id = ?', id);
  if (!ep || ep.event_id !== (c.get('event') as EventRow).id) throw notFound('赛段不存在');
  if (ep.grouped) {
    requireGroupAccess(ep.event_id);
    ep.group_rank_episode_id = previousEpisode(ep)?.id ?? null;
  }
  return ep;
}
/** Once an episode has started (running or finished) only admins may add, delete or reorder legs or change type and elimination settings */
function assertStructureEditable(c: Context, episodeId: number) {
  const user = c.get('user');
  if (isAdminRole(user.role)) return;
  const ep = get<{ status: string; code: string }>('SELECT status, code FROM episodes WHERE id = ?', episodeId);
  if (ep && ep.status !== 'pending') throw forbidden(`${ep.code} 已开始，环节结构只有管理员可以修改`);
}

export function legInEvent(c: Context, id: number) {
  const leg = get('SELECT l.*, e.event_id FROM legs l JOIN episodes e ON e.id = l.episode_id WHERE l.id = ?', id);
  if (!leg || leg.event_id !== (c.get('event') as EventRow).id) throw notFound('环节不存在');
  if (leg.route_group) requireGroupAccess(leg.event_id);
  return leg;
}

/** Leg list: judge criteria and 锦囊 tip texts are visible only to hosts / admins and the crew assigned as station of that leg in the episode; others get null (tip ids stay, so a follow can pick one) */
episodeRoutes.get('/episodes', (c) => {
  const user = c.get('user');
  const episodes = loadEpisodes(c.get('event').id);
  if (isHostRole(user.role)) return c.json({ episodes });
  const mine = new Map<number, Set<number>>();
  for (const a of all<{ episode_id: number; leg_id: number | null; leg_ids: string | null }>("SELECT episode_id, leg_id, leg_ids FROM assignments WHERE user_id = ? AND role = 'station'", user.id)) {
    mine.set(a.episode_id, new Set(parseLegIds(a)));
  }
  for (const ep of episodes as any[]) for (const l of ep.legs) {
    if (mine.get(ep.id)?.has(l.id)) continue;
    l.judge_criteria = null;
    l.tips = l.tips.map((t: any) => ({ ...t, tip: null }));
  }
  return c.json({ episodes });
});

episodeRoutes.post('/episodes', hostOnly, async (c) => {
  const b = await body(c);
  const eventId = c.get('event').id;
  const count = get<{ n: number }>('SELECT COUNT(*) AS n FROM episodes WHERE event_id = ?', eventId)!.n;
  const code = str(b.code, 20) || `EP${count + 1}`;
  if (get('SELECT 1 FROM episodes WHERE code = ? AND event_id = ?', code, eventId)) throw bad(`赛段编号 ${code} 已存在`);
  const sort = (get('SELECT MAX(sort) AS last FROM episodes WHERE event_id=?', eventId)?.last ?? 0) + 1;
  const epId = tx(() => {
    const r = run(
      'INSERT INTO episodes(code, name, budget, sort, status, notes, event_id) VALUES (?,?,?,?,?,?,?)',
      code, str(b.name, 50) || code, b.budget === undefined ? 0 : money(b.budget, '经费'), sort, 'pending', str(b.notes), eventId,
    );
    const id = Number(r.lastInsertRowid);
    const mode = groupSettings(get('SELECT * FROM episodes WHERE id=?', id)!, b, sort);
    if (mode.grouped) {
      const a = b.eliminateACount ?? 0, bCount = b.eliminateBCount ?? 0;
      if (![a, bCount].every(n => Number.isSafeInteger(n) && n >= 0)) throw bad('分组淘汰队数必须是非负整数');
      if (b.eliminateDtLegId != null || Number(b.eliminateCount ?? 0) !== 0) throw bad('分组赛段只能设置两组各自的淘汰名额');
      run('UPDATE episodes SET grouped=1, group_rank_episode_id=?, odd_eliminate_rank=?, eliminate_a_count=?, eliminate_b_count=? WHERE id=?',
        mode.group_rank_episode_id, mode.odd_eliminate_rank, a, bCount, id);
    }
    // Fixed structure: the first episode opens with a Starting Line, every episode ends with a Pit Stop
    if (count === 0) run('INSERT INTO legs(episode_id, sort, type, name, needs_staff, record_mode) VALUES (?,?,?,?,1,?)', id, 1, 'SL', '起跑线', 'full');
    run('INSERT INTO legs(episode_id, sort, type, name, needs_staff, record_mode, can_eliminate, eliminate_count) VALUES (?,?,?,?,1,?,0,0)', id, 99, 'PS', '中继站', 'full');
    return id;
  });
  const r = { lastInsertRowid: epId };
  audit(c.get('user'), 'create', 'episode', epId, undefined, { code });
  notify('episodes');
  return c.json({ id: Number(r.lastInsertRowid) });
});

episodeRoutes.put('/episodes/:id', hostOnly, async (c) => {
  const id = intParam(c, 'id');
  const b = await body(c);
  const before = episodeInEvent(c, id);
  const next = {
    name: b.name === undefined ? before.name : str(b.name, 50) || before.name,
    budget: b.budget === undefined ? before.budget : money(b.budget, '经费'),
    status: ['pending', 'running', 'finished'].includes(b.status) ? b.status : before.status,
    notes: b.notes === undefined ? before.notes : str(b.notes),
    sort: b.sort === undefined ? before.sort : int(b.sort, before.sort),
    start_at: b.startAt === undefined ? before.start_at : isoOrNull(b.startAt),
    inherit_rank: b.inheritRank === undefined ? before.inherit_rank : (b.inheritRank ? 1 : 0),
    start_gap_min: b.startGapMin === undefined ? before.start_gap_min : Math.max(0, int(b.startGapMin, 0)),
    // continuous: wait minutes after the previous check-in; null switches it off
    continuous_wait_min: b.continuousWaitMin === undefined ? before.continuous_wait_min : b.continuousWaitMin === null ? null : Math.max(0, int(b.continuousWaitMin, 0)),
    // episode elimination: the last N by check-in + net penalty, decided once everyone has checked in
    eliminate_count: b.eliminateCount === undefined ? before.eliminate_count : Math.max(0, int(b.eliminateCount, 0)),
  };
  const mode = groupSettings(before, b, next.sort);
  const modeChanged = Object.entries(mode).some(([key, value]) => before[key] !== value);
  if ((mode.grouped || before.grouped) && next.status !== before.status) throw bad('请通过开始、结束或重置赛段操作修改状态');
  const group = {
    eliminate_dt_leg_id: b.eliminateDtLegId === undefined ? before.eliminate_dt_leg_id : b.eliminateDtLegId,
    eliminate_a_count: b.eliminateACount === undefined ? before.eliminate_a_count : b.eliminateACount,
    eliminate_b_count: b.eliminateBCount === undefined ? before.eliminate_b_count : b.eliminateBCount,
  };
  for (const count of [group.eliminate_a_count, group.eliminate_b_count]) {
    if (!Number.isSafeInteger(count) || count < 0) throw bad('分组淘汰队数必须是非负整数');
  }
  if (mode.grouped) {
    if (group.eliminate_dt_leg_id !== null || next.eliminate_count) throw bad('分组赛段只能设置两组各自的淘汰名额');
  } else if (group.eliminate_dt_leg_id !== null) {
    if (!Number.isSafeInteger(group.eliminate_dt_leg_id)) throw bad('请选择本赛段的 DT');
    const dt = get("SELECT * FROM legs WHERE id = ? AND episode_id = ? AND type = 'DT'", group.eliminate_dt_leg_id, id);
    if (!dt) throw bad('请选择本赛段的 DT');
    if ((dt.detour_a || 'A') === (dt.detour_b || 'B')) throw bad('分组淘汰的 DT 两个选项不能相同');
    if (next.eliminate_count > 0) throw bad('普通淘汰和分组淘汰不能同时启用');
    if (group.eliminate_a_count + group.eliminate_b_count === 0) throw bad('分组淘汰至少需要淘汰一队');
  } else { group.eliminate_a_count = 0; group.eliminate_b_count = 0; }
  const groupChanged = Object.entries(group).some(([key, value]) => before[key] !== value);
  if (modeChanged || next.eliminate_count !== before.eliminate_count || groupChanged) assertStructureEditable(c, id);
  if (next.continuous_wait_min !== null && !previousEpisode({ ...before, sort: next.sort })) throw bad('第一个赛段不能设为连续赛段');
  if (b.startAt && !next.start_at) throw bad('自动开始时间格式不正确');
  const elimChanged = tx(() => {
    const locked = next.sort !== before.sort ? lockedGroupPredecessors(before.event_id) : null;
    if (mode.grouped !== before.grouped) {
      run("UPDATE legs SET route_group=? WHERE episode_id=? AND type!='PS'", mode.grouped ? 'A' : null, id);
      validateBranchPlacement(id);
    }
    run(`UPDATE episodes SET name=?, budget=?, notes=?, sort=?, start_at=?, inherit_rank=?, start_gap_min=?, continuous_wait_min=?,
        eliminate_count=?, eliminate_dt_leg_id=?, eliminate_a_count=?, eliminate_b_count=?, grouped=?, group_rank_episode_id=?, odd_eliminate_rank=? WHERE id=?`,
      next.name, next.budget, next.notes, next.sort, next.start_at, next.inherit_rank, next.start_gap_min, next.continuous_wait_min,
      next.eliminate_count, group.eliminate_dt_leg_id, group.eliminate_a_count, group.eliminate_b_count, mode.grouped, mode.group_rank_episode_id, mode.odd_eliminate_rank, id);
    if (locked) syncGroupPredecessors(before.event_id, locked);
    // Finishing locks the current result. Reopening recomputes it.
    if (next.status === 'finished') recomputeEliminations(before.event_id);
    run('UPDATE episodes SET status = ? WHERE id = ?', next.status, id);
    return recomputeEliminations(before.event_id);
  });
  audit(c.get('user'), 'update', 'episode', id, before, { ...next, ...group, ...mode });
  notify('episodes');
  if (elimChanged || modeChanged || groupChanged || next.eliminate_count !== before.eliminate_count || next.status !== before.status) notify('teams');
  return c.json({ ok: true });
});

episodeRoutes.delete('/episodes/:id', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const before = episodeInEvent(c, id);
  const files = all<{ path: string }>('SELECT path FROM attachments WHERE leg_id IN (SELECT id FROM legs WHERE episode_id = ?)', id);
  tx(() => {
    const locked = lockedGroupPredecessors(before.event_id);
    run('DELETE FROM episodes WHERE id = ?', id);
    syncGroupPredecessors(before.event_id, locked);
  });
  removeAttachmentFiles(files);
  audit(c.get('user'), 'delete', 'episode', id, before);
  notify('episodes');
  return c.json({ ok: true });
});

async function chooseGroup(c: Context<Env>) {
  const id = intParam(c, 'id');
  const { teamId, group } = await body(c);
  const undo = c.req.method === 'DELETE';
  const user = c.get('user');
  const selection = tx(() => {
    const ep = episodeInEvent(c, id);
    requireGroupAccess(ep.event_id);
    if (!Number.isSafeInteger(teamId) || teamId <= 0) throw bad('请选择队伍');
    if (undo ? !isHostRole(user.role) : !canRecordProgress(user, id, teamId, 0)) throw forbidden('仅主办或本队跟队可操作');
    saveGroupChoice(id, teamId, group, undo);
    audit(user, undo ? 'group:undo' : 'group:pick', 'episode', id, undefined, { teamId, group });
    return groupSelection(ep);
  });
  notify('episodes', id);
  return c.json({ group_selection: selection });
}
episodeRoutes.post('/episodes/:id/groups', chooseGroup);
episodeRoutes.delete('/episodes/:id/groups', hostOnly, chooseGroup);

/** Start an episode: mark running, record the start time, issue the episode budget to every alive team (once) */
episodeRoutes.post('/episodes/:id/start', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const ep = episodeInEvent(c, id);
  if (ep.status === 'running') throw bad('该赛段已在进行中');
  // the previous episode only has to have started; it may still be running
  const blocked = startBlockedReason(ep as EpisodeRow);
  if (blocked) throw bad(blocked);
  const issued = startEpisodeNow(ep as EpisodeRow, c.get('user'), now());
  // a finished episode reopened: its eliminations are live again
  if (ep.status === 'finished' && recomputeEliminations(ep.event_id)) notify('teams');
  return c.json({ ok: true, issuedBudgetTo: issued, alreadyStarted: !!ep.started_at });
});

/** Finish an episode: mark finished and record the finish time */
/** Departure plan: each team's automatic departure time (only when a start time is set) */
episodeRoutes.get('/episodes/:id/departures', (c) => {
  const ep = episodeInEvent(c, intParam(c, 'id'));
  return c.json({ departures: departurePlan(ep as EpisodeRow) });
});

/** Reset an episode (testing): clear the records of this and all later episodes and set them back to pending; leg settings, schedule and attachments stay */
episodeRoutes.post('/episodes/:id/reset', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const ep = episodeInEvent(c, id);
  const eventId = ep.event_id;
  const ids = all<{ id: number; code: string }>('SELECT id, code FROM episodes WHERE event_id = ? AND (sort > ? OR (sort = ? AND id >= ?)) ORDER BY sort, id', eventId, ep.sort, ep.sort, id);
  tx(() => {
    for (const e of ids) {
      for (const table of ['episode_groups', 'progress', 'penalties', 'pitstop_results', 'cutoff_uses', 'currency_ledger', 'item_log', 'twist_effects', 'dt_duels', 'duel_waits']) run(`DELETE FROM ${table} WHERE episode_id = ?`, e.id);
      run("UPDATE episodes SET status = 'pending', started_at = NULL, finished_at = NULL, depart_base = NULL WHERE id = ?", e.id);
    }
    // Recompute balances from the remaining ledger (budget issues, purchases and cutoffs are all ledger rows)
    for (const t of all<{ id: number }>('SELECT id FROM teams WHERE event_id = ?', eventId)) {
      const sum = get<{ s: number | null }>('SELECT SUM(delta) AS s FROM currency_ledger WHERE team_id = ?', t.id)?.s ?? 0;
      run('UPDATE teams SET currency = ? WHERE id = ?', sum, t.id);
    }
    recomputeEliminations(eventId);
    for (const t of all<{ id: number }>("SELECT id FROM teams WHERE event_id = ? AND status = 'withdrawn'", eventId)) run('UPDATE teams SET locked_from_leg_id = ? WHERE id = ?', lockFromAfterLastRecord(eventId, t.id), t.id);
  });
  audit(c.get('user'), 'reset', 'episode', id, undefined, { episodes: ids.map((e) => e.code) });
  notify('episodes'); notify('teams'); notify('progress'); notify('ledger'); notify('pitstop'); notify('announcements');
  return c.json({ ok: true, episodes: ids.map((e) => e.code) });
});

episodeRoutes.post('/episodes/:id/finish', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const ep = episodeInEvent(c, id);
  if (ep.status !== 'running') throw bad('只有进行中的赛段可以结束');
  // Every team still racing before the pit stop (not withdrawn, not eliminated on an earlier leg) must have reached it
  const ps = get<{ id: number }>("SELECT id FROM legs WHERE episode_id = ? AND type = 'PS' ORDER BY sort DESC, id DESC LIMIT 1", id);
  if (ps) {
    const labels = teamLabelMap();
    const missing = all<{ id: number; name: string }>(
      `SELECT t.id, t.name FROM teams t WHERE t.event_id = ? AND t.status != 'withdrawn' AND (t.eliminated_leg_id IS NULL OR t.eliminated_leg_id = ?)
         AND NOT EXISTS (SELECT 1 FROM pitstop_results r WHERE r.episode_id = ? AND r.team_id = t.id AND r.checkin_at IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.episode_id = ? AND p.team_id = t.id AND p.leg_id = ? AND p.completed_at IS NOT NULL)
       ORDER BY t.sort, t.id`, ep.event_id, ps.id, id, id, ps.id,
    );
    if (missing.length) throw bad(`还有队伍没有到达中继站：${missing.map((t) => labels.get(t.id) ?? t.name).join('、')}`);
  }
  // settle the eliminations once more, then finishing locks them
  recomputeEliminations(ep.event_id);
  run("UPDATE episodes SET status = 'finished', finished_at = COALESCE(finished_at, ?) WHERE id = ?", now(), id);
  audit(c.get('user'), 'finish', 'episode', id, { status: ep.status });
  notify('episodes'); notify('teams');
  return c.json({ ok: true });
});

function legFields(b: any, before?: any) {
  const f = legFieldsRaw(b, before);
  if (f.can_eliminate && f.eliminate_count < 1) throw bad('勾选了可淘汰，请填写淘汰队数');
  if (!f.can_eliminate) f.eliminate_count = 0;
  if (b.dt_group_duel !== undefined && ![true, false, 1, 0].includes(b.dt_group_duel)) throw bad('DT 组内对决开关无效');
  if (f.type !== 'DT' && b.dt_group_duel) throw bad('只有 DT 环节可以开启组内对决');
  if (f.type === 'TR') {
    const tasks = Array.isArray(b.trTasks) ? b.trTasks : undefined;
    const count = b.trRequiredCount === undefined ? Number(before?.tr_required_count ?? 0) : int(b.trRequiredCount, 0);
    if (tasks && (!tasks.length || tasks.some((t: any) => String(t?.type ?? 'TI') !== 'TI'))) throw bad('巡回暂时只支持 TI 子任务');
    if (tasks && (count < 1 || count > tasks.length)) throw bad('巡回完成数量必须在子任务数量范围内');
    if (!tasks && (!before || !Number.isInteger(count) || count < 1)) throw bad('巡回至少需要一个 TI 子任务');
  }
  if (b.duel_wait_min != null && !(f.type === 'FO' || f.dt_group_duel)) throw bad('只有对抗或启用组内对决的 DT 可设置末队等待时间');
  if (f.duel_wait_min !== null && (!Number.isSafeInteger(f.duel_wait_min) || f.duel_wait_min < 0 ||
      !Number.isFinite(new Date(Date.now() + f.duel_wait_min * 60000).getTime()))) throw bad('末队等待时间必须是有效的非负整数分钟');
  if (f.dt_group_duel) {
    const a = f.detour_a || 'A', b = f.detour_b || 'B';
    if (a === b || a === '回转' || b === '回转') throw bad('组内对决需要两个不同的 DT 选项，且不能使用“回转”作为选项');
  }
  return f;
}
function legFieldsRaw(b: any, before?: any) {
  const pick = (k: string, max = 5000) => (b[k] === undefined ? (before?.[k] ?? '') : str(b[k], max));
  const type = LEG_TYPES.includes(b.type) ? b.type : (before?.type ?? 'TI');
  // Station need is looked up by type (only Route Info needs none); every leg records start and end times
  const dtGroupDuel = type === 'DT' ? Number(b.dt_group_duel ?? before?.dt_group_duel ?? 0) : 0;
  const needs_staff = (TYPE_DEFAULTS[type] ?? { staff: 1 }).staff;
  const record_mode = 'full';
  const minutes = (k: string) => (b[k] === undefined ? (before?.[k] ?? 0) : Math.max(0, int(b[k], 0)));
  return {
    type,
    needs_staff,
    record_mode,
    cutoff_start: minutes('cutoff_start'),
    cutoff_interval: minutes('cutoff_interval'),
    shop_open: before?.shop_open ?? 0, // maintained by PUT /legs/:id/shop
    // Pit stops may eliminate (legacy default 2); other legs optional
    can_eliminate: type === 'SQ' ? 0 : (b.can_eliminate === undefined ? (before?.can_eliminate ?? 0) : (b.can_eliminate ? 1 : 0)),
    eliminate_count: Math.max(0, b.eliminate_count === undefined ? (before?.eliminate_count ?? 0) : int(b.eliminate_count, 0)),
    name: b.name === undefined ? (before?.name ?? '') : str(b.name, 50) || (before?.name ?? '新环节'),
    description: pick('description'),
    address: pick('address', 300),
    map_url: pick('map_url', 500),
    clue_text: pick('clue_text'),
    judge_criteria: pick('judge_criteria'),
    open_time: pick('open_time', 50),
    close_time: pick('close_time', 50),
    detour_a: pick('detour_a', 100),
    detour_b: pick('detour_b', 100),
    dt_group_duel: dtGroupDuel,
    duel_wait_min: type === 'FO' || dtGroupDuel ? (b.duel_wait_min === undefined ? before?.duel_wait_min ?? null : b.duel_wait_min) : null,
    tr_required_count: type === 'TR' ? (b.trRequiredCount === undefined ? (before?.tr_required_count ?? 0) : Math.max(0, int(b.trRequiredCount, 0))) : 0,
  };
}

function saveTrTasks(legId: number, input: any, required: number) {
  if (!Array.isArray(input)) return;
  if (!input.length || input.some((t: any) => String(t?.type ?? 'TI') !== 'TI')) throw bad('巡回暂时只支持 TI 子任务');
  if (!Number.isSafeInteger(required) || required < 1 || required > input.length) throw bad('巡回完成数量必须在子任务数量范围内');
  run('DELETE FROM tr_tasks WHERE leg_id=?', legId);
  input.forEach((t: any, i: number) => run(`INSERT INTO tr_tasks(leg_id,sort,type,name,description,address,map_url,clue_text,judge_criteria,needs_staff,record_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?)`, legId, i + 1, 'TI', str(t.name, 50) || `巡回任务${i + 1}`, str(t.description), str(t.address, 300), str(t.map_url, 500), str(t.clue_text), str(t.judge_criteria), 1, 'full'));
  run('UPDATE legs SET tr_required_count=? WHERE id=?', required, legId);
}

episodeRoutes.post('/episodes/:id/legs', hostOnly, async (c) => {
  const episodeId = intParam(c, 'id');
  const b = await body(c);
  const ep = episodeInEvent(c, episodeId);
  if (ep.grouped && !isRouteGroup(b.route_group)) throw bad('请选择环节所属的路线');
  if (!ep.grouped && b.route_group != null) throw bad('当前赛段不支持该选项');
  if (b.type === 'SL' || b.type === 'PS') throw bad('Starting Line 与中继站由系统固定生成，不能手动添加');
  assertStructureEditable(c, episodeId);
  const f = legFields(b);
  if (!f.name) f.name = '新环节';
  // new legs are inserted before the pit stop
  const ps = get('SELECT id, sort FROM legs WHERE episode_id = ? AND type = ? ORDER BY sort DESC LIMIT 1', episodeId, 'PS');
  const maxSort = get<{ m: number | null }>('SELECT MAX(sort) AS m FROM legs WHERE episode_id = ?', episodeId)!.m ?? 0;
  const sort = ps ? ps.sort : maxSort + 1;
  const r = tx(() => {
    if (ps) run('UPDATE legs SET sort = sort + 1 WHERE episode_id = ? AND sort >= ?', episodeId, ps.sort);
    const inserted = run(
      `INSERT INTO legs(episode_id, sort, type, name, description, address, map_url, clue_text, judge_criteria, open_time, close_time, detour_a, detour_b, dt_group_duel, duel_wait_min, needs_staff, record_mode, tr_required_count, cutoff_start, cutoff_interval, shop_open, can_eliminate, eliminate_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      episodeId, sort, f.type, f.name, f.description, f.address, f.map_url, f.clue_text, f.judge_criteria, f.open_time, f.close_time, f.detour_a, f.detour_b, f.dt_group_duel, f.duel_wait_min, f.needs_staff, f.record_mode, f.tr_required_count, f.cutoff_start, f.cutoff_interval, f.shop_open, f.can_eliminate, f.eliminate_count,
    );
    if (ep.grouped) {
      run('UPDATE legs SET route_group=? WHERE id=?', b.route_group, Number(inserted.lastInsertRowid));
      arrangeRoutes(episodeId);
    }
    if (f.type === 'TR') saveTrTasks(Number(inserted.lastInsertRowid), b.trTasks, f.tr_required_count);
    validateBranchPlacement(episodeId);
    return inserted;
  });
  audit(c.get('user'), 'create', 'leg', Number(r.lastInsertRowid), undefined, f);
  notify('episodes', episodeId);
  return c.json({ id: Number(r.lastInsertRowid) });
});

episodeRoutes.put('/legs/:id', hostOnly, async (c) => {
  const id = intParam(c, 'id');
  const b = await body(c);
  const before = legInEvent(c, id);
  const routeChanged = b.route_group !== undefined && b.route_group !== before.route_group;
  if (routeChanged) {
    if (!before.route_group || !isRouteGroup(b.route_group)) throw bad('当前环节不能更改所属路线');
    if (episodeInEvent(c, before.episode_id).status !== 'pending') throw bad('赛段已开始，不能移动环节到另一组');
  }
  const fixed = before.type === 'SL' || before.type === 'PS';
  if (b.type !== undefined && b.type !== before.type && (fixed || b.type === 'SL' || b.type === 'PS')) throw bad('Starting Line 与中继站的类型固定，不能改成或改自其他类型');
  const f = legFields(b, before);
  if (get('SELECT 1 FROM episodes WHERE eliminate_dt_leg_id = ?', id) && (f.type !== 'DT' || f.detour_a !== before.detour_a || f.detour_b !== before.detour_b)) throw bad('该 DT 正用于分组淘汰，请先关闭或更换分组淘汰设置再修改类型或选项');
  const waitChanged = f.duel_wait_min !== before.duel_wait_min;
  const groupChanged = before.type === 'DT' && (f.detour_a !== before.detour_a || f.detour_b !== before.detour_b);
  const queueStructureChanged = waitChanged || (before.duel_wait_min !== null && groupChanged);
  if (queueStructureChanged || f.type !== before.type || f.dt_group_duel !== before.dt_group_duel || !!f.can_eliminate !== !!before.can_eliminate || f.eliminate_count !== before.eliminate_count || !!f.shop_open !== !!before.shop_open) assertStructureEditable(c, before.episode_id);
  tx(() => {
    if (before.duel_wait_min === null && f.duel_wait_min !== null &&
        get('SELECT 1 FROM dt_duels WHERE leg_id = ? AND queued = 0 AND winner_team_id IS NULL', id)) {
      throw bad('请先判定或撤销本环节已有的手动对局，再启用按到达顺序对决');
    }
    if (before.duel_wait_min !== null && (f.duel_wait_min === null || f.type !== before.type || groupChanged)) {
      const pending = get('SELECT 1 FROM dt_duels WHERE leg_id = ? AND queued = 1 AND winner_team_id IS NULL', id);
      const countdown = get('SELECT 1 FROM duel_waits WHERE leg_id = ? AND passed_at IS NULL', id);
      if (pending || countdown || hasDuelQueueMembers(id)) throw bad('本环节仍有队伍排队、对决或等待自动通过，暂不能更换对决模式或分组');
    }
    if (waitChanged && f.duel_wait_min !== null) {
      for (const w of all<{ group_key: string; started_at: string }>('SELECT group_key, started_at FROM duel_waits WHERE leg_id = ? AND passed_at IS NULL', id)) {
        const passAt = new Date(Date.parse(w.started_at) + f.duel_wait_min * 60000).toISOString();
        run('UPDATE duel_waits SET pass_at = ? WHERE leg_id = ? AND group_key = ? AND passed_at IS NULL', passAt, id, w.group_key);
      }
    }
    run(
      `UPDATE legs SET type=?, name=?, description=?, address=?, map_url=?, clue_text=?, judge_criteria=?, open_time=?, close_time=?, detour_a=?, detour_b=?, dt_group_duel=?, duel_wait_min=?, needs_staff=?, record_mode=?, tr_required_count=?, cutoff_start=?, cutoff_interval=?, shop_open=?, can_eliminate=?, eliminate_count=? WHERE id=?`,
      f.type, f.name, f.description, f.address, f.map_url, f.clue_text, f.judge_criteria, f.open_time, f.close_time, f.detour_a, f.detour_b, f.dt_group_duel, f.duel_wait_min, f.needs_staff, f.record_mode, f.tr_required_count, f.cutoff_start, f.cutoff_interval, f.shop_open, f.can_eliminate, f.eliminate_count, id,
    );
    if (routeChanged) {
      run('UPDATE legs SET route_group=? WHERE id=?', b.route_group, id);
      arrangeRoutes(before.episode_id);
    }
    if (f.type === 'TR' && Array.isArray(b.trTasks)) saveTrTasks(id, b.trTasks, f.tr_required_count);
    else if (f.type !== 'TR' && before.type === 'TR') run('DELETE FROM tr_tasks WHERE leg_id=?', id);
    validateBranchPlacement(before.episode_id);
  });
  audit(c.get('user'), 'update', 'leg', id, before, f);
  if (recomputeEliminations(c.get('event').id)) notify('teams');
  notify('episodes', before.episode_id);
  if (queueStructureChanged) notify('progress', before.episode_id);
  return c.json({ ok: true });
});

/** Save the cutoff list as a whole: rows with an id are updated, others inserted, missing ones deleted (use records keep a name snapshot) */
episodeRoutes.put('/legs/:id/cutoffs', hostOnly, async (c) => {
  const id = intParam(c, 'id');
  const leg = legInEvent(c, id);
  const b = await body(c);
  if (!Array.isArray(b.items)) throw bad('items 必须是数组');
  const items = b.items.map((it: any, i: number) => ({ id: int(it.id, 0) || 0, name: str(it.name, 50), start_min: Math.max(0, int(it.start_min, 0)), interval_min: Math.max(0, int(it.interval_min, 0)), cost: it.cost ? money(it.cost, '消耗') : 0, sort: i }));
  for (const it of items) { if (!it.name) throw bad('熔断种类名称不能为空'); if (it.cost < 0) throw bad('消耗不能为负数'); }
  const before = all('SELECT * FROM leg_cutoffs WHERE leg_id = ? ORDER BY sort, id', id);
  const same = before.length === items.length && before.every((o, i) => { const n = items[i]; return n.id === o.id && n.name === o.name && n.start_min === o.start_min && n.interval_min === o.interval_min && n.cost === o.cost; });
  if (same) return c.json({ ok: true });
  const ep = episodeInEvent(c, leg.episode_id);
  if (ep.status === 'finished' && !isAdminRole(c.get('user').role)) {
    throw forbidden(`${ep.code} 已结束，只有管理员可以修改熔断`);
  }
  tx(() => {
    const keep = new Set<number>();
    for (const it of items) {
      if (it.id && get('SELECT 1 FROM leg_cutoffs WHERE id = ? AND leg_id = ?', it.id, id)) {
        run('UPDATE leg_cutoffs SET name = ?, start_min = ?, interval_min = ?, cost = ?, sort = ? WHERE id = ?', it.name, it.start_min, it.interval_min, it.cost, it.sort, it.id);
        keep.add(it.id);
      } else {
        const r = run('INSERT INTO leg_cutoffs(leg_id, name, start_min, interval_min, cost, sort, created_at) VALUES (?,?,?,?,?,?,?)', id, it.name, it.start_min, it.interval_min, it.cost, it.sort, now());
        keep.add(Number(r.lastInsertRowid));
      }
    }
    for (const old of before) if (!keep.has(old.id)) run('DELETE FROM leg_cutoffs WHERE id = ?', old.id);
  });
  audit(c.get('user'), 'update', 'leg_cutoffs', id, before, items);
  notify('episodes', leg.episode_id);
  return c.json({ ok: true });
});

/** Save the leg's 锦囊 tips as a whole: rows with an id are updated, others inserted, missing ones deleted. Content, not structure: editable while running */
episodeRoutes.put('/legs/:id/tips', hostOnly, async (c) => {
  const id = intParam(c, 'id');
  const leg = legInEvent(c, id);
  const b = await body(c);
  if (!Array.isArray(b.items)) throw bad('items 必须是数组');
  const items = b.items.map((it: any, i: number) => ({ id: int(it.id, 0) || 0, code: str(it.code, 50), tip: str(it.tip, 2000), sort: i }));
  const codes = new Set<string>();
  for (const it of items) {
    if (!it.code) throw bad('锦囊 id 不能为空');
    if (codes.has(it.code)) throw bad(`锦囊 id「${it.code}」重复`);
    codes.add(it.code);
  }
  const before = all('SELECT * FROM leg_tips WHERE leg_id = ? ORDER BY sort, id', id);
  tx(() => {
    const keep = new Set<number>();
    for (const it of items) {
      if (it.id && get('SELECT 1 FROM leg_tips WHERE id = ? AND leg_id = ?', it.id, id)) {
        run('UPDATE leg_tips SET code = ?, tip = ?, sort = ? WHERE id = ?', it.code, it.tip, it.sort, it.id);
        keep.add(it.id);
      } else {
        keep.add(Number(run('INSERT INTO leg_tips(leg_id, code, tip, sort, created_at) VALUES (?,?,?,?,?)', id, it.code, it.tip, it.sort, now()).lastInsertRowid));
      }
    }
    for (const old of before) if (!keep.has(old.id)) run('DELETE FROM leg_tips WHERE id = ?', old.id);
  });
  audit(c.get('user'), 'update', 'leg_tips', id, before, items);
  notify('episodes', leg.episode_id);
  return c.json({ ok: true });
});

/** Save the leg's shop stock as a whole: [{ item_id, quantity (null = unlimited) }]; the shop is open exactly when the list is not empty */
episodeRoutes.put('/legs/:id/shop', hostOnly, async (c) => {
  const id = intParam(c, 'id');
  const leg = legInEvent(c, id);
  const b = await body(c);
  if (!Array.isArray(b.items)) throw bad('items 必须是数组');
  const seen = new Set<number>();
  const items = b.items.map((it: any, i: number) => {
    const itemId = int(it.item_id, 0);
    if (!itemId || !get('SELECT 1 FROM shop_items WHERE id = ? AND event_id = ?', itemId, c.get('event').id)) throw bad('请选择赛事设置里已有的商品');
    if (seen.has(itemId)) throw bad('同一种商品只能添加一次');
    seen.add(itemId);
    const q = it.quantity === null || it.quantity === undefined || it.quantity === '' ? null : Number(it.quantity);
    if (q !== null && !(Number.isInteger(q) && q >= 0)) throw bad('数量必须是非负整数，留空表示不限');
    return { item_id: itemId, quantity: q, sort: i };
  });
  const before = all<{ shop_item_id: number; quantity: number | null }>('SELECT shop_item_id, quantity FROM leg_shop_items WHERE leg_id = ? ORDER BY sort, id', id);
  const same = before.length === items.length && before.every((o, i) => o.shop_item_id === items[i].item_id && o.quantity === items[i].quantity);
  if (same) return c.json({ ok: true });
  assertStructureEditable(c, leg.episode_id);
  tx(() => {
    run('DELETE FROM leg_shop_items WHERE leg_id = ?', id);
    for (const it of items) run('INSERT INTO leg_shop_items(leg_id, shop_item_id, quantity, sort, created_at) VALUES (?,?,?,?,?)', id, it.item_id, it.quantity, it.sort, now());
    run('UPDATE legs SET shop_open = ? WHERE id = ?', items.length ? 1 : 0, id);
  });
  audit(c.get('user'), 'update', 'leg_shop_items', id, before, items);
  notify('episodes', leg.episode_id);
  return c.json({ ok: true });
});

episodeRoutes.delete('/legs/:id', hostOnly, (c) => {
  const id = intParam(c, 'id');
  const before = legInEvent(c, id);
  assertStructureEditable(c, before.episode_id);
  if (before.type === 'SL' || before.type === 'PS') throw bad('Starting Line 与中继站不能删除');
  if (get('SELECT 1 FROM episodes WHERE eliminate_dt_leg_id = ?', id)) throw bad('该 DT 正用于分组淘汰，请先关闭或更换分组淘汰设置');
  const files = all<{ path: string }>('SELECT path FROM attachments WHERE leg_id = ?', id);
  tx(() => {
    run('DELETE FROM legs WHERE id = ?', id);
    if (before.route_group) validateBranchPlacement(before.episode_id);
  });
  removeAttachmentFiles(files);
  audit(c.get('user'), 'delete', 'leg', id, before);
  notify('episodes', before.episode_id);
  return c.json({ ok: true });
});

episodeRoutes.put('/episodes/:id/legs/order', hostOnly, async (c) => {
  const episodeId = intParam(c, 'id');
  const { ids } = await body(c);
  const ep = episodeInEvent(c, episodeId);
  assertStructureEditable(c, episodeId);
  if (!Array.isArray(ids)) throw bad('ids 必须是数组');
  const types = new Map(all('SELECT id, type FROM legs WHERE episode_id = ?', episodeId).map((l) => [l.id, l.type]));
  const ordered = ids.map((x: unknown) => int(x)).filter((id: number) => types.has(id));
  if (ep.grouped && (ids.length !== types.size || new Set(ordered).size !== types.size)) throw bad('环节已变化，请刷新后重试');
  const sl = ordered.filter((id: number) => types.get(id) === 'SL');
  const ps = ordered.filter((id: number) => types.get(id) === 'PS');
  const mid = ordered.filter((id: number) => types.get(id) !== 'SL' && types.get(id) !== 'PS');
  const finalOrder = [...sl, ...mid, ...ps]; // Starting Line always first, Pit Stop always last
  finalOrder.forEach((legId: number, i: number) => {
    if (types.get(legId) !== 'SQ') return;
    const prev = i > 0 ? types.get(finalOrder[i - 1]!) : undefined;
    if (!prev || ['SL', 'PS', 'SQ'].includes(prev)) throw bad('支线必须紧跟在一个主线环节之后');
  });
  tx(() => {
    finalOrder.forEach((legId: number, i: number) => run('UPDATE legs SET sort = ? WHERE id = ? AND episode_id = ?', i + 1, legId, episodeId));
    if (ep.grouped) {
      validateRouteStructure(episodeId);
      validateBranchPlacement(episodeId);
    }
  });
  audit(c.get('user'), 'reorder', 'leg', episodeId, undefined, ids);
  notify('episodes', episodeId);
  return c.json({ ok: true });
});

// ---------- Attachments ----------
function removeAttachmentFiles(rows: { path: string }[]) {
  for (const r of rows) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, r.path)); } catch { /* ignore */ }
  }
}

episodeRoutes.post('/legs/:id/attachments', async (c) => {
  const legId = intParam(c, 'id');
  const leg = legInEvent(c, legId);
  const user = c.get('user');
  if (!canManageStationLeg(user, leg.episode_id, legId)) throw forbidden('只有主办或本站点人员可以上传附件');
  const form = await c.req.parseBody();
  const file = form['file'];
  if (!(file instanceof File)) throw bad('缺少文件');
  if (file.size > MAX_UPLOAD) throw bad('文件过大，请压缩至 10MB 以内');
  const bytes = Buffer.from(await file.arrayBuffer());
  const mini = fromMiniProgram(c);
  const mime = mini ? miniAttachmentMime(bytes) : file.type || 'application/octet-stream';
  const pending = mini && mime.startsWith('image/');
  const filename = file.name.slice(0, 200);
  const openid = mini ? await checkAttachmentName(filename, user.id, pending) : null;
  // The upload and moderation checks can outlast a membership.
  if (!isMember(user, c.get('event'))) return membershipRequired(c);
  if (!canManageStationLeg(user, leg.episode_id, legId)) throw forbidden('只有主办或本站点人员可以上传附件');
  if (pending) expirePendingImages();
  const ext = path.extname(file.name).slice(0, 10);
  const stored = `${legId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, stored), bytes);
  let id: number | undefined;
  try {
    const r = run(
      'INSERT INTO attachments(leg_id, filename, mime, path, size, uploaded_by, created_at, wx_pending) VALUES (?,?,?,?,?,?,?,?)',
      legId, filename, mime, stored, file.size, user.id, now(), pending ? 1 : 0,
    );
    id = Number(r.lastInsertRowid);
    if (pending) await submitImage(id, openid!);
  } catch (err) {
    if (id) run('DELETE FROM attachments WHERE id = ?', id);
    removeAttachmentFiles([{ path: stored }]);
    if (pending) return c.json({ error: '图片审核提交失败，请稍后重新上传' }, 503);
    throw err;
  }
  audit(user, 'upload', 'attachment', id, undefined, { legId, filename, pending });
  if (pending) return c.json({ id, pending: true }, 202);
  notify('episodes', leg.episode_id);
  return c.json({ id, url: `/api/files/${id}` });
});

episodeRoutes.delete('/attachments/:id', async (c) => {
  const id = intParam(c, 'id');
  const att = get('SELECT a.*, l.episode_id FROM attachments a JOIN legs l ON l.id = a.leg_id WHERE a.id = ?', id);
  if (!att) throw notFound('附件不存在');
  episodeInEvent(c, att.episode_id);
  const user = c.get('user');
  if (!canManageStationLeg(user, att.episode_id, att.leg_id)) throw forbidden('无权删除该附件');
  removeAttachmentFiles([att as { path: string }]);
  run('DELETE FROM attachments WHERE id = ?', id);
  audit(user, 'delete', 'attachment', id, { legId: att.leg_id, filename: att.filename });
  notify('episodes', att.episode_id);
  return c.json({ ok: true });
});

export const fileRoutes = new Hono<Env>();
fileRoutes.get('/files/:id', (c) => {
  const id = intParam(c, 'id');
  const att = get(`SELECT a.*, e.id AS event_id, e.owner_id FROM attachments a
    JOIN legs l ON l.id = a.leg_id JOIN episodes p ON p.id = l.episode_id JOIN events e ON e.id = p.event_id
    WHERE a.id = ? AND a.wx_pending = 0`, id);
  if (!att) throw notFound('附件不存在');
  if (!isMember(c.get('user'), { id: att.event_id, owner_id: att.owner_id })) return membershipRequired(c);
  const full = path.join(UPLOAD_DIR, att.path);
  if (!fs.existsSync(full)) throw notFound('文件已丢失');
  const data = fs.readFileSync(full);
  const inline = att.mime.startsWith('image/') || att.mime === 'application/pdf';
  return c.body(data, 200, {
    'Content-Type': att.mime,
    'Content-Length': String(data.length),
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
  });
});
