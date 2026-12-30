<script setup>
import { reactive } from 'vue'
import { useProjectStore } from '../../stores/project'
import StoryboardModal from './StoryboardModal.vue'
import { issueCode, issueText } from '../../utils/storyboardWorkbench'

const props = defineProps({
  qc: { type: Object, required: true },
})
// reactive 代理会自动解包对象属性里的 ref，模板里可直接写 qc.issueCount / qc.contractScan
const qc = reactive(props.qc)
const emit = defineEmits(['close', 'locate-shot', 'open-issue', 'open-guided'])
const store = useProjectStore()

function topIssueCodes(counts = {}) {
  return Object.entries(counts || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, n]) => `${c} ×${n}`).join('、')
}
function stageClass(stage) {
  const err = stage.userErrorCount ?? stage.errorCount ?? 0
  const warn = stage.userWarningCount ?? stage.warningCount ?? 0
  return err ? 'danger' : warn ? 'warn' : 'ok'
}
</script>

<template>
  <StoryboardModal
    title="质检与问题"
    sub="结构检查（不阻断出片的建议单独列出）· 内容核对 · 一键修复与手动处理清单"
    size="lg"
    @close="emit('close')"
  >
    <!-- 结构检查阶段胶囊 -->
    <div v-if="qc.qualityStages.length" class="qc-sec">
      <div class="qc-sec-head">
        <span>各环节检查</span>
        <span v-if="qc.contractScan.quality?.totals" style="font-weight:400;font-size:11.5px;color:var(--text-3)">
          结构错误 {{ qc.contractScan.quality.totals.userErrorCount ?? qc.contractScan.quality.totals.errorCount }} · 建议 {{ qc.contractScan.quality.totals.userWarningCount ?? qc.contractScan.quality.totals.warningCount }}
        </span>
      </div>
      <div class="qc-pills">
        <span
          v-for="st in qc.qualityStages"
          :key="st.stage"
          class="pill"
          :class="stageClass(st) === 'danger' ? 'pill-warn' : stageClass(st) === 'ok' ? 'pill-ok' : ''"
          :style="stageClass(st) === 'warn' ? 'color:var(--warn);background:rgba(232,163,61,0.12)' : ''"
          :title="`${st.label}：需处理 ${st.userErrorCount ?? st.errorCount}，建议 ${st.userWarningCount ?? st.warningCount}${topIssueCodes(st.issueCounts?.errors) ? '；主要错误：' + topIssueCodes(st.issueCounts.errors) : ''}`"
        >{{ st.label }} {{ st.userErrorCount ?? st.errorCount }}/{{ st.userWarningCount ?? st.warningCount }}</span>
      </div>
    </div>

    <!-- 扫描失败提示 -->
    <div v-if="qc.contractScanError" class="issue-card error" style="display:flex;align-items:center;gap:10px">
      <span style="flex:1">质检扫描失败：{{ qc.contractScanError }}（页面里的旧结果可能已过时）</span>
      <button type="button" class="btn btn-line btn-sm" :disabled="qc.contractScanning" @click="qc.runContractScan">重新扫描</button>
    </div>

    <!-- 待调整问题（V2 人话化 + 去处理直达，保留一键修复与定位老手入口） -->
    <div class="qc-sec">
      <div class="qc-sec-head">
        <span>开拍前建议调好的地方（<b :style="{ color: qc.issueCount ? 'var(--warn)' : 'var(--ok)' }">{{ qc.issueCount }}</b> 处 · 不调好出片时会被拦，不扣钱）</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="btn btn-line btn-xs" :disabled="qc.contractScanning || !store.totalShots" @click="qc.runContractScan">{{ qc.contractScanning ? '扫描中…' : '重新扫描' }}</button>
          <button
            v-if="qc.issueCount"
            type="button"
            class="btn btn-line btn-xs"
            title="自动处理时间轴重排、开场承接刷新等机械项（会作用于整集未锁定镜头）"
            :disabled="qc.autoFixing"
            @click="qc.runAutoFix"
          >{{ qc.autoFixing ? '修复中…' : '自动修复机械项' }}</button>
          <button
            v-if="qc.issueCount"
            type="button"
            class="btn btn-primary btn-xs"
            title="按顺序一题一题给你推荐改法，改前自动留底可撤销"
            @click="emit('open-guided')"
          >按引导逐处调好 →</button>
        </div>
      </div>
      <div v-if="!store.totalShots" class="muted" style="font-size:12px">还没有分镜，暂不进行质检。</div>
      <div v-else-if="qc.contractScan.userErrors.length" class="style-list" style="max-height:300px;overflow-y:auto">
        <div v-for="(it, i) in qc.contractScan.userErrors" :key="i" class="qc-item" style="border-left:2px solid var(--warn);align-items:flex-start">
          <div style="min-width:0;flex:1">
            <div style="color:var(--text-1);font-weight:600;font-size:12.5px">{{ it.guide?.title || issueText(it) }}</div>
            <div style="color:var(--text-2);font-size:11.5px;margin-top:3px;line-height:1.6">{{ it.guide?.explain || issueText(it) }}</div>
            <div class="muted" style="font-size:10.5px;margin-top:4px" :title="issueCode(it)">原镜号 {{ it.shotNumber || '' }}</div>
          </div>
          <div style="display:flex;flex-direction:column;gap:5px;align-items:flex-end;flex-shrink:0">
            <button
              v-if="qc.resolveShotId(it)"
              type="button"
              class="btn btn-line btn-xs"
              style="color:var(--accent);border-color:var(--accent-line)"
              title="打开这一处的小调整卡（不在大表单里找字段）"
              @click="emit('open-issue', { shotId: qc.resolveShotId(it), code: it.code })"
            >去处理</button>
            <button
              v-if="qc.resolveShotId(it)"
              type="button"
              class="mini-btn"
              style="font-size:10.5px;height:20px"
              title="只滚到对应镜头卡片查看"
              @click="emit('locate-shot', qc.resolveShotId(it))"
            >定位</button>
          </div>
        </div>
      </div>
      <div v-else class="pos-ok">✓ 没有卡住出片的问题</div>

      <!-- 手动修复剩余项（跨刷新保留） -->
      <template v-if="qc.remainingGroups.length">
        <div style="margin-top:12px;font-size:12px;color:var(--warn)">
          ✓ 上次已自动修复 {{ qc.fixedCount }} 处，还有 <b>{{ qc.fixRemaining.length }}</b> 处无法自动修复、需手动处理：
          <button type="button" class="mini-btn" style="margin-left:8px;font-size:10.5px" title="知道了（清除清单提示，不改动分镜）" @click="qc.dismissFixRemaining">知道了</button>
        </div>
        <div class="qc-pills" style="margin-top:6px;margin-bottom:0">
          <button
            v-for="g in qc.remainingGroups"
            :key="g.code"
            type="button"
            class="mini-btn"
            :disabled="!g.shotId"
            :title="g.firstShot ? `首个命中原镜号 ${g.firstShot}，点击定位` : g.hint"
            @click="g.shotId && emit('locate-shot', g.shotId)"
          >{{ g.hint || g.code }}<template v-if="g.count > 1"> ×{{ g.count }}</template></button>
        </div>
      </template>
    </div>

    <!-- 内容核对 -->
    <div class="qc-sec">
      <div class="qc-sec-head">
        <span>内容核对（剧情、角色与连续性）</span>
        <button
          type="button"
          class="btn btn-line btn-xs"
          :disabled="qc.semanticReviewing || store.aiLoading || !store.totalShots"
          @click="qc.reviewStoryboardContent"
        >{{ qc.semanticReviewing ? '核对中…' : '核对内容（调模型计费）' }}</button>
      </div>
      <div class="qc-item" style="display:block">
        <div>
          <span :style="{ color: qc.semanticReviewSummary.passed === qc.semanticReviewSummary.total && qc.semanticReviewSummary.total > 0 ? 'var(--ok)' : 'var(--warn)' }">
            已通过 {{ qc.semanticReviewSummary.passed }}/{{ qc.semanticReviewSummary.total }} 镜
          </span>
          <span class="muted" style="margin-left:10px">未核对 {{ qc.semanticReviewSummary.unchecked }} 镜</span>
          <span v-if="qc.semanticReviewSummary.pending" style="color:var(--warn);margin-left:10px">需复核 {{ qc.semanticReviewSummary.pending }} 镜</span>
        </div>
        <p class="muted" style="font-size:11px;margin:4px 0 0;line-height:1.6">
          内容核对会调用模型并产生费用，只给出核对结果、不改写已有分镜。结构检查无错误，也建议核对剧情与角色连续性。
        </p>
        <div v-if="qc.semanticPendingShots.length" style="display:flex;flex-wrap:wrap;gap:5px;margin-top:8px;max-height:110px;overflow-y:auto">
          <button
            v-for="sh in qc.semanticPendingShots"
            :key="sh.id"
            type="button"
            class="mini-btn"
            style="font-size:11px"
            @click="emit('locate-shot', sh.id)"
          >原镜号 {{ sh.shotNumber }} · {{ qc.SEMANTIC_STATUS_LABELS[qc.semanticStatus(sh)] || '需复核' }}</button>
        </div>
        <div v-for="(item, idx) in qc.semanticReviewIssues" :key="idx" style="margin-top:6px;font-size:11.5px;color:var(--warn)">
          <button v-if="qc.resolveShotId(item)" type="button" class="q-loc" style="margin-right:5px" @click="emit('locate-shot', qc.resolveShotId(item))">原镜号 {{ item.shotNumber || '' }}</button>{{ item.message }}
        </div>
      </div>
    </div>

    <!-- 机检优化建议（WARN 不阻断） -->
    <div class="qc-sec" style="margin-bottom:0">
      <details class="sb-fold" style="margin-bottom:0" :open="!qc.issueCount && qc.warningGroups.length > 0">
        <summary>机检优化建议（共 {{ qc.warningTotal }} 条 · {{ qc.warningGroups.length }} 类 · 只是建议，不阻断出片）</summary>
        <div v-if="qc.warningGroups.length" style="margin-top:8px;max-height:200px;overflow-y:auto">
          <div v-for="g in qc.warningGroups" :key="g.code" class="qc-item">
            <button v-if="g.shotId" type="button" class="q-loc" @click="emit('locate-shot', g.shotId)">定位</button>
            <div style="min-width:0">
              <span class="muted mono" style="font-size:10.5px">{{ g.code }} ×{{ g.count }}</span>
              <div style="color:var(--text-2);margin-top:2px">{{ g.sample }}</div>
            </div>
          </div>
        </div>
        <p v-else class="muted" style="font-size:12px;margin:6px 0 0">当前没有机检优化建议。</p>
      </details>
    </div>

    <template #foot>
      <span class="muted" style="margin-right:auto;font-size:11px">点「原镜号」按钮可直接跳到对应分镜与镜头卡</span>
      <button type="button" class="btn btn-line" @click="emit('close')">关闭</button>
    </template>
  </StoryboardModal>
</template>
