<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">构建溯源审查台</h1>
      <nav class="nav-list">
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
      <footer class="side-footer">
        <span>安全对抗过滤与构建逆向</span>
        <small>build-trace-desk v1.0</small>
      </footer>
    </aside>
    <main class="app-main">
      <GlobalRecoveryBanner />
      <header class="app-head">
        <span class="head-desc">登记构建产物溯源，核对编译版本中的依赖列表与签名摘要。</span>
        <span class="head-badge">{{ securityBadge }}</span>
      </header>
      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { generateCrossModuleReport, subscribeStore, type CrossModuleReport } from '@/api/local-service'
import GlobalRecoveryBanner from '@/components/GlobalRecoveryBanner.vue'

const crossReport = ref<CrossModuleReport | null>(null)

function refreshCrossReport(): void {
  crossReport.value = generateCrossModuleReport()
}

const securityBadge = computed(() => {
  if (!crossReport.value) return '加载中...'
  const health = crossReport.value.overallHealth
  if (health === '良好') return '安全状态：正常'
  if (health === '严重异常') return '安全状态：告警'
  if (health === '需关注') return '安全状态：需关注'
  return '安全状态：一般'
})

let unsubscribeStore: (() => void) | null = null

onMounted(() => {
  refreshCrossReport()
  // 其它窗口的确认或本窗口的恢复写盘后，顶部健康徽章原地刷新。
  unsubscribeStore = subscribeStore(refreshCrossReport)
})

onBeforeUnmount(() => {
  unsubscribeStore?.()
  unsubscribeStore = null
})

// 导航菜单分组
type NavGroup = { label: string; children: { label: string; path: string }[] }
const navGroups: NavGroup[] = [
  {
    label: '核心管理',
    children: [
      { label: '运营概览', path: '/' },
      { label: '构建产物', path: '/artifact' },
      { label: '依赖清单', path: '/dep' },
      { label: '锁定文件', path: '/lock' },
    ],
  },
  {
    label: '安全审计',
    children: [
      { label: '许可证审计', path: '/license' },
      { label: '漏洞记录', path: '/vuln' },
      { label: '补丁管理', path: '/patch' },
      { label: '密钥扫描', path: '/secrets' },
      { label: '签名验证', path: '/sign' },
    ],
  },
  {
    label: '基础设施',
    children: [
      { label: '构建配置', path: '/config' },
      { label: '环境变量', path: '/env_var' },
      { label: '镜像层', path: '/docker' },
      { label: '构建缓存', path: '/cache2' },
    ],
  },
  {
    label: '运维监控',
    children: [
      { label: '流水线记录', path: '/pipeline' },
      { label: '构建监控', path: '/monitor' },
      { label: '审计日志', path: '/audit' },
      { label: '部署验证', path: '/deploy' },
    ],
  },
  {
    label: '版本管控',
    children: [
      { label: '构建标签', path: '/tag' },
      { label: '回滚记录', path: '/rollback' },
    ],
  },
]

const navItems = navGroups.flatMap(group => group.children)
</script>

<style scoped>
.side-footer {
  padding: 16px 9px;
  border-top: 1px solid rgba(255, 255, 255, 0.1);
  margin-top: auto;
  color: #8899a6;
  font-size: 11px;
}
.side-footer span {
  display: block;
  margin-bottom: 4px;
}
.side-footer small {
  opacity: 0.7;
}
.head-badge {
  background: #e6ede7;
  color: #344e40;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
}
</style>