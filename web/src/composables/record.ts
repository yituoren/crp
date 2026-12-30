import { api, ApiError } from '@/api';
import { useAuth } from '@/stores/auth';
import { useRace } from '@/stores/race';
import { useUi } from '@/stores/ui';
import { fmtTime, fmtTimeSec, toLocalInput, fromLocalInput } from '@/utils/time';
import { endLabel, legName, requiresDuelResult } from '@/types';

/** Progress actions (with confirmation) */
export function useRecord() {
  const race = useRace();
  const ui = useUi();
  const auth = useAuth();

  async function post(action: string, teamId: number, legId: number, value?: string, at?: string | null, proof?: { duelId: number }, taskId?: number) {
    const ep = race.currentEpisode;
    if (!ep) throw new Error('未选择赛段');
    const d = await api('/progress', { method: 'POST', body: { episodeId: ep.id, teamId, legId, action, value, at: at ?? undefined, ...(taskId === undefined ? {} : { taskId }), ...proof } });
    await race.loadProgress();
    return d;
  }

  /** Show the time form (defaults to server time); returns ISO or null when cancelled */
  async function pickTime(title: string, message: string): Promise<string | null> {
    const v = await ui.askTime(title, message, toLocalInput(auth.serverNow().toISOString()));
    if (v === null) return null;
    const iso = fromLocalInput(v);
    if (!iso) { ui.toast('时间格式无效', 'error'); return null; }
    return iso;
  }

  /** Record this leg's end time (departure / arrival / check-in / completion); the server chains the start time from the previous leg */
  async function complete(teamId: number, legId: number) {
    const team = race.teamById.get(teamId)?.label ?? '';
    const leg = race.legById.get(legId);
    if (!leg || race.currentEpisode?.id !== leg.episode_id) return;
    // Bind this click to the opponent that was visible before opening the time dialog.
    const managed = requiresDuelResult(leg, race.progressOf(teamId, legId));
    const state = race.duelState(teamId, leg);
    const proof = state?.proof;
    if (managed && !proof) {
      ui.toast(state?.label ?? '还不能记录完成', 'error'); return;
    }
    const label = endLabel(leg.type);
    const message = proof ? `「${team}」在「${legName(leg)}」胜出，通过本环节，对手继续等待下一队。` : `「${team}」在「${legName(leg)}」${label}。此操作会实时同步给所有幕后。`;
    const at = await pickTime(proof ? '记录胜出并通过' : `记录${label}`, message);
    if (!at) return;
    const current = race.legById.get(legId);
    if (!current || race.currentEpisode?.id !== leg.episode_id || requiresDuelResult(current, race.progressOf(teamId, legId)) !== managed ||
        (managed && race.duelState(teamId, current)?.proof?.duelId !== proof?.duelId)) {
      ui.toast('对局或赛段已变动，请重新确认', 'error'); return;
    }
    try {
      const d = await post('complete', teamId, legId, undefined, at, proof);
      const f = leg.type === 'PS' ? fmtTimeSec : fmtTime;
      ui.toast(d.already ? `已有${label}记录：${f(d.progress.completed_at)}` : `${label}时间已记录：${f(d.progress.completed_at)}`);
    } catch (e) {
      ui.error(e);
      if (e instanceof ApiError && e.status === 409 && race.currentEpisode?.id === leg.episode_id) await race.loadProgress().catch(ui.error);
    }
  }
  async function arrive(teamId: number, legId: number) {
    const leg = race.legById.get(legId);
    if (!leg) return;
    const at = await pickTime('记录到达', `「${race.teamById.get(teamId)?.label}」到达「${legName(leg)}」。`);
    if (!at) return;
    try { await post('arrive', teamId, legId, undefined, at); ui.toast('已记录到达'); } catch (e) { ui.error(e); }
  }
  /** Side quest: start = arrive, end = complete; the main leg's clock pauses meanwhile */
  async function branch(kind: 'start' | 'end', teamId: number, legId: number) {
    const team = race.teamById.get(teamId)?.label ?? '';
    const leg = race.legById.get(legId);
    const title = kind === 'start' ? '开始支线' : '结束支线';
    const at = await pickTime(title, `「${team}」${kind === 'start' ? '进入' : '结束'}支线「${leg ? legName(leg) : ''}」。${kind === 'start' ? '主线计时暂停。' : '主线恢复计时。'}`);
    if (!at) return;
    try {
      const d = await post(kind === 'start' ? 'arrive' : 'complete', teamId, legId, undefined, at);
      ui.toast(`${title}：${fmtTime(kind === 'start' ? d.progress.arrived_at : d.progress.completed_at)}`);
    } catch (e) { ui.error(e); }
  }
  async function undo(kind: 'undo_arrive' | 'undo_complete', teamId: number, legId: number) {
    if (!(await ui.confirm('撤销记录', kind === 'undo_arrive' ? '撤销开始记录（完成记录也会一并清除）？' : '撤销完成记录？', { danger: true }))) return;
    try { await post(kind, teamId, legId); ui.toast('已撤销'); } catch (e) { ui.error(e); }
  }
  async function setValue(action: 'detour' | 'roadblock' | 'ff' | 'note' | 'target', teamId: number, legId: number, value: string) {
    try { await post(action, teamId, legId, value); ui.toast('已保存'); } catch (e) { ui.error(e); }
  }
  async function trTask(action: 'arrive' | 'complete' | 'undo_arrive' | 'undo_complete', teamId: number, legId: number, taskId: number) {
    const team = race.teamById.get(teamId)?.label ?? '';
    const task = race.currentEpisode?.legs.find(l => l.id === legId)?.tr_tasks?.find(t => t.id === taskId);
    if (action === 'undo_arrive' || action === 'undo_complete') {
      if (!(await ui.confirm('撤销巡回任务记录', `撤销「${team}」的「${task?.name ?? '任务'}」记录？`, { danger: true }))) return;
      try { await post(action, teamId, legId, undefined, undefined, undefined, taskId); ui.toast('已撤销'); } catch (e) { ui.error(e); }
      return;
    }
    const at = await pickTime(action === 'arrive' ? '开始巡回任务' : '完成巡回任务', `「${team}」${action === 'arrive' ? '开始' : '完成'}「${task?.name ?? '任务'}」。`);
    if (!at) return;
    try { await post(action, teamId, legId, undefined, at, undefined, taskId); ui.toast(action === 'arrive' ? '已记录开始' : '已记录完成'); } catch (e) { ui.error(e); }
  }
  return { complete, arrive, branch, undo, setValue, trTask };
}
