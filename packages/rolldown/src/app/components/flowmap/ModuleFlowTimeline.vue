<script setup lang="ts">
import type { ModuleInfo, RolldownModuleFlowNode, RolldownModuleNoChanges, RolldownModuleNoChangesHide, SessionContext } from '~~/shared/types'
import { Menu as VMenu } from 'floating-vue'
import { computed, toRefs } from 'vue'
import { settingsRefs } from '~/state/settings'

const props = defineProps<{
  info: ModuleInfo
  session: SessionContext
  transformsLoading: boolean
  selected: RolldownModuleFlowNode | null
}>()

const emit = defineEmits<{
  (e: 'select', value: RolldownModuleFlowNode | null): void
}>()

const { info } = toRefs(props)

const {
  flowShowAllTransforms,
  flowShowAllLoads,
  flowShowAllRenderChunks,
  flowExpandTransforms,
  flowExpandLoads,
  flowExpandResolveId,
  flowExpandChunks,
  flowExpandRenderChunks,
  flowExpandAssets,
} = settingsRefs

function collapseUnchanged<T extends { type: string, duration: number }>(
  calls: T[],
  showAll: boolean,
  isUnchanged: (call: T) => boolean,
): (T | RolldownModuleNoChanges | RolldownModuleNoChangesHide)[] {
  const unchanged = calls.filter(isUnchanged)
  if (!unchanged.length)
    return calls

  const type = showAll ? 'no_changes_hide' : 'no_changes_collapsed'
  const summary: RolldownModuleNoChanges | RolldownModuleNoChangesHide = {
    type,
    id: type,
    count: unchanged.length,
    // Wall times from different chunks can overlap.
    duration: unchanged[0]!.type === 'render_chunk' ? undefined : unchanged.reduce((sum, call) => sum + call.duration, 0),
  }
  return showAll ? [...calls, summary] : [summary, ...calls.filter(call => !isUnchanged(call))]
}

const resolveIds = computed(() => info.value.resolve_ids)
const loads = computed(() => collapseUnchanged(info.value.loads, flowShowAllLoads.value, call => !call.content))
const transforms = computed(() => collapseUnchanged(info.value.transforms, flowShowAllTransforms.value, call => call.content_from === call.content_to))

const renderChunkCalls = computed(() => info.value.chunks.flatMap(chunk =>
  (chunk.render_chunk_calls ?? []).map(call => ({ ...call, type: 'render_chunk' as const, chunk_id: chunk.chunk_id })),
))
const renderChunks = computed(() => collapseUnchanged(renderChunkCalls.value, flowShowAllRenderChunks.value, call => call.unchanged))

const nodes = computed<RolldownModuleFlowNode[]>(() => [
  ...resolveIds.value,
  ...loads.value,
  ...transforms.value,
  ...info.value.chunks,
  ...renderChunks.value,
  ...info.value.assets,
])

const selectedIndex = computed(() => {
  const selected = props.selected
  if (!selected)
    return -1
  if (selected.type === 'render_chunk')
    return nodes.value.findIndex(node => node.type === 'render_chunk' && node.id === selected.id && node.chunk_id === selected.chunk_id)
  return nodes.value.indexOf(selected)
})

function isSelectedAncestor(node?: RolldownModuleFlowNode) {
  if (!node || selectedIndex.value < 0)
    return false
  const index = nodes.value.indexOf(node)
  return index >= 0 && index <= selectedIndex.value
}

const firstTransform = computed(() => transforms.value[0] ?? info.value.chunks[0] ?? info.value.assets[0])
const firstLoad = computed(() => loads.value[0] ?? firstTransform.value)

function handleSelect(value: RolldownModuleFlowNode | null) {
  emit('select', value)
}
</script>

