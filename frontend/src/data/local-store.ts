import { SEED_ROWS } from './seed'
import { MODULE_BY_KEY } from './modules'
import type { EntryRow } from './types'

/**
 * 本地持久化与异常恢复核心。
 *
 * 设计原则：
 * 1. 只有「存储键不存在」（全新工作台）才播种示例数据；已存在的原始数据即使损坏，
 *    也绝不允许用示例数据直接覆盖——损坏原文会先隔离（quarantine）保留证据。
 * 2. 主数据是一个扁平的 `Record<moduleKey, EntryRow[]>`（与历史格式完全兼容），
 *    但读取时逐模块校验：某个模块槽位损坏不影响其它模块继续办理。
 * 3. 每次落盘前以 localStorage 中的最新文档为基底做读-改-写，跨窗口（storage 事件）
 *    同步缓存；恢复备份时按模块作用域合并，绝不把旧备份里的其它模块（例如另一个窗口
 *    刚刚确认的构建配置）写回去。
 * 4. 自动维护「写入前正常数据备份」，并扫描本机所有疑似备份键；备份与当前记录逐条
 *    核对，区分「已恢复」「一致」「仍需复核」。
 */

// 主数据键保持不变（README 中约定的清库入口）。
export const STORAGE_KEY = 'build-trace-desk:entries'
const META_KEY = 'build-trace-desk:meta'
const AUTO_BACKUP_KEY = 'build-trace-desk:backup'
const QUARANTINE_KEY = 'build-trace-desk:quarantine'
const MARKS_KEY = 'build-trace-desk:recovery-marks'

const QUARANTINE_LIMIT = 10
const QUARANTINE_RAW_LIMIT = 200_000
const MARKS_LIMIT = 300

/* ============================== 基础工具 ============================== */

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function nowMs(): number {
  return Date.now()
}

function hashText(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (`0000000${(hash >>> 0).toString(16)}`).slice(-8)
}

function getStorage(): Storage | null {
  try {
    const globalStore = (globalThis as { localStorage?: Storage }).localStorage
    if (globalStore) return globalStore
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    // 隐私模式或存储被禁用时退化为内存模式。
  }
  return null
}

function readJSON<T>(key: string, fallback: T): T {
  const store = getStorage()
  const raw = store?.getItem(key)
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    getStorage()?.setItem(key, JSON.stringify(value))
  } catch {
    // 配额满等情况不阻断业务动作。
  }
}

export function formatTimestamp(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '时间未知'
  try {
    return new Date(ts).toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return new Date(ts).toISOString()
  }
}

/* ============================== 行校验 ============================== */

/** 把任意存储值清洗成 EntryRow[]；无法识别的元素计数丢弃而不是让整页崩溃。 */
export function sanitizeRows(input: unknown): { rows: EntryRow[]; dropped: number } {
  if (!Array.isArray(input)) return { rows: [], dropped: 0 }
  const rows: EntryRow[] = []
  let dropped = 0
  input.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      dropped += 1
      return
    }
    const raw = item as Record<string, unknown>
    const numericId = Number(raw.id)
    const id = Number.isFinite(numericId) && numericId > 0 ? Math.floor(numericId) : 900_000 + index + 1
    const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status : '草稿'
    const pending =
      typeof raw.pending === 'boolean'
        ? raw.pending
        : status === '草稿' || status === '待确认'
    const abnormal = typeof raw.abnormal === 'boolean' ? raw.abnormal : false
    rows.push({
      ...(raw as Record<string, string | number | boolean>),
      id,
      status,
      pending,
      abnormal,
    })
  })
  return { rows, dropped }
}

function sameRow(a: EntryRow, b: EntryRow): boolean {
  const keysA = Object.keys(a).sort()
  const keysB = Object.keys(b).sort()
  if (keysA.length !== keysB.length) return false
  return keysA.every((key, index) => {
    if (keysB[index] !== key) return false
    return String(a[key]) === String(b[key])
  })
}

function rowTitle(moduleKey: string, row: EntryRow): string {
  const meta = MODULE_BY_KEY.get(moduleKey)
  const firstField = meta?.fields[0] ?? 'id'
  const title = row[firstField]
  return title === undefined || title === null || title === '' ? `#${row.id}` : String(title)
}

/* ============================== 元数据 / 隔离区 / 复核标记 ============================== */

type ModuleMetaInfo = { updatedAt: number; revision: number }
type MetaDoc = {
  version: number
  modules: Record<string, ModuleMetaInfo>
  confirmTimes: Record<string, number>
}

function readMeta(): MetaDoc {
  const fallback: MetaDoc = { version: 1, modules: {}, confirmTimes: {} }
  const parsed = readJSON<Partial<MetaDoc> | null>(META_KEY, null)
  if (!parsed || typeof parsed !== 'object') return fallback
  return {
    version: parsed.version ?? 1,
    modules: parsed.modules && typeof parsed.modules === 'object' ? parsed.modules : {},
    confirmTimes:
      parsed.confirmTimes && typeof parsed.confirmTimes === 'object' ? parsed.confirmTimes : {},
  }
}

function touchMeta(keys: string[]): MetaDoc {
  const meta = readMeta()
  const timestamp = nowMs()
  for (const key of keys) {
    const previous = meta.modules[key]
    meta.modules[key] = { updatedAt: timestamp, revision: (previous?.revision ?? 0) + 1 }
  }
  writeJSON(META_KEY, meta)
  return meta
}

