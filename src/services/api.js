const BASE = '/api'

const DEFAULT_TIMEOUT_MS = 60000
const LLM_TIMEOUT_MS = 480000
const LLM_LONG_TIMEOUT_MS = 1500000
// 整集分镜串行逐镜生成实测 4 场可达 29.4 分钟，25 分钟会让前端先超时放弃、后端结果无人接收。
const STORYBOARD_TIMEOUT_MS = 3000000
const POLL_TIMEOUT_MS = 5000
const QUERY_TIMEOUT_MS = 120000
const MEDIA_TIMEOUT_MS = 600000
const VIDEO_TIMEOUT_MS = 1200000
const CONNECT_TEST_TIMEOUT_MS = 30000

async function request(path, options = {}) {
  const timeoutMs = Number(options.timeout) > 0 ? Number(options.timeout) : DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onExternalAbort = () => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) onExternalAbort()
    else options.signal.addEventListener('abort', onExternalAbort)
  }
  let res
  try {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) }
    const token = localStorage.getItem('api_token')
    if (token) headers['x-api-token'] = token
    res = await fetch(`${BASE}${path}`, {
      ...options,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    })
  } catch (e) {
    if (e && e.name === 'AbortError') {
      if (options.signal?.aborted) {
        const cancelErr = new Error('已取消')
        cancelErr.isUserCancel = true
        throw cancelErr
      }
      throw new Error(`请求超时(${Math.round(timeoutMs / 1000)}s)，请检查后端`)
    }
    throw e
  } finally {
    clearTimeout(timer)
    if (options.signal) options.signal.removeEventListener('abort', onExternalAbort)
  }
  const text = await res.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`服务返回异常 (${res.status})，请查看后端日志`)
  }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('wb:unauthorized'))
    }
    // 后端没给 error 字段 = 响应不是业务错误（典型：代理/网关层不可达，如后端重启窗口）。
    // 只说「请求失败 (500)」会让人以为是功能坏了，这里把可能的原因说清。
    const fallback = res.status >= 500
      ? `请求失败 (${res.status})：后端未返回原因，可能正在重启，请稍后重试`
      : `请求失败 (${res.status})`
    // 素材库等路由用 { code, msg } 形状，msg 里有可操作原因（如「该素材正被 N 处引用」），一并透出
    const err = new Error(data.error || data.msg || fallback)
    err.status = res.status
    // 保留完整业务错误载荷：分镜生成 422 会带回可编辑草稿，调用方不能只拿到一条错误文案。
    err.data = data
    if (data.retryGate) err.retryGate = true
    if (data.shotId != null) err.shotId = data.shotId
    throw err
  }
  return data
}

