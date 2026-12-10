<template>
  <section
    v-if="visible"
    class="recovery-panel"
    :data-testid="'recovery-panel'"
    :data-module="moduleKey"
    :data-state="status?.state ?? 'unknown'"
    aria-live="polite"
  >
    <header class="recovery-head">
      <div class="recovery-title-wrap">
        <h3>数据恢复与逐条核对 · {{ meta.name }}</h3>
        <span class="recovery-state-tag" :data-state="status?.state ?? 'unknown'">{{ stateLabel }}</span>
      </div>
      <button class="btn ghost small" type="button" data-testid="recovery-toggle" @click="collapsed = !collapsed">
        {{ collapsed ? '展开核对' : '收起' }}
      </button>
    </header>

    <div v-show="!collapsed">
      <p class="recovery-desc" data-testid="recovery-description">{{ description }}</p>

      <p v-if="fileError" class="recovery-error" data-testid="recovery-error">{{ fileError }}</p>
      <p v-if="resultMessage" class="recovery-result" data-testid="recovery-result">{{ resultMessage }}</p>

      <!-- 备份候选 -->
      <div class="recovery-candidates" data-testid="recovery-candidates">
        <div class="recovery-section-title">
          <span>可用备份 / 抢救来源（{{ candidates.length }}）</span>
          <div class="recovery-candidate-actions">
            <button class="btn small" type="button" data-testid="recovery-reread" @click="reread">重新读取本机数据</button>
            <button class="btn small" type="button" data-testid="recovery-import-file" @click="openFilePicker">导入备份文件</button>
            <input
              ref="fileInputRef"
              class="recovery-file-input"
              type="file"
              accept="application/json,.json"
              data-testid="recovery-file-input"
              @change="onFileChange"
            />
          </div>
        </div>
        <ul v-if="candidates.length" class="backup-candidate-list">
          <li v-for="candidate in candidates" :key="candidate.id">
            <button
              type="button"
              class="backup-candidate"
              :class="{ active: candidate.id === selectedId }"
              :data-testid="'backup-candidate'"
              :data-candidate-id="candidate.id"
              @click="selectCandidate(candidate)"
            >
              <span class="backup-candidate-label">{{ candidate.label }}</span>
              <span class="backup-candidate-meta">
                {{ candidate.sourceLabel }} · {{ formatTimestamp(candidate.savedAt) }} ·
                本模块 {{ candidate.counts[moduleKey] ?? 0 }} 条 / 已确认 {{ candidate.confirmedCounts[moduleKey] ?? 0 }} 条
              </span>
            </button>
          </li>
        </ul>
        <p v-else class="recovery-empty-hint" data-testid="recovery-no-backup">
          没有发现可用备份。可导入此前导出的 JSON 备份文件；损坏的原始资料已隔离保留，不会被示例数据覆盖。
        </p>
      </div>

      <!-- 时间冲突提示：备份早于另一个窗口的最新确认 -->
      <div
        v-if="preview?.olderThanLatestConfirmation"
        class="recovery-time-warning"
        data-testid="recovery-time-warning"
      >
        该备份时间（{{ formatTimestamp(preview.backupTime) }}）早于工作台最近的{{ preview.latestLiveLabel ?? '现场变更' }}
        （{{ formatTimestamp(preview.latestLiveTime) }}）。恢复时只会补回当前缺失的原记录，冲突记录保留当前较新版本；
        其它窗口同期已经成功的确认（例如构建配置）不会被写回旧备份或示例数据。
      </div>

      <!-- 逐条核对结果 -->
      <div v-if="preview" class="recovery-preview" data-testid="recovery-preview">
        <div class="recovery-summary-row">
          <span class="recovery-chip restored" data-testid="recovery-summary-restored">
            已恢复候选 {{ preview.summary.restored }}
          </span>
          <span class="recovery-chip review" data-testid="recovery-summary-review">
            仍需复核 {{ preview.summary.review }}
          </span>
          <span class="recovery-chip identical">内容一致 {{ preview.summary.identical }}</span>
          <span class="recovery-chip live-only" data-testid="recovery-summary-live-only">
            备份外当前记录保留 {{ preview.liveOnly.length }}
          </span>
        </div>

        <div v-if="preview.records.some((r) => r.verdict === 'restored')" class="recovery-group">
          <h4>哪些原记录可以恢复（备份中有、当前页面缺失）</h4>
          <ul class="recovery-record-list" data-testid="recovery-restored-list">
            <li
              v-for="record in preview.records.filter((r) => r.verdict === 'restored')"
              :key="`restored-${record.id}`"
              class="recovery-record-item"
              data-testid="recovery-restored-row"
              :data-row-id="record.id"
            >
              <span class="recovery-record-title">{{ record.title }}</span>
              <span class="recovery-record-status">{{ record.status }}</span>
              <span class="recovery-verdict restored">已恢复</span>
            </li>
          </ul>
        </div>

        <div v-if="preview.records.some((r) => r.verdict === 'review')" class="recovery-group">
          <h4>哪些记录仍需要复核（备份与当前实际数据不一致）</h4>
          <ul class="recovery-record-list" data-testid="recovery-review-list">
            <li
              v-for="record in preview.records.filter((r) => r.verdict === 'review')"
              :key="`review-${record.id}`"
              class="recovery-record-item review-item"
              data-testid="recovery-review-row"
              :data-row-id="record.id"
            >
              <div class="recovery-record-main">
                <span class="recovery-record-title">{{ record.title }}</span>
                <span class="recovery-record-status">当前：{{ record.status }}</span>
                <span class="recovery-record-status backup">备份：{{ record.backup?.status ?? '未知' }}</span>
                <span class="recovery-verdict review">待复核</span>
                <p class="recovery-record-reason">{{ record.reason }}</p>
              </div>
              <div class="recovery-record-actions">
                <button
                  type="button"
                  class="btn small primary"
                  :data-testid="`review-keep-${record.id}`"
                  @click="resolveRecord(record, 'keep-live')"
                >
                  保留当前记录
                </button>
                <button
                  type="button"
                  class="btn small"
                  :data-testid="`review-use-backup-${record.id}`"
                  @click="resolveRecord(record, 'use-backup')"
                >
                  采用备份版本
                </button>
              </div>
            </li>
          </ul>
          <div class="recovery-review-bulk">
            <button class="btn small ghost" type="button" data-testid="recovery-resolve-all" @click="resolveAll">
              全部保留当前版本并完成复核
            </button>
          </div>
        </div>

        <details v-if="preview.records.some((r) => r.verdict === 'identical')" class="recovery-group identical-group">
          <summary>查看 {{ preview.summary.identical }} 条与备份一致的记录</summary>
          <ul class="recovery-record-list">
            <li
              v-for="record in preview.records.filter((r) => r.verdict === 'identical')"
              :key="`same-${record.id}`"
              class="recovery-record-item"
            >
              <span class="recovery-record-title">{{ record.title }}</span>
              <span class="recovery-record-status">{{ record.status }}</span>
              <span class="recovery-verdict identical">一致</span>
            </li>
          </ul>
        </details>

        <div v-if="preview.liveOnly.length" class="recovery-group">
          <details>
            <summary>当前工作台中备份之外的 {{ preview.liveOnly.length }} 条记录（恢复时原样保留）</summary>
            <ul class="recovery-record-list" data-testid="recovery-live-only-list">
              <li v-for="record in preview.liveOnly" :key="`live-${record.id}`" class="recovery-record-item">
                <span class="recovery-record-title">{{ record.title }}</span>
                <span class="recovery-record-status">{{ record.status }}</span>
                <span class="recovery-verdict live-only">保留</span>
              </li>
            </ul>
          </details>
        </div>

        <div class="recovery-restore-actions">
          <button
            type="button"
            class="btn primary"
            data-testid="recovery-restore"
            :disabled="busy || !selectedId"
            @click="restore('keep-live')"
          >
            {{ busy ? '恢复中…' : '按核对结果合并恢复（保留当前较新记录）' }}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="recovery-restore-backup"
            :disabled="busy || !selectedId"
            @click="restore('use-backup')"
          >
            全部采用该备份版本
          </button>
          <button
            v-if="marks.length"
            type="button"
            class="btn ghost small"
            data-testid="recovery-clear-marks"
            @click="clearMarks"
          >
            清除核对标记
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import {
  clearRecoveryMarksAction,
  importRecoveryBackupFile,
  moduleMeta,
  previewModuleBackup,
  recoveryBackups,
  recoveryMarks,
  resolveAllRecoveryReviews,
  resolveRecoveryRow,
  restoreModuleBackupAction,
  getModuleRecovery,
  refreshRecoveryStore,
  subscribeStore,
  type BackupCandidate,
  type BackupPreview,
  type ConflictPolicy,
  type ModuleStatus,
  type RecoveryMark,
  type RecordReconcile,
} from '@/api/local-service'
import { formatTimestamp } from '@/data/local-store'