/** 状态流转到「已确认」时记录确认时刻，用于判断备份是否早于最新确认。 */
export function recordConfirmation(moduleKey: string, rowId: number): void {
  const meta = readMeta()
  meta.confirmTimes[`${moduleKey}:${rowId}`] = nowMs()
  writeJSON(META_KEY, meta)
}

type QuarantineEntry = {
  fp: string
  at: string
  scope: 'blob' | 'module'
  moduleKey?: string
  reason: string
  raw: string
}

function quarantine(entry: Omit<QuarantineEntry, 'at' | 'fp'>): void {
  // 同一损坏原文只隔离一次：多个窗口 / 多次重读不会互相触发隔离写入风暴。
  const fingerprint = hashText(`${entry.scope}|${entry.moduleKey ?? ''}|${entry.reason}|${entry.raw}`)
  const list = readJSON<QuarantineEntry[]>(QUARANTINE_KEY, [])
  if (list.some((item) => item.fp === fingerprint)) return
  const raw =
    entry.raw.length > QUARANTINE_RAW_LIMIT
      ? `${entry.raw.slice(0, QUARANTINE_RAW_LIMIT)}\n…[损坏原文过长，已截断保留]`
      : entry.raw
  list.unshift({ fp: fingerprint, at: new Date(nowMs()).toISOString(), ...entry, raw })
  writeJSON(QUARANTINE_KEY, list.slice(0, QUARANTINE_LIMIT))
}

export type RecoveryMarkState = 'restored' | 'review' | 'resolved'

export type RecoveryMark = {
  id: string
  moduleKey: string
  rowId: number
  state: RecoveryMarkState
  candidateId?: string
  at: number
  detail?: string
}

function markId(moduleKey: string, rowId: number): string {
  return `${moduleKey}:${rowId}`
}

function readMarks(): RecoveryMark[] {
  return readJSON<RecoveryMark[]>(MARKS_KEY, [])
}

function persistMarks(marks: RecoveryMark[]): void {
  writeJSON(MARKS_KEY, marks.slice(-MARKS_LIMIT))
}

function upsertMark(marks: RecoveryMark[], mark: RecoveryMark): RecoveryMark[] {
  const index = marks.findIndex((item) => item.id === mark.id)
  if (index >= 0) marks[index] = mark
  else marks.push(mark)
  return marks
}

/* ============================== 损坏文本抢救 ============================== */

type BalancedSlice = { text: string; end: number }

/** 扫描从 openIndex（指向 `[` 或 `{`）开始的平衡括号片段，尊重字符串与转义。 */
function scanBalanced(raw: string, openIndex: number, open: '[' | '{', close: ']' | '}'): BalancedSlice | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = openIndex; i < raw.length; i += 1) {
    const char = raw[i]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === open) {
      depth += 1
    } else if (char === close) {
      depth -= 1
      if (depth === 0) return { text: raw.slice(openIndex, i + 1), end: i }
    }
  }
  return null
}

/** 数组整体无法解析时，逐个抢救其中完整的对象元素。 */
function extractCompleteObjects(raw: string, arrayOpenIndex: number): unknown[] {
  const objects: unknown[] = []
  let i = arrayOpenIndex + 1
  while (i < raw.length) {
    while (i < raw.length && raw[i] !== '{') i += 1
    if (i >= raw.length) break
    const balanced = scanBalanced(raw, i, '{', '}')
    if (!balanced) break
    try {
      objects.push(JSON.parse(balanced.text))
    } catch {
      // 跳过无法解析的单个元素继续抢救后面的记录。
    }
    i = balanced.end + 1
  }
  return objects
}

function extractArrayForKey(raw: string, key: string): EntryRow[] | null {
  const marker = `"${key}"`
  let cursor = raw.indexOf(marker)
  while (cursor >= 0) {
    let i = cursor + marker.length
    while (i < raw.length && /\s/.test(raw[i])) i += 1
    if (raw[i] === ':') {
      i += 1
      while (i < raw.length && /\s/.test(raw[i])) i += 1
      if (raw[i] === '[') {
        const whole = scanBalanced(raw, i, '[', ']')
        if (whole) {
          try {
            const { rows } = sanitizeRows(JSON.parse(whole.text))
            if (rows.length) return rows
          } catch {
            // 数组内部有损坏元素，退化为逐对象抢救。
          }
        }
        const elementRows = sanitizeRows(extractCompleteObjects(raw, i)).rows
        if (elementRows.length) return elementRows
      }
    }
    cursor = raw.indexOf(marker, cursor + 1)
  }
  return null
}

/** 主 JSON 整体语法损坏时，按模块键尽量捞回完整记录。 */
export function salvageModuleArrays(raw: string): Record<string, EntryRow[]> {
  const result: Record<string, EntryRow[]> = {}
  for (const meta of MODULE_BY_KEY.values()) {
    const rows = extractArrayForKey(raw, meta.key)
    if (rows && rows.length > 0) result[meta.key] = rows
  }
  return result
}

/* ============================== 备份候选 ============================== */

export type CandidateSource = 'auto' | 'storage' | 'file' | 'salvage'

export interface BackupCandidate {
  id: string
  source: CandidateSource
  sourceLabel: string
  storageKey?: string
  savedAt: number | null
  label: string
  /** 已按模块清洗过的备份数据（只保留已知模块）。 */
  data: Record<string, EntryRow[]>
  counts: Record<string, number>
  confirmedCounts: Record<string, number>
  hash: string
}

function parseTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

function looksLikeModuleMap(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).some((key) => MODULE_BY_KEY.has(key) && Array.isArray(record[key]))
}

function buildCandidate(input: {
  source: CandidateSource
  sourceLabel: string
  storageKey?: string
  savedAt: number | null
  label: string
  rawData: Record<string, unknown>
}): BackupCandidate {
  const data: Record<string, EntryRow[]> = {}
  const counts: Record<string, number> = {}
  const confirmedCounts: Record<string, number> = {}
  for (const [key, value] of Object.entries(input.rawData)) {
    if (!MODULE_BY_KEY.has(key)) continue
    const { rows } = sanitizeRows(value)
    data[key] = rows
    counts[key] = rows.length
    confirmedCounts[key] = rows.filter((row) => row.status === '已确认').length
  }
  const hash = hashText(JSON.stringify(data))
  const id = `${input.source}:${input.storageKey ?? 'memory'}:${hash}`
  return {
    id,
    source: input.source,
    sourceLabel: input.sourceLabel,
    storageKey: input.storageKey,
    savedAt: input.savedAt,
    label: input.label,
    data,
    counts,
    confirmedCounts,
    hash,
  }
}

function candidateFromStoredValue(storageKey: string, value: unknown): BackupCandidate | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const envelope = value as Record<string, unknown>
    const embedded = envelope.data ?? envelope.snapshot ?? envelope.rows
    if (looksLikeModuleMap(embedded)) {
      return buildCandidate({
        source: storageKey === AUTO_BACKUP_KEY ? 'auto' : 'storage',
        sourceLabel: storageKey === AUTO_BACKUP_KEY ? '写入前自动备份' : `浏览器本地备份键 ${storageKey}`,
        storageKey,
        savedAt: parseTime(envelope.savedAt ?? envelope.updatedAt ?? envelope.at ?? envelope.timestamp),
        label: typeof envelope.label === 'string' && envelope.label ? envelope.label : `备份（${storageKey}）`,
        rawData: embedded,
      })
    }
    if (looksLikeModuleMap(value)) {
      return buildCandidate({
        source: 'storage',
        sourceLabel: `浏览器本地数据（${storageKey}）`,
        storageKey,
        savedAt: parseTime(envelope.savedAt ?? envelope.updatedAt ?? envelope.at),
        label: `本地备份（${storageKey}）`,
        rawData: value,
      })
    }
  }
  if (Array.isArray(value)) {
    // 备份历史数组：[{ savedAt, data }, ...]
    for (const item of value) {
      const candidate = candidateFromStoredValue(storageKey, item)
      if (candidate) return candidate
    }
  }
  return null
}

const INTERNAL_KEYS = new Set([STORAGE_KEY, META_KEY, QUARANTINE_KEY, MARKS_KEY])
let fileCandidates: BackupCandidate[] = []

function scanStorageCandidates(): BackupCandidate[] {
  const store = getStorage()
  if (!store) return []
  const found: BackupCandidate[] = []
  for (let i = 0; i < store.length; i += 1) {
    const key = store.key(i)
    if (!key || INTERNAL_KEYS.has(key)) continue
    // 只扫描看起来与备份/快照相关、或内容本身就是模块映射的键，避免误收无关存储。
    const raw = store.getItem(key)
    if (raw === null) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    const isBackupNamed = /backup|snapshot|备份|恢复/i.test(key)
    if (!isBackupNamed && !looksLikeModuleMap(parsed)) continue
    const candidate = candidateFromStoredValue(key, parsed)
    if (candidate) found.push(candidate)
  }
  return found
}

/* ============================== 运行时状态 ============================== */

export type ModuleReadState =
  | 'fresh-seed' // 全新工作台首次播种的示例
  | 'live' // 主数据中真实可读的模块记录
  | 'seed-default' // 已有主数据但缺少该模块键，按约定展示示例默认
  | 'salvaged' // 主数据损坏，从原文抢救出的记录
  | 'unreadable' // 有数据痕迹但暂时无法读取

export interface ModuleStatus {
  key: string
  state: ModuleReadState
  readable: boolean
  count: number
  reason?: string
  damagedDropped: number
  updatedAt: number | null
  revision: number
}

export type WorkspaceHealth = 'fresh' | 'healthy' | 'degraded' | 'corrupt'

export interface StoreStatus {
  health: WorkspaceHealth
  primaryPresent: boolean
  primaryParsed: boolean
  parseError?: string
  modules: Record<string, ModuleStatus>
  unreadableKeys: string[]
  lastReadAt: number
  crossTabSupported: boolean
}

interface CacheState {
  loaded: boolean
  status: StoreStatus
  readRows: Record<string, EntryRow[]>
  doc: Record<string, unknown> | null
  raw: string | null
  candidates: BackupCandidate[]
  candidateById: Map<string, BackupCandidate>
  marks: RecoveryMark[]
}

function initialStatus(): StoreStatus {
  return {
    health: 'fresh',
    primaryPresent: false,
    primaryParsed: true,
    modules: {},
    unreadableKeys: [],
    lastReadAt: 0,
    crossTabSupported: typeof window !== 'undefined' && typeof window.addEventListener === 'function',
  }
}

let state: CacheState = {
  loaded: false,
  status: initialStatus(),
  readRows: {},
  doc: null,
  raw: null,
  candidates: [],
  candidateById: new Map(),
  marks: [],
}

/* ============================== 加载与分类 ============================== */

