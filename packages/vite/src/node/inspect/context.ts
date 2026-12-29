import type { ViteDevToolsNodeContext } from '@vitejs/devtools-kit'
import type {
  Environment,
  Plugin,
  ResolvedConfig,
} from 'vite'
import type { ModuleInfoProvider } from './module'
import type {
  ViteInspectStore,
  ViteInspectStoreOptions,
} from './store'
import type {
  ViteInspectModuleInfo,
  ViteInspectModuleTransformInfo,
  ViteInspectPluginCallInfo,
  ViteInspectPluginDetails,
  ViteInspectPluginMetric,
  ViteInspectQuery,
  ViteInspectResolveIdInfo,
  ViteInspectServerMetrics,
  ViteInspectTransformInfo,
} from './types'
import { resolve } from 'node:path'
import { createFilter } from 'vite'
import { diagnostics } from '../diagnostics'
import {
  createGraphModuleIdResolver,
  getModulesList as getEnvironmentModulesList,
  getModuleTransformInfo as getEnvironmentModuleTransformInfo,
} from './module'
import {
  getPluginDetails as getEnvironmentPluginDetails,
  getPluginMetrics as getEnvironmentPluginMetrics,
} from './plugins'
import { trackTransformRequestId } from './server'
import { createViteInspectStore } from './store'
import {
  normalizeModuleId,
  removeVersionQuery,
  serializePlugin,
} from './utils'

let viteCount = 0

const contextMap = new WeakMap<ViteDevToolsNodeContext, ViteInspectContext>()

export function setViteInspectContext(devtoolsCtx: ViteDevToolsNodeContext, ctx: ViteInspectContext): void {
  contextMap.set(devtoolsCtx, ctx)
}

export function getViteInspectContext(devtoolsCtx: ViteDevToolsNodeContext): ViteInspectContext {
  const ctx = contextMap.get(devtoolsCtx)
  if (!ctx)
    throw diagnostics.VDT0001()
  return ctx
}

export class ViteInspectContext {
  readonly filter = createFilter()
  readonly configToInstances = new Map<ResolvedConfig, ViteInspectViteContext>()
  readonly idToInstances = new Map<string, ViteInspectViteContext>()

  static create(options: ViteInspectStoreOptions = {}): ViteInspectContext {
    return new ViteInspectContext(createViteInspectStore(options))
  }

  constructor(readonly store: ViteInspectStore) {}

  async close(): Promise<void> {
    await this.store.close()
  }

  getMetadata() {
    return {
      instances: Array.from(this.idToInstances.values(), vite => ({
        root: vite.config.root,
        vite: vite.id,
        plugins: vite.config.plugins.map(plugin => serializePlugin(plugin)),
        environments: [...new Set([...vite.environmentNames, ...vite.environments.keys()])],
        environmentPlugins: Object.fromEntries(Array.from(vite.environments.entries(), ([name, env]) => {
          const plugins = env.env.getTopLevelConfig().plugins
          return [name, plugins.map(plugin => vite.config.plugins.indexOf(plugin))]
        })),
      })),
      embedded: false,
    }
  }

  getViteContext(configOrId: ResolvedConfig | string): ViteInspectViteContext {
    if (typeof configOrId === 'string') {
      const vite = this.idToInstances.get(configOrId)
      if (!vite)
        throw diagnostics.VDT0002({ target: 'Vite inspect instances', id: configOrId })
      return vite
    }

    const existing = this.configToInstances.get(configOrId)
    if (existing)
      return existing

    const id = `vite${++viteCount}`
    const vite = new ViteInspectViteContext(id, this, configOrId)
    this.idToInstances.set(id, vite)
    this.configToInstances.set(configOrId, vite)
    return vite
  }

  removeViteContext(config: ResolvedConfig): void {
    const vite = this.configToInstances.get(config)
    if (!vite)
      return
    for (const env of vite.environments.values())
      env.clearScope()
    this.configToInstances.delete(config)
    this.idToInstances.delete(vite.id)
  }

  getEnvContext(env: Environment | undefined): ViteInspectEnvironmentContext | undefined {
    if (!env)
      return undefined
    const vite = this.getViteContext(env.getTopLevelConfig())
    if (!vite.isEnvironmentEnabled(env.name))
      return undefined
    return vite.getEnvContext(env)
  }

