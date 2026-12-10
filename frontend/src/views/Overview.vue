<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h2>运营概览</h2>
        <p class="page-desc">汇总各业务模块的关键指标，先看总量再看异常。</p>
      </div>
      <div class="page-actions">
        <button class="btn" type="button" @click="refresh">重新统计</button>
      </div>
    </header>
    <div class="stat-row">
      <article v-for="card in cards" :key="card.label" class="stat-card">
        <span class="stat-label">{{ card.label }}</span>
        <strong class="stat-value">{{ card.value }}</strong>
      </article>
    </div>
    <details class="cross-module-panel" style="margin: 16px 0">
      <summary>安全审计概览</summary>
      <dl class="cross-dl">
        <template v-if="crossReport">
          <div><dt>整体安全评级</dt><dd :class="crossReport.overallHealth === '良好' ? 'health-good' : crossReport.overallHealth === '严重异常' ? 'health-bad' : 'health-warn'">{{ crossReport.overallHealth }}</dd></div>
          <div><dt>登记总量 / 已确认</dt><dd>{{ crossReport.totalEntries }} / {{ crossReport.totalConfirmed }}</dd></div>
          <div><dt>确认率</dt><dd>{{ crossReport.totalEntries > 0 ? (crossReport.totalConfirmed / crossReport.totalEntries * 100).toFixed(1) + '%' : '0%' }}</dd></div>
          <div><dt>异常率</dt><dd>{{ crossReport.totalEntries > 0 ? (crossReport.totalAbnormal / crossReport.totalEntries * 100).toFixed(1) + '%' : '0%' }}</dd></div>
        </template>
      </dl>
    </details>
    <table class="data-table">
      <thead>
        <tr><th>业务模块</th><th>记录总数</th><th>已确认</th><th>待处理</th><th>异常量</th><th>资料状态</th></tr>
      </thead>
      <tbody>
        <tr v-for="row in moduleRows" :key="row.name" :data-testid="`overview-row-${row.key}`">
          <td>
            <RouterLink :to="`/${row.key}`" class="overview-module-link">{{ row.name }}</RouterLink>
          </td>
          <td>{{ row.created }}</td>
          <td>{{ (row.created - row.pending) }}</td>
          <td>{{ row.pending }}</td>
          <td>{{ row.abnormal }}</td>
          <td>
            <span
              class="module-health-tag"
              :data-testid="`overview-health-${row.key}`"
              :data-health="healthByKey[row.key]?.state ?? 'unknown'"
            >{{ healthLabel(row.key) }}</span>
          </td>
        </tr>
      </tbody>
    </table>
    <footer class="page-foot">
      <span>数据保存在本机浏览器里，换浏览器或清缓存会回到示例数据</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

import {
  loadOverview,
  generateCrossModuleReport,
  getRecoveryStatus,
  subscribeStore,
  type CrossModuleReport,
  type ModuleStatus,
} from '@/api/local-service'
import type { OverviewResult } from '@/data/types'

const cards = ref<OverviewResult['cards']>([])
const moduleRows = ref<OverviewResult['modules']>([])
const crossReport = ref<CrossModuleReport | null>(null)
const healthByKey = ref<Record<string, ModuleStatus>>({})

const healthLabels: Record<string, string> = {
  'fresh-seed': '示例播种',
  live: '正常',
  'seed-default': '示例默认',
  salvaged: '抢救待核对',
  unreadable: '资料不可读',
}

function healthLabel(key: string): string {
  return healthLabels[healthByKey.value[key]?.state ?? ''] ?? '正常'
}

function refresh() {
  const payload = loadOverview()
  cards.value = payload.cards
  moduleRows.value = payload.modules
  crossReport.value = generateCrossModuleReport()
  const status = getRecoveryStatus()
  healthByKey.value = status.modules
}

let unsubscribeStore: (() => void) | null = null

onMounted(() => {
  refresh()
  unsubscribeStore = subscribeStore(refresh)
})

onBeforeUnmount(() => {
  unsubscribeStore?.()
  unsubscribeStore = null
})
</script>