function moduleStatusFromMeta(
  key: string,
  stateName: ModuleReadState,
  rows: EntryRow[],
  meta: MetaDoc,
  extra?: Partial<ModuleStatus>,
): ModuleStatus {
  const info = meta.modules[key]
  return {
    key,
    state: stateName,
    readable: stateName !== 'unreadable',
    count: rows.length,
    damagedDropped: 0,
    updatedAt: info?.updatedAt ?? null,
    revision: info?.revision ?? 0,
    ...extra,
  }
}

function loadFromStorage(): CacheState {
  const store = getStorage()
  const raw = store ? store.getItem(STORAGE_KEY) : null
  const meta = readMeta()
  const marks = readMarks()
  const readRows: Record<string, EntryRow[]> = {}
  const moduleStatuses: Record<string, ModuleStatus> = {}
  const unreadableKeys: string[] = []

  let health: WorkspaceHealth = 'healthy'
  let primaryParsed = true
  let parseError: string | undefined
  let doc: Record<string, unknown> | null = null

  if (raw === null) {
    // 存储键不存在：这是「确实没有记录的工作台」，按产品约定播种示例并落盘。
    const seed = clone(SEED_ROWS)
    try {
      store?.setItem(STORAGE_KEY, JSON.stringify(seed))
    } catch {
      // 存储不可用时仅保留内存态。
    }
    for (const moduleMeta of MODULE_BY_KEY.values()) {
      const rows = clone(seed[moduleMeta.key] ?? [])
      readRows[moduleMeta.key] = rows
      moduleStatuses[moduleMeta.key] = moduleStatusFromMeta(moduleMeta.key, 'fresh-seed', rows, meta)
    }
    health = 'fresh'
    doc = seed
  } else {
    const parsed = parseDocument(raw)
    if (!parsed.ok) {
      primaryParsed = false
      parseError = parsed.error
      health = 'corrupt'
      quarantine({ scope: 'blob', reason: `主数据 JSON 无法解析：${parsed.error}`, raw })
      const salvaged = salvageModuleArrays(raw)
      for (const moduleMeta of MODULE_BY_KEY.values()) {
        const salvagedRows = salvaged[moduleMeta.key]
        if (salvagedRows && salvagedRows.length > 0) {
          readRows[moduleMeta.key] = salvagedRows
          moduleStatuses[moduleMeta.key] = moduleStatusFromMeta(
            moduleMeta.key,
            'salvaged',
            salvagedRows,
            meta,
            { reason: `主数据损坏（${parsed.error}），以下记录为从原文抢救读取，等待核对恢复` },
          )
        } else {
          readRows[moduleMeta.key] = []
          moduleStatuses[moduleMeta.key] = moduleStatusFromMeta(moduleMeta.key, 'unreadable', [], meta, {
            reason: `主数据损坏且未能抢救出记录：${parsed.error}`,
          })
          unreadableKeys.push(moduleMeta.key)
        }
      }
    } else {
      doc = parsed.doc
      for (const moduleMeta of MODULE_BY_KEY.values()) {
        const key = moduleMeta.key
        const value = doc[key]
        if (value === undefined) {
          // 已有工作台但缺少该模块槽位：展示示例默认，绝不能把其它损坏模块也替换成示例。
          const seedRows = clone(SEED_ROWS[key] ?? [])
          readRows[key] = seedRows
          moduleStatuses[key] = moduleStatusFromMeta(key, 'seed-default', seedRows, meta)
          continue
        }
        if (Array.isArray(value)) {
          const { rows, dropped } = sanitizeRows(value)
          readRows[key] = rows
          moduleStatuses[key] = moduleStatusFromMeta(key, 'live', rows, meta, {
            damagedDropped: dropped,
            reason: dropped > 0 ? `有 ${dropped} 条格式异常的元素已跳过` : undefined,
          })
          continue
        }
        // 槽位存在但不是数组：可能是 JSON 字符串或 { rows: [...] } 信封，尝试救活。
        let coerced: unknown = value
        let recoverableShape = false
        if (typeof value === 'string') {
          try {
            coerced = JSON.parse(value)
          } catch {
            coerced = undefined
          }
          recoverableShape = Array.isArray(coerced)
        } else if (value && typeof value === 'object') {
          const envelopeRows = (value as Record<string, unknown>).rows
          if (Array.isArray(envelopeRows)) {
            coerced = envelopeRows
            recoverableShape = true
          }
        }
        const { rows, dropped } = sanitizeRows(coerced)
        if (recoverableShape && rows.length >= 0 && (Array.isArray(coerced) || Array.isArray((coerced as { rows?: unknown[] })?.rows))) {
          readRows[key] = rows
          moduleStatuses[key] = moduleStatusFromMeta(key, 'live', rows, meta, {
            damagedDropped: dropped,
            reason: `模块资料格式异常，已按可读取内容加载${dropped ? `（跳过 ${dropped} 条坏记录）` : ''}`,
          })
          quarantine({
            scope: 'module',
            moduleKey: key,
            reason: `模块槽位不是记录数组（${typeof value}），已尝试兼容读取`,
            raw: typeof value === 'string' ? value : safeStringify(value),
          })
        } else {
          readRows[key] = []
          const reason = `模块「${moduleMeta.name}」的资料不是记录数组，暂时无法读取`
          moduleStatuses[key] = moduleStatusFromMeta(key, 'unreadable', [], meta, { reason })
          unreadableKeys.push(key)
          quarantine({
            scope: 'module',
            moduleKey: key,
            reason,
            raw: typeof value === 'string' ? value : safeStringify(value),
          })
        }
      }
      health = unreadableKeys.length > 0 ? 'degraded' : 'healthy'
    }
  }

  const scanned = scanStorageCandidates()
  const salvageCandidate = buildSalvageCandidate(raw, primaryParsed === false)
  const candidates = dedupeCandidates([...fileCandidates, ...(salvageCandidate ? [salvageCandidate] : []), ...scanned])
  candidates.sort(compareCandidatesByTime)

  const status: StoreStatus = {
    health,
    primaryPresent: raw !== null,
    primaryParsed,
    parseError,
    modules: moduleStatuses,
    unreadableKeys,
    lastReadAt: nowMs(),
    crossTabSupported: typeof window !== 'undefined' && typeof window.addEventListener === 'function',
  }

  state = {
    loaded: true,
    status,
    readRows,
    doc,
    raw,
    candidates,
    candidateById: new Map(candidates.map((candidate) => [candidate.id, candidate])),
    marks,
  }
  return state
}