  queryEnv(query: ViteInspectQuery): ViteInspectEnvironmentContext {
    return this.getViteContext(query.vite).getEnvContext(query.env)
  }
}

export class ViteInspectViteContext {
  readonly environmentNames = new Set<string>()
  readonly environments = new Map<string, ViteInspectEnvironmentContext>()
  readonly enabledEnvironmentNames: ReadonlySet<string> | undefined
  readonly data: {
    serverMetrics: ViteInspectServerMetrics
  } = {
    serverMetrics: {
      middleware: {},
    },
  }

  constructor(
    readonly id: string,
    readonly context: ViteInspectContext,
    readonly config: ResolvedConfig,
  ) {
    const environmentNames = (config.devtools as {
      config?: { environments?: string[] }
    } | undefined)?.config?.environments
    this.enabledEnvironmentNames = environmentNames
      ? new Set(environmentNames)
      : undefined
  }

  isEnvironmentEnabled(name: string): boolean {
    return this.enabledEnvironmentNames?.has(name) ?? true
  }

  registerEnvironmentNames(names: Iterable<string>): void {
    for (const name of names) {
      if (this.isEnvironmentEnabled(name))
        this.environmentNames.add(name)
    }
  }

  getEnvContext(env: Environment | string): ViteInspectEnvironmentContext {
    if (typeof env === 'string') {
      const envContext = this.environments.get(env)
      if (!envContext)
        throw diagnostics.VDT0002({ target: `Vite inspect environments for ${this.id}`, id: env })
      return envContext
    }

    if (env.getTopLevelConfig() !== this.config) {
      throw diagnostics.VDT0002({
        target: 'the current Vite config environments',
        id: env.name,
      })
    }

    this.environmentNames.add(env.name)
    let envContext = this.environments.get(env.name)
    if (!envContext) {
      envContext = new ViteInspectEnvironmentContext(this.context, this, env)
      this.environments.set(env.name, envContext)
    }
    return envContext
  }
}

// Ids can carry HMR timestamps, so cap the cache instead of letting it grow for the whole session.
// Keep it well above the module count of large projects, or the cache keeps clearing and never hits.
const MAX_PUBLIC_MODULE_ID_CACHE_SIZE = 100_000

export class ViteInspectEnvironmentContext {
  readonly scope: string
  private pluginCallCount = 0
  private graphModuleIdResolver?: ReturnType<typeof createGraphModuleIdResolver>
  private modulesList?: { version: number, modules: ViteInspectModuleInfo[] }
  // Every hook call records its module id, so the same id is normalized once per plugin per request.
  private readonly publicModuleIds = new Map<string, string>()
  private publicModuleIdsRoot?: string

  constructor(
    readonly inspectContext: ViteInspectContext,
    readonly viteContext: ViteInspectViteContext,
    readonly env: Environment,
  ) {
    this.scope = `${viteContext.id}:${env.name}`
  }

  recordTransform(
    id: string,
    info: ViteInspectTransformInfo,
    preTransformCode: string,
    plugin?: Plugin,
  ): void {
    this.invalidateGraphModuleIdResolver()
    id = this.normalizeId(id)
    const publicModuleId = this.getPublicModuleId(id)
    const pluginId = this.getPluginId(plugin, info.name)
    const pluginCall = this.createPluginCall({
      type: 'transform',
      pluginId,
      pluginName: info.name,
      module: publicModuleId,
      start: info.start,
      end: info.end,
      unchanged: info.result == null || info.result === preTransformCode,
    })

    this.inspectContext.store.recordTransform(this.scope, id, publicModuleId, {
      ...info,
      plugin_id: pluginId,
    }, preTransformCode, pluginCall, trackTransformRequestId(id))
  }

