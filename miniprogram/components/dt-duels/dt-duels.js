// Station-entered matches for a detour. The group stored with a match stays visible after the choices change.
const { api } = require('../../utils/api');
const auth = require('../../utils/auth');
const race = require('../../utils/race');
const { onTick } = require('../../utils/ticker');
const { hasDuelQueue } = require('../../utils/types');
const { confirm, toast } = require('../../utils/dialogs');

const groupName = (key, label) => key === 'FO' ? '对抗' : !label || key === label ? key + ' 组' : key + ' 组 · ' + label;
const teamName = (id) => (race.teamById.get(id) || {}).label || '队伍 ' + id;

Component({
  options: { styleIsolation: 'apply-shared' },
  properties: { legId: Number, flat: Boolean },
  data: { show: false, canPair: false, canManage: false, title: '', automatic: false, queues: [], waitMinutes: 0, groups: [], rows: [], busy: false },
  observers: {
    legId() { this.picks = { A: [], B: [] }; if (this.off) this.render(); },
  },
  lifetimes: {
    attached() {
      this.picks = { A: [], B: [] };
      this.off = race.subscribe(() => this.render());
      this.offTick = onTick(() => this.updateCountdowns());
      this.render();
    },
    detached() { this.off(); this.offTick(); this.off = null; },
  },
  methods: {
    updateCountdowns() {
      if (!this.data.show || !this.data.automatic) return;
      const patch = {};
      this.data.queues.forEach((q, i) => {
        if (!q.passAt) return;
        const sec = Math.max(0, Math.ceil((Date.parse(q.passAt) - auth.nowMs) / 1000));
        const countdown = sec ? `剩余 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒` : '等待自动通过';
        if (q.countdown !== countdown) patch[`queues[${i}].countdown`] = countdown;
      });
      if (Object.keys(patch).length) this.setData(patch);
    },
    render() {
      const ep = race.currentEpisode();
      const leg = race.legById.get(this.data.legId);
      if (!leg || !ep || leg.episode_id !== ep.id) { this.setData({ show: false }); return; }
      const matches = race.dtDuels.filter((d) => d.leg_id === leg.id);
      const automatic = hasDuelQueue(leg);
      const enabled = automatic || (leg.type === 'DT' && !!leg.dt_group_duel);
      if (!enabled && !matches.length) { this.setData({ show: false }); return; }
      const a = race.myAssignment();
      const atStation = a && a.episode_id === ep.id && a.role === 'station' && (a.leg_ids || []).includes(leg.id);
      const canManage = auth.isAdmin || (ep.status === 'running' && (auth.isHost || !!atStation));
      const canPair = canManage && enabled && !automatic;
      const queues = automatic ? race.duelQueues.filter(q => q.leg_id === leg.id).map(q => ({
        key: q.group_key, name: groupName(q.group_key, q.group_label), teams: q.team_ids.map(teamName).join('、'),
        lastTeam: q.last_team_id == null ? '' : teamName(q.last_team_id), passAt: q.pass_at,
      })) : [];
      const occupied = new Set();
      for (const d of matches) {
        if (d.winner_team_id === null) { occupied.add(d.team_a_id); occupied.add(d.team_b_id); }
      }
      const labels = { A: leg.detour_a || 'A', B: leg.detour_b || 'B' };
      const groups = canPair ? ['A', 'B'].map((key) => {
        const label = labels[key];
        const candidates = race.teamsForLeg(leg, ep).filter((t) => {
          const p = race.progressOf(t.id, leg.id);
          return t.status === 'alive' && !occupied.has(t.id) && p && p.arrived_at && p.detour_choice === label && label !== '回转' && labels.A !== labels.B;
        });
        const picks = this.picks[key].filter((id) => candidates.some((t) => t.id === id));
        this.picks[key] = picks;
        return { key, name: groupName(key, label), ready: picks.length === 2,
          teams: candidates.map((t) => ({ id: t.id, name: t.label, picked: picks.includes(t.id) })) };
      }) : [];
      const rows = matches.slice().sort((x, y) => y.id - x.id).map((d) => ({
        id: d.id, editable: !d.queued, group: groupName(d.group_key, d.group_label),
        a: teamName(d.team_a_id), b: teamName(d.team_b_id), teamAId: d.team_a_id, teamBId: d.team_b_id,
        winnerId: d.winner_team_id, result: d.winner_team_id === null ? (d.queued ? '对抗中' : '待判胜') : teamName(d.winner_team_id) + ' 胜',
      }));
      this.setData({ show: true, canPair, canManage, groups, rows, automatic, queues,
        waitMinutes: leg.duel_wait_min == null ? 0 : leg.duel_wait_min, title: leg.type === 'FO' ? '对抗' : '组内对决' });
      this.updateCountdowns();
    },
    pick(e) {
      if (!this.data.canPair || this.data.busy) return;
      const { key, id } = e.currentTarget.dataset;
      const group = this.data.groups.find((g) => g.key === key);
      if (!group || !group.teams.some((t) => t.id === id)) return;
      const picks = this.picks[key];
      if (picks.includes(id)) this.picks[key] = picks.filter((other) => other !== id);
      else if (picks.length < 2) picks.push(id);
      else { toast('请先取消一支已选队伍'); return; }
      this.render();
    },
    async pair(e) {
      const key = e.currentTarget.dataset.key;
      const group = this.data.groups.find((g) => g.key === key);
      if (!this.data.canPair || !group || !group.ready) return;
      const [teamAId, teamBId] = this.picks[key];
      if (await this.write('', 'POST', { teamAId, teamBId }, '已安排对决') && this.off) {
        this.picks[key] = [];
        this.render();
      }
    },
    winner(e) {
      const row = this.data.rows.find((d) => d.id === e.currentTarget.dataset.id);
      if (!this.data.canManage || this.data.busy || !row || !row.editable) return;
      const legId = this.data.legId;
      wx.showActionSheet({
        itemList: [row.a + ' 胜', row.b + ' 胜'],
        success: async ({ tapIndex }) => {
          if (tapIndex !== 0 && tapIndex !== 1) return;
          const winnerTeamId = tapIndex === 0 ? row.teamAId : row.teamBId;
          if (winnerTeamId === row.winnerId) return;
          if (row.winnerId !== null && !(await confirm('更正胜方', `将胜方由「${teamName(row.winnerId)}」改为「${teamName(winnerTeamId)}」？`))) return;
          if (this.off && this.data.legId === legId) await this.write('/' + row.id, 'PUT', { winnerTeamId, previousWinnerTeamId: row.winnerId }, '胜方已保存');
        },
      });
    },
    async cancel(e) {
      const row = this.data.rows.find((d) => d.id === e.currentTarget.dataset.id);
      if (!this.data.canManage || this.data.busy || !row || !row.editable) return;
      const legId = this.data.legId;
      if (await confirm('撤销这场对决', row.group + '「' + row.a + '」与「' + row.b + '」的本场对决记录将删除。', { danger: true, okText: '撤销' })) {
        if (this.off && this.data.legId === legId) await this.write('/' + row.id, 'DELETE', undefined, '已撤销对决');
      }
    },
    async write(suffix, method, body, message) {
      if (!this.data.canManage || this.data.busy) return;
      this.setData({ busy: true });
      let failure;
      try {
        await api('/legs/' + this.data.legId + '/dt-duels' + suffix, { method, body, retries: 0 });
      } catch (err) { failure = err; }
      try {
        await race.loadProgress();
        this.off && this.render();
      } catch (err) { if (!failure) message += '，请刷新查看'; }
      if (this.off) { this.setData({ busy: false }); toast(failure ? failure.message : message); }
      return !failure;
    },
  },
});