function parseDocument(raw: string): { ok: true; doc: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, doc: parsed as Record<string, unknown> }
    }
    return { ok: false, error: '存储内容不是 JSON 对象' }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'JSON 解析失败' }
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function buildSalvageCandidate(raw: string | null, primaryBroken: boolean): BackupCandidate | null {
  if (!raw || !primaryBroken) return null
  const salvaged = salvageModuleArrays(raw)
  if (Object.keys(salvaged).length === 0) return null
  return buildCandidate({
    source: 'salvage',
    sourceLabel: '从损坏主数据原文抢救',
    savedAt: null,
    label: '损坏主数据抢救结果',
    rawData: salvaged,
  })
}

function dedupeCandidates(candidates: BackupCandidate[]): BackupCandidate[] {
  const byHash = new Map<string, BackupCandidate>()
  for (const candidate of candidates) {
    const existing = byHash.get(candidate.hash)
    if (!existing || candidate.savedAt && (!existing.savedAt || candidate.savedAt > existing.savedAt)) {
      byHash.set(candidate.hash, candidate)
    }
  }
  return [...byHash.values()]
}

function compareCandidatesByTime(a: BackupCandidate, b: BackupCandidate): number {
  const ta = a.savedAt ?? -1
  const tb = b.savedAt ?? -1
  return tb - ta
}

function ensureLoaded(): CacheState {
  bindStorageEvents()
  if (!state.loaded) loadFromStorage()
  return state
}

/* ============================== 跨窗口同步 ============================== */

type StoreListener = () => void
const listeners = new Set<StoreListener>()
let storageBound = false

export function subscribeStore(listener: StoreListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emitChange(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 视图监听器异常不影响存储层。
    }
  }
}

function bindStorageEvents(): void {
  if (storageBound) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  storageBound = true
  window.addEventListener('storage', (event) => {
    if (!event.key) return
    // 只对业务数据 / 元数据 / 自动备份的跨窗口写入做重载；
    // 隔离区、复核标记等辅助键的写入不应触发重读，避免多窗口事件风暴。
    if (event.key !== STORAGE_KEY && event.key !== META_KEY && event.key !== AUTO_BACKUP_KEY) return
    try {
      loadFromStorage()
    } catch {
      // 忽略一次同步失败，下一次读取仍会重新加载。
    }
    emitChange()
  })
}

/** 强制从 localStorage 重新加载（测试与「重新读取」按钮使用）。 */
export function refreshStore(): StoreStatus {
  loadFromStorage()
  emitChange()
  return state.status
}

/* ============================== 对外读 API（保持历史签名） ============================== */

export function allRows(): Record<string, EntryRow[]> {
  return ensureLoaded().readRows
}

export function listRows(key: string): EntryRow[] {
  return ensureLoaded().readRows[key] ?? []
}

export function getStoreStatus(): StoreStatus {
  return ensureLoaded().status
}

export function getModuleStatus(key: string): ModuleStatus {
  const current = ensureLoaded()
  return (
    current.status.modules[key] ?? {
      key,
      state: 'unreadable' as ModuleReadState,
      readable: false,
      count: 0,
      reason: `未登记名为 ${key} 的业务模块`,
      damagedDropped: 0,
      updatedAt: null,
      revision: 0,
    }
  )
}

export function storageKey(): string {
  return STORAGE_KEY
}

/* ============================== 写入路径（读-改-写，跨窗口安全） ============================== */

/** 写入前为「整体结构健康」的主数据保留一份自动备份；损坏文档绝不覆盖好备份。 */
function snapshotAutoBackup(raw: string | null, doc: Record<string, unknown>): void {
  if (raw === null) return
  for (const moduleMeta of MODULE_BY_KEY.values()) {
    if (!Array.isArray(doc[moduleMeta.key])) return
  }
  const envelope = {
    kind: 'build-trace-desk-backup',
    version: 1,
    savedAt: nowMs(),
    label: '写入前自动备份',
    data: doc,
  }
  try {
    getStorage()?.setItem(AUTO_BACKUP_KEY, JSON.stringify(envelope))
  } catch {
    // 备份失败不阻断写入。
  }
}

/**
 * 统一落盘：以 localStorage 最新文档为基底替换单个模块槽位，
 * 其它模块（含其它窗口刚确认的记录）原样保留。
 */