  recordLoad(
    id: string,
    info: ViteInspectTransformInfo,
    plugin?: Plugin,
  ): void {
    this.invalidateGraphModuleIdResolver()
    id = this.normalizeId(id)
    const publicModuleId = this.getPublicModuleId(id)
    const pluginId = this.getPluginId(plugin, info.name)
    const pluginCall = this.createPluginCall({
      type: 'load',
      pluginId,
      pluginName: info.name,
      module: publicModuleId,
      start: info.start,
      end: info.end,
      unchanged: info.result == null,
    })

    this.inspectContext.store.recordLoad(this.scope, id, publicModuleId, {
      ...info,
      plugin_id: pluginId,
    }, pluginCall, trackTransformRequestId(id))
  }

  recordLoadCall(
    id: string,
    info: ViteInspectTransformInfo,
    plugin?: Plugin,
  ): void {
    id = this.normalizeId(id)
    const publicModuleId = this.getPublicModuleId(id)
    const pluginCall = this.createPluginCall({
      type: 'load',
      pluginId: this.getPluginId(plugin, info.name),
      pluginName: info.name,
      module: publicModuleId,
      start: info.start,
      end: info.end,
      unchanged: true,
    })
    if (!pluginCall)
      return

    this.inspectContext.store.recordPluginCall(this.scope, pluginCall, trackTransformRequestId(id))
  }

  recordResolveId(
    id: string,
    info: ViteInspectResolveIdInfo,
    plugin?: Plugin,
  ): void {
    this.invalidateGraphModuleIdResolver()
    id = this.normalizeId(id)
    const pluginId = this.getPluginId(plugin, info.name)
    const normalizedResult = this.normalizeId(info.result)
    const sourcePublicId = this.getPublicModuleId(id)
    const resultPublicId = this.getPublicModuleId(normalizedResult)
    const pluginCall = this.createPluginCall({
      type: 'resolve',
      pluginId,
      pluginName: info.name,
      module: resultPublicId,
      start: info.start,
      end: info.end,
    })

    this.inspectContext.store.recordResolveId(this.scope, id, sourcePublicId, {
      ...info,
      plugin_id: pluginId,
      result: normalizedResult,
    }, resultPublicId, pluginCall)
  }

  recordResolveIdCall(
    id: string,
    info: Omit<ViteInspectResolveIdInfo, 'result'> & { result?: string | null },
    plugin?: Plugin,
  ): void {
    id = this.normalizeId(id)
    const result = info.result ? this.normalizeId(info.result) : id
    const resultPublicId = this.getPublicModuleId(result)
    const pluginCall = this.createPluginCall({
      type: 'resolve',
      pluginId: this.getPluginId(plugin, info.name),
      pluginName: info.name,
      module: resultPublicId,
      start: info.start,
      end: info.end,
    })
    if (!pluginCall)
      return

    this.inspectContext.store.recordPluginCall(this.scope, pluginCall)
  }

  invalidate(id: string): void {
    this.invalidateGraphModuleIdResolver()
    const normalizedId = this.normalizeId(id)
    const publicModuleId = this.getPublicModuleId(normalizedId)
    this.inspectContext.store.invalidate(this.scope, normalizedId, publicModuleId)
  }

  clearScope(): void {
    this.invalidateGraphModuleIdResolver()
    this.inspectContext.store.clearScope(this.scope)
  }

  normalizeId(id: string): string {
    return removeVersionQuery(id)
  }

  getModuleIdBaseRoot(): string {
    return this.env.getTopLevelConfig().root
  }

  getPublicModuleId(id: string): string {
    const root = this.getModuleIdBaseRoot()
    if (root !== this.publicModuleIdsRoot || this.publicModuleIds.size >= MAX_PUBLIC_MODULE_ID_CACHE_SIZE) {
      this.publicModuleIds.clear()
      this.publicModuleIdsRoot = root
    }
    let publicId = this.publicModuleIds.get(id)
    if (publicId === undefined) {
      publicId = normalizeModuleId(this.normalizeId(id), root)
      this.publicModuleIds.set(id, publicId)
    }
    return publicId
  }

  async getModuleId(id: string): Promise<string> {
    const normalizedId = this.getPublicModuleId(id)
    const moduleId = await this.inspectContext.store.findModuleId(this.scope, normalizedId)
    if (moduleId)
      return moduleId
    if (normalizedId.startsWith('./') || normalizedId.startsWith('../'))
      return resolve(this.getModuleIdBaseRoot(), normalizedId).replace(/\\/g, '/')
    return normalizedId
  }