export const api = {
  getProjects: () => request('/projects'),
  getProject: (id) => request(`/projects/${id}`),
  getScriptMetaLabels: (projectId) => request(`/projects/${projectId}/script-meta-labels`),
  saveScriptMetaLabels: (projectId, labels) => request(`/projects/${projectId}/script-meta-labels`, { method: 'PUT', body: { labels } }),
  createProject: (data) => request('/projects', { method: 'POST', body: data }),
  updateProject: (id, data) => request(`/projects/${id}`, { method: 'PUT', body: data }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),
  getProjectAssets: (id, type) => request(`/projects/${id}/assets${type ? `?type=${type}` : ''}`),

  getEpisodes: (projectId) => request(`/episodes/project/${projectId}`),
  getEpisode: (id) => request(`/episodes/${id}`),
  getStoryboardGraph: (id) => request(`/episodes/${id}/storyboard-graph`),
  createEpisode: (projectId, data = {}) =>
    request('/episodes', { method: 'POST', body: { project_id: projectId, ...data } }),
  updateEpisodeTitle: (id, title) =>
    request(`/episodes/${id}`, { method: 'PUT', body: { title } }),
  deleteEpisode: (id) => request(`/episodes/${id}`, { method: 'DELETE' }),
  updateScript: (id, data) => request(`/episodes/${id}/script`, { method: 'PUT', body: data }),
  previewScriptImport: (id, text) => request(`/episodes/${id}/script/preview`, { method: 'POST', body: { text } }),
  suggestScriptFormat: (id, text) =>
    request(`/episodes/${id}/script/format-suggest`, { method: 'POST', body: { text }, timeout: LLM_TIMEOUT_MS }),
  getScriptOutline: (id) => request(`/episodes/${id}/script-outline`),
  applyScriptOutlineOperations: (id, data) =>
    request(`/episodes/${id}/script-outline/operations`, { method: 'POST', body: data }),
  updateScriptOutlineScene: (id, sceneId, data) =>
    request(`/episodes/${id}/script-outline/scenes/${encodeURIComponent(sceneId)}`, { method: 'PUT', body: data }),
  confirmScriptOutline: (id, data) =>
    request(`/episodes/${id}/script-outline/confirm`, { method: 'POST', body: data }),
  previewScriptSplit: (data) =>
    request('/script-split/preview', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  importScriptSplit: (data) =>
    request('/script-split/import', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  getAssetAliases: (projectId) => request(`/asset-consistency/project/${projectId}`),
  saveAssetAliases: (projectId, aliases) =>
    request(`/asset-consistency/project/${projectId}/save`, { method: 'POST', body: { aliases } }),
  applyCharacterAliases: (projectId, data = {}) =>
    request(`/asset-consistency/project/${projectId}/apply-character-aliases`, { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  // 剧本拍点（剧本合同化批次2）：行级拍点事实的查看 / AI 抽取 / 核对写入 / 确认。
  getScriptBeats: (id) => request(`/episodes/${id}/script/beats`),
  extractScriptBeats: (id, stableKey = '') =>
    request(`/episodes/${id}/script/beats/extract`, { method: 'POST', body: { stableKey }, timeout: LLM_LONG_TIMEOUT_MS }),
  updateScriptBeat: (id, beatId, data) =>
    request(`/episodes/${id}/script/beats/${beatId}`, { method: 'PUT', body: data }),
  confirmScriptBeats: (id, stableKey = '') =>
    request(`/episodes/${id}/script/beats/confirm`, { method: 'POST', body: { stableKey } }),
  scanScript: (id) => request(`/episodes/${id}/script/scan`, { method: 'POST' }),
  saveAiChatHistory: (id, messages) => request(`/episodes/${id}/script`, {
    method: 'PUT',
    body: { ai_chat_history: messages },
  }),
  saveCharacters: (id, data) => request(`/episodes/${id}/characters`, { method: 'POST', body: data }),
  saveProps: (id, data) => request(`/episodes/${id}/props`, { method: 'POST', body: data }),
  saveScenes: (id, data) => request(`/episodes/${id}/scenes`, { method: 'POST', body: data }),
  saveStoryboard: (id, data) => request(`/episodes/${id}/storyboard`, { method: 'POST', body: data }),
  reviewStoryboardContent: (id) => request(`/episodes/${id}/storyboard/semantic-review`, { method: 'POST', body: {}, timeout: LLM_LONG_TIMEOUT_MS }),
  clearStoryboard: (id) => request(`/episodes/${id}/storyboard`, { method: 'DELETE' }),
  previewShotTiming: (episodeId, shotId, data) => request(`/episodes/${episodeId}/shots/${shotId}/timing-preview`, { method: 'POST', body: data }),
  updateShot: (episodeId, shotId, data) =>
    request(`/episodes/${episodeId}/shots/${shotId}`, { method: 'PUT', body: data }),
  // 段级字段编辑（设计修订 v2 · 改动②）：仅声景 / 配乐；保存后加载期指纹会把
  // 有成片的段标为「成片过时」（改动③），由用户在段头自行重出。
  updateSegment: (episodeId, segmentId, data) =>
    request(`/episodes/${episodeId}/segments/${segmentId}`, { method: 'PUT', body: data }),
  getSegmentVideoReview: (episodeId, segmentId) => request(`/episodes/${episodeId}/segments/${segmentId}/video-review`),
  saveSegmentVideoReview: (episodeId, segmentId, data) => request(`/episodes/${episodeId}/segments/${segmentId}/video-review`, { method: 'POST', body: data }),
  splitSegment: (episodeId, segmentId, shotId) =>
    request(`/episodes/${episodeId}/segments/${segmentId}/split`, { method: 'POST', body: { shotId } }),
  previewSegmentAssembly: (episodeId, engine) => request(`/episodes/${episodeId}/segment-assembly-preview`, { method: 'POST', body: { engine } }),
  mergeNextSegment: (episodeId, segmentId, data = {}) =>
    request(`/episodes/${episodeId}/segments/${segmentId}/merge-next`, { method: 'POST', body: data }),
  moveShotToSegment: (episodeId, shotId, targetSegmentId) =>
    request(`/episodes/${episodeId}/shots/${shotId}/segment`, { method: 'POST', body: { targetSegmentId } }),
  regenerateShot: (episodeId, shotId, data = {}) =>
    request(`/episodes/${episodeId}/shots/${shotId}/regenerate`, { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  getShotVersions: (episodeId, shotId) =>
    request(`/episodes/${episodeId}/shots/${shotId}/versions`),
  restoreShotVersion: (episodeId, shotId, versionId) =>
    request(`/episodes/${episodeId}/shots/${shotId}/versions/${versionId}/restore`, { method: 'POST', body: {} }),

  // 出片提示词：english 为当前稿即时现编的 H3 官方六段（编译期现场翻译），chinese 为中文查看稿。
  getShotVideoPrompt: (episodeId, shotId) =>
    request(`/episodes/${episodeId}/shots/${shotId}/video-prompt`, { timeout: QUERY_TIMEOUT_MS }),
  // 分镜工作台（三栏舞台）：只读扩展数据（参考包槽位/音色/中文六段稿/剧本原文）
  getStoryboardStageContext: (episodeId, engine = '') =>
    request(`/episodes/${episodeId}/storyboard-stage-context${engine ? `?engine=${encodeURIComponent(engine)}` : ''}`, { timeout: QUERY_TIMEOUT_MS }),
  // 分镜工作台生成历史列表（全量稳定倒序 + 服务端失败分类，零 LLM）
  getStoryboardVideoJobs: (episodeId) =>
    request(`/episodes/${encodeURIComponent(episodeId)}/storyboard-video-jobs`, { timeout: QUERY_TIMEOUT_MS }),
  // 单次出片任务的当次英文稿/中文简报归档（纯 DB 只读，零 LLM）
  getVideoJobPrompt: (episodeId, jobId) =>
    request(`/episodes/${encodeURIComponent(episodeId)}/video-jobs/${encodeURIComponent(jobId)}/prompt`, { timeout: QUERY_TIMEOUT_MS }),
  // 删除一条出片历史版本（只删这一版，当前采用版不可删）
  deleteVideoJobVersion: (episodeId, jobId) =>
    request(`/episodes/${encodeURIComponent(episodeId)}/video-jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
  // 指定分镜（段）当前库内稿子的中文简报（纯 CPU buildIrBrief，零 LLM）
  getSegmentPromptBrief: (episodeId, segmentId, engine = '') =>
    request(`/episodes/${encodeURIComponent(episodeId)}/segments/${encodeURIComponent(segmentId)}/prompt-brief${engine ? `?engine=${encodeURIComponent(engine)}` : ''}`, { timeout: QUERY_TIMEOUT_MS }),

  generateScript: (data) => request('/generate/script', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  ipRoute: (data) => request('/generate/ip-route', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  rewriteScript: (data) => request('/generate/script-rewrite', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  generateAssets: (data) => request('/generate/assets', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  generateStoryboard: (data, options = {}) => request('/generate/storyboard', {
    method: 'POST', body: data, timeout: STORYBOARD_TIMEOUT_MS, signal: options.signal,
  }),
  getStoryboardProgress: (episodeId) =>
    request(`/generate/storyboard-progress?episodeId=${encodeURIComponent(episodeId)}`, { timeout: POLL_TIMEOUT_MS }),
  extractStoryboardFromFile: (data) => request('/generate/storyboard-from-file', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  generateSceneGrid: (data) => request('/generate/scene-grid', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),
  // 故事板面板链：dryRun=true 只出规划不计费（同一接口，传参区分）
  generateStoryboardSheet: (data) => request('/generate/storyboard-sheet', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),
  generateImage: (data) => request('/generate/image', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),
  getImageJobsInflight: () => request('/generate/image/inflight'),
  // 出片任务化：提交接口只做校验+建单，毫秒级返回 jobId；结果走 getVideoJobs 轮询
  getShotDurationLimits: () => request('/generate/video/duration-limits', { timeout: QUERY_TIMEOUT_MS }),
  generateVideoV4: (data) => request('/generate/video-v4', { method: 'POST', body: data, timeout: QUERY_TIMEOUT_MS }),
  // 可插拔出片引擎包清单（server/engines/*）：引擎下拉与工作流键选项的来源。
  // 删除某个引擎包目录后本清单自动少一项，前端无需改动。
  getVideoEngines: () => request('/generate/video/engines', { timeout: QUERY_TIMEOUT_MS }),
  // 出片提示词管线可用性（builtin/ctxir）：promptPipelines.js 的合并源。
  getVideoPipelines: () => request('/generate/video/pipelines', { timeout: QUERY_TIMEOUT_MS }),
  getVideoJobs: (episodeId, activeOnly = false) =>
    request(`/generate/video-jobs?episodeId=${encodeURIComponent(episodeId)}${activeOnly ? '&activeOnly=1' : ''}`, { timeout: POLL_TIMEOUT_MS }),
  // 批量出片预检与实际提交使用同一个引擎，校验结果按生成单元返回。
  precheckVideo: (shotIds, engine, pipeline = '') =>
    request('/generate/video-precheck', { method: 'POST', body: { shotIds, engine, ...(pipeline ? { pipeline } : {}) }, timeout: LLM_TIMEOUT_MS }),
  // U3：取消在途出片任务（queued 直接作废；running 标记取消，回写守卫会拦住已取消任务的成片落库）
  cancelVideoJob: (jobId) =>
    request(`/generate/video-jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', body: {} }),
  // 批量取消本集出片任务（includeRunning=false 只取消排队中；true 连执行中一起取消）
  cancelVideoJobsBatch: (episodeId, includeRunning = false) =>
    request('/generate/video-jobs/cancel-batch', { method: 'POST', body: { episodeId, includeRunning } }),
  getCompositions: (episodeId) =>
    request(`/generate/video/compositions?episodeId=${encodeURIComponent(episodeId)}`, { timeout: QUERY_TIMEOUT_MS }),
  deleteComposition: (id) =>
    request(`/generate/video/compositions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  composeVideo: (data) => request('/generate/video/compose', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),
  getBgmList: () => request('/generate/bgm-list'),
  // BGM Cue Sheet（按段落铺音乐）：全量覆盖写
  getBgmCues: (episodeId) => request(`/generate/bgm-cues?episodeId=${encodeURIComponent(episodeId)}`),
  saveBgmCues: (data) => request('/generate/bgm-cues', { method: 'PUT', body: data }),
  getAlerts: (params = {}) => {
    const qs = []
    if (params.episodeId != null) qs.push(`episodeId=${params.episodeId}`)
    if (params.includeResolved) qs.push('includeResolved=1')
    return request(`/generate/alerts${qs.length ? '?' + qs.join('&') : ''}`)
  },
  resolveAlert: (data) => request('/generate/alerts/resolve', { method: 'POST', body: data }),
  deleteShotVideo: (episodeId, shotId) =>
    request(`/episodes/${episodeId}/shots/${shotId}/video`, { method: 'DELETE' }),
  deleteShotsVideo: (episodeId, shotIds) =>
    request(`/episodes/${episodeId}/shots/video-delete`, { method: 'POST', body: { shotIds } }),
  generateAssetImage: (data, options = {}) => request('/generate/asset-image', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS, signal: options.signal }),
  getAssetLedger: (episodeId) => request(`/episodes/${episodeId}/asset-ledger`, { timeout: QUERY_TIMEOUT_MS }),
  assetHistory: (type, id) => request(`/generate/asset-history?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`, { timeout: QUERY_TIMEOUT_MS }),
  getSceneSpatialGroups: (episodeId) =>
    request(`/generate/scene-spatial-groups?episodeId=${encodeURIComponent(episodeId)}`, { timeout: QUERY_TIMEOUT_MS }),
  getSpatialGroupReviewStatus: (episodeId) =>
    request(`/generate/spatial-group-review/status?episodeId=${encodeURIComponent(episodeId)}`, { timeout: QUERY_TIMEOUT_MS }),
  reanalyzeSceneAnalysis: (data) =>
    request('/generate/scene-analysis/reanalyze', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  cleanupOrphanLocks: (data) =>
    request('/generate/scene-group-lock/cleanup-orphan', { method: 'POST', body: data }),
  generateGroupGrid: (data) =>
    request('/generate/scene-group-grid', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  initSpatialGroupReview: (data) => request('/generate/spatial-group-review/init', { method: 'POST', body: data }),
  decideSpatialGroupReview: (data) => request('/generate/spatial-group-review/decide', { method: 'POST', body: data }),
  getGroupLocks: (episodeId) =>
    request(`/generate/scene-groups/locks?episodeId=${encodeURIComponent(episodeId)}`),
  lockGrouping: (data) => request('/generate/scene-groups/locks', { method: 'POST', body: data }),
  unlockGrouping: (data) =>
    request('/generate/scene-groups/locks', { method: 'DELETE', body: data || {} }),
  getLayoutAnchor: (episodeId, group) =>
    request(`/generate/layout-anchor?episodeId=${encodeURIComponent(episodeId)}&group=${encodeURIComponent(group)}`, { timeout: QUERY_TIMEOUT_MS }),
  generateLayoutAnchor: (data) =>
    request('/generate/layout-anchor', { method: 'POST', body: data, timeout: LLM_LONG_TIMEOUT_MS }),
  setLayoutAnchorEnabled: (data) =>
    request('/generate/layout-anchor/toggle', { method: 'POST', body: data }),
  setAllLayoutAnchorEnabled: (data) =>
    request('/generate/layout-anchor/toggle-all', { method: 'POST', body: data }),
  getLayoutRoute: (episodeId) =>
    request(`/generate/layout-route?episodeId=${encodeURIComponent(episodeId)}`, { timeout: QUERY_TIMEOUT_MS }),
  getSceneOutPlan: (episodeId) =>
    request(`/generate/scene-out-plan?episodeId=${encodeURIComponent(episodeId)}`, { timeout: QUERY_TIMEOUT_MS }),
  deleteLayoutAnchor: (data) =>
    request(`/generate/layout-anchor?episodeId=${encodeURIComponent(data.episodeId)}&group=${encodeURIComponent(data.group)}`, { method: 'DELETE' }),
  uploadLayoutAnchor: (data) =>
    request('/generate/layout-anchor/upload', { method: 'POST', body: data }),
  getLayoutAnchorHistory: (episodeId, group) =>
    request(`/generate/layout-anchor/history?episodeId=${encodeURIComponent(episodeId)}&group=${encodeURIComponent(group)}`),
  restoreLayoutAnchor: (data) =>
    request('/generate/layout-anchor/restore', { method: 'POST', body: data }),
  getAssetImageHistory: (params) => request(`/generate/asset-image/history?type=${params.type}&id=${params.id}`),
  restoreAssetImage: (data) => request('/generate/asset-image/restore', { method: 'POST', body: data }),
  // 上传皮肤图：按图校正描述、不进 IP 库，
  // 与 /episodes/:id/characters/:cid/image（三层级联重传）语义不同，勿混用。
  uploadAssetImage: (data) => request('/generate/asset-image/upload', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),
  saveExtractInfo: (episodeId, assetsScriptFp) =>
    request(`/episodes/${episodeId}/extract-info`, { method: 'POST', body: { assetsScriptFp } }),
  generateBlocking: (data) => request('/generate/blocking', { method: 'POST', body: data, timeout: LLM_TIMEOUT_MS }),

  getTask: (taskId) => request(`/tasks/${taskId}`),

  getLibraryAssets: (type, page = 1, size = 32, keyword = '', source = 'library') =>
    request(`/library-assets?type=${type}&page=${page}&size=${size}&keyword=${encodeURIComponent(keyword)}&source=${source}`),
  uploadLibraryAsset: (type, name, imageBase64) =>
    request('/library-assets/upload', { method: 'POST', body: { type, name, imageBase64 } }),
  deleteLibraryAsset: (id) =>
    request(`/library-assets/${id}`, { method: 'DELETE' }),
  updateLibraryAsset: (id, data) =>
    request(`/library-assets/${id}`, { method: 'PUT', body: data }),
  getLibraryAssetItems: (clusterKey) =>
    request(`/library-assets/items?clusterKey=${encodeURIComponent(clusterKey)}`),


  uploadCharacterAudio: (episodeId, characterId, audioBase64) =>
    request(`/episodes/${episodeId}/characters/${characterId}/audio`, { method: 'POST', body: { audioBase64 } }),
  // 参考图手动重传：级联 剧集角色 → 项目主档 → IP 库 三层
  uploadCharacterImage: (episodeId, characterId, imageBase64) =>
    request(`/episodes/${episodeId}/characters/${characterId}/image`, { method: 'POST', body: { imageBase64 }, timeout: LLM_TIMEOUT_MS }),
  // 素材库选图应用到角色：与手动重传同一套三层级联，但文件已存在不写盘
  applyCharacterImage: (episodeId, characterId, imageUrl) =>
    request(`/episodes/${episodeId}/characters/${characterId}/apply-image`, { method: 'POST', body: { imageUrl }, timeout: LLM_TIMEOUT_MS }),
  deleteCharacterAudio: (episodeId, characterId) =>
    request(`/episodes/${episodeId}/characters/${characterId}/audio`, { method: 'DELETE' }),

  getStyles: () => request('/styles'),
  getStyleSlotSchema: () => request('/styles/slot-schema'),
  createStyle: (data) => request('/styles', { method: 'POST', body: data }),
  updateStyle: (key, data) => request(`/styles/${encodeURIComponent(key)}`, { method: 'PATCH', body: data }),
  deleteStyle: (key) => request(`/styles/${encodeURIComponent(key)}`, { method: 'DELETE' }),

  // 画风锁：导演卡候选库 + 递进选单 + 转译引擎
  getDirectorStyles: (params = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v)
    const tail = qs.toString()
    return request(`/director-styles${tail ? '?' + tail : ''}`)
  },
  recommendDirectorStyles: (data) => request('/director-styles/recommend', { method: 'POST', body: data }),
  translateDirectorStyle: (styleKey) => request('/director-styles/translate', { method: 'POST', body: { styleKey } }),

  // §3.2 剧情分镜格（推演宫格）+ §3.3 SHOT_TEXT 卡（dryRun 优先，出图链路待接）
  generatePlotDeductionGrid: (data) => request('/generate/plot-deduction-grid', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),
  generateShotTextCard: (data) => request('/generate/shot-text-card', { method: 'POST', body: data, timeout: MEDIA_TIMEOUT_MS }),

  getModelConfig: () => request('/model-config'),
  getModelImageOptions: () => request('/model-config/image-models'),
  getAvailableModels: (refresh = false) =>
    request(`/model-config/available-models${refresh ? '?refresh=1' : ''}`),
  updateModelAccount: (key, data) =>
    request(`/model-config/account/${encodeURIComponent(key)}`, { method: 'PUT', body: data }),
  updateModelText: (data) => request('/model-config/text', { method: 'PUT', body: data }),
  createModelEntry: (data) => request('/model-config/entries', { method: 'POST', body: data }),
  updateModelEntry: (id, data) =>
    request(`/model-config/entries/${encodeURIComponent(id)}`, { method: 'PUT', body: data }),
  deleteModelEntry: (id) =>
    request(`/model-config/entries/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  setModelEntryDefault: (id) =>
    request(`/model-config/entries/${encodeURIComponent(id)}/default`, { method: 'POST', body: {} }),
  testModelConnection: (target) =>
    request('/model-config/test-connection', { method: 'POST', body: { target }, timeout: CONNECT_TEST_TIMEOUT_MS }),

  getProjectCharacters: (projectId) => request(`/project-characters?projectId=${projectId}`),
  updateProjectCharacter: (id, data) => request(`/project-characters/${id}`, { method: 'PUT', body: data }),
  syncProjectCharacter: (id) => request(`/project-characters/${id}/sync`, { method: 'POST' }),
  deleteProjectCharacter: (id) => request(`/project-characters/${id}`, { method: 'DELETE' }),

  getIpCharacters: () => request('/ip-characters'),
  getIpProjectOptions: () => request('/ip-characters/projects'),
  createIpCharacter: (data) => request('/ip-characters', { method: 'POST', body: data }),
  updateIpCharacter: (id, data) => request(`/ip-characters/${id}`, { method: 'PUT', body: data }),
  deleteIpCharacter: (id) => request(`/ip-characters/${id}`, { method: 'DELETE' }),
  applyIpCharacter: (id, payload) => request(`/ip-characters/${id}/apply`, { method: 'POST', body: payload }),
  promoteToIpCharacter: (projectCharacterId) =>
    request('/ip-characters/promote', { method: 'POST', body: { projectCharacterId } }),
  uploadIpAudio: (id, audioBase64) => request(`/ip-characters/${id}/audio`, { method: 'POST', body: { audioBase64 } }),
  deleteIpAudio: (id) => request(`/ip-characters/${id}/audio`, { method: 'DELETE' }),
  // W2 治理#6：分镜语义契约扫描（performance + document 全套）
  scanStoryboardContract: (episodeId) =>
    request(`/episodes/${episodeId}/storyboard/scan-contract`, { method: 'POST' }),
  getQualitySummary: (episodeId) => request(`/episodes/${episodeId}/quality-summary`),
  // 一键修复：时间轴重排 + 接力刷新，返回已修复清单与需人工处理项（人话提示）
  autoFixStoryboard: (episodeId) =>
    request(`/episodes/${episodeId}/storyboard/auto-fix`, { method: 'POST' }),
  // 开拍前小助手：批次快照（改前存底，连带被顺延镜头一起存）+ 白名单自动修 + 按行精确撤回
  createAssistSnapshot: (episodeId) =>
    request(`/episodes/${episodeId}/storyboard/assist-snapshot`, { method: 'POST' }),
  runAssistAutoFix: (episodeId, autoKey) =>
    request(`/episodes/${episodeId}/storyboard/assist-auto-fix`, { method: 'POST', body: { autoKey } }),
  undoAssistSnapshot: (episodeId, token) =>
    request(`/episodes/${episodeId}/storyboard/assist-undo`, { method: 'POST', body: { token } }),
}