export function saveRows(key: string, rows: EntryRow[]): void {
  const current = ensureLoaded()
  const store = getStorage()
  if (!store) {
    current.readRows[key] = rows
    if (current.doc) current.doc[key] = rows
    return
  }

  const latestRaw = store.getItem(STORAGE_KEY)
  let baseDoc: Record<string, unknown>
  if (latestRaw === null) {
    baseDoc = {}
  } else {
    const parsed = parseDocument(latestRaw)
    if (parsed.ok) {
      baseDoc = parsed.doc
    } else {
      // 磁盘主数据已损坏：先隔离原文，再以新文档继续办理，避免异常入口卡死。
      quarantine({ scope: 'blob', reason: `写入前发现主数据无法解析：${parsed.error}`, raw: latestRaw })
      baseDoc = {}
    }
  }

  snapshotAutoBackup(latestRaw, baseDoc)

  const nextDoc: Record<string, unknown> = { ...baseDoc, [key]: rows }
  store.setItem(STORAGE_KEY, JSON.stringify(nextDoc))
  const meta = touchMeta([key])

  // 同步本标签缓存。
  state.raw = store.getItem(STORAGE_KEY)
  state.doc = nextDoc
  state.readRows[key] = rows
  const info = meta.modules[key]
  const previous = state.status.modules[key]
  if (previous) {
    state.status.modules[key] = {
      ...previous,
      state: 'live',
      readable: true,
      count: rows.length,
      reason: undefined,
      damagedDropped: 0,
      updatedAt: info?.updatedAt ?? nowMs(),
      revision: info?.revision ?? previous.revision,
    }
  }
  recomputeHealth()
  emitChange()
}

function recomputeHealth(): void {
  const unreadableKeys = Object.values(state.status.modules)
    .filter((item) => item.state === 'unreadable')
    .map((item) => item.key)
  state.status.unreadableKeys = unreadableKeys
  if (!state.status.primaryParsed) {
    state.status.health = 'corrupt'
  } else {
    state.status.health = unreadableKeys.length > 0 ? 'degraded' : state.status.primaryPresent ? 'healthy' : 'fresh'
  }
  state.status.lastReadAt = nowMs()
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}

/* ============================== 备份候选与核对预览 ============================== */

export function listBackupCandidates(): BackupCandidate[] {
  // 每次列出都重新扫描：自动备份可能由本会话的写入刚生成，或由其它窗口放入。
  return loadFromStorage().candidates
}

export function getBackupCandidate(candidateId: string): BackupCandidate | undefined {
  return ensureLoaded().candidateById.get(candidateId)
}

/** 导入备份文件文本（JSON），识别自动备份信封或扁平模块映射；仅保存在当前会话候选中。 */
export function addBackupFile(name: string, text: string): BackupCandidate {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`备份文件 JSON 解析失败：${error instanceof Error ? error.message : '格式错误'}`)
  }
  const candidate = candidateFromStoredValue(`file:${name}`, parsed)
  if (!candidate) {
    throw new Error('备份文件中没有识别到任何业务模块记录')
  }
  const fileCandidate: BackupCandidate = {
    ...candidate,
    id: `file:${hashText(name + candidate.hash)}`,
    source: 'file',
    sourceLabel: `备份文件：${name}`,
    storageKey: undefined,
    label: `文件备份（${name}）`,
  }
  fileCandidates = [fileCandidate, ...fileCandidates.filter((item) => item.hash !== fileCandidate.hash)]
  loadFromStorage()
  emitChange()
  return fileCandidate
}

export type ReconcileVerdict = 'identical' | 'restored' | 'review'

export interface RecordReconcile {
  moduleKey: string
  id: number
  title: string
  status: string
  verdict: ReconcileVerdict
  reason: string
  live?: EntryRow
  backup?: EntryRow
}

export interface LiveOnlyRecord {
  id: number
  title: string
  status: string
}

export interface BackupPreview {
  candidateId: string
  moduleKey: string
  candidateLabel: string
  candidateSource: CandidateSource
  backupTime: number | null
  latestLiveTime: number | null
  latestLiveLabel: string | null
  olderThanLatestConfirmation: boolean
  records: RecordReconcile[]
  summary: { identical: number; restored: number; review: number }
  liveOnly: LiveOnlyRecord[]
}

function latestLiveSignal(meta: MetaDoc): { time: number; label: string } | null {
  let best: { time: number; label: string } | null = null
  for (const [compositeKey, time] of Object.entries(meta.confirmTimes)) {
    const moduleKey = compositeKey.slice(0, compositeKey.indexOf(':'))
    const name = MODULE_BY_KEY.get(moduleKey)?.name ?? moduleKey
    if (!best || time > best.time) best = { time, label: `${name}的确认` }
  }
  for (const [key, info] of Object.entries(meta.modules)) {
    const name = MODULE_BY_KEY.get(key)?.name ?? key
    if (!best || info.updatedAt > best.time) best = { time: info.updatedAt, label: `${name}的最近保存` }
  }
  return best
}

