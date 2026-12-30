// Progress actions with confirmation (the website's useRecord composable)
const { api } = require('./api');
const race = require('./race');
const { askTime, toast } = require('./dialogs');
const { endLabel, legName, requiresDuelResult } = require('./types');
const { fmtTime, fmtTimeSec } = require('./time');

async function post(action, teamId, legId, value, at, duelId, taskId) {
  const ep = race.currentEpisode();
  if (!ep) throw new Error('未选择赛段');
  const d = await api('/progress', { method: 'POST', body: { episodeId: ep.id, teamId, legId, action, value, at: at || undefined, duelId, taskId } });
  await race.loadProgress();
  return d;
}

/** Record this leg's end time (departure / arrival / check-in / completion); the server chains the start from the previous leg */
async function complete(teamId, legId) {
  const team = (race.teamById.get(teamId) || {}).label || '';
  const leg = race.legById.get(legId);
  const label = leg ? endLabel(leg.type) : '完成';
  if (!leg) return;
  const managed = requiresDuelResult(leg, race.progressOf(teamId, legId));
  const state = race.duelState(teamId, leg);
  const duelId = managed && state ? state.duelId : undefined;
  if (managed && !duelId) { toast(state ? state.label : '队伍尚未进入对局'); return; }
  const message = duelId ? `「${team}」在「${legName(leg)}」胜出，通过本环节，对手继续等待下一队。` : `「${team}」在「${legName(leg)}」${label}。此操作会实时同步给所有幕后。`;
  const at = await askTime(duelId ? '记录胜出并通过' : `记录${label}`, message);
  if (!at) return;
  try {
    const current = race.legById.get(legId);
    if (!current || (race.currentEpisode() || {}).id !== leg.episode_id || requiresDuelResult(current, race.progressOf(teamId, legId)) !== managed ||
        (managed && (race.duelState(teamId, current) || {}).duelId !== duelId)) {
      toast('对局或赛段已变动，请重新确认'); return;
    }
    const d = await post('complete', teamId, legId, undefined, at, duelId);
    const f = leg && leg.type === 'PS' ? fmtTimeSec : fmtTime;
    toast(d.already ? `已有${label}记录：${f(d.progress.completed_at)}` : `${label}时间已记录：${f(d.progress.completed_at)}`);
  } catch (e) {
    toast(e.message);
    if (managed) await race.loadProgress().catch(() => {});
  }
}

/** Side quest: start = arrive, end = complete; the main leg's clock pauses meanwhile */
async function branch(kind, teamId, legId) {
  const team = (race.teamById.get(teamId) || {}).label || '';
  const leg = race.legById.get(legId);
  const title = kind === 'start' ? '开始支线' : '结束支线';
  const at = await askTime(title, `「${team}」${kind === 'start' ? '进入' : '结束'}支线「${leg ? legName(leg) : ''}」。${kind === 'start' ? '主线计时暂停。' : '主线恢复计时。'}`);
  if (!at) return;
  try {
    const d = await post(kind === 'start' ? 'arrive' : 'complete', teamId, legId, undefined, at);
    toast(`${title}：${fmtTime(kind === 'start' ? d.progress.arrived_at : d.progress.completed_at)}`);
  } catch (e) { toast(e.message); }
}

/** Extra info: detour / roadblock / ff / note / target */
async function setValue(action, teamId, legId, value) {
  try { await post(action, teamId, legId, value); toast('已保存'); } catch (e) { toast(e.message); }
}

async function trTask(action, teamId, legId, taskId) {
  const team = (race.teamById.get(teamId) || {}).label || '';
  const leg = race.legById.get(legId); const task = leg && (leg.tr_tasks || []).find(t => t.id === taskId);
  if (!leg || !task) return;
  if (action === 'undo_arrive' || action === 'undo_complete') {
    try { await post(action, teamId, legId, undefined, undefined, undefined, taskId); toast('已撤销'); } catch (e) { toast(e.message); }
    return;
  }
  const at = await askTime(action === 'arrive' ? '开始巡回任务' : '完成巡回任务', `「${team}」${action === 'arrive' ? '开始' : '完成'}「${task.name}」。`);
  if (!at) return;
  try { await post(action, teamId, legId, undefined, at, undefined, taskId); toast(action === 'arrive' ? '已记录开始' : '已记录完成'); } catch (e) { toast(e.message); }
}

module.exports = { complete, branch, setValue, trTask };
