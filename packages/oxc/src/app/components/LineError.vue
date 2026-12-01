<script setup lang="ts">
import type { Label, LineData } from '../../../src/types'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { Tooltip as VTooltip } from 'floating-vue'
import { calculateErrorHeight, getFileExt, processLabelHtml } from '~/composables/useFileUtils'
import { measureLintMarkers } from '~/utils/lint-marker-positions'

interface Props {
  lineData: LineData
  filename: string
  source: string
}

const props = defineProps<Props>()

// Compute the code for the current line
const currentLineCode = computed(() => {
  const lines = props.source.split('\n')
  return lines[props.lineData.line - 1] || ''
})

// Get the file extension
const fileExt = computed(() => getFileExt(props.filename))

// Compute the error marker height
const errorHeight = computed(() => calculateErrorHeight(props.lineData.messages))

// Get the sorted labels
const sortedLabels = computed(() => {
  return props.lineData.messages
    .flatMap(m => m.labels || [])
    .sort((a, b) => a.span.column - b.span.column)
})

// Get the message associated with a label
function getMessageForLabel(column: number) {
  for (const message of props.lineData.messages) {
    if (message.labels) {
      for (const label of message.labels) {
        if (label.span.column === column) {
          return message
        }
      }
    }
  }
  return null
}

const sourceBlock = useTemplateRef('sourceBlock')
const markerPositions = shallowRef<ReturnType<typeof measureLintMarkers>>()

function updateMarkerPositions() {
  if (sourceBlock.value) {
    markerPositions.value = measureLintMarkers(
      sourceBlock.value,
      currentLineCode.value,
      sortedLabels.value,
    )
  }
}

watch([sourceBlock, currentLineCode, fileExt, sortedLabels], updateMarkerPositions, {
  flush: 'post',
})
useResizeObserver(sourceBlock, updateMarkerPositions)
useEventListener(() => sourceBlock.value?.ownerDocument.fonts, 'loadingdone', updateMarkerPositions)

function markerStyle(label: Label) {
  const position = markerPositions.value?.get(label)
  return {
    'left': `${position?.left ?? 0}px`,
    '--marker-width': `${Math.max(1, position?.width ?? 0)}px`,
  }
}

function severityClass(severity: string | undefined) {
  if (severity === 'error') {
    return 'text-red-300 group-hover:text-red-600 dark:text-red-800 dark:group-hover:text-red-500'
  }

  return 'text-yellow-400 group-hover:text-yellow-600 dark:text-yellow-800 dark:group-hover:text-yellow-300'
}
</script>

<template>
  <div class="overflow-auto">
    <div class="p4">
      <!-- Current line code -->
      <div class="flex gap-4 items-start">
        <span class="op-fade font-mono text-sm relative top-3px">{{ lineData.line }}</span>
        <div class="flex-1">
          <div ref="sourceBlock" class="w-max">
            <Shiki :code="currentLineCode" :ext="fileExt" />
          </div>

          <div class="flex relative" :style="{ minHeight: `${errorHeight}px`, top: '-10px' }">
            <a
              v-for="(label, labelIndex) in sortedLabels"
              :key="labelIndex"
              target="_blank"
              :href="getMessageForLabel(label.span.column)?.url"
              class="absolute whitespace-pre text-neutral-300 dark:text-neutral-600 hover:text-neutral-800 dark:hover:text-neutral-200 cursor-pointer"
              group
              :style="markerStyle(label)"
            >
              <VTooltip :delay="{ show: 100, hide: 200 }" :popper-triggers="['hover']">
                <div>
                  <div class="marker-underline" aria-hidden="true" />
                  <div
                    v-if="labelIndex < sortedLabels.length - 1"
                    class="marker-stem"
                    :style="{ height: `${(sortedLabels.length - labelIndex - 1) * 2}lh` }"
                    aria-hidden="true"
                  />
                  <div class="marker-connector flex">
                    <div aria-hidden="true">╰─</div>
                    <div
                      v-if="(label as any).label"
                      class="ml1"
                      v-html="`${processLabelHtml((label as any).label)}.`"
                    />
                    <div
                      class="ml1"
                      :class="severityClass(getMessageForLabel(label.span.column)?.severity)"
                    >
                      {{ getMessageForLabel(label.span.column)?.code }}
                    </div>
                  </div>
                </div>
                <template #popper>
                  <div class="max-w-sm">
                    <ErrorTooltip
                      v-if="getMessageForLabel(label.span.column)"
                      :message="getMessageForLabel(label.span.column)!"
                      :filename="filename"
                      :line="lineData.line"
                      :column="label.span.column"
                    />
                  </div>
                </template>
              </VTooltip>
            </a>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.marker-underline {
  position: relative;
  width: var(--marker-width);
  height: 1lh;
}

.marker-underline::before,
.marker-underline::after {
  position: absolute;
  top: 50%;
  content: '';
}

.marker-underline::before {
  right: 0;
  left: 0;
  border-top: 1px solid currentColor;
}

.marker-underline::after {
  bottom: 0;
  left: 50%;
  border-left: 1px solid currentColor;
}

.marker-stem {
  margin-left: calc(var(--marker-width) / 2);
  border-left: 1px solid currentColor;
}

.marker-connector {
  margin-left: calc(var(--marker-width) / 2 - 0.5ch);
}
</style>
