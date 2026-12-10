<template>
  <section
    v-if="affectedModules.length"
    class="global-recovery-banner"
    data-testid="global-recovery-banner"
    role="alert"
  >
    <div class="grb-text">
      <strong>数据恢复入口：</strong>
      <span>{{ affectedNames }} 的本地资料暂时不可读。损坏原文已隔离保留，可从备份逐条核对、恢复已登记记录；</span>
      <span class="grb-keep">未受影响的业务模块仍可从左侧导航进入继续办理，无需刷新或重拉页面脚本。</span>
    </div>
    <RouterLink
      class="btn primary grb-link"
      :to="`/${affectedModules[0].key}`"
      data-testid="global-recovery-action"
    >
      前往「{{ firstAffectedName }}」恢复核对
    </RouterLink>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import { getRecoveryStatus, moduleMeta, subscribeStore, type ModuleStatus } from '@/api/local-service'

const status = ref<ReturnType<typeof getRecoveryStatus> | null>(null)
let unsubscribe: (() => void) | null = null

function refresh(): void {
  status.value = getRecoveryStatus()
}

const affectedModules = computed<ModuleStatus[]>(() => {
  if (!status.value) return []
  return status.value.unreadableKeys
    .map((key) => status.value?.modules[key])
    .filter((item): item is ModuleStatus => Boolean(item))
})

const affectedNames = computed(() =>
  affectedModules.value.map((item) => moduleMeta(item.key).name).join('、'),
)

const firstAffectedName = computed(() =>
  affectedModules.value.length > 0 ? moduleMeta(affectedModules.value[0].key).name : '',
)

onMounted(() => {
  refresh()
  unsubscribe = subscribeStore(refresh)
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})
</script>