function buildPreview(candidate: BackupCandidate, moduleKey: string): BackupPreview {
  const current = ensureLoaded()
  const meta = readMeta()
  const liveRows = current.readRows[moduleKey] ?? []
  const backupRows = candidate.data[moduleKey] ?? []
  const liveById = new Map<number, EntryRow>()
  for (const row of liveRows) liveById.set(Number(row.id), row)
  const backupIds = new Set<number>()

  const records: RecordReconcile[] = backupRows.map((backupRow) => {
    const id = Number(backupRow.id)
    backupIds.add(id)
    const liveRow = liveById.get(id)
    if (!liveRow) {
      return {
        moduleKey,
        id,
        title: rowTitle(moduleKey, backupRow),
        status: String(backupRow.status ?? '未知'),
        verdict: 'restored',
        reason: '当前实际加载的页面中没有这条编号的记录，恢复后将从备份写回。',
        backup: backupRow,
      }
    }
    if (sameRow(liveRow, backupRow)) {
      return {
        moduleKey,
        id,
        title: rowTitle(moduleKey, liveRow),
        status: String(liveRow.status ?? '未知'),
        verdict: 'identical',
        reason: '备份与当前记录内容一致，无需恢复。',
        live: liveRow,
        backup: backupRow,
      }
    }
    return {
      moduleKey,
      id,
      title: rowTitle(moduleKey, liveRow),
      status: String(liveRow.status ?? '未知'),
      verdict: 'review',
      reason: `备份版本状态「${String(backupRow.status ?? '未知')}」与当前「${String(liveRow.status ?? '未知')}」不一致；备份早于最新确认时默认保留当前较新记录，请逐条复核。`,
      live: liveRow,
      backup: backupRow,
    }
  })

  const liveOnly: LiveOnlyRecord[] = liveRows
    .filter((row) => !backupIds.has(Number(row.id)))
    .map((row) => ({ id: Number(row.id), title: rowTitle(moduleKey, row), status: String(row.status ?? '未知') }))

  const signal = latestLiveSignal(meta)
  const older = candidate.savedAt !== null && signal !== null && candidate.savedAt < signal.time
  const summary = { identical: 0, restored: 0, review: 0 }
  for (const record of records) summary[record.verdict] += 1

  return {
    candidateId: candidate.id,
    moduleKey,
    candidateLabel: candidate.label,
    candidateSource: candidate.source,
    backupTime: candidate.savedAt,
    latestLiveTime: signal?.time ?? null,
    latestLiveLabel: signal?.label ?? null,
    olderThanLatestConfirmation: older,
    records,
    summary,
    liveOnly,
  }
}

export function previewBackup(candidateId: string, moduleKey: string): BackupPreview {
  loadFromStorage()
  const candidate = state.candidateById.get(candidateId)
  if (!candidate) throw new Error('找不到指定的备份候选，请重新扫描备份')
  if (!MODULE_BY_KEY.has(moduleKey)) throw new Error(`没有登记名为 ${moduleKey} 的业务模块`)
  return buildPreview(candidate, moduleKey)
}

/* ============================== 恢复（冲突安全合并） ============================== */

export type ConflictPolicy = 'keep-live' | 'use-backup'

export interface RestoreResult {
  ok: boolean
  message: string
  candidateId: string
  moduleKeys: string[]
  restored: number
  review: number
  identical: number
  liveOnly: number
  marks: RecoveryMark[]
  preview: BackupPreview
}

type MergeOutcome = {
  rows: EntryRow[]
  restoredIds: number[]
  reviewIds: number[]
  identical: number
}

function mergeModuleRows(liveRows: EntryRow[], backupRows: EntryRow[], policy: ConflictPolicy): MergeOutcome {
  const merged = new Map<number, EntryRow>()
  for (const row of liveRows) merged.set(Number(row.id), row)
  const restoredIds: number[] = []
  const reviewIds: number[] = []
  let identical = 0

  for (const backupRow of backupRows) {
    const id = Number(backupRow.id)
    const liveRow = merged.get(id)
    if (!liveRow) {
      merged.set(id, { ...backupRow })
      restoredIds.push(id)
      continue
    }
    if (sameRow(liveRow, backupRow)) {
      identical += 1
      continue
    }
    if (policy === 'use-backup') {
      merged.set(id, { ...backupRow })
      reviewIds.push(id) // 编辑显式采用备份版本，稍后标记为已处置
    } else {
      // 默认保留当前实际加载的较新记录（可能来自另一个窗口的同期确认）。
      reviewIds.push(id)
    }
  }
  return { rows: [...merged.values()].sort((a, b) => Number(a.id) - Number(b.id)), restoredIds, reviewIds, identical }
}

/**
 * 从指定备份恢复单个模块。
 * - 主数据可解析时：只替换目标模块槽位，其它模块（含并发确认）原样保留；
 * - 主数据整体不可解析时：用备份恢复全部已知模块，并对抢救记录做同样的逐条合并。
 */
