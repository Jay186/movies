<script setup>
import { computed } from 'vue'
import { TYPE_CHARACTER, assetLabel } from '../constants/assetTypes'

// 角色 / 道具卡片（设定页平铺态）。三处近乎相同的卡片标记收敛到这里，
// 差异点全部走数据与插槽：badge（角色"项目库"徽标）、footer（角色音频条）。
// 场景页的报错兜底平铺卡带多选/锁定态，差异过多，不强行并入。
const props = defineProps({
  item: { type: Object, required: true },
  type: { type: String, required: true },
  generating: { type: Boolean, default: false },
})
const emit = defineEmits(['open', 'generate', 'edit', 'upload', 'pick', 'delete', 'cancel'])

const isCharacter = computed(() => props.type === TYPE_CHARACTER)
const sourceScenes = computed(() => Array.isArray(props.item?.sourceScenes) ? props.item.sourceScenes : [])
// 改造按钮的提示文案随类型走：角色是换装/加饰品，场景/道具是调细节
const editTitle = computed(() =>
  isCharacter.value
    ? '以当前图为底图换装/加饰品，保持形象不变'
    : `以当前图为底图调整${assetLabel(props.type)}细节，保持整体不变`
)
</script>

<template>
  <div
    class="group flex w-64 cursor-pointer flex-col overflow-hidden rounded-xl border border-border bg-bg-card transition hover:border-accent/30"
    @click="emit('open', item)"
  >
    <div class="relative h-40 overflow-hidden bg-white">
      <img v-if="item.imageUrl" :src="item.imageUrl" :alt="item.name" class="h-full w-full object-cover" />
      <div v-else class="flex h-full items-center justify-center">
        <svg v-if="isCharacter" class="h-10 w-10 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
        <svg v-else class="h-10 w-10 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
      </div>
      <div v-if="generating" class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/60 backdrop-blur-sm">
        <svg class="h-8 w-8 animate-spin text-accent" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path></svg>
        <span class="text-xs text-white">AI生成中...</span>
        <button class="rounded bg-white/15 px-2.5 py-0.5 text-[10px] text-white transition hover:bg-red-500" @click.stop="emit('cancel', item)">取消</button>
      </div>
      <button v-if="!generating" class="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-md bg-black/60 text-white backdrop-blur opacity-0 transition hover:bg-red-500 group-hover:opacity-100" title="删除" @click.stop="emit('delete', item)">
        <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
      </button>
      <div class="absolute bottom-0 left-0 right-0 flex gap-1 bg-black/70 p-1.5 backdrop-blur">
        <button class="flex flex-1 items-center justify-center gap-1 rounded bg-accent/90 py-1 text-[10px] font-medium text-black transition hover:bg-accent disabled:opacity-60" :disabled="generating" @click.stop="emit('generate', item)">
          <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>{{ generating ? '生成中...' : 'AI生成' }}
        </button>
        <button v-if="item.imageUrl" class="flex flex-1 items-center justify-center gap-1 rounded bg-white/10 py-1 text-[10px] text-white transition hover:bg-white/20 disabled:opacity-60" :disabled="generating" :title="editTitle" @click.stop="emit('edit', item)">
          <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" /></svg>改造
        </button>
        <button class="flex flex-1 items-center justify-center gap-1 rounded bg-white/10 py-1 text-[10px] text-white transition hover:bg-white/20" @click.stop="emit('upload', item)">
          <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" /></svg>本地上传
        </button>
        <button v-if="isCharacter" class="flex flex-1 items-center justify-center gap-1 rounded bg-white/10 py-1 text-[10px] text-white transition hover:bg-white/20" title="从素材库挑选参考图（剧集/项目/IP 三层同步更换）" @click.stop="emit('pick', item)">
          <svg class="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h7" /></svg>素材库
        </button>
      </div>
    </div>
    <div class="flex-1 p-3">
      <div class="flex items-center gap-1.5">
        <span class="text-sm font-medium text-white">{{ item.name }}</span>
        <slot name="badge" />
      </div>
      <p v-if="item.description" class="mt-1.5 line-clamp-2 text-[11px] leading-relaxed text-text-secondary">{{ item.description }}</p>
      <div v-if="sourceScenes.length" class="mt-2 flex flex-wrap gap-1">
        <span
          v-for="scene in sourceScenes.slice(0, 4)"
          :key="scene.stableKey || scene.sceneNumber"
          class="rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent"
          :title="`来源：S${scene.sceneNumber} ${scene.title}`"
        >S{{ scene.sceneNumber }}</span>
        <span v-if="sourceScenes.length > 4" class="rounded bg-bg-hover px-1.5 py-0.5 text-[10px] text-text-muted">+{{ sourceScenes.length - 4 }}</span>
      </div>
    </div>
    <slot name="footer" />
  </div>
</template>
