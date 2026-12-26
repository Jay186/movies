<script setup>
import { computed } from 'vue'
import StoryboardModal from './StoryboardModal.vue'
import { cleanRefLabel } from '../../utils/storyboardWorkbench'

const props = defineProps({
  refItem: { type: Object, required: true },
  segShots: { type: Array, default: () => [] },
})
const emit = defineEmits(['close', 'locate-tag', 'select-shot-index'])

const kindText = computed(() => {
  const k = props.refItem.kind
  return k === 'character' ? '角色' : k === 'scene' ? '场景' : k === 'prop' ? '道具' : k === 'continuity' ? '尾帧承接锚' : '参考'
})
const appearList = computed(() => (props.refItem.appear || []).filter((k) => k >= 1 && k <= props.segShots.length))
</script>

<template>
  <StoryboardModal
    :title="cleanRefLabel(refItem.label)"
    :sub="`${kindText}参考 · ${refItem.label} · ${refItem.picNum ? `<Picture ${refItem.picNum}>` : '文字参考'}${refItem.subjectNum ? ` / <Subject ${refItem.subjectNum}>` : ''}`"
    size="lg"
    @close="emit('close')"
  >
    <div class="lightbox-layout">
      <div class="lb-img-box">
        <img
          v-if="refItem.imageUrl"
          :src="refItem.imageUrl"
          alt=""
          style="max-width:100%;max-height:62vh;object-fit:contain;display:block"
        />
        <div v-else style="padding:36px 20px;text-align:center;color:var(--text-3);font-size:12.5px;line-height:1.8">
          该资产未上传参考图<br />出片时按下方文字外观描述作为参考
        </div>
      </div>
      <div class="lb-info">
        <div v-if="refItem.picNum || refItem.subjectNum" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span v-if="refItem.picNum" class="p-tag" style="font-size:11px;padding:2px 6px">P{{ refItem.picNum }}</span>
          <span v-if="refItem.subjectNum" style="color:var(--accent);font-family:var(--font-mono)">&lt;Subject {{ refItem.subjectNum }}&gt;</span>
          <span v-if="refItem.masterSubjectNum" class="muted" style="font-size:11.5px">九宫格补充机位（挂在主体 &lt;Subject {{ refItem.masterSubjectNum }}&gt; 行内，编号 P{{ refItem.picNum }}）</span>
        </div>
        <div v-if="refItem.kind === 'continuity'">
          <span class="muted">用途：</span>这是上一段结尾定格的尾帧图，作为本段第 {{ refItem.picNum }} 张参考图上传给模型，帮助接缝自然过渡。
        </div>
        <div v-else>
          <span class="muted">在本段出现的镜头：</span>
          <div v-if="appearList.length" style="margin-top:4px">
            <button
              v-for="k in appearList"
              :key="k"
              type="button"
              class="mini-btn"
              style="margin:2px 4px 2px 0"
              @click="emit('select-shot-index', k - 1); emit('close')"
            >镜头 {{ k }}</button>
          </div>
          <span v-else class="muted">未标记具体镜次</span>
        </div>
        <div v-if="refItem.desc">
          <span class="muted">外观/场景描述：</span>
          <div style="margin-top:4px;color:var(--text-1);line-height:1.65">{{ refItem.desc }}</div>
        </div>
        <div class="muted" style="font-size:11.5px;line-height:1.6">
          <template v-if="refItem.hasImage">出片时这张图会作为第 {{ refItem.picNum }} 张参考图（&lt;Picture {{ refItem.picNum }}&gt;）上传。界面上的 P 号与 Subject 号由编译器同一函数计算，与真实提交一致。</template>
          <template v-else>文字主体没有独立图片，仍拥有 &lt;Subject {{ refItem.subjectNum }}&gt; 主体编号，但提示词不会引用不存在的 &lt;Picture&gt;。</template>
        </div>
      </div>
    </div>
    <template #foot>
      <button type="button" class="btn btn-line" @click="emit('close')">关闭</button>
      <button
        v-if="refItem.subjectNum"
        type="button"
        class="btn btn-primary"
        @click="emit('locate-tag', { type: 'subject', num: refItem.subjectNum }); emit('close')"
      >在提示词中定位 &lt;Subject {{ refItem.subjectNum }}&gt;</button>
      <button
        v-else-if="refItem.picNum"
        type="button"
        class="btn btn-primary"
        @click="emit('locate-tag', { type: 'pic', num: refItem.picNum }); emit('close')"
      >在提示词中定位 &lt;Picture {{ refItem.picNum }}&gt;</button>
    </template>
  </StoryboardModal>
</template>
