<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api } from '@/api';
import { useRace } from '@/stores/race';
import { useUi } from '@/stores/ui';
import { fmtDateTime } from '@/utils/time';
import { LEG_TYPES, LEG_TYPE_LABEL, legTypeLabel, type LegType, type RouteGroup, type TrTask, legName, isDestinationLeg, stockText } from '@/types';
import { fmtDurMs } from '@/utils/time';
import { moneyMode, fmtMoney, moneyUnit } from '@/utils/money';
import { reactive } from 'vue';
import { useAuth } from '@/stores/auth';
import LegTag from '@/components/LegTag.vue';
import RecordTable from '@/components/RecordTable.vue';
import CutoffUsage from '@/components/CutoffUsage.vue';
import DtDuelPanel from '@/components/DtDuelPanel.vue';

const route = useRoute();
const race = useRace();
const ui = useUi();
const episodeId = computed(() => Number(route.params.episodeId));
const legId = computed(() => Number(route.params.legId));
const ep = computed(() => race.episodes.find((e) => e.id === episodeId.value) ?? null);
const leg = computed(() => ep.value?.legs.find((l) => l.id === legId.value) ?? null);
const canUpload = computed(() => race.canUploadTo(legId.value));
const staff = computed(() => race.assignments.filter((a) => a.role === 'station' && (a.leg_ids ?? []).includes(legId.value)).map((a) => a.display_name));
const auth = useAuth();
// ---- Host / admin: inline editing ----
const isFixed = computed(() => leg.value?.type === 'SL' || leg.value?.type === 'PS');
const selectableTypes = LEG_TYPES.filter((t) => t !== 'SL' && t !== 'PS');
const form = reactive({ route_group: null as RouteGroup | null, type: 'TI' as LegType, name: '', description: '', address: '', map_url: '', clue_text: '', judge_criteria: '', open_time: '', close_time: '', detour_a: '', detour_b: '', dt_group_duel: false, duel_wait_min: '' as number | '', can_eliminate: false, eliminate_count: '' as number | '', tr_required_count: '' as number | '' });
type TrTaskDraft = Omit<TrTask, 'id' | 'leg_id' | 'sort' | 'type'> & { id?: number };
const trTasks = ref<TrTaskDraft[]>([]);
function addTrTask() { trTasks.value.push({ name: `任务 ${trTasks.value.length + 1}`, description: '', address: '', map_url: '', clue_text: '', judge_criteria: '', needs_staff: 1, record_mode: 'full' }); }
function removeTrTask(i: number) { trTasks.value.splice(i, 1); }
// Cutoff list: name, start, interval (minutes), cost in coin mode; saved as a whole with the leg
const cutoffEditable = computed(() => auth.isAdmin || (auth.isHost && !!ep.value && ep.value.status !== 'finished'));
let savedCutoffs = '';
let savedGroupDuel = false;
let savedDuelWait: number | null = null;
const cutoffs = ref<{ id: number; name: string; start: number; interval: number; cost: string }[]>([]);
function addCutoff() { cutoffs.value.push({ id: 0, name: '', start: 0, interval: 0, cost: '' }); }
function removeCutoff(i: number) { cutoffs.value.splice(i, 1); }
// Shop stock (coin mode): items picked from the event's shop list, each with a quantity (blank = unlimited); saved as a whole with the leg
const shop = ref<{ itemId: number | ''; quantity: number | '' }[]>([]);
function addShopItem() { shop.value.push({ itemId: '', quantity: '' }); }
function removeShopItem(i: number) { shop.value.splice(i, 1); }
/** Items not yet picked in another row */
function shopItemOptions(i: number) {
  const taken = new Set(shop.value.filter((_, k) => k !== i).map((r) => r.itemId));
  return race.shopItems.filter((it) => !taken.has(it.id)).map((it) => ({ value: it.id, label: `${it.name}（${fmtMoney(it.price)} ${moneyUnit()}）` }));
}
const soldOf = (itemId: number | '') => leg.value?.shop.find((s) => s.item_id === itemId)?.sold ?? 0;
const dirty = ref(false);
let filling = false;
function fillForm() {
  const l = leg.value; if (!l) return;
  filling = true;
  savedGroupDuel = !!l.dt_group_duel;
  savedDuelWait = l.duel_wait_min ?? null;
  Object.assign(form, { route_group: l.route_group ?? null, type: l.type, name: l.name, description: l.description, address: l.address, map_url: l.map_url, clue_text: l.clue_text, judge_criteria: l.judge_criteria ?? '', open_time: l.open_time, close_time: l.close_time, detour_a: l.detour_a, detour_b: l.detour_b, dt_group_duel: savedGroupDuel, duel_wait_min: savedDuelWait ?? '', can_eliminate: !!l.can_eliminate, eliminate_count: l.eliminate_count || '', tr_required_count: l.tr_required_count || '' });
  trTasks.value = (l.tr_tasks ?? []).map(t => ({ id: t.id, name: t.name, description: t.description, address: t.address, map_url: t.map_url, clue_text: t.clue_text, judge_criteria: t.judge_criteria ?? '', needs_staff: t.needs_staff, record_mode: t.record_mode }));
  cutoffs.value = (l.cutoffs ?? []).map((c) => ({ id: c.id, name: c.name, start: c.start_min, interval: c.interval_min, cost: c.cost ? String(c.cost) : '' }));
  savedCutoffs = JSON.stringify(cutoffs.value);
  shop.value = (l.shop ?? []).map((s) => ({ itemId: s.item_id, quantity: s.quantity ?? '' }));
  dirty.value = false;
  setTimeout(() => { filling = false; }, 0);
}
watch(leg, () => { if (!dirty.value) fillForm(); }, { immediate: true });
watch(form, () => { if (!filling) dirty.value = true; }, { deep: true });
watch(cutoffs, () => { if (!filling) dirty.value = true; }, { deep: true });
watch(shop, () => { if (!filling) dirty.value = true; }, { deep: true });
watch(trTasks, () => { if (!filling) dirty.value = true; }, { deep: true });
watch(() => form.can_eliminate, (on) => { if (!on) form.eliminate_count = ''; });
watch(() => form.eliminate_count, (n) => { if (n !== '' && !(Number(n) >= 1)) form.eliminate_count = ''; });
async function saveLeg() {
  if (!leg.value) return;
  if (form.can_eliminate && !(Number(form.eliminate_count) >= 1)) { ui.toast('勾选了可淘汰，请填写淘汰队数', 'error'); return; }
  const mins = (m: number) => Math.max(0, Math.round(Number(m) || 0));
  const { route_group, dt_group_duel, duel_wait_min, tr_required_count, ...fields } = form;
  const body: typeof fields & { route_group?: RouteGroup; dt_group_duel?: boolean; duel_wait_min?: number | null; trRequiredCount?: number; trTasks?: unknown[] } = { ...fields };
  if (form.type === 'TR') {
    if (!trTasks.value.length) { ui.toast('巡回至少添加一个 TI 任务', 'error'); return; }
    const required = tr_required_count === '' ? trTasks.value.length : Number(tr_required_count);
    if (!Number.isInteger(required) || required < 1 || required > trTasks.value.length) { ui.toast('巡回完成数量必须在 1 到任务总数之间', 'error'); return; }
    body.trRequiredCount = required;
    body.trTasks = trTasks.value.map((t, i) => ({ ...t, type: 'TI', sort: i + 1 }));
  }
  if (ep.value?.grouped && route_group && route_group !== leg.value.route_group) body.route_group = route_group;
  if (form.type === 'DT' && race.structureEditable && dt_group_duel !== savedGroupDuel) body.dt_group_duel = dt_group_duel;
  if (race.structureEditable && (form.type === 'FO' || (form.type === 'DT' && dt_group_duel))) {
    const wait = duel_wait_min === '' ? null : Number(duel_wait_min);
    const needsWait = savedDuelWait !== null || form.type !== leg.value.type || (form.type === 'DT' && !savedGroupDuel);
    if ((wait === null && needsWait) || (wait !== null && (!Number.isSafeInteger(wait) || wait < 0))) {
      ui.toast('请填写末队等待时间（非负整数分钟）', 'error'); return;
    }
    if (wait !== savedDuelWait) body.duel_wait_min = wait;
  }
  const items = cutoffs.value.map((c) => ({ id: c.id || undefined, name: c.name.trim(), start_min: mins(c.start), interval_min: mins(c.interval), cost: c.cost || 0 }));
  const shopRows = shop.value.filter((r) => r.itemId !== '');
  if (shopRows.some((r) => r.quantity !== '' && !(Number.isInteger(Number(r.quantity)) && Number(r.quantity) >= 0))) { ui.toast('商品数量必须是非负整数，留空表示不限', 'error'); return; }
  const shopItems = shopRows.map((r) => ({ item_id: r.itemId, quantity: r.quantity === '' ? null : Number(r.quantity) }));
  try {
    await api(`/legs/${leg.value.id}`, { method: 'PUT', body });
    if (cutoffEditable.value && JSON.stringify(cutoffs.value) !== savedCutoffs) await api(`/legs/${leg.value.id}/cutoffs`, { method: 'PUT', body: { items } });
    if (race.structureEditable && moneyMode() === 'coin') await api(`/legs/${leg.value.id}/shop`, { method: 'PUT', body: { items: shopItems } });
    await race.loadEpisodes(); fillForm(); ui.toast('环节已保存');
  } catch (e) { ui.error(e); }
}
const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);

