import { MODULE_BY_KEY } from '@/data/modules'
import {
  addBackupFile,
  allRows,
  getModuleStatus,
  getRecoveryMarks,
  getStoreStatus,
  listBackupCandidates,
  listRows,
  previewBackup,
  recordConfirmation,
  resolveAllReviewMarks,
  resolveRecoveryRecord,
  clearRecoveryMarks,
  refreshStore,
  resetRows,
  restoreModuleBackup,
  saveRows,
  subscribeStore,
  type BackupCandidate,
  type BackupPreview,
  type ConflictPolicy,
  type ModuleStatus,
  type RecordReconcile,
  type RecoveryMark,
  type RestoreResult,
  type StoreStatus,
} from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'

// 恢复相关类型统一从数据层转出，共享页面只依赖 local-service。
export type {
  BackupCandidate,
  BackupPreview,
  ConflictPolicy,
  ModuleStatus,
  RecordReconcile,
  RecoveryMark,
  RestoreResult,
  StoreStatus,
}

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  if (target === '已确认') {
    // 记录确认时刻，恢复核对时可判断备份是否早于另一个窗口的最新确认。
    recordConfirmation(key, id)
  }
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      key: meta.key,
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}

// ===== JSON 导出与导入 =====
export function exportAllToJSON(): string {
  return JSON.stringify(allRows(), null, 2)
}
export function downloadAllJSON(): void {
  const content = exportAllToJSON()
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a'); a.href = url; a.download = 'build-trace-desk-export.json'
  document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url)
}
export type ImportResult = { ok: boolean; message: string; imported: number; skipped: number }
export function importFromJSON(jsonString: string, overwrite = false): ImportResult {
  let parsed: unknown
  try { parsed = JSON.parse(jsonString) } catch { return { ok: false, message: 'JSON 解析失败', imported: 0, skipped: 0 } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, message: '格式异常', imported: 0, skipped: 0 }
  const data = parsed as Record<string, unknown[]>; let imported = 0; let skipped = 0
  for (const [key, entries] of Object.entries(data)) {
    if (!MODULE_BY_KEY.has(key)) { skipped += (entries as unknown[]).length; continue }
    if (!Array.isArray(entries)) { skipped++; continue }
    const existing = overwrite ? [] : listRows(key); const valid: EntryRow[] = []
    for (const entry of entries) { if (entry && typeof entry === 'object' && 'id' in entry) { valid.push(entry as EntryRow); imported++ } else skipped++ }
    saveRows(key, overwrite ? valid : [...existing, ...valid])
  }
  return { ok: true, message: `导入成功${imported}条，跳过${skipped}条`, imported, skipped }
}
// ===== 批量操作 =====
export function batchConfirm(key: string): { processed: number; failed: number; errors: string[] } {
  const rows = listRows(key).filter(r => r.status === '待确认'); let p = 0, f = 0; const errors: string[] = []
  for (const row of rows) { const r = runAction(key, Number(row.id), '提交确认'); r.ok ? p++ : (f++, errors.push(`ID ${row.id}: ${r.message}`)) }
  return { processed: p, failed: f, errors }
}
export function batchRollback(key: string): { processed: number; failed: number; errors: string[] } {
  const rows = listRows(key).filter(r => r.status === '已确认'); let p = 0, f = 0; const errors: string[] = []
  for (const row of rows) { const r = runAction(key, Number(row.id), '撤回记录'); r.ok ? p++ : (f++, errors.push(`ID ${row.id}: ${r.message}`)) }
  return { processed: p, failed: f, errors }
}
export function cleanDrafts(key: string): { removed: number } {
  const r = listRows(key); saveRows(key, r.filter(row => row.status !== '草稿')); return { removed: r.filter(row => row.status === '草稿').length }
}
// ===== 跨模块综合报告 =====
export type CrossModuleReport = { moduleStats: { key: string; name: string; total: number; confirmed: number; pending: number; abnormal: number }[]; totalEntries: number; totalConfirmed: number; totalPending: number; totalAbnormal: number; overallHealth: string }
export function generateCrossModuleReport(): CrossModuleReport {
  const rows = allRows(); const ms: CrossModuleReport['moduleStats'] = []
  let te = 0, tc = 0, tp = 0, ta = 0
  for (const [, meta] of MODULE_BY_KEY) {
    const e = rows[meta.key] ?? []; const c = e.filter(r => r.status === '已确认').length
    te += e.length; tc += c; tp += e.filter(r => r.pending).length; ta += e.filter(r => r.abnormal).length
    ms.push({ key: meta.key, name: meta.name, total: e.length, confirmed: c, pending: e.filter(r => r.pending).length, abnormal: e.filter(r => r.abnormal).length })
  }
  const ar = te > 0 ? ta / te : 0; const cr = te > 0 ? tc / te : 0
  let oh = '良好'; if (ar > 0.2) oh = '严重异常'; else if (ar > 0.1 || cr < 0.5) oh = '需关注'; else if (cr < 0.8) oh = '一般'
  return { moduleStats: ms, totalEntries: te, totalConfirmed: tc, totalPending: tp, totalAbnormal: ta, overallHealth: oh }
}
// ===== 跨模块安全关联操作 =====
export function confirmDepAndCheckVuln(depId: number): ActionResult {
  const r = runAction('dep', depId, '确认清单'); if (!r.ok) return r
  const depRows = listRows('dep'); const d = depRows.find(dr => Number(dr.id) === depId)
  if (!d) return { ok: true, message: '依赖清单已确认' }
  const pkg = String(d['包名'] ?? ''); const vulnRows = listRows('vuln')
  const related = vulnRows.filter(v => String(v['受影响包'] ?? '') === pkg && v.status !== '已撤回')
  return { ok: true, message: `依赖清单已确认，发现${related.length}条关联漏洞记录` }
}

