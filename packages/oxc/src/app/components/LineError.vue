<script setup lang="ts">
import type { Label, LineData } from '../../../src/types'
import { Tooltip as VTooltip } from 'floating-vue'
import { calculateErrorHeight, getFileExt, processLabelHtml } from '~/composables/useFileUtils'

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

const sortedMarkers = computed(() => {
  return props.lineData.messages
    .flatMap(message => (message.labels ?? []).map(label => ({ label, message })))
    .sort((a, b) => a.label.span.column - b.label.span.column)
})

// Compute the label's vertical position style
function getLabelVerticalStyle(label: Label, baseLeft = 0) {
  return {
    left: `calc(${Math.floor((label.span.length - 1) / 2) + baseLeft}ch)`,
  }
}

// Generate the label indicator
function generateLabelIndicator(label: Label) {
  const preDashes = Math.floor((label.span.length - 1) / 2)
  const postDashes = Math.ceil((label.span.length - 1) / 2)

  return {
    preDashes: Array.from({ length: preDashes }, (_, i) => i),
    postDashes: Array.from({ length: postDashes }, (_, i) => i),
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
          <Shiki :code="currentLineCode" :ext="fileExt" />

          <div class="flex relative" :style="{ minHeight: `${errorHeight}px`, top: '-10px' }">
            <a
              v-for="({ label, message }, labelIndex) in sortedMarkers"
              :key="labelIndex"
              target="_blank"
              :href="message.url"
              class="absolute whitespace-pre text-neutral-300 dark:text-neutral-600 hover:text-neutral-800 dark:hover:text-neutral-200 cursor-pointer"
              group
              :style="{ left: `calc(${label.span.column - 1}ch)` }"
            >
              <VTooltip :delay="{ show: 100, hide: 200 }" :popper-triggers="['hover']">
                <div>
                  <div>
                    <span v-for="i in generateLabelIndicator(label).preDashes" :key="`pre-${i}`"
                      >─</span
                    >
                    <span>┬</span>
                    <span v-for="i in generateLabelIndicator(label).postDashes" :key="`post-${i}`"
                      >─</span
                    >
                  </div>
                  <div
                    v-for="i in (sortedMarkers.length - labelIndex - 1) * 2"
                    :key="`bar-${i}`"
                    class="relative"
                    :style="getLabelVerticalStyle(label, -1)"
                  >
                    │
                  </div>
                  <div class="relative flex" :style="getLabelVerticalStyle(label)">
                    <div>╰─</div>
                    <div
                      v-if="label.label"
                      class="ml1"
                      v-html="`${processLabelHtml(label.label)}.`"
                    />
                    <div class="ml1" :class="severityClass(message.severity)">
                      {{ message.code }}
                    </div>
                  </div>
                </div>
                <template #popper>
                  <div class="max-w-sm">
                    <ErrorTooltip
                      :message="message"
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
