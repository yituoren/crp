// Leg page (the website's LegDetailView): hosts edit the leg (type, name, sudden death, cutoffs, shop, place and time,
// detour options, texts); everyone else reads it. Then attachments, every team's records on the leg, and cutoff uses.
const { api, apiUrl, serverUrl, authHeader } = require('../../utils/api');
const race = require('../../utils/race');
const auth = require('../../utils/auth');
const { LEG_TYPE_LABEL, legTypeLabel, routeLegName, stockText } = require('../../utils/types');
const { fmtDateTime, fmtDurMs } = require('../../utils/time');
const { fmtMoney, moneyUnit, moneyMode } = require('../../utils/money');
const { confirm, toast } = require('../../utils/dialogs');

const TYPES = Object.keys(LEG_TYPE_LABEL).filter((t) => t !== 'SL' && t !== 'PS');
const fmtSize = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

// WeChat displays its official privacy prompt when a picker needs consent.
function pickerFailed(err) {
  const message = err.errMsg || '';
  const code = Number(err.errno || err.errCode);
  if (code === 112 || /not declared|privacy api banned/i.test(message)) {
    toast('小程序尚未开通此项隐私权限，请联系管理员');
  } else if (code === 104 || /privacy/i.test(message)) {
    toast('未获得隐私授权，可在「我的账号」查看隐私保护指引后重试');
  } else if (code === 103 || /auth|denied|permission/i.test(message)) {
    wx.showModal({
      title: '未获得访问权限',
      content: '请检查小程序授权和手机系统中微信的相机、相册权限，再重新选择附件。',
      confirmText: '去设置',
      success: (r) => { if (r.confirm) wx.openSetting({ fail: () => toast('请在微信中手动检查权限') }); },
    });
  } else if (!/cancel/i.test(message)) {
    toast('无法选择附件，请稍后重试');
  }
}

const { shareApp } = require('../../utils/share');