// ===== 异常入口：工作台数据恢复与逐条核对 =====
// 共享页面只通过以下函数读取恢复状态、预览备份、执行冲突安全的恢复。

/** 整个工作台的存储健康状态（区分全新工作台 / 正常 / 部分模块不可读 / 主数据损坏）。 */
export function getRecoveryStatus(): StoreStatus {
  return getStoreStatus()
}

/** 单个业务模块的资料状态；unreadable 时页面必须走恢复入口而不是渲染空表。 */
export function getModuleRecovery(key: string): ModuleStatus {
  return getModuleStatus(key)
}

/** 扫描到的全部备份候选（自动备份、浏览器中其它备份键、抢救结果、会话内文件备份）。 */
export function recoveryBackups(): BackupCandidate[] {
  return listBackupCandidates()
}

/** 预览某个备份对指定模块的逐条核对结果（已恢复 / 一致 / 待复核）。 */
export function previewModuleBackup(candidateId: string, key: string): BackupPreview {
  return previewBackup(candidateId, key)
}

/**
 * 执行恢复。默认 keep-live：备份中缺失的记录写回（已恢复），
 * 与当前记录冲突且当前较新的记录保留当前版本并标记待复核，绝不覆盖其它模块。
 */
export function restoreModuleBackupAction(
  candidateId: string,
  key: string,
  policy: ConflictPolicy = 'keep-live',
): RestoreResult {
  return restoreModuleBackup(candidateId, key, policy)
}

/** 编辑对单条待复核记录的处置。 */
export function resolveRecoveryRow(
  key: string,
  rowId: number,
  decision: 'keep-live' | 'use-backup',
): ActionResult {
  return resolveRecoveryRecord(key, rowId, decision)
}

/** 一键把当前模块所有待复核标记确认为「保留当前记录」。 */
export function resolveAllRecoveryReviews(key: string): number {
  return resolveAllReviewMarks(key)
}

/** 读取恢复标记（可按模块过滤），用于表格行上的「已恢复 / 待复核」角标。 */
export function recoveryMarks(key?: string): RecoveryMark[] {
  return getRecoveryMarks(key)
}

/** 清除模块的恢复核对标记（仅清标记，不动业务记录）。 */
export function clearRecoveryMarksAction(key?: string): number {
  return clearRecoveryMarks(key)
}

/** 导入用户选择的备份文件文本作为候选。 */
export function importRecoveryBackupFile(name: string, text: string): BackupCandidate {
  return addBackupFile(name, text)
}

/** 订阅其它窗口写入 / 存储损坏恢复完成事件，视图据此原地刷新，不做整页重载。 */
export { subscribeStore }

/** 强制从 localStorage 重新加载工作台状态（「重新读取本机数据」按钮使用）。 */
export function refreshRecoveryStore(): StoreStatus {
  return refreshStore()
}
