import type { RemovableRef } from '@vueuse/core'
import type { Ref } from 'vue'
import { useLocalStorage } from '@vueuse/core'
import { computed } from 'vue'

export interface ClientSettings {
  codeviewerLineWrap: boolean
  codeviewerDiffPanelSize: number
  flowExpandResolveId: boolean
  flowExpandTransforms: boolean
  flowExpandLoads: boolean
  flowExpandChunks: boolean
  flowExpandRenderChunks: boolean
  flowExpandAssets: boolean
  flowShowAllTransforms: boolean
  flowShowAllLoads: boolean
  flowShowAllRenderChunks: boolean
  moduleGraphViewType: 'list' | 'detailed-list' | 'graph' | 'folder'
  assetViewType: 'list' | 'folder' | 'treemap' | 'sunburst' | 'flamegraph'
  chartAnimation: boolean
  moduleDetailsViewType: 'flow' | 'charts' | 'imports'
  pluginDetailsViewType: 'flow' | 'sunburst'
  pluginDetailsTableFields: string[] | null
  pluginDetailsModuleTypes: string[] | null
  pluginDetailsDurationSortType: string
  pluginDetailSelectedHook: string
  chunkViewType: 'list' | 'detailed-list' | 'graph' | 'treemap' | 'sunburst' | 'flamegraph'
  pluginDetailsShowType: 'changed' | 'unchanged' | 'all'
  packageViewType: 'table' | 'treemap' | 'duplicate-packages'
  packageSizeSortType: string
}

export const settings = useLocalStorage<ClientSettings>(
  'rolldown-devtools-settings',
  {
    codeviewerLineWrap: false,
    codeviewerDiffPanelSize: 50,
    flowExpandResolveId: true,
    flowExpandTransforms: true,
    flowExpandLoads: true,
    flowExpandChunks: true,
    flowExpandRenderChunks: true,
    flowExpandAssets: true,
    flowShowAllTransforms: false,
    flowShowAllLoads: false,
    flowShowAllRenderChunks: false,
    moduleGraphViewType: 'list',
    assetViewType: 'list',
    chartAnimation: true,
    moduleDetailsViewType: 'flow',
    pluginDetailsViewType: 'flow',
    pluginDetailsTableFields: null,
    pluginDetailsModuleTypes: null,
    pluginDetailsDurationSortType: '',
    pluginDetailSelectedHook: '',
    chunkViewType: 'list',
    pluginDetailsShowType: 'all',
    packageViewType: 'table',
    packageSizeSortType: '',
  },
  {
    mergeDefaults: true,
  },
)

export function objectRefToRefs<T extends object>(obj: RemovableRef<T>): {
  [K in keyof T]: Ref<T[K]>
} {
  const cache = new Map<keyof T, Ref<T[keyof T]>>()
  return new Proxy(obj.value, {
    get(target, prop) {
      if (!cache.has(prop as keyof T)) {
        cache.set(prop as keyof T, computed({
          get() {
            return target[prop as keyof T]
          },
          set(value) {
            target[prop as keyof T] = value
          },
        }))
      }
      return cache.get(prop as keyof T)
    },
  }) as any
}

export const settingsRefs = objectRefToRefs(settings)
