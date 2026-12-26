<script setup>
import { computed } from 'vue'
import StoryboardModal from './StoryboardModal.vue'
import { cleanSceneTitle, parseDialogueRows } from '../../utils/storyboardWorkbench'

const props = defineProps({
  item: { type: Object, required: true },
  scriptText: { type: String, default: '' },
  tokenizer: { type: Function, required: true },
  selectedShotId: { type: [Number, String], default: null },
})
const emit = defineEmits(['close', 'select-shot'])

const scriptLines = computed(() => String(props.scriptText || '').split('\n').map((ln, i) => {
  const t = ln.trim()
  if (!t) return { key: i, text: '', cls: 'blank' }
  if (/^\d+-\d+\s/.test(t)) return { key: i, text: t, cls: 'scene' }
  if (/^人物/.test(t)) return { key: i, text: t, cls: 'cast' }
  if (/^[^△\s]{1,6}[：:]/.test(t)) return { key: i, text: t, cls: 'dlg' }
  return { key: i, text: t, cls: 'normal' }
}))
</script>

<template>
  <StoryboardModal
    title="对照剧本"
    :sub="`第${item.scene.sceneNumber}场 · ${cleanSceneTitle(item.scene.title)} — 左侧本场剧本原文，右侧分镜 ${item.code} 镜头稿`"
    size="lg"
    custom-layout
    custom-class="sb-compare-modal"
    @close="emit('close')"
  >
    <div class="compare-grid">
      <div class="cg-col">
        <div class="cg-head">本场剧本原文（剧本库 source_text）</div>
        <div class="cg-body">
          <div v-if="!scriptText" class="script-raw" style="color:var(--text-3)">本场未关联到剧本原文（可能是导入的分镜或剧本已重排）。</div>
          <div v-else class="script-raw">
            <div v-for="l in scriptLines" :key="l.key">
              <div v-if="l.cls === 'blank'" style="height:8px"></div>
              <div v-else :style="{
                color: l.cls === 'scene' ? 'var(--accent)' : l.cls === 'cast' ? 'var(--text-3)' : l.cls === 'dlg' ? 'var(--ok)' : 'var(--text-2)',
                fontWeight: l.cls === 'scene' || l.cls === 'dlg' ? 500 : 400,
                fontSize: l.cls === 'cast' ? '12px' : '12.5px',
                marginBottom: l.cls === 'scene' || l.cls === 'cast' ? '4px' : 0,
              }">{{ l.text }}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="cg-col">
        <div class="cg-head">分镜 {{ item.code }} · 镜头稿对照（共 {{ item.shots.length }} 镜 · 点击镜头定位到工作台）</div>
        <div class="cg-body">
          <div
            v-for="(s, i) in item.shots"
            :key="s.id"
            class="cmp-shot"
            :class="{ cur: s.id === selectedShotId }"
            @click="emit('select-shot', s, i); emit('close')"
          >
            <div class="cmp-shot-head">镜头 {{ i + 1 }} · {{ s.duration }}s · {{ s.shotType || '' }} · 原镜号 {{ s.shotNumber }}</div>
            <div class="cmp-shot-body">
              <template v-for="(seg, si) in tokenizer(s.description)" :key="si">
                <span v-if="seg.kind !== 'text'" class="mention" :class="seg.kind === 'character' ? 'mention-c' : seg.kind === 'scene' ? 'mention-s' : 'mention-p'">{{ seg.text }}</span><template v-else>{{ seg.text }}</template>
              </template>
            </div>
            <div v-for="(d, di) in parseDialogueRows(s.dialogue)" :key="di" style="margin-top:5px;font-size:12px;color:var(--text-2)">
              <span style="color:var(--text-1);font-weight:500">{{ d.character }}</span>
              <span v-if="d.tone" class="muted">（{{ d.tone }}）</span>：{{ d.text }}
            </div>
          </div>
        </div>
      </div>
    </div>
    <template #foot>
      <button type="button" class="btn btn-line" @click="emit('close')">关闭对照</button>
    </template>
  </StoryboardModal>
</template>