export function restoreModuleBackup(
  candidateId: string,
  moduleKey: string,
  policy: ConflictPolicy = 'keep-live',
): RestoreResult {
  loadFromStorage()
  const candidate = state.candidateById.get(candidateId)
  if (!candidate) throw new Error('找不到指定的备份候选，请重新扫描备份')
  if (!MODULE_BY_KEY.has(moduleKey)) throw new Error(`没有登记名为 ${moduleKey} 的业务模块`)

  const blobCorrupt = state.status.health === 'corrupt' || !state.status.primaryParsed
  const targetKeys = blobCorrupt
    ? [...MODULE_BY_KEY.keys()].filter((key) => Array.isArray(candidate.data[key]) || (state.readRows[key]?.length ?? 0) > 0)
    : [moduleKey]

  // 恢复前再做一次备份快照（若当前主数据整体健康），保证恢复动作本身也可回退。
  if (state.raw !== null && state.doc) snapshotAutoBackup(state.raw, state.doc)

  // 可解析主数据：以磁盘最新文档为基底，只覆盖本次恢复的模块槽位，
  // 其它模块（包括另一个窗口刚确认的配置）原样保留；整体损坏时文档不可用，
  // 目标键已覆盖全部可恢复模块，从空文档重建。
  const nextDoc: Record<string, unknown> = blobCorrupt ? {} : { ...(state.doc ?? {}) }
  const marks = [...state.marks]
  let restored = 0
  let review = 0
  let identical = 0
  let liveOnly = 0

  for (const key of targetKeys) {
    const backupRows = candidate.data[key] ?? []
    const liveRows = state.readRows[key] ?? []
    const outcome = mergeModuleRows(liveRows, backupRows, policy)
    nextDoc[key] = outcome.rows

    liveOnly += liveRows.filter((row) => !backupRows.some((b) => Number(b.id) === Number(row.id))).length

    for (const id of outcome.restoredIds) {
      restored += 1
      upsertMark(marks, {
        id: markId(key, id),
        moduleKey: key,
        rowId: id,
        state: 'restored',
        candidateId,
        at: nowMs(),
        detail: '已从备份恢复到当前工作台',
      })
    }
    for (const id of outcome.reviewIds) {
      review += 1
      const useBackup = policy === 'use-backup'
      upsertMark(marks, {
        id: markId(key, id),
        moduleKey: key,
        rowId: id,
        state: useBackup ? 'resolved' : 'review',
        candidateId,
        at: nowMs(),
        detail: useBackup ? '已按编辑选择采用备份版本' : '与当前记录不一致，保留当前记录，待人工复核',
      })
    }
    identical += outcome.identical
  }

  const store = getStorage()
  if (!store) throw new Error('当前环境不支持 localStorage，无法写入恢复结果')
  store.setItem(STORAGE_KEY, JSON.stringify(nextDoc))
  touchMeta(targetKeys)
  persistMarks(marks)

  // 重新加载磁盘状态，保证随后读到的就是实际落盘的页面数据。
  loadFromStorage()
  emitChange()

  const preview = buildPreview(state.candidateById.get(candidateId) ?? candidate, moduleKey)
  const message =
    policy === 'use-backup'
      ? `恢复完成：写回 ${restored} 条缺失记录，${review} 条冲突按所选备份版本处理，${identical} 条一致`
      : `恢复完成：已恢复 ${restored} 条原记录，${review} 条冲突记录保留当前版本并列入待复核，${identical} 条与备份一致；其它模块的同期记录未受影响`

  return {
    ok: true,
    message,
    candidateId,
    moduleKeys: targetKeys,
    restored,
    review,
    identical,
    liveOnly,
    marks: getRecoveryMarks(moduleKey),
    preview,
  }
}

/** 编辑对一条待复核记录做出处置：保留当前版本，或采用备份版本。 */
export function resolveRecoveryRecord(
  moduleKey: string,
  rowId: number,
  decision: 'keep-live' | 'use-backup',
): { ok: boolean; message: string } {
  loadFromStorage()
  const marks = [...state.marks]
  const mark = marks.find((item) => item.id === markId(moduleKey, rowId))
  const candidate = (mark?.candidateId && state.candidateById.get(mark.candidateId)) || listBackupCandidates()[0]
  if (decision === 'use-backup') {
    const backupRow = candidate?.data[moduleKey]?.find((row) => Number(row.id) === rowId)
    if (!backupRow) {
      return { ok: false, message: '备份中找不到该记录，无法采用备份版本' }
    }
    const rows = listRows(moduleKey).map((row) => (Number(row.id) === rowId ? { ...backupRow } : row))
    saveRows(moduleKey, rows)
  }
  upsertMark(marks, {
    id: markId(moduleKey, rowId),
    moduleKey,
    rowId,
    state: 'resolved',
    candidateId: mark?.candidateId,
    at: nowMs(),
    detail: decision === 'use-backup' ? '编辑已采用备份版本' : '编辑确认保留当前记录',
  })
  persistMarks(marks)
  loadFromStorage()
  emitChange()
  return { ok: true, message: decision === 'use-backup' ? '已采用备份版本并写回' : '已确认保留当前记录，该条复核完成' }
}

export function resolveAllReviewMarks(moduleKey: string): number {
  loadFromStorage()
  const marks = [...state.marks]
  let count = 0
  for (const mark of marks) {
    if (mark.moduleKey === moduleKey && mark.state === 'review') {
      mark.state = 'resolved'
      mark.at = nowMs()
      mark.detail = '编辑已批量确认保留当前记录'
      count += 1
    }
  }
  persistMarks(marks)
  loadFromStorage()
  emitChange()
  return count
}

export function getRecoveryMarks(moduleKey?: string): RecoveryMark[] {
  ensureLoaded()
  const marks = [...state.marks].sort((a, b) => b.at - a.at)
  return moduleKey ? marks.filter((mark) => mark.moduleKey === moduleKey) : marks
}

/** 清除某个模块（或全部）的恢复核对标记，不改变任何业务记录。 */
export function clearRecoveryMarks(moduleKey?: string): number {
  loadFromStorage()
  const before = state.marks.length
  const marks = moduleKey ? state.marks.filter((mark) => mark.moduleKey !== moduleKey) : []
  persistMarks(marks)
  loadFromStorage()
  emitChange()
  return before - marks.length
}

export function quarantineEntries(): QuarantineEntry[] {
  return readJSON<QuarantineEntry[]>(QUARANTINE_KEY, [])
}
