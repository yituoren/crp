<script setup lang="ts">
import { computed, reactive } from 'vue';
import Modal from './Modal.vue';
import { api } from '@/api';
import { useRace } from '@/stores/race';
import { useUi } from '@/stores/ui';
import { toLocalInput, fromLocalInput } from '@/utils/time';
import { legName, endLabel, hasStart, requiresDuelResult, type Leg, type Progress, type Team } from '@/types';
import { useAuth } from '@/stores/auth';
import { useRecord } from '@/composables/record';

const props = defineProps<{ leg: Leg; team: Team; progress: Progress | null }>();
const emit = defineEmits<{ close: [] }>();
const race = useRace();
const ui = useUi();
const form = reactive({
  arrivedAt: toLocalInput(props.progress?.arrived_at),
  completedAt: toLocalInput(props.progress?.completed_at),
  detourChoice: props.progress?.detour_choice ?? '',
  roadblockBy: props.progress?.roadblock_by ?? '',
  ffResult: props.progress?.ff_result ?? '',
  targetTeamId: props.progress?.target_team_id ?? '',
  note: props.progress?.note ?? '',
});
const withStart = hasStart(props.leg.type);
const label = endLabel(props.leg.type);
const teams = computed(() => race.teamsForLeg(props.leg.id));
const auth = useAuth();
const rec = useRecord();
const managed = computed(() => requiresDuelResult(props.leg, props.progress));
const detourOptions = [props.leg.detour_a || 'A', props.leg.detour_b || 'B'];

async function undoCompletion() {
  await rec.undo('undo_complete', props.team.id, props.leg.id);
  if (!race.progressOf(props.team.id, props.leg.id)?.completed_at) emit('close');
}
async function save() {
  try {
    await api(`/progress/${props.leg.episode_id}/${props.team.id}/${props.leg.id}`, {
      method: 'PUT',
      body: { ...form, arrivedAt: form.arrivedAt === toLocalInput(props.progress?.arrived_at) ? props.progress?.arrived_at ?? null : withStart ? fromLocalInput(form.arrivedAt) : null, completedAt: managed.value ? props.progress?.completed_at ?? null : fromLocalInput(form.completedAt) },
    });
    await race.loadProgress();
    ui.toast('记录已更新');
    emit('close');
  } catch (e) { ui.error(e); }
}
</script>

<template>
  <Modal :title="`修改记录 · ${team.label} · ${legName(leg)}`" small @close="emit('close')">
    <div v-if="withStart" class="form-group"><label>开始时间<span class="text-gray">（默认 = 上一环节的{{ label === '完成' ? '结束' : '结束' }}时间，留空 = 未开始）</span></label><input v-model="form.arrivedAt" type="datetime-local" step="1" /></div>
    <div class="form-group"><label>{{ label }}时间<span class="text-gray" v-if="!managed">（留空 = 未{{ label }}；改动会同步为下一环节的开始时间）</span></label><input v-model="form.completedAt" type="datetime-local" step="1" :disabled="managed" /></div>
    <button v-if="managed && auth.isHost && progress?.completed_at" class="btn btn-text btn-text-danger btn-sm" @click="undoCompletion">撤销完成记录</button>
    <div v-if="leg.type === 'UT' || leg.type === 'YD' || leg.type === 'Union'" class="form-group"><label>{{ leg.type === 'Union' ? '合作队伍' : '施加对象' }}</label>
      <MSelect v-model="form.targetTeamId" outlined :options="[{ value: '', label: '未使用' }, ...teams.filter((x) => x.id !== team.id).map((t) => ({ value: t.id, label: t.label }))]" />
    </div>
    <div v-if="leg.type === 'DT'" class="form-group"><label>绕道选择</label>
      <MSelect v-model="form.detourChoice" outlined :options="[{ value: '', label: '未选' }, ...detourOptions.map((o) => ({ value: o, label: o }))]" />
    </div>
    <div v-if="leg.type === 'RB'" class="form-group"><label>路障完成人</label>
      <MSelect v-model="form.roadblockBy" outlined :options="[{ value: '', label: '未选' }, ...race.memberOptions(team.id, progress?.roadblock_by, form.roadblockBy).map((m) => ({ value: m, label: m }))]" />
    </div>
    <div v-if="leg.type === 'FF'" class="form-group"><label>快进结果</label>
      <MSelect v-model="form.ffResult" outlined :options="[{ value: '', label: '未尝试' }, { value: 'success', label: '成功' }, { value: 'fail', label: '失败' }]" />
    </div>
    <div class="form-group"><label>备注</label><textarea v-model="form.note" style="min-height: 60px" /></div>
    <div class="modal-actions">
      <button class="btn btn-text" @click="emit('close')">取消</button>
      <button class="btn" @click="save">保存</button>
    </div>
  </Modal>
</template>