<template>
  <div class="select-none h-full of-auto ws-nowrap w-100vh of-visible">
    <!-- Importers section -->
    <div v-if="info.importers?.length" class="text-sm">
      <div class="flex">
        <VMenu>
          <FlowmapNode class-node-outer="border-dashed">
            <template #inner>
              <div class="flex items-center gap-1 text-sm text-blue px3 py1">
                <div class="i-ph-arrows-merge-duotone rotate-270" />
                {{ info.importers?.length }} importers
              </div>
            </template>
          </FlowmapNode>
          <template #popper="{ hide }">
            <div class="p2 flex flex-col gap-1">
              <DisplayModuleId
                v-for="importer of info.importers"
                :id="importer"
                :key="importer"
                :session="session"
                :link="true"
                class="hover:bg-active px2 py1 rounded"
                @click="hide"
              />
            </div>
          </template>
        </VMenu>
      </div>
      <div
        class="border-flow-line border-dashed pl-10 border-r h-4 w-1px z-flowmap-line"
      />
    </div>

    <!-- Main module node -->
    <div class="flex">
      <FlowmapNode
        :lines="{ bottom: true }"
        :active="selected != null"
      >
        <template #content>
          <div class="p2">
            <DisplayModuleId
              :id="info.id"
              :session="session"
            />
          </div>
        </template>
      </FlowmapNode>
      <template v-if="info.imports?.length">
        <div class="w-10 border-t border-base border-dashed mya" />
        <VMenu class="mya">
          <FlowmapNode class-node-outer="border-dashed">
            <template #inner>
              <div class="flex items-center gap-1 text-sm text-orange px3 py1">
                <div class="i-ph-arrows-split-duotone rotate-270" />
                {{ info.imports?.length }} imports
              </div>
            </template>
          </FlowmapNode>
          <template #popper="{ hide }">
            <div class="p2 flex flex-col gap-1">
              <DisplayModuleId
                v-for="imp of info.imports"
                :id="imp.module_id"
                :key="imp.module_id"
                :kind="imp.kind"
                :session="session"
                :link="true"
                class="hover:bg-active px2 py1 rounded"
                @click="hide"
              />
            </div>
          </template>
        </VMenu>
      </template>
    </div>

    <!-- Flow timeline content -->
    <FlowmapExpandable
      v-model:expanded="flowExpandResolveId"
      :expandable="resolveIds.length > 0"
      :class-root-node="resolveIds.length === 0 ? 'border-dashed' : ''"
      :active-start="isSelectedAncestor(resolveIds[0] ?? firstLoad)"
      :active-end="isSelectedAncestor(firstLoad)"
    >
      <template #node>
        <div class="i-ph-magnifying-glass-duotone" /> Resolve Id
        <span class="op50 text-xs">({{ info.resolve_ids.length }})</span>
      </template>
      <template #container>
        <div>
          <FlowmapNodeModuleInfo
            v-for="(item, index) of resolveIds"
            :key="item.id"
            :item="item"
            :session="session"
            :active="isSelectedAncestor(item)"
            :class="index > 0 ? 'pt-2' : ''"
            @select="handleSelect"
          />
        </div>
      </template>
    </FlowmapExpandable>

    <FlowmapExpandable
      v-model:expanded="flowExpandLoads"
      :expandable="loads.length > 0"
      :class-root-node="loads.length === 0 ? 'border-dashed' : ''"
      :active-start="isSelectedAncestor(firstLoad)"
      :active-end="isSelectedAncestor(firstTransform)"
    >
      <template #node>
        <div class="i-ph-upload-simple-duotone" /> Load
        <span class="op50 text-xs">({{ info.loads.length }})</span>
      </template>
      <template #container>
        <div>
          <FlowmapNodeModuleInfo
            v-for="(item, index) of loads"
            :key="item.id"
            :item="item"
            :session="session"
            :active="isSelectedAncestor(item)"
            :class="index > 0 && item.type !== 'no_changes_hide' ? 'pt-2' : ''"
            @select="handleSelect"
            @toggle-show-all="flowShowAllLoads = !flowShowAllLoads"
          />
        </div>
      </template>
    </FlowmapExpandable>

    <FlowmapExpandable
      v-model:expanded="flowExpandTransforms"
      :expandable="transforms.length > 0"
      :class-root-node="transforms.length === 0 ? 'border-dashed' : ''"
      :active-start="isSelectedAncestor(firstTransform)"
      :active-end="isSelectedAncestor(info.chunks[0] || transforms.at(-1))"
    >
      <template #node>
        <div class="i-ph-magic-wand-duotone" /> Transform
        <span v-if="transformsLoading" class="i-ph-spinner animate-spin" />
        <span v-else class="op50 text-xs">({{ info.transforms.length }})</span>
      </template>
      <template #container>
        <div>
          <FlowmapNodeModuleInfo
            v-for="(item, index) of transforms"
            :key="item.id"
            :item="item"
            :session="session"
            :active="isSelectedAncestor(item)"
            :class="index > 0 && item.type !== 'no_changes_hide' ? 'pt-2' : ''"
            @select="handleSelect"
            @toggle-show-all="flowShowAllTransforms = !flowShowAllTransforms"
          />
        </div>
      </template>
    </FlowmapExpandable>

    <FlowmapExpandable
      v-model:expanded="flowExpandChunks"
      :lines="{ top: true }"
      :expandable="info.chunks.length > 0"
      :class-root-node="info.chunks.length === 0 ? 'border-dashed' : ''"
      :active-start="isSelectedAncestor(info.chunks[0])"
      :active-end="isSelectedAncestor(renderChunks[0] ?? info.chunks.at(-1))"
      class="pl6 pt4"
    >
      <template #node>
        <div class="i-ph-shapes-duotone" /> Chunk
        <span class="op50 text-xs">({{ info.chunks.length }})</span>
      </template>
      <template #container>
        <FlowmapNodeChunkInfo
          v-for="chunk of info.chunks"
          :key="chunk.chunk_id"
          :item="chunk"
          :active="isSelectedAncestor(chunk)"
          :session="session"
          @select="handleSelect"
        />
      </template>
    </FlowmapExpandable>

    <FlowmapExpandable
      v-if="renderChunkCalls.length"
      v-model:expanded="flowExpandRenderChunks"
      label="Render Chunk"
      expandable
      :active-start="isSelectedAncestor(renderChunks[0])"
      :active-end="isSelectedAncestor(info.assets[0])"
    >
      <template #node>
        <div class="i-ph-code-duotone" /> Render Chunk
        <span class="op50 text-xs">({{ renderChunkCalls.length }})</span>
      </template>
      <template #container>
        <FlowmapNodeModuleInfo
          v-for="(item, index) of renderChunks"
          :key="item.id"
          :item="item"
          :session="session"
          :chunk-id-visible="info.chunks.length > 1"
          :active="isSelectedAncestor(item)"
          :class="index > 0 && item.type !== 'no_changes_hide' ? 'pt-2' : ''"
          @select="handleSelect"
          @toggle-show-all="flowShowAllRenderChunks = !flowShowAllRenderChunks"
        />
      </template>
    </FlowmapExpandable>

    <FlowmapExpandable
      v-model:expanded="flowExpandAssets"
      :lines="{ top: true }"
      :expandable="info.assets.length > 0"
      :class-root-node="info.assets.length === 0 ? 'border-dashed' : ''"
      :active-start="isSelectedAncestor(info.assets[0])"
      :active-end="isSelectedAncestor(info.assets.at(-1))"
      :show-tail="false"
      class="pl6 pt4"
    >
      <template #node>
        <div class="i-ph-package-duotone" /> Assets
        <span class="op50 text-xs">({{ info.assets.length }})</span>
      </template>
      <template #container>
        <FlowmapNodeAssetInfo
          v-for="asset of info.assets"
          :key="asset.filename"
          :item="asset"
          :active="isSelectedAncestor(asset)"
          :session="session"
          @select="handleSelect"
        />
      </template>
    </FlowmapExpandable>
  </div>
</template>
