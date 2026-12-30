<script setup>
import { PROMPT_PIPELINES, getPromptPipeline } from '../../data/promptPipelines'

const props = defineProps({
  modelValue: { type: String, default: '' },
  variant: { type: String, default: 'mini' }, // 'bar'（工具栏带「提示词」标签） | 'mini'（卡片/看片小下拉）
  picked: { type: Boolean, default: false },
  ariaLabel: { type: String, default: '提示词' },
  tipExtra: { type: String, default: '' },
})
const emit = defineEmits(['update:modelValue'])

function currentValue() {
  return getPromptPipeline(props.modelValue)?.value || props.modelValue
}

function optionTitle(p) {
  const base = p.enabled ? p.desc : (p.reason ? `${p.reason}（${p.desc}）` : p.desc)
  return props.tipExtra ? `${base}\n${props.tipExtra}` : base
}

function onChange(e) {
  emit('update:modelValue', e.target.value)
}
</script>

<template>
  <div
    v-if="variant === 'bar'"
    class="select-wrap"
    :title="tipExtra || '提示词怎么生成：选全局默认方式，未单独设置的分镜按这个出'"
  >
    <span class="lb">提示词</span>
    <select
      :value="currentValue()"
      aria-label="提示词"
      @change="onChange"
    >
      <option
        v-for="p in PROMPT_PIPELINES"
        :key="p.value"
        :value="p.value"
        :disabled="!p.enabled"
        :title="optionTitle(p)"
      >{{ p.label }}{{ p.enabled ? '' : '（未开启）' }}</option>
    </select>
  </div>
  <select
    v-else
    class="pipe-sel"
    :class="{ picked }"
    :value="currentValue()"
    :aria-label="ariaLabel"
    :title="'提示词：' + (getPromptPipeline(currentValue())?.desc || '') + (tipExtra ? '\n' + tipExtra : '')"
    @change="onChange"
  >
    <option
      v-for="p in PROMPT_PIPELINES"
      :key="p.value"
      :value="p.value"
      :disabled="!p.enabled"
      :title="optionTitle(p)"
    >{{ p.label }}{{ p.enabled ? '' : '（未开启）' }}</option>
  </select>
</template>