Page({
  onShareAppMessage: shareApp,
  data: {
    ready: false, missing: false, isHost: false, editable: false, cutoffEditable: false, isCoin: false, unit: '元',
    leg: null, info: {}, staff: '', form: {}, trTasks: [], cutoffs: [], shop: [], dirty: false,
    typeLabels: TYPES.map((t) => LEG_TYPE_LABEL[t]), typeIndex: 0, fixed: false, fixedLabel: '', routeLabels: ['A 组', 'B 组'],
    shopLabels: [], attachments: [], canUpload: false, uploading: false,
  },

  onLoad(q) {
    this.episodeId = Number(q.episodeId); this.legId = Number(q.legId);
    // records and assignments follow the leg's episode
    if (this.episodeId && this.episodeId !== race.currentEpisodeId) race.selectEpisode(this.episodeId);
    this.off = race.subscribe(() => this.render());
    this.render();
  },
  onUnload() { this.off && this.off(); },
  onBack() { wx.navigateBack(); },

  render() {
    const ep = race.episodes.find((e) => e.id === this.episodeId);
    const leg = ep && ep.legs.find((l) => l.id === this.legId);
    if (!race.loaded) return;
    if (!leg) { this.setData({ ready: true, missing: true }); return; }
    const isCoin = moneyMode() === 'coin';
    const staff = race.assignments.filter((a) => a.role === 'station' && (a.leg_ids || []).includes(leg.id)).map((a) => a.display_name).join('、') || '未分配';
    const last = race.isLastEpisode(this.episodeId);
    const canUpload = auth.isHost || ((race.myAssignment() || {}).role === 'station' && ((race.myAssignment() || {}).leg_ids || []).includes(leg.id));
    this.setData({
      ready: true, missing: false, isHost: auth.isHost, editable: race.episodes.length > 0 && (auth.isAdmin || ep.status === 'pending'), isCoin, unit: moneyUnit(),
      cutoffEditable: auth.isAdmin || (auth.isHost && ep.status !== 'finished'),
      leg: { id: leg.id, type: leg.type, name: routeLegName(leg), typeLabel: legTypeLabel(leg.type, last), trTasks: leg.tr_tasks || [] }, staff, canUpload,
      showRoute: !!(ep.grouped && leg.route_group), canMoveRoute: ep.status === 'pending',
      fixed: leg.type === 'SL' || leg.type === 'PS', fixedLabel: `${legTypeLabel(leg.type, last)}（固定）`,
      info: {
        address: leg.address, mapUrl: leg.map_url, open: leg.open_time || leg.close_time ? `${leg.open_time || '-'} ~ ${leg.close_time || '-'}` : '',
        shop: isCoin ? leg.shop.map((s) => ({ id: s.id, text: `${s.name} · ${stockText(s)}`, out: s.remaining === 0 })) : [],
        elim: leg.can_eliminate ? leg.eliminate_count : 0,
        cutoffs: leg.cutoffs.map((c) => `${c.name} · ${fmtDurMs(c.start_min * 60000)} 起 · 每 ${fmtDurMs(c.interval_min * 60000)}${isCoin && c.cost ? ` · ${c.cost} 币` : ''}`),
        detour: leg.type === 'DT' ? `A「${leg.detour_a || '未填写'}」 / B「${leg.detour_b || '未填写'}」` : '',
        groupDuel: leg.type === 'DT' && !!leg.dt_group_duel,
        description: leg.description, clue: leg.clue_text, judge: leg.judge_criteria,
        trRequired: leg.type === 'TR' ? (leg.tr_required_count || (leg.tr_tasks || []).length) : 0,
      },
      attachments: leg.attachments.map((a) => ({ id: a.id, name: a.filename, meta: `${fmtSize(a.size)} · ${fmtDateTime(a.created_at)}`, mime: a.mime, url: a.url })),
      shopLabels: race.shopItems.map((it) => `${it.name}（${fmtMoney(it.price)} ${moneyUnit()}）`),
    });
    // the edit form follows the saved leg until the host changes something
    if (auth.isHost && !this.data.dirty) this.fill(leg);
  },
  fill(l) {
    const cutoffs = (l.cutoffs || []).map((c) => ({ id: c.id, name: c.name, start: String(c.start_min), interval: String(c.interval_min), cost: c.cost ? String(c.cost) : '' }));
    this.savedCutoffs = JSON.stringify(cutoffs);
    this.savedGroupDuel = !!l.dt_group_duel;
    this.savedRoute = l.route_group;
    this.savedDuelWait = l.duel_wait_min == null ? null : l.duel_wait_min;
    this.setData({
      form: { type: l.type, name: l.name, description: l.description, address: l.address, map_url: l.map_url, clue_text: l.clue_text, judge_criteria: l.judge_criteria || '', open_time: l.open_time, close_time: l.close_time, detour_a: l.detour_a, detour_b: l.detour_b, dt_group_duel: this.savedGroupDuel, duel_wait_min: this.savedDuelWait == null ? '' : String(this.savedDuelWait), can_eliminate: !!l.can_eliminate, eliminate_count: l.eliminate_count ? String(l.eliminate_count) : '', tr_required_count: l.tr_required_count ? String(l.tr_required_count) : '' },
      trTasks: (l.tr_tasks || []).map(t => ({ id: t.id, name: t.name, description: t.description || '', address: t.address || '', map_url: t.map_url || '', clue_text: t.clue_text || '', judge_criteria: t.judge_criteria || '' })),
      typeIndex: Math.max(0, TYPES.indexOf(l.type)),
      routeIndex: l.route_group === 'B' ? 1 : 0,
      cutoffs,
      shop: (l.shop || []).map((s) => ({ itemId: s.item_id, quantity: s.quantity === null ? '' : String(s.quantity), sold: s.sold, index: race.shopItems.findIndex((it) => it.id === s.item_id) })),
      dirty: false,
    });
  },

  // ---- editing (hosts) ----
  touch(patch) { this.setData(Object.assign({ dirty: true }, patch)); },
  onField(e) { this.touch({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value }); },
  pickType(e) { const i = Number(e.detail.value); this.touch({ typeIndex: i, 'form.type': TYPES[i] }); },
  pickRoute(e) { this.touch({ routeIndex: Number(e.detail.value) }); },
  onGroupDuel(e) { this.touch({ 'form.dt_group_duel': e.detail.checked }); },
  onElim(e) { this.touch({ 'form.can_eliminate': e.detail.checked, 'form.eliminate_count': e.detail.checked ? this.data.form.eliminate_count : '' }); },
  addCutoff() { this.touch({ cutoffs: this.data.cutoffs.concat([{ id: 0, name: '', start: '0', interval: '0', cost: '' }]) }); },
  removeCutoff(e) { const c = this.data.cutoffs.slice(); c.splice(Number(e.currentTarget.dataset.i), 1); this.touch({ cutoffs: c }); },
  onCutoff(e) { const { i, field } = e.currentTarget.dataset; this.touch({ [`cutoffs[${i}].${field}`]: e.detail.value }); },
  addShopItem() { this.touch({ shop: this.data.shop.concat([{ itemId: '', quantity: '', sold: 0, index: -1 }]) }); },
  removeShopItem(e) { const s = this.data.shop.slice(); s.splice(Number(e.currentTarget.dataset.i), 1); this.touch({ shop: s }); },
  pickShopItem(e) {
    const i = Number(e.currentTarget.dataset.i); const k = Number(e.detail.value); const it = race.shopItems[k];
    // an item can be stocked once per leg
    if (this.data.shop.some((r, j) => j !== i && r.itemId === it.id)) { toast('这件商品已经添加过'); return; }
    this.touch({ [`shop[${i}].itemId`]: it.id, [`shop[${i}].index`]: k });
  },
  onShopQty(e) { this.touch({ [`shop[${Number(e.currentTarget.dataset.i)}].quantity`]: e.detail.value }); },
  addTrTask() { this.touch({ trTasks: (this.data.trTasks || []).concat([{ name: `任务 ${(this.data.trTasks || []).length + 1}`, description: '', address: '', map_url: '', clue_text: '', judge_criteria: '' }]) }); },
  removeTrTask(e) { const a = (this.data.trTasks || []).slice(); a.splice(Number(e.currentTarget.dataset.i), 1); this.touch({ trTasks: a }); },
  onTrTask(e) { const { i, field } = e.currentTarget.dataset; this.touch({ [`trTasks[${i}].${field}`]: e.detail.value }); },
  copyTrMap(e) { const url = e.currentTarget.dataset.url; if (url) wx.setClipboardData({ data: url, success: () => toast('地图链接已复制') }); },
  async save() {
    const f = this.data.form;
    if (f.can_eliminate && !(Number(f.eliminate_count) >= 1)) { toast('勾选了可淘汰，请填写淘汰队数'); return; }
    const mins = (m) => Math.max(0, Math.round(Number(m) || 0));
    const items = this.data.cutoffs.map((c) => ({ id: c.id || undefined, name: c.name.trim(), start_min: mins(c.start), interval_min: mins(c.interval), cost: Number(c.cost) || 0 }));
    const rows = this.data.shop.filter((r) => r.itemId !== '');
    if (rows.some((r) => r.quantity !== '' && !(Number.isInteger(Number(r.quantity)) && Number(r.quantity) >= 0))) { toast('商品数量必须是非负整数，留空表示不限'); return; }
    const shopItems = rows.map((r) => ({ item_id: r.itemId, quantity: r.quantity === '' ? null : Number(r.quantity) }));
    const { dt_group_duel, duel_wait_min, tr_required_count, ...fields } = f;
    const body = Object.assign(fields, { eliminate_count: f.eliminate_count === '' ? '' : Number(f.eliminate_count) });
    if (f.type === 'TR') {
      const tasks = this.data.trTasks || []; const required = tr_required_count === '' ? tasks.length : Number(tr_required_count);
      if (!tasks.length || !Number.isInteger(required) || required < 1 || required > tasks.length) { toast('巡回至少有一个任务，完成数量须在任务总数内'); return; }
      body.trRequiredCount = required; body.trTasks = tasks.map((t, i) => Object.assign({}, t, { type: 'TI', sort: i + 1 }));
    }
    const route = this.data.routeIndex ? 'B' : 'A';
    if (this.data.showRoute && this.data.canMoveRoute && this.savedRoute !== route) body.route_group = route;
    if (f.type === 'DT' && this.data.editable && dt_group_duel !== this.savedGroupDuel) body.dt_group_duel = dt_group_duel;
    if (this.data.editable && (f.type === 'FO' || (f.type === 'DT' && dt_group_duel))) {
      const wait = duel_wait_min === '' ? null : Number(duel_wait_min);
      const needsWait = this.savedDuelWait !== null || f.type !== this.data.leg.type || (f.type === 'DT' && !this.savedGroupDuel);
      if ((wait === null && needsWait) || (wait !== null && (!Number.isSafeInteger(wait) || wait < 0))) {
        toast('请填写末队等待时间（非负整数分钟）'); return;
      }
      if (wait !== this.savedDuelWait) body.duel_wait_min = wait;
    }
    try {
      await api(`/legs/${this.legId}`, { method: 'PUT', body });
      if (this.data.cutoffEditable && JSON.stringify(this.data.cutoffs) !== this.savedCutoffs) await api(`/legs/${this.legId}/cutoffs`, { method: 'PUT', body: { items } });
      if (this.data.editable && this.data.isCoin) await api(`/legs/${this.legId}/shop`, { method: 'PUT', body: { items: shopItems } });
      this.setData({ dirty: false });
      await race.loadEpisodes();
      toast('环节已保存');
    } catch (err) { toast(err.message); }
  },

  copyMap() { const url = this.data.info.mapUrl; if (url) wx.setClipboardData({ data: url, success: () => toast('地图链接已复制') }); },

  // ---- attachments ----
  openAttachment(e) {
    const a = this.data.attachments.find((x) => x.id === e.currentTarget.dataset.id); if (!a) return;
    wx.showLoading({ title: '打开中' });
    wx.downloadFile({
      url: serverUrl(a.url), header: authHeader(),
      success: (r) => {
        wx.hideLoading();
        if (r.statusCode !== 200) { toast('打开失败'); return; }
        if ((a.mime || '').startsWith('image/')) wx.previewImage({ urls: [r.tempFilePath], current: r.tempFilePath });
        else wx.openDocument({ filePath: r.tempFilePath, showMenu: true, fail: () => toast('无法打开此文件') });
      },
      fail: () => { wx.hideLoading(); toast('网络连接失败'); },
    });
  },
  upload() {
    if (this.data.uploading) return;
    wx.showActionSheet({
      itemList: ['图片（相册或拍照）', 'PDF（从微信聊天选择）'],
      success: (r) => {
        const success = (result) => {
          const file = result.tempFiles && result.tempFiles[0];
          const path = file && (file.tempFilePath || file.path);
          if (!path) { toast('未能读取附件，请重新选择'); return; }
          this.send(path, file.size);
        };
        if (r.tapIndex === 0) wx.chooseMedia({ count: 1, mediaType: ['image'], success, fail: pickerFailed });
        else wx.chooseMessageFile({ count: 1, type: 'file', extension: ['pdf'], success, fail: pickerFailed });
      },
    });
  },
  send(path, size) {
    if (size > 10 * 1024 * 1024) { toast('文件过大，请压缩至 10MB 以内'); return; }
    this.setData({ uploading: true });
    wx.uploadFile({
      url: apiUrl(`/legs/${this.legId}/attachments`), filePath: path, name: 'file', header: authHeader(),
      success: async (r) => {
        let result;
        try { result = JSON.parse(r.data); } catch (e) { result = null; }
        if (r.statusCode < 200 || r.statusCode >= 300) { toast((result && result.error) || '上传失败'); return; }
        if (!result || !result.id) { toast('未能确认上传结果，请刷新查看'); return; }
        toast(result.pending ? '图片已提交，审核通过后可见' : '上传成功');
        try { await race.loadEpisodes(); } catch (e) { toast('附件已提交，请稍后刷新查看'); }
      },
      fail: () => toast('网络连接失败'),
      complete: () => this.setData({ uploading: false }),
    });
  },
  async removeAttachment(e) {
    const id = e.currentTarget.dataset.id;
    if (!(await confirm('删除附件', '确定删除该附件？', { danger: true }))) return;
    try { await api(`/attachments/${id}`, { method: 'DELETE' }); await race.loadEpisodes(); } catch (err) { toast(err.message); }
  },
});