  getModuleIds(): Promise<string[]> {
    return this.inspectContext.store.getModuleIds(this.scope)
  }

  getPluginId(plugin: Plugin | undefined, name: string): number {
    if (plugin) {
      const index = this.env.getTopLevelConfig().plugins.indexOf(plugin)
      if (index >= 0)
        return index
    }

    return this.env.getTopLevelConfig().plugins.findIndex(item => item.name === name)
  }

  private createPluginCall(options: {
    type: ViteInspectPluginCallInfo['type']
    pluginId: number
    pluginName: string
    module: string
    start: number
    end: number
    unchanged?: boolean
  }): ViteInspectPluginCallInfo | undefined {
    if (options.pluginId < 0)
      return undefined

    return {
      type: options.type,
      id: `${options.type}:${options.pluginId}:${this.pluginCallCount++}`,
      duration: Math.max(0, options.end - options.start),
      plugin_id: options.pluginId,
      plugin_name: options.pluginName,
      module: options.module,
      timestamp_start: options.start,
      timestamp_end: options.end,
      unchanged: options.unchanged,
    }
  }

  async getModulesList(pluginCtx?: ModuleInfoProvider): Promise<ViteInspectModuleInfo[]> {
    // The panel refetches the list after every edit, often twice; reuse it until something is recorded.
    const store = this.inspectContext.store
    await store.flush()
    const version = store.getChangeVersion()
    if (!pluginCtx && this.modulesList?.version === version) {
      this.graphModuleIdResolver ??= this.createGraphModuleIdResolver(this.modulesList.modules)
      return this.modulesList.modules
    }

    const modules = await getEnvironmentModulesList(this, pluginCtx)
    this.graphModuleIdResolver = this.createGraphModuleIdResolver(modules)
    if (!pluginCtx)
      this.modulesList = { version, modules }
    return modules
  }

  private createGraphModuleIdResolver(modules: ViteInspectModuleInfo[]): ReturnType<typeof createGraphModuleIdResolver> {
    return createGraphModuleIdResolver(
      modules.map(module => module.id),
      this.env.getTopLevelConfig().resolve?.extensions ?? [],
    )
  }

  async getGraphModuleIdResolver(): Promise<ReturnType<typeof createGraphModuleIdResolver>> {
    if (!this.graphModuleIdResolver)
      await this.getModulesList()
    return this.graphModuleIdResolver!
  }

  async resolveId(id = ''): Promise<string> {
    id = await this.getModuleId(id)
    if (id.startsWith('./'))
      id = resolve(this.getModuleIdBaseRoot(), id).replace(/\\/g, '/')
    return this.resolveIdRecursive(id)
  }

  async resolveIdRecursive(id: string, seen = new Set<string>()): Promise<string> {
    if (seen.has(id))
      return id
    seen.add(id)
    const resolved = await this.inspectContext.store.getFirstResolveResult(this.scope, id)
    return resolved ? this.resolveIdRecursive(this.normalizeId(resolved), seen) : id
  }

  async getPluginMetrics(): Promise<ViteInspectPluginMetric[]> {
    return getEnvironmentPluginMetrics(this)
  }

  async getModuleTransformInfo(id: string): Promise<ViteInspectModuleTransformInfo> {
    return getEnvironmentModuleTransformInfo(this, id)
  }

  async getPluginDetails(pluginId: number): Promise<ViteInspectPluginDetails> {
    return getEnvironmentPluginDetails(this, pluginId)
  }

  async clearModuleTransform(id: string): Promise<void> {
    await this.clearId(id)
    try {
      if (this.env.mode === 'dev')
        await this.env.transformRequest(id)
    }
    catch {}
  }

  async clearId(moduleId: string): Promise<void> {
    const id = await this.resolveId(moduleId)
    if (!id)
      return

    const moduleGraph = this.env.mode === 'dev' ? this.env.moduleGraph : undefined
    const mod = moduleGraph?.getModuleById(id)
    if (mod)
      moduleGraph?.invalidateModule(mod)
    else
      this.invalidate(id)
  }

  private invalidateGraphModuleIdResolver(): void {
    this.graphModuleIdResolver = undefined
  }
}
