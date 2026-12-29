<script setup lang="ts">
import BannerViteDevTools from '@vitejs/devtools-ui/components/Banner/BannerViteDevTools.vue'
import { onMounted, onUnmounted, ref } from 'vue'
import { getInspectedWindowConnection } from './inspected-window'

const viewerUrl = ref<string | null>(null)
const errorMessage = ref<string | null>(null)
const status = ref<'loading' | 'unavailable'>('loading')
const METADATA_RETRY_COUNT = 200
const METADATA_RETRY_DELAY = 100

function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function resolveInspectedWindowConnection() {
  for (let i = 0; i < METADATA_RETRY_COUNT; i++) {
    const connection = await getInspectedWindowConnection()
    if (connection)
      return connection

    await sleep(METADATA_RETRY_DELAY)
  }
}

async function initialize() {
  status.value = 'loading'
  errorMessage.value = null

  try {
    const connection = await resolveInspectedWindowConnection()
    if (!connection)
      throw new Error('Unable to reconnect to the inspected page.')

    viewerUrl.value = new URL('./', connection.metaBaseUrl).href
  }
  catch (err) {
    status.value = 'unavailable'
    errorMessage.value = err instanceof Error ? err.message : String(err)
  }
}

function handleInspectedWindowNavigated() {
  location.reload()
}

onMounted(() => {
  chrome.devtools.network.onNavigated.addListener(handleInspectedWindowNavigated)
  initialize()
})

onUnmounted(() => {
  chrome.devtools.network.onNavigated.removeListener(handleInspectedWindowNavigated)
})
</script>

<template>
  <iframe
    v-if="viewerUrl"
    :src="viewerUrl"
    title="Vite DevTools"
    class="h-screen w-screen border-0"
  />
  <div v-else class="h-screen w-screen flex items-center justify-center bg-base px-5 py-5 text-center font-sans color-base antialiased">
    <div class="flex flex-col items-center gap-3" role="status" aria-live="polite">
      <BannerViteDevTools
        class="!h-14px !color-inherit"
        :class="status === 'loading' ? 'op85' : 'op72'"
        role="img"
        aria-label="Vite DevTools"
      />
      <p v-if="status === 'loading'" class="m-0 inline-flex items-center gap-2 text-13px font-500 leading-18px">
        <span class="i-ph-circle-notch-bold h-15px w-15px shrink-0 color-active motion-safe:animate-spin" aria-hidden="true" />
        Connecting to Vite DevTools...
      </p>
      <p v-else class="m-0 max-w-70 text-13px leading-18px op65">
        {{ errorMessage }}
      </p>
    </div>
  </div>
</template>
