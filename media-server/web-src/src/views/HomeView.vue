<script setup lang="ts">
import { onMounted } from 'vue'
import { api } from '../api/client'
import { cancelVerification, openVerification, pending } from '../composables/verification'
import Button from '../components/m3/Button.vue'
import { usePagedCards } from '../composables/usePagedCards'
import TopAppBar from '../components/m3/TopAppBar.vue'
import IconButton from '../components/m3/IconButton.vue'
import CardGrid from '../components/CardGrid.vue'

defineOptions({ name: 'HomeView' })

// 近两季按热度排序的番剧；滑到底继续加载
const list = usePagedCards((offset) => api.hot(offset, 24))
onMounted(() => list.loadMore())

const sub = (c: { score: number; date: string }) => (c.date ? c.date.slice(0, 7) : '')
</script>

<template>
  <div class="page tab-page">
    <TopAppBar title="推荐">
      <template #actions>
        <IconButton icon="search" label="搜索" data-hero="search" @click="$router.push('/search')" />
      </template>
    </TopAppBar>
    <div v-for="job in pending" :key="job.id" class="verify">
      <div class="grow">
        <div class="t-label-m muted">LMM 待验证</div>
        <div class="t-body-m clamp-2">{{ job.q }}</div>
      </div>
      <Button variant="text" small @click="cancelVerification(job)">取消</Button>
      <Button variant="tonal" small @click="openVerification(job)">去验证</Button>
    </div>
    <CardGrid
      :cards="list.cards.value"
      :loading="list.loading.value"
      :error="list.error.value"
      :done="list.done.value"
      :sub="sub"
      @more="list.loadMore"
    />
  </div>
</template>

<style scoped>
.verify { display: flex; align-items: center; gap: 6px; margin: 0 16px 12px; padding: 12px 12px 12px 16px; background: var(--fc-card); border-radius: var(--fc-radius); box-shadow: var(--fc-float); }
.grow { flex: 1; min-width: 0; overflow-wrap: anywhere; }
</style>
