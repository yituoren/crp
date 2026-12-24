// Episodes (the website's EpisodesView): the episode's summary and, for hosts, start / finish / edit / reset / delete;
// then its legs (tap to open; hosts add legs, delete them, and long-press to move them — the Starting Line and the pit stop stay put).
const { api } = require('../../utils/api');
const race = require('../../utils/race');
const auth = require('../../utils/auth');
const { legName, endLabel } = require('../../utils/types');
const { fmtDateTime } = require('../../utils/time');
const { fmtMoney, moneyUnit, moneyLabel, moneyMode } = require('../../utils/money');
const { confirm, toast } = require('../../utils/dialogs');

const STATUS = { pending: '未开始', running: '进行中', finished: '已结束' };
const STATUS_OPTIONS = [{ value: 'pending', label: '未开始' }, { value: 'running', label: '进行中' }, { value: 'finished', label: '已结束' }];
const ELIMINATION_MODES = [
  { value: 'none', label: '不淘汰' },
  { value: 'normal', label: '普通淘汰' },
  { value: 'group', label: '按 DT 选项分组淘汰' },
];
const isFixed = (l) => l.type === 'SL' || l.type === 'PS';
const ROUTES = ['A', 'B'];

function selectionView(ep, my) {
  const s = ep.group_selection;
  if (!ep.grouped || !s) return null;
  const label = (id) => (race.teamById.get(id) || {}).label || '未知队伍';
  const picks = s.picks.slice().sort((a, b) => a.pick_order - b.pick_order);
  const last = picks[picks.length - 1];
  const mine = my && my.role === 'follow' && my.team_id === s.next_team_id;
  const oddTurn = !!s.next_team_id && s.order.length % 2 === 1 && picks.length === s.capacity * 2;
  const source = race.episodes.find((e) => e.id === ep.group_rank_episode_id);
  const groups = ROUTES.map((group) => {
    const members = picks.filter((p) => p.route_group === group);
    return {
      group, count: members.length, full: !oddTurn && members.length >= s.capacity,
      members: members.map((p) => label(p.team_id) + (p.is_odd ? '（末选）' : '')).join('、'),
    };
  });
  return {
    groups, capacity: s.capacity, picked: picks.length, total: s.order.length, ready: s.ready,
    source: source ? source.code : '', blocked: s.blocked,
    order: s.order.map(label).join(' → '), nextId: s.next_team_id, next: s.next_team_id ? label(s.next_team_id) : '',
    canChoose: !!(ep.status === 'pending' && s.next_team_id && !s.blocked && (auth.isHost || mine)),
    lastId: last ? last.team_id : null, lastLabel: last ? label(last.team_id) : '',
    canUndo: !!(ep.status === 'pending' && auth.isHost && last),
  };
}

Component({
  options: { styleIsolation: 'apply-shared' },
  data: { ep: null, legs: [], isHost: false, editable: false, editing: false, form: {}, eliminationModes: ELIMINATION_MODES, statusLabels: STATUS_OPTIONS.map((s) => s.label), label: '经费', unit: '元', routes: ROUTES, selection: null, choosing: false },
  lifetimes: {
    attached() { this.off = race.subscribe(() => this.render()); this.render(); },
    detached() { this.off && this.off(); },
  },
  methods: {
    isFirst(ep) { return !!race.episodes[0] && race.episodes[0].id === ep.id; },
    render() {
      const ep = race.currentEpisode();
      if (!ep) { this.setData({ ep: null, legs: [], isHost: auth.isHost, editing: false }); return; }
      const alive = race.aliveTeams();
      const my = race.myAssignment();
      const selection = selectionView(ep, my);
      const myGroup = my && my.role === 'follow' ? race.routeGroup(my.team_id, ep) : null;
      const sameEpisode = this.data.ep && this.data.ep.id === ep.id;
      const keepEditing = this.data.editing && auth.isHost && sameEpisode && this.data.ep.status === ep.status
        && this.data.ep.grouped === !!ep.grouped && (!(this.data.creating || this.data.form.grouped) || !!auth.event.groupedEpisodes);
      const route = ep.grouped ? (sameEpisode && this.routeChoice) || myGroup || 'A' : '';
      if (!sameEpisode || !ep.grouped) this.routeChoice = '';
      const routeLegs = ep.grouped ? ep.legs.filter((l) => l.route_group === route || l.type === 'PS') : ep.legs;
      const staffOf = (id) => race.assignments.filter((a) => a.role === 'station' && (a.leg_ids || []).includes(id)).map((a) => a.display_name);
      const legs = routeLegs.map((l) => {
        const done = alive.filter((t) => (race.progressOf(t.id, l.id) || {}).completed_at).length;
        const running = alive.filter((t) => { const p = race.progressOf(t.id, l.id); return p && p.arrived_at && !p.completed_at; }).length;
        const extras = [`${done} 已${endLabel(l.type)}`, `${running} 进行中`, `${l.attachments.length} 附件`];
        if (l.shop_open && moneyMode() === 'coin') extras.push('开放商店');
        if (l.can_eliminate) extras.push(`淘汰 ${l.eliminate_count} 队`);
        if (l.cutoffs.length) extras.push(`熔断 ${l.cutoffs.length} 种`);
        return { id: l.id, type: l.type, name: legName(l), staff: l.needs_staff ? staffOf(l.id).join('、') || '未分配' : '无需站点', address: l.address || '无', extras: extras.join(' · '), fixed: isFixed(l) };
      });
      // summary line (as on the website)
      const parts = [`补充${moneyLabel()}：${ep.budget ? `${fmtMoney(ep.budget)} ${moneyUnit()}/队` : '本赛段不发'}`];
      if (ep.started_at) parts.push(`开始于 ${fmtDateTime(ep.started_at)}${ep.budget ? (ep.continuous_wait_min !== null ? '（各队发车时补充到余额）' : '（已补充到各队余额）') : ''}`);
      const auto = this.autoStart(ep);
      if (auto && (!ep.started_at || ep.continuous_wait_min !== null)) parts.push(auto);
      if (ep.finished_at) parts.push(`结束于 ${fmtDateTime(ep.finished_at)}`);
      if (ep.grouped) {
        parts.push(`分组赛段，A 组淘汰 ${ep.eliminate_a_count} 队，B 组淘汰 ${ep.eliminate_b_count} 队`);
        if (ep.odd_eliminate_rank) parts.push(`奇数队时，末选队在组内第 ${ep.odd_eliminate_rank} 名及以后也淘汰`);
      } else if (ep.eliminate_dt_leg_id) {
        const dt = ep.legs.find((leg) => leg.id === ep.eliminate_dt_leg_id);
        parts.push(`分组淘汰：按「${dt ? dt.name : 'DT'}」选择，A 组淘汰 ${ep.eliminate_a_count} 队，B 组淘汰 ${ep.eliminate_b_count} 队${ep.status === 'finished' ? '（已锁定）' : ''}`);
      } else if (ep.eliminate_count) parts.push(`赛段淘汰 ${ep.eliminate_count} 队（所有队伍签到后，按签到加本赛段净罚时，最后 ${ep.eliminate_count} 队淘汰${ep.status === 'finished' ? '，已锁定' : ''}）`);
      this.setData({
        ep: { id: ep.id, code: ep.code, name: ep.name, status: ep.status, statusText: STATUS[ep.status], notes: ep.notes, summary: parts.join(' · '), legCount: legs.length, grouped: !!ep.grouped },
        editing: keepEditing,
        selection, route, showMode: !!auth.event.groupedEpisodes && !this.isFirst(ep),
        canChangeMode: ep.status === 'pending' && !(selection && selection.picked),
        routesReady: !ep.grouped || ROUTES.every((g) => ep.legs.some((l) => l.route_group === g && l.type !== 'SQ')),
        legs, isHost: auth.isHost, editable: auth.isHost && (auth.isAdmin || ep.status === 'pending'), label: moneyLabel(), unit: moneyUnit(),
      });
    },
    autoStart(e) {
      if (e.continuous_wait_min !== null) return `连续赛段：各队在上一赛段中继站签到 ${e.continuous_wait_min} m 后发车（罚时本队多等，补时其他队多等），第一支队伍发车时自动开始`;
      if (!e.start_at) return '';
      const stagger = e.inherit_rank && !this.isFirst(e) && e.start_gap_min > 0;
      return `${fmtDateTime(e.start_at)} 自动开始${stagger ? `，按上一赛段名次每隔 ${e.start_gap_min} m 发车` : '，各队同时出发'}`;
    },
    openLeg(e) { wx.navigateTo({ url: `/pages/leg/leg?episodeId=${this.data.ep.id}&legId=${e.currentTarget.dataset.id}` }); },
    switchRoute(e) { this.routeChoice = e.currentTarget.dataset.route; this.render(); },
    async chooseRoute(e) {
      const { selection, ep, choosing } = this.data;
      if (!selection || choosing) return;
      const group = e.currentTarget.dataset.group;
      const undo = !group;
      const teamId = undo ? selection.lastId : selection.nextId;
      if (undo ? !selection.canUndo : !selection.canChoose) return;
      if (!undo && !selection.groups.some((g) => g.group === group && !g.full)) return;
      const message = undo ? `撤销「${selection.lastLabel}」的选组，让该队重新选择？` : `确认「${selection.next}」选择 ${group} 组？`;
      this.setData({ choosing: true });
      try {
        if (!(await confirm(undo ? '撤销选组' : '确认选组', message))) return;
        if ((race.currentEpisode() || {}).id !== ep.id) return;
        await api(`/episodes/${ep.id}/groups`, { method: undo ? 'DELETE' : 'POST', body: undo ? { teamId } : { teamId, group }, retries: 0 });
        if (!undo && !auth.isHost) this.routeChoice = group;
        toast(undo ? '已撤销选组' : `已选择 ${group} 组`);
      } catch (err) { toast(err.message); }
      finally {
        this.setData({ choosing: false });
        await race.loadEpisodes().catch(() => toast('请刷新选组结果'));
      }
    },

    // ---- episode actions (hosts) ----
    async startEpisode() {
      const ep = race.currentEpisode(); if (!ep) return;
      const alive = race.aliveTeams().length;
      const msg = ep.started_at ? `${ep.code} 之前已经开始过，经费不会重复发放，只把状态改回「进行中」。确定？`
        : ep.budget > 0 ? `将 ${ep.code} 标记为进行中，并给 ${alive} 支存活队伍各补充 ${fmtMoney(ep.budget)} ${moneyUnit()}（加到现有余额上，写入流水）。确定？`
          : `${ep.code} 未设置补充${moneyLabel()}，只把状态标记为进行中。确定？`;
      const continuous = ep.continuous_wait_min !== null;
      const intro = continuous
        ? `手动开始只供测试使用，连续赛段会在第一支队伍发车时自动开始。手动开始后各队仍按上一赛段签到时间加 ${ep.continuous_wait_min} m 发车（罚时本队多等，补时其他队多等），补充${moneyLabel()}在各队发车时发放。`
        : '手动开始只供测试使用，正式比赛请在「编辑赛段」里设置自动开始时间。手动开始后同样按发车规则自动记录各队出发（以点击时刻为基准）。';
      if (!(await confirm('开始赛段（仅供测试）', continuous ? intro : `${intro}\n\n${msg}`))) return;
      try {
        const d = await api(`/episodes/${ep.id}/start`, { method: 'POST' });
        await Promise.all([race.loadEpisodes(), race.loadTeams(), race.loadLedger()]);
        toast(d.issuedBudgetTo.length ? `赛段已开始，已给 ${d.issuedBudgetTo.length} 支队伍补充经费` : '赛段已开始');
      } catch (err) { toast(err.message); }
    },
    async finishEpisode() {
      const ep = race.currentEpisode(); if (!ep) return;
      if (!(await confirm('结束赛段', `将 ${ep.code} 标记为已结束？不影响任何记录，之后仍可修改。`))) return;
      try { await api(`/episodes/${ep.id}/finish`, { method: 'POST' }); await race.loadEpisodes(); toast('赛段已结束'); } catch (err) { toast(err.message); }
    },
    async resetEpisode() {
      const ep = race.currentEpisode(); if (!ep) return;
      const i = race.episodes.indexOf(ep);
      const affected = race.episodes.slice(i);
      const later = affected.map((x) => x.code).join('、');
      const groups = affected.some((x) => x.grouped) ? '选组记录、' : '';
      if (!(await confirm('重置赛段（仅供测试）', `只供测试使用。将清空 ${later} 的全部记录数据（${groups}时间记录、罚时补时、签到、熔断使用、经费流水），这些赛段回到未开始；环节设置、排班、附件保持不变。确定？`, { danger: true, okText: '重置' }))) return;
      try {
        const d = await api(`/episodes/${ep.id}/reset`, { method: 'POST' });
        await Promise.all([race.loadEpisodes(), race.loadTeams(), race.loadLedger(), race.loadProgress()]);
        toast(`已重置 ${d.episodes.join('、')}`);
      } catch (err) { toast(err.message); }
    },
    async addEpisode() {
      if (auth.event.groupedEpisodes && race.episodes.length) { this.editForm(true); return; }
      try {
        await api('/episodes', { method: 'POST', body: {} });
        await race.loadEpisodes();
        toast('已新增赛段');
      } catch (err) { toast(err.message); }
    },
    async deleteEpisode() {
      const ep = race.currentEpisode(); if (!ep) return;
      if (!(await confirm('删除赛段', `删除 ${ep.code}？该赛段的环节、记录、排班、货币日志都会被删除。`, { danger: true, okText: '删除' }))) return;
      try { await api(`/episodes/${ep.id}`, { method: 'DELETE' }); await race.loadEpisodes(); toast('已删除'); } catch (err) { toast(err.message); }
    },

    // ---- episode editing ----
    openEdit() { this.editForm(false); },
    editForm(creating) {
      const ep = creating ? { legs: [], name: '', notes: '', status: 'pending', continuous_wait_min: null } : race.currentEpisode();
      if (!ep || !auth.isHost) return;
      this.eliminationEdited = false;
      const mode = ep.eliminate_dt_leg_id ? 'group' : ep.eliminate_count > 0 ? 'normal' : 'none';
      const prior = creating ? race.episodes : race.episodes.slice(0, race.episodes.indexOf(ep));
      const sources = prior.map((e) => ({ id: e.id, label: `${e.code} · ${e.name}` }));
      const sourceIndex = sources.findIndex((e) => e.id === ep.group_rank_episode_id);
      const dtOptions = ep.legs.filter((leg) => leg.type === 'DT').map((leg) => ({ id: leg.id, name: leg.name, a: leg.detour_a || 'A', b: leg.detour_b || 'B' }));
      dtOptions.unshift({ id: null, name: dtOptions.length ? '请选择 DT' : '请先添加 DT 环节', a: 'A', b: 'B' });
      this.setData({
        editing: true, creating,
        form: {
          grouped: !!ep.grouped, sources, sourceIndex: sourceIndex < 0 ? sources.length - 1 : sourceIndex,
          oddRule: ep.odd_eliminate_rank != null, oddRank: String(ep.odd_eliminate_rank || ''),
          name: ep.name, budget: String(ep.budget || 0), statusIndex: STATUS_OPTIONS.findIndex((s) => s.value === ep.status), notes: ep.notes,
          startAt: ep.start_at || '', inheritRank: !!ep.inherit_rank, startGapMin: String(ep.start_gap_min || 0),
          continuous: ep.continuous_wait_min !== null, waitMin: String(ep.continuous_wait_min || 0),
          modeIndex: ELIMINATION_MODES.findIndex((option) => option.value === mode), eliminateCount: ep.eliminate_count ? String(ep.eliminate_count) : '',
          dtOptions, dtIndex: Math.max(0, dtOptions.findIndex((option) => option.id === ep.eliminate_dt_leg_id)),
          quotaA: String(ep.grouped ? ep.eliminate_a_count : 0), quotaB: String(ep.grouped ? ep.eliminate_b_count : 0),
          eliminateACount: String(ep.eliminate_dt_leg_id ? ep.eliminate_a_count : 0), eliminateBCount: String(ep.eliminate_dt_leg_id ? ep.eliminate_b_count : 0),
          first: this.isFirst(ep),
        },
      });
    },
    closeEdit() { this.setData({ editing: false, creating: false }); },
    noop() {},
    onField(e) { this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value }); },
    onEliminationField(e) {
      this.eliminationEdited = true;
      this.onField(e);
    },
    onMode(e) {
      if (!this.data.creating && (!this.data.showMode || !this.data.canChangeMode)) return;
      this.eliminationEdited = true;
      this.setData({ 'form.grouped': e.detail.checked });
    },
    onOdd(e) { this.eliminationEdited = true; this.setData({ 'form.oddRule': e.detail.checked }); },
    onCheck(e) { this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.checked }); },
    onStartAt(e) { this.setData({ 'form.startAt': e.detail.value || '' }); },
    pickStatus(e) { this.setData({ 'form.statusIndex': Number(e.detail.value) }); },
    async saveEp() {
      const { form: f, creating, editing, saving } = this.data;
      const ep = race.currentEpisode();
      if (!editing || saving || !ep || !auth.isHost) return;
      const continuous = !f.first && f.continuous;
      // a continuous episode starts by itself when its first team is due, so the scheduled start and rank stagger do not apply
      const body = { name: f.name, budget: Number(f.budget) || 0, notes: f.notes };
      if (!creating) Object.assign(body, {
        startAt: !continuous && f.startAt ? f.startAt : null, inheritRank: !continuous && !f.first && f.inheritRank, startGapMin: Math.max(0, Math.round(Number(f.startGapMin) || 0)),
        continuousWaitMin: continuous ? Math.max(0, Math.round(Number(f.waitMin) || 0)) : null,
      });
      if (!creating && !ep.grouped && !f.grouped) body.status = STATUS_OPTIONS[f.statusIndex].value;
      // An unrelated edit must preserve a rule another host changed while this sheet was open.
      if (this.eliminationEdited && (creating || auth.isAdmin || ep.status === 'pending')) {
        const mode = f.grouped ? 'routes' : ELIMINATION_MODES[f.modeIndex].value;
        const count = mode === 'normal' ? Number(f.eliminateCount) : 0;
        if (mode === 'normal' && (!Number.isSafeInteger(count) || count < 1)) { toast('请填写至少为 1 的整数淘汰队数'); return; }
        const dtId = mode === 'group' ? f.dtOptions[f.dtIndex].id : null;
        const a = f.grouped ? Number(f.quotaA) : mode === 'group' ? Number(f.eliminateACount) : 0;
        const b = f.grouped ? Number(f.quotaB) : mode === 'group' ? Number(f.eliminateBCount) : 0;
        if (f.grouped) {
          if (!auth.event.groupedEpisodes || !f.sources[f.sourceIndex]) { toast('请选择第一天排名来源'); return; }
          if (f.quotaA === '' || f.quotaB === '' || ![a, b].every((n) => Number.isSafeInteger(n) && n >= 0)) {
            toast('两组淘汰队数须为非负整数'); return;
          }
          const threshold = f.oddRule ? Number(f.oddRank) : null;
          if (f.oddRule && (!Number.isSafeInteger(threshold) || threshold < 1)) { toast('请填写正整数名次'); return; }
          Object.assign(body, { grouped: true, groupRankEpisodeId: f.sources[f.sourceIndex].id, oddEliminateRank: threshold });
        } else if (!creating && ep.grouped) {
          Object.assign(body, { grouped: false, groupRankEpisodeId: null, oddEliminateRank: null });
        }
        if (mode === 'group') {
          if (!ep.legs.some((leg) => leg.type === 'DT' && leg.id === dtId)) { toast('请选择本赛段的 DT'); return; }
          if (f.eliminateACount === '' || f.eliminateBCount === '' || ![a, b].every((n) => Number.isSafeInteger(n) && n >= 0) || a + b === 0) {
            toast('两组队数须为非负整数，且至少淘汰一队'); return;
          }
        }
        Object.assign(body, { eliminateCount: count, eliminateDtLegId: dtId, eliminateACount: a, eliminateBCount: b });
      }
      this.setData({ saving: true });
      try {
        const result = creating
          ? await api('/episodes', { method: 'POST', body, retries: 0 })
          : await api(`/episodes/${ep.id}`, { method: 'PUT', body });
        this.closeEdit();
        await race.loadEpisodes();
        if (creating) race.selectEpisode(result.id);
        toast(creating ? '已新增赛段' : '赛段已保存');
      } catch (err) { toast(err.message); }
      finally { this.setData({ saving: false }); }
    },

    // ---- legs (hosts, while the structure is editable) ----
    async addLeg() {
      const ep = race.currentEpisode(); if (!ep) return;
      try {
        const body = { type: 'TI', name: `新环节 ${ep.legs.length + 1}` };
        if (ep.grouped) body.route_group = this.data.route;
        await api(`/episodes/${ep.id}/legs`, { method: 'POST', body });
        await race.loadEpisodes();
        toast('已在中继站前添加环节，点进卡片完善信息');
      } catch (err) { toast(err.message); }
    },
    async deleteLeg(e) {
      const leg = race.legById.get(e.currentTarget.dataset.id); if (!leg) return;
      if (!(await confirm('删除环节', `删除「${legName(leg)}」？相关记录和附件也将丢失。`, { danger: true, okText: '删除' }))) return;
      try { await api(`/legs/${leg.id}`, { method: 'DELETE' }); await race.loadEpisodes(); toast('已删除'); } catch (err) { toast(err.message); }
    },
    /** Long press: move a leg among the movable ones (the Starting Line and the pit stop stay put) */
    moveLeg(e) {
      if (!this.data.editable) return;
      const ep = race.currentEpisode();
      const id = e.currentTarget.dataset.id;
      const ids = ep.legs.map((l) => l.id);
      const i = ids.indexOf(id);
      if (i < 0 || isFixed(ep.legs[i])) return;
      const movable = (k) => k >= 0 && k < ids.length && !isFixed(ep.legs[k]) && ep.legs[k].route_group === ep.legs[i].route_group;
      wx.showActionSheet({
        itemList: ['上移', '下移'],
        success: async (r) => {
          const to = r.tapIndex === 0 ? i - 1 : i + 1;
          if (!movable(to)) { toast(ep.grouped ? '只能在本组路线内移动' : '起跑线和中继站的位置固定'); return; }
          ids.splice(i, 1); ids.splice(to, 0, id);
          try { await api(`/episodes/${ep.id}/legs/order`, { method: 'PUT', body: { ids } }); await race.loadEpisodes(); } catch (err) { toast(err.message); }
        },
      });
    },
  },
});
