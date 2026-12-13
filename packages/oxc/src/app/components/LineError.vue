<script setup lang="ts">
import type { Label } from '../../../src/types'
import type { LintDisplayLine } from '~/utils/lint-marker-positions'
import { useEventListener, useResizeObserver } from '@vueuse/core'
import { Tooltip as VTooltip } from 'floating-vue'
import { calculateErrorHeight, getFileExt, processLabelHtml } from '~/composables/useFileUtils'
import { measureLintMarkers } from '~/utils/lint-marker-positions'

interface Props {
  lineData: LintDisplayLine
  filename: string
}

const props = defineProps<Props>()

const fileExt = computed(() => getFileExt(props.filename))
const errorHeight = computed(() => calculateErrorHeight(props.lineData.markers.length))

const sourceBlock = useTemplateRef('sourceBlock')
const markerPositions = shallowRef<ReturnType<typeof measureLintMarkers>>()

function updateMarkerPositions() {
  if (sourceBlock.value) {
    markerPositions.value = measureLintMarkers(
      sourceBlock.value,
      props.lineData.code,
      props.lineData.markers.map(({ label }) => label),
    )
  }
}

watch([sourceBlock, () => props.lineData], updateMarkerPositions, {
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

function onMarkerBlur(event: FocusEvent) {
  const { target, relatedTarget } = event
  if (!(target instanceof HTMLElement)) return

  const id = target.getAttribute('aria-describedby')
  const tooltip = id && target.ownerDocument.getElementById(id)
  if (!tooltip || !tooltip.matches(':hover')) return

  // Let mouseleave close the tooltip when a press inside it moves focus off the marker.
  if (!relatedTarget || (relatedTarget instanceof Node && tooltip.contains(relatedTarget))) {
    event.stopPropagation()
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
            <Shiki :code="lineData.code" :ext="fileExt" />
          </div>

          <div class="flex relative" :style="{ minHeight: `${errorHeight}px`, top: '-10px' }">
            <div
              v-for="({ label, message }, labelIndex) in lineData.markers"
              :key="labelIndex"
              class="absolute"
              :style="markerStyle(label)"
              @blur.capture="onMarkerBlur"
            >
              <VTooltip :delay="{ show: 100, hide: 200 }" :popper-triggers="['hover']">
                <component
                  :is="message.url ? 'a' : 'div'"
                  v-bind="
                    message.url
                      ? { href: message.url, target: '_blank' }
                      : { 'tabindex': 0, 'role': 'note', 'aria-label': message.message }
                  "
                  class="block whitespace-pre text-neutral-300 dark:text-neutral-600 hover:text-neutral-800 dark:hover:text-neutral-200 cursor-pointer"
                  group
                >
                  <div class="marker-underline" aria-hidden="true" />
                  <div
                    v-if="labelIndex < lineData.markers.length - 1"
                    class="marker-stem"
                    :style="{ height: `${(lineData.markers.length - labelIndex - 1) * 2}lh` }"
                    aria-hidden="true"
                  />
                  <div class="marker-connector flex">
                    <div aria-hidden="true">╰─</div>
                    <div
                      v-if="label.label"
                      class="ml1"
                      v-html="`${processLabelHtml(label.label)}.`"
                    />
                    <div class="ml1" :class="severityClass(message.severity)">
                      {{ message.code }}
                    </div>
                  </div>
                </component>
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
            </div>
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