const props = withDefaults(defineProps<{ moduleKey: string; forceVisible?: boolean }>(), {
  forceVisible: false,
})
const meta = moduleMeta(props.moduleKey)

const status = ref<ModuleStatus | null>(null)
const candidates = ref<BackupCandidate[]>([])
const selectedId = ref('')
const preview = ref<BackupPreview | null>(null)
const marks = ref<RecoveryMark[]>([])
const resultMessage = ref('')
const fileError = ref('')
const busy = ref(false)
const collapsed = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)

let unsubscribe: (() => void) | null = null

const stateLabel = computed(() => {
  switch (status.value?.state) {
    case 'unreadable':
      return '资料暂时不可读'
    case 'salvaged':
      return '已抢救待核对'
    case 'live':
      return marks.value.length ? '恢复核对中' : '数据正常'
    case 'seed-default':
      return '示例默认数据'
    case 'fresh-seed':
      return '全新工作台'
    default:
      return '状态未知'
  }
})

const visible = computed(() => {
  if (props.forceVisible) return true
  const stateName = status.value?.state
  return stateName === 'unreadable' || stateName === 'salvaged' || marks.value.length > 0
})

const description = computed(() => {
  const stateName = status.value?.state
  if (stateName === 'unreadable') {
    return `检测到「${meta.name}」在本机浏览器中留有已登记资料的痕迹，但当前内容无法直接读取${
      status.value?.reason ? `：${status.value.reason}` : ''
    }。系统不会用示例数据覆盖它，损坏原文已隔离保留。请选择备份逐条核对后恢复；未恢复的记录不会被当成真实空表要求重新登记，左侧导航中的其它业务模块仍可进入办理。`
  }
  if (stateName === 'salvaged') {
    return `主数据整体损坏，已从原始文本中抢救出「${meta.name}」记录（见下方来源）。请核对记录范围与状态后写回；如有更完整或时间更近的备份，可切换候选。`
  }
  return `以下是「${meta.name}」的恢复核对记录：绿色为备份中有、当前缺失、将被恢复的原记录；黄色为与当前实际数据不一致、需要人工复核的记录。`
})

