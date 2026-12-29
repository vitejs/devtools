<script setup lang="ts">
import BannerViteDevTools from '@vitejs/devtools-ui/components/Banner/BannerViteDevTools.vue'
import { computed, onMounted, ref } from 'vue'

type DetectionStatus = 'checking' | 'detected' | 'vite-detected' | 'not-detected' | 'restricted' | 'error'

interface StatusContent {
  description: string
  icon: string
  label: string
  tileClass: string
}

const STATUS_CONTENT: Record<DetectionStatus, StatusContent> = {
  'checking': {
    label: 'Checking',
    description: 'Looking for a Vite app\u2026',
    icon: 'i-ph-circle-notch-bold motion-safe:animate-spin',
    tileClass: 'status-tile-idle',
  },
  'detected': {
    label: 'Ready',
    description: 'Open DevTools and select the Vite tab.',
    icon: 'i-ph-check-circle-fill',
    tileClass: 'status-tile-ready',
  },
  'vite-detected': {
    label: 'Vite detected',
    description: 'Enable Vite DevTools to inspect this app.',
    icon: 'i-ph-plug-fill',
    tileClass: 'status-tile-active',
  },
  'not-detected': {
    label: 'Not detected',
    description: 'No Vite dev server on this page.',
    icon: 'i-ph-circle-dashed-bold',
    tileClass: 'status-tile-idle',
  },
  'restricted': {
    label: 'Restricted',
    description: 'Chrome blocks extensions on this page.',
    icon: 'i-ph-shield-slash-fill',
    tileClass: 'status-tile-idle',
  },
  'error': {
    label: 'Unavailable',
    description: 'Refresh the page and try again.',
    icon: 'i-ph-warning-circle-fill',
    tileClass: 'status-tile-warn',
  },
}

const resources = [
  { label: 'Docs', href: 'https://devtools.vite.dev/', icon: 'i-ph-book-open' },
  { label: 'GitHub', href: 'https://github.com/vitejs/devtools', icon: 'i-ph-github-logo' },
]

const status = ref<DetectionStatus>('checking')
const statusContent = computed(() => STATUS_CONTENT[status.value])

onMounted(async () => {
  try {
    const result = await chrome.runtime.sendMessage({
      type: 'vite-devtools:detect-active-tab',
    })

    status.value = typeof result === 'string' && result in STATUS_CONTENT
      ? result as DetectionStatus
      : 'error'
  }
  catch {
    status.value = 'error'
  }
})
</script>

<template>
  <main class="w-80 flex flex-col gap-17px bg-base px-15px pb-16px pt-15px font-sans color-base antialiased">
    <header class="flex items-center justify-between gap-3 color-zinc-900/64 dark:color-zinc-100/64">
      <BannerViteDevTools class="!h-11px !color-inherit" role="img" aria-label="Vite DevTools" />
      <nav class="-my-4px -mr-4.5px flex items-center gap-0.5" aria-label="Resources">
        <a
          v-for="resource in resources"
          :key="resource.href"
          :href="resource.href"
          :aria-label="resource.label"
          :title="resource.label"
          target="_blank"
          rel="noreferrer"
          class="h-25px w-25px inline-flex items-center justify-center rounded-6px color-neutral-800/62 no-underline outline-none transition-colors duration-140 dark:color-neutral-200/62 hover:bg-active hover:color-base focus-visible:color-base focus-visible:ring-2 focus-visible:ring-primary-500"
        >
          <span :class="resource.icon" class="h-15.5px w-15.5px" aria-hidden="true" />
        </a>
      </nav>
    </header>

    <div class="flex items-center gap-11px" role="status" aria-live="polite">
      <span
        :class="statusContent.tileClass"
        class="h-34px w-34px flex shrink-0 items-center justify-center border rounded-8px"
        aria-hidden="true"
      >
        <span :class="statusContent.icon" class="h-17px w-17px" />
      </span>
      <div class="min-w-0 flex-1">
        <h1 class="m-0 text-14.5px font-600 leading-19px tracking--0.01em">
          {{ statusContent.label }}
        </h1>
        <p class="m-0 mt-0.5 text-12px leading-17px op65">
          {{ statusContent.description }}
        </p>
      </div>
    </div>
  </main>
</template>