// Switch the current episode to the leg's episode on entry so records / assignments match
watch(episodeId, (id) => { if (id && id !== race.currentEpisodeId) race.selectEpisode(id); }, { immediate: true });

async function upload(ev: Event) {
  const file = (ev.target as HTMLInputElement).files?.[0];
  if (!file) return;
  if (file.size > 10 * 1024 * 1024) { ui.toast('文件过大，请压缩至 10MB 以内', 'error'); return; }
  const form = new FormData();
  form.append('file', file);
  uploading.value = true;
  try { await api(`/legs/${legId.value}/attachments`, { method: 'POST', form, retries: 0 }); await race.loadEpisodes(); ui.toast('上传成功'); }
  catch (e) { ui.error(e); }
  finally { uploading.value = false; if (fileInput.value) fileInput.value.value = ''; }
}
async function removeAttachment(id: number) {
  if (!(await ui.confirm('删除附件', '确定删除该附件？', { danger: true }))) return;
  try { await api(`/attachments/${id}`, { method: 'DELETE' }); await race.loadEpisodes(); } catch (e) { ui.error(e); }
}
const fmtSize = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
</script>

<template>
  <div v-if="!leg || !ep" class="empty-state">环节不存在 <router-link :to="{ name: 'episodes' }">返回赛段列表</router-link></div>
  <template v-else>
    <div class="flex-between mb-2">
      <div><router-link :to="{ name: 'episodes' }" class="text-sm"><Icon name="arrow_back" size="16" />{{ ep.code }} 环节列表</router-link></div>
    </div>
    <!-- Host / admin: inline editing -->
    <div v-if="auth.isHost" class="card leg-edit">
      <div class="card-header">
        <span><LegTag :type="leg.type" /> {{ legName(leg) }} <span class="text-gray text-sm">站点：{{ staff.join('、') || '未分配' }}</span></span>
        <span class="flex">
          <span v-if="dirty" class="text-xs text-warning">有未保存的修改</span>
          <button class="btn" :disabled="!dirty" @click="saveLeg">保存修改</button>
        </span>
      </div>
      <div class="edit-grid">
        <div class="edit-col">
          <div class="edit-section">
            <div class="edit-section-title">基本信息</div>
            <div v-if="ep.grouped && !isFixed" class="form-group">
              <label>所属路线</label>
              <MSelect v-model="form.route_group" outlined :disabled="ep.status !== 'pending'" :options="[{ value: 'A', label: 'A 组' }, { value: 'B', label: 'B 组' }]" />
            </div>
            <div class="field-row">
              <div class="form-group"><label>类型</label>
                <MSelect v-if="isFixed" :model-value="form.type" disabled :options="[{ value: form.type, label: `${legTypeLabel(form.type, race.isLastEpisode(episodeId))}（固定）`, tag: form.type }]" />
                <MSelect v-else v-model="form.type" outlined :disabled="!race.structureEditable" :options="selectableTypes.map((t) => ({ value: t, label: LEG_TYPE_LABEL[t], tag: t }))" />
              </div>
              <div class="form-group"><label>{{ isDestinationLeg(form.type) ? '目的地' : '名称' }}</label><input v-model="form.name" :placeholder="form.type === 'RI' ? '目的地名称，显示时自动加箭头' : form.type === 'PS' ? '中继站所在地' : ''" /></div>
            </div>
          </div>
          <div v-if="form.type === 'TR'" class="edit-section">
            <div class="edit-section-head"><span class="edit-section-title">巡回任务（仅支持 TI）</span><button v-if="race.structureEditable" class="btn btn-text btn-sm" @click="addTrTask"><Icon name="add" size="16" />添加任务</button></div>
            <div class="text-xs text-gray mb-2">队伍可自行选择顺序完成任务。完成数量达到要求后，巡回整体通过并回到后续主线。</div>
            <div class="form-group"><label>至少完成数量<span class="text-gray text-sm">（留空表示全部）</span></label><input v-model.number="form.tr_required_count" type="number" min="1" :max="trTasks.length || undefined" step="1" inputmode="numeric" :disabled="!race.structureEditable" /></div>
            <div v-for="(task, i) in trTasks" :key="task.id ?? i" class="cutoff-edit tr-task-edit">
              <div class="cutoff-edit-top"><strong>TI {{ i + 1 }}</strong><button v-if="race.structureEditable" class="icon-btn icon-btn-sm icon-btn-danger" title="删除任务" @click="removeTrTask(i)"><Icon name="delete" size="18" /></button></div>
              <div class="form-group"><label>任务名称</label><input v-model="task.name" placeholder="任务名称" /></div>
              <div class="form-group"><label>任务说明</label><textarea v-model="task.description" rows="2" /></div>
              <div class="form-group"><label>地址</label><input v-model="task.address" placeholder="任务地点" /></div>
              <div class="form-group"><label>地图链接</label><input v-model="task.map_url" placeholder="高德 / 百度地图分享链接" /></div>
              <div class="form-group"><label>线索原文</label><textarea v-model="task.clue_text" rows="2" /></div>
              <div class="form-group"><label>判定标准</label><textarea v-model="task.judge_criteria" rows="2" /></div>
            </div>
            <div v-if="!trTasks.length" class="text-sm text-gray cutoff-empty">还没有巡回任务，请添加至少一个 TI。</div>
          </div>
          <div v-if="form.type !== 'SQ' && form.type !== 'TR'" class="edit-section">
            <div class="edit-section-title">突然死亡</div>
            <label class="check-row elim-row"><input v-model="form.can_eliminate" type="checkbox" :disabled="!race.structureEditable" /> 本环节突然死亡，淘汰<input v-model.number="form.eliminate_count" type="number" min="1" step="1" inputmode="numeric" class="elim-count" :disabled="!form.can_eliminate || !race.structureEditable" @click.prevent.stop /><span>队</span></label>
            <div class="text-xs text-gray">{{ leg.route_group ? '本组' : '所有' }}队伍到达本环节后，按开始时间加本赛段前面环节的净罚时排序，最后到的几队淘汰。赛段末尾按签到的淘汰在「编辑赛段」里设置。</div>
          </div>
          <div class="edit-section">
            <div class="edit-section-head"><span class="edit-section-title">熔断</span><button v-if="cutoffEditable" class="btn btn-text btn-sm" @click="addCutoff"><Icon name="add" size="16" />添加熔断</button></div>
            <div v-for="(c, i) in cutoffs" :key="i" class="cutoff-edit">
              <div class="cutoff-edit-top">
                <input v-model="c.name" placeholder="种类名称" class="cutoff-name" :disabled="!cutoffEditable" />
                <input v-if="moneyMode() === 'coin'" v-model="c.cost" type="number" min="0" step="1" inputmode="numeric" placeholder="消耗（币）" class="cutoff-cost" :disabled="!cutoffEditable" />
                <button v-if="cutoffEditable" class="icon-btn icon-btn-sm icon-btn-danger" title="删除" @click="removeCutoff(i)"><Icon name="delete" size="18" /></button>
              </div>
              <div class="hm-row cutoff-edit-times"><input v-model.number="c.start" type="number" min="0" step="1" inputmode="numeric" title="开始时间（分钟）" :disabled="!cutoffEditable" /><span>m 开始，间隔</span><input v-model.number="c.interval" type="number" min="0" step="1" inputmode="numeric" title="间隔时间（分钟）" :disabled="!cutoffEditable" /><span>m</span></div>
            </div>
            <div v-if="!cutoffs.length" class="text-sm text-gray cutoff-empty">没有熔断</div>
          </div>
          <div v-if="moneyMode() === 'coin'" class="edit-section">
            <div class="edit-section-head"><span class="edit-section-title">商店</span><button v-if="race.structureEditable && shop.length < race.shopItems.length" class="btn btn-text btn-sm" @click="addShopItem"><Icon name="add" size="16" />添加商品</button></div>
            <div v-for="(r, i) in shop" :key="i" class="cutoff-edit">
              <!-- item and quantity share one row; it wraps only when the column is too narrow -->
              <div class="shop-edit-row">
                <MSelect v-model="r.itemId" outlined class="shop-edit-item" placeholder="选择商品" :disabled="!race.structureEditable" :options="shopItemOptions(i)" />
                <span class="hm-row shop-edit-qty"><input v-model.number="r.quantity" type="number" min="0" step="1" inputmode="numeric" placeholder="不限" title="数量，留空表示不限" :disabled="!race.structureEditable" /><span>件</span></span>
                <button v-if="race.structureEditable" class="icon-btn icon-btn-sm icon-btn-danger" title="删除" @click="removeShopItem(i)"><Icon name="delete" size="18" /></button>
              </div>
              <span v-if="soldOf(r.itemId)" class="text-xs text-gray">已售 {{ soldOf(r.itemId) }}</span>
            </div>
            <div v-if="!race.shopItems.length" class="text-sm text-gray cutoff-empty">赛事设置里还没有商品，先到「后台 → 赛事设置」添加</div>
            <div v-else-if="!shop.length" class="text-sm text-gray cutoff-empty">本环节不开放商店</div>
          </div>
          <div class="edit-section">
            <div class="edit-section-title">地点与时间</div>
            <div class="form-group"><label>地址</label><input v-model="form.address" placeholder="到站点后能直接找到的描述" /></div>
            <div class="form-group"><label>地图链接</label><input v-model="form.map_url" placeholder="高德 / 百度地图分享链接" /></div>
            <div class="field-row">
              <div class="form-group"><label>开放时间</label><input v-model="form.open_time" placeholder="如 09:00" /></div>
              <div class="form-group"><label>关闭时间</label><input v-model="form.close_time" placeholder="如 17:30" /></div>
            </div>
          </div>
          <div v-if="form.type === 'DT'" class="edit-section">
            <div class="edit-section-title">绕道选项</div>
            <div class="field-row">
              <div class="form-group"><label>选项 A</label><input v-model="form.detour_a" /></div>
              <div class="form-group"><label>选项 B</label><input v-model="form.detour_b" /></div>
            </div>
            <label class="check-row"><input v-model="form.dt_group_duel" type="checkbox" :disabled="!race.structureEditable" /> 启用组内对决</label>
          </div>
          <div v-if="form.type === 'FO' || (form.type === 'DT' && form.dt_group_duel)" class="edit-section">
            <div class="form-group"><label>末队等待时间（分钟）</label><input v-model.number="form.duel_wait_min" type="number" min="0" step="1" inputmode="numeric" placeholder="填写整分钟" :disabled="!race.structureEditable" /></div>
            <div class="text-xs text-gray">设置后按到达顺序对决，胜方跟队点「记录完成」，败方等待下一队。{{ form.type === 'DT' ? 'A、B 两组各自排队。' : '' }}确定没有后续对手时开始计时，到时自动通过并提醒跟队，填 0 则立即通过。</div>
          </div>
        </div>
        <div class="edit-col">
          <div class="edit-section edit-section-fill">
            <div class="edit-section-title">文字内容</div>
            <div class="form-group ta-group"><label>环节说明<span class="text-gray">（任务内容、流程，所有幕后可见）</span></label><textarea v-model="form.description" class="ta-md" /></div>
            <div class="form-group ta-group"><label>线索原文<span class="text-gray">（发给选手的内容）</span></label><textarea v-model="form.clue_text" class="ta-md" /></div>
            <div class="form-group ta-group" style="margin-bottom: 0"><label>判定标准<span class="text-gray">（站点人员看）</span></label><textarea v-model="form.judge_criteria" class="ta-md" /></div>
          </div>
        </div>
      </div>
    </div>

    <!-- Everyone else: read-only info -->
    <div v-else class="card">
      <div class="card-header">
        <span><LegTag :type="leg.type" /> {{ legName(leg) }} <span class="text-gray text-sm">{{ legTypeLabel(leg.type, race.isLastEpisode(episodeId)) }}</span></span>
        <span class="text-sm text-gray">站点：{{ staff.join('、') || '未分配' }}</span>
      </div>
      <div class="grid grid-2">
        <div>
          <div v-if="leg.address" class="mb-2">地址：{{ leg.address }} <a v-if="leg.map_url" :href="leg.map_url" target="_blank">打开地图</a></div>
          <div v-if="leg.open_time || leg.close_time" class="mb-2">开放时间：{{ leg.open_time || '-' }} ~ {{ leg.close_time || '-' }}</div>
          <div v-if="leg.shop.length && moneyMode() === 'coin'" class="mb-2">商店：<span v-for="it in leg.shop" :key="it.id" class="badge" :class="it.remaining === 0 ? 'badge-crew' : 'badge-info'" style="margin-right: 6px">{{ it.name }} · {{ stockText(it) }}</span></div>
          <div v-if="leg.can_eliminate" class="mb-2"><span class="badge badge-urgent">淘汰 {{ leg.eliminate_count }} 队</span><span class="text-gray text-sm"> 突然死亡：所有队伍到达后，按开始时间加前面环节净罚时，最后到的 {{ leg.eliminate_count }} 队自动淘汰</span></div>
          <div v-if="leg.cutoffs.length" class="mb-2">熔断：<span v-for="c in leg.cutoffs" :key="c.id" class="badge badge-info" style="margin-right: 6px">{{ c.name }} · {{ fmtDurMs(c.start_min * 60000) }} 起 · 每 {{ fmtDurMs(c.interval_min * 60000) }}{{ moneyMode() === 'coin' && c.cost ? ` · ${c.cost} 币` : '' }}</span></div>
          <div v-if="leg.type === 'DT'" class="mb-2">绕道：A「{{ leg.detour_a || '未填写' }}」 / B「{{ leg.detour_b || '未填写' }}」 <span v-if="leg.dt_group_duel" class="badge badge-info">组内对决</span></div>
          <div v-if="leg.type === 'TR'" class="mb-2">
            <div>巡回：至少完成 {{ leg.tr_required_count || leg.tr_tasks?.length || 0 }} 项（共 {{ leg.tr_tasks?.length || 0 }} 项）</div>
            <div v-for="(task, i) in leg.tr_tasks" :key="task.id" class="tr-task-info">
              <strong>TI{{ i + 1 }} · {{ task.name }}</strong>
              <div v-if="task.address">地点：{{ task.address }} <a v-if="task.map_url" :href="task.map_url" target="_blank">打开地图</a></div>
              <div v-if="task.description" class="pre">{{ task.description }}</div>
              <div v-if="task.clue_text" class="pre alert alert-info">{{ task.clue_text }}</div>
              <div v-if="task.judge_criteria" class="pre alert alert-warning">判定标准：{{ task.judge_criteria }}</div>
            </div>
          </div>
          <div class="section-title text-sm">环节说明</div>
          <div class="pre" :class="{ 'text-gray': !leg.description }">{{ leg.description || '暂无说明' }}</div>
        </div>
        <div>
          <div v-if="leg.clue_text" class="mb-2"><div class="section-title text-sm">线索原文</div><div class="pre alert alert-info">{{ leg.clue_text }}</div></div>
          <div v-if="leg.judge_criteria"><div class="section-title text-sm">判定标准</div><div class="pre alert alert-warning">{{ leg.judge_criteria }}</div></div>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-header">附件 / 线索图片（{{ leg.attachments.length }}）</div>
      <div v-if="!leg.attachments.length" class="text-gray text-sm">暂无附件</div>
      <div v-else class="grid grid-4">
        <div v-for="att in leg.attachments" :key="att.id" class="att-item">
          <div class="att-head">
            <div class="att-name" :title="att.filename">{{ att.filename }}</div>
            <div class="text-xs text-gray">{{ fmtSize(att.size) }} · {{ fmtDateTime(att.created_at) }}</div>
          </div>
          <div class="att-actions">
            <a :href="att.url" target="_blank" class="btn btn-text btn-sm"><Icon name="open_in_new" size="16" />打开</a>
            <button v-if="canUpload" class="btn btn-text btn-text-danger btn-sm" @click="removeAttachment(att.id)"><Icon name="delete" size="16" />删除</button>
          </div>
        </div>
      </div>
      <div v-if="canUpload" class="upload-area" @click="fileInput?.click()">
        {{ uploading ? '上传中…' : '点击上传图片 / PDF（10MB 以内）' }}
        <input ref="fileInput" type="file" class="hidden" accept="image/*,application/pdf" @change="upload" />
      </div>
    </div>

    <DtDuelPanel :key="leg.id" :leg="leg" />
    <div class="card">
      <div class="card-header">队伍完成情况</div>
      <RecordTable :leg="leg" />
    </div>

  </template>
  <CutoffUsage v-if="leg" :leg="leg" />
</template>