function loadPreview(candidateId: string): void {
  if (!candidateId) {
    preview.value = null
    return
  }
  try {
    preview.value = previewModuleBackup(candidateId, props.moduleKey)
    fileError.value = ''
  } catch (error) {
    preview.value = null
    fileError.value = error instanceof Error ? error.message : '备份预览失败'
  }
}

function refresh(): void {
  status.value = getModuleRecovery(props.moduleKey)
  marks.value = recoveryMarks(props.moduleKey)
  const all = recoveryBackups()
  candidates.value = all.filter((candidate) => Object.prototype.hasOwnProperty.call(candidate.data, props.moduleKey))
  if (!selectedId.value || !candidates.value.some((candidate) => candidate.id === selectedId.value)) {
    selectedId.value = candidates.value[0]?.id ?? ''
  }
  loadPreview(selectedId.value)
}

/** 手动重新读取：先强制刷新磁盘状态（会广播给所有视图），再刷新本面板。 */
function reread(): void {
  fileError.value = ''
  refreshRecoveryStore()
  refresh()
}

function selectCandidate(candidate: BackupCandidate): void {
  selectedId.value = candidate.id
  resultMessage.value = ''
  fileError.value = ''
  loadPreview(candidate.id)
}

function openFilePicker(): void {
  fileInputRef.value?.click()
}

async function onFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  try {
    const text = await file.text()
    const candidate = importRecoveryBackupFile(file.name, text)
    resultMessage.value = ''
    selectedId.value = candidate.id
    refresh()
    loadPreview(candidate.id)
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : '备份文件读取失败'
  } finally {
    input.value = ''
  }
}

function restore(policy: ConflictPolicy): void {
  if (!selectedId.value || busy.value) return
  busy.value = true
  fileError.value = ''
  try {
    const result = restoreModuleBackupAction(selectedId.value, props.moduleKey, policy)
    resultMessage.value = result.message
    collapsed.value = false
    refresh()
  } catch (error) {
    fileError.value = error instanceof Error ? error.message : '恢复失败'
  } finally {
    busy.value = false
  }
}

function resolveRecord(record: RecordReconcile, decision: 'keep-live' | 'use-backup'): void {
  const result = resolveRecoveryRow(props.moduleKey, record.id, decision)
  if (!result.ok) {
    fileError.value = result.message
    return
  }
  resultMessage.value = result.message
  refresh()
}

function resolveAll(): void {
  const count = resolveAllRecoveryReviews(props.moduleKey)
  resultMessage.value = count > 0 ? `已确认保留当前版本，${count} 条待复核记录全部完成复核` : '当前没有待复核记录'
  refresh()
}

function clearMarks(): void {
  clearRecoveryMarksAction(props.moduleKey)
  resultMessage.value = '已清除本模块的恢复核对标记（业务记录未改动）'
  refresh()
}

onMounted(() => {
  refresh()
  unsubscribe = subscribeStore(() => {
    refresh()
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})
</script>
