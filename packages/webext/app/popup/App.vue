<script setup lang="ts">
import BannerViteDevTools from '@vitejs/devtools-ui/components/Banner/BannerViteDevTools'
import { computed, onMounted, ref } from 'vue'

type DetectionStatus = 'checking' | 'detected' | 'vite-detected' | 'not-detected' | 'restricted' | 'error'

interface StatusContent {
  description: string
  icon: string
  label: string
}

const STATUS_CONTENT: Record<DetectionStatus, StatusContent> = {
  'checking': {
    label: 'Checking',
    description: 'Looking for a Vite app\u2026',
    icon: 'i-ph-circle-notch-bold op65 motion-safe:animate-spin',
  },
  'detected': {
    label: 'Ready',
    description: 'Open DevTools and select the Vite tab.',
    icon: 'i-ph-check-circle-fill status-ready',
  },
  'vite-detected': {
    label: 'Vite detected',
    description: 'Enable Vite DevTools to inspect this app.',
    icon: 'i-ph-plug-fill color-active',
  },
  'not-detected': {
    label: 'Not detected',
    description: 'No Vite dev server on this page.',
    icon: 'i-ph-circle-dashed-bold op65',
  },
  'restricted': {
    label: 'Restricted',
    description: 'Chrome blocks extensions on this page.',
    icon: 'i-ph-shield-slash-fill op65',
  },
  'error': {
    label: 'Unavailable',
    description: 'Refresh the page and try again.',
    icon: 'i-ph-warning-circle-fill op65',
  },
}

const resources = [
  { label: 'Docs', href: 'https://devtools.vite.dev/' },
  { label: 'GitHub', href: 'https://github.com/vitejs/devtools' },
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
  <main class="w-80 bg-base font-sans color-base antialiased">
    <header class="flex items-center justify-between gap-2 border-b border-base px-4 py-3.5">
      <h1 class="m-0 flex items-center gap-2.5 whitespace-nowrap text-15px font-600 leading-5">
        <span :class="statusContent.icon" class="h-5 w-5 shrink-0" aria-hidden="true" />
        {{ statusContent.label }}
      </h1>
      <span class="flex h-6 items-center">
        <BannerViteDevTools class="wordmark" role="img" aria-label="Vite DevTools" />
      </span>
    </header>

    <p class="m-0 px-4 py-3.5 text-13px leading-5 op75" role="status" aria-live="polite">
      {{ statusContent.description }}
    </p>

    <nav class="grid grid-cols-2 gap-2 px-3 pb-3" aria-label="Resources">
      <a
        v-for="resource in resources"
        :key="resource.href"
        :href="resource.href"
        target="_blank"
        rel="noreferrer"
        class="h-7 flex items-center justify-center gap-1.25 rounded-lg bg-secondary text-13px font-500 leading-4.5 no-underline op85 outline-none hover:op100 focus-visible:op100 focus-visible:ring-2 focus-visible:ring-primary-500"
      >
        {{ resource.label }}
        <span class="i-ph-arrow-up-right h-3.5 w-3.5 op65" aria-hidden="true" />
      </a>
    </nav>
  </main>
</template>

<style scoped>
.wordmark.banner-devtools {
  height: 10px;
  width: auto;
  color: currentColor;
  opacity: 0.78;
}
</style>
