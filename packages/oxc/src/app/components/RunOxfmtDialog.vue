<script setup lang="ts">
import ActionButton from '@vitejs/devtools-ui/components/Action/ActionButton.vue'
import FormCheckbox from '@vitejs/devtools-ui/components/Form/FormCheckbox.vue'
import OverlayModal from '@vitejs/devtools-ui/components/Overlay/OverlayModal.vue'
import VisualLoading from '@vitejs/devtools-ui/components/Visual/VisualLoading.vue'
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRpc } from '#imports'
import { formatOxfmtErrorOutput, formatRunStore } from '~/utils/format-run-state'

const open = defineModel<boolean>('open', { default: false })
const rpc = useRpc()

type Stage = 'confirm' | 'running' | 'success' | 'error'
const stage = ref<Stage>('confirm')
const write = ref(false)
const commandLine = ref('')
const gitDirty = ref(false)
const errorMessage = ref('')
const errorOutput = computed(() => formatOxfmtErrorOutput(errorMessage.value))
let activeRunId = 0
let isMounted = true
let previewRequest = 0

onUnmounted(() => {
  isMounted = false
  activeRunId = 0
})

async function loadPreview() {
  const request = ++previewRequest
  try {
    const preview = await rpc.value.call('devtools-oxc:oxfmt-format-preview', {
      write: write.value,
    })
    if (!isMounted || request !== previewRequest) return
    commandLine.value = preview.command
    gitDirty.value = preview.gitDirty
  } catch (error) {
    if (!isMounted || request !== previewRequest) return
    errorMessage.value = error instanceof Error ? error.message : String(error)
  }
}

watch(open, isOpen => {
  activeRunId = 0
  if (!isOpen) return
  stage.value = 'confirm'
  write.value = false
  commandLine.value = ''
  gitDirty.value = false
  errorMessage.value = ''
  loadPreview()
})

watch(write, () => {
  if (open.value && stage.value === 'confirm') loadPreview()
})

function isActiveRun(runId: number) {
  return isMounted && open.value && runId === activeRunId
}

function handleRunError(runId: number, writeFiles: boolean, message: string) {
  if (!isActiveRun(runId)) {
    formatRunStore.recordBackgroundError(runId, writeFiles, message)
    return
  }
  stage.value = 'error'
  errorMessage.value = message
}

async function confirmRun() {
  if (stage.value === 'running') return
  const runId = formatRunStore.nextId()
  activeRunId = runId
  const writeFiles = write.value
  stage.value = 'running'
  errorMessage.value = ''
  try {
    const result = await rpc.value.call('devtools-oxc:run-format', {
      write: writeFiles,
    })
    if (result.error) {
      handleRunError(runId, writeFiles, result.error)
      return
    }
    formatRunStore.recordCompleted(runId, writeFiles)
    if (!isActiveRun(runId)) return
    if (!writeFiles) {
      open.value = false
      return
    }
    stage.value = result.exitCode === 0 ? 'success' : 'error'
    if (result.exitCode !== 0) errorMessage.value = `Oxfmt exited with code ${result.exitCode}.`
  } catch (error) {
    handleRunError(runId, writeFiles, error instanceof Error ? error.message : String(error))
  }
}
</script>

<template>
  <OverlayModal v-model:open="open">
    <template #title> Run Oxfmt with devtools </template>

    <div class="flex flex-col gap-4 w-140 max-w-full min-h-64">
      <template v-if="stage === 'confirm'">
        <p class="m0 op70 text-sm">
          {{
            write
              ? 'Format and write files in place.'
              : 'Check if files are formatted, and show statistics.'
          }}
        </p>
        <pre
          class="m0 p3 rounded-lg border border-base bg-code font-mono text-sm of-auto text-left"
        ><code>{{ commandLine || 'Loading…' }}</code></pre>
        <p v-if="gitDirty" class="m0 text-amber text-sm flex gap-2 items-start">
          <span class="i-ph-warning-duotone mt-0.5 shrink-0" />
          <span>The Git working tree is not clean. Formatting may modify project files.</span>
        </p>
        <p v-if="errorMessage" class="m0 text-red text-sm">{{ errorMessage }}</p>
        <div class="flex-auto" />
        <div class="flex items-center justify-between gap-2">
          <FormCheckbox v-model="write" label="Write changes" />
          <div class="flex gap-2">
            <ActionButton @click="open = false"> Cancel </ActionButton>
            <ActionButton variant="primary" icon="i-ph-play-duotone" @click="confirmRun">
              Run Format
            </ActionButton>
          </div>
        </div>
      </template>

      <template v-else-if="stage === 'running'">
        <VisualLoading class="flex-auto" text="Formatting…" />
        <div class="flex justify-end">
          <ActionButton @click="open = false"> Dismiss </ActionButton>
        </div>
      </template>

      <template v-else>
        <div
          :class="
            stage === 'success'
              ? 'border-green-500/20 bg-green-500/5 text-green-600 dark:text-green-400'
              : 'border-red-500/20 bg-red-500/5 text-red-600 dark:text-red-400'
          "
          class="flex items-center gap-2 rounded-lg border px3 py2.5 text-sm font-medium"
        >
          <span
            class="shrink-0"
            :class="stage === 'success' ? 'i-ph-check-circle-duotone' : 'i-ph-x-circle-duotone'"
          />
          <span>{{
            stage === 'success' ? 'Formatting finished successfully.' : 'Formatting failed.'
          }}</span>
        </div>
        <div
          v-if="errorMessage"
          class="flex flex-col rounded-lg border border-base bg-code of-hidden"
        >
          <div
            class="flex items-center justify-between gap-2 border-b border-base px3 py1.5 font-mono text-xs op60"
          >
            <span>Output</span>
            <span v-if="commandLine">{{ commandLine }}</span>
          </div>
          <pre
            class="m0 p3 font-mono text-xs leading-relaxed of-auto max-h-72 text-left"
            :class="errorOutput.multiline ? '' : 'whitespace-pre-wrap break-words'"
          ><code>{{ errorOutput.detail }}</code></pre>
        </div>
        <div class="flex-auto" />
        <div class="flex justify-end gap-2">
          <ActionButton :variant="stage === 'error' ? 'action' : 'primary'" @click="open = false">
            Close
          </ActionButton>
          <ActionButton
            v-if="stage === 'error'"
            variant="primary"
            icon="i-ph-arrow-clockwise-duotone"
            @click="confirmRun"
          >
            Retry
          </ActionButton>
        </div>
      </template>
    </div>
  </OverlayModal>
</template>
