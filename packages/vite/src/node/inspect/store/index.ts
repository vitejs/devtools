import type {
  ViteInspectPluginCallInfo,
  ViteInspectResolveIdInfo,
  ViteInspectTransformInfo,
} from '../types'
import type { InspectPayloadStore } from './payload'
import type {
  InspectPluginCallStore,
  InspectPluginCallWrite,
} from './plugin-calls'
import type {
  PendingWrite,
  QueuedWrite,
  StoredViteInspectTransformInfo,
  ViteInspectDeclinedLoadMetric,
  ViteInspectPayloadRange,
  ViteInspectPluginMetricItem,
  ViteInspectResolveIdItem,
  ViteInspectStore,
  ViteInspectStoreOptions,
  ViteInspectStoreStats,
  ViteInspectTransformListItem,
} from './types'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { diagnostics } from '../../diagnostics'
import { DUMMY_LOAD_PLUGIN_NAME } from '../utils'
import { createInspectPayloadStore } from './payload'
import { createInspectPluginCallStore } from './plugin-calls'

const DEFAULT_MAX_BATCH_ITEMS = 256
const DEFAULT_MAX_BATCH_BYTES = 8 * 1024 * 1024

interface StoredModuleTransforms {
  transformRequest?: object
  publicModuleId: string
  invokeCount: number
  items: StoredViteInspectTransformInfo[]
}

interface ScopeData {
  transforms: Map<string, StoredModuleTransforms>
  resolveIds: Map<string, ViteInspectResolveIdItem[]>
  // Indexes for invalidation; keep them in sync through setTransforms, deleteTransforms, addResolveId and deleteResolveId.
  transformIdsByPublicId: Map<string, Set<string>>
  resolveIdsById: Map<string, Set<ViteInspectResolveIdItem>>
  resolveIdsByPublicId: Map<string, Set<ViteInspectResolveIdItem>>
  declinedLoadMetrics: Map<string, Map<string, ViteInspectPluginMetricItem>>
  pendingLoadMetrics: Map<object | undefined, Map<string, Map<string, ViteInspectPluginMetricItem>>>
}

interface PreparedWrite {
  write: Exclude<QueuedWrite, { operation: 'invalidate' | 'clearScope' | 'clearPendingLoadMetrics' }>
  resultIndex?: number
  sourceIndex?: number
}

interface ModuleBatchState {
  source?: { hasSource: boolean, transformRequest?: object }
  latest?: { value: string, index: number }
}

export type {
  ViteInspectPluginMetricItem,
  ViteInspectResolveIdItem,
  ViteInspectStore,
  ViteInspectStoreOptions,
  ViteInspectStoreStats,
  ViteInspectTransformListItem,
} from './types'

interface InspectArchives {
  payloads: InspectPayloadStore
  pluginCalls: InspectPluginCallStore
}

async function openArchives(filename?: string): Promise<InspectArchives> {
  if (filename)
    mkdirSync(dirname(filename), { recursive: true })

  let payloads: InspectPayloadStore | undefined
  try {
    payloads = await createInspectPayloadStore(filename)
    const pluginCalls = await createInspectPluginCallStore(
      filename ? join(dirname(filename), 'plugin-calls.bin') : undefined,
    )
    return { payloads, pluginCalls }
  }
  catch (error) {
    await payloads?.close().catch(() => {})
    reportStorageError('opening the inspect archives', error)
    throw error
  }
}

export function createViteInspectStore(options: ViteInspectStoreOptions = {}): ViteInspectStore {
  return new PayloadViteInspectStore(options)
}

class PayloadViteInspectStore implements ViteInspectStore {
  private readonly maxBatchItems: number
  private readonly maxBatchBytes: number
  private archives?: InspectArchives
  private readonly scopes = new Map<string, ScopeData>()

  private queue: Array<PendingWrite | undefined> = []
  private queueHead = 0
  private scheduledPump?: NodeJS.Immediate
  private pumpPromise?: Promise<void>
  private lastWriteError?: Error
  private closing = false
  private closed = false
  private closePromise?: Promise<void>

  private queuedItems = 0
  private queuedBytes = 0
  private inFlightItems = 0
  private peakQueuedItems = 0
  private peakQueuedBytes = 0
  private writeBatches = 0

  private changeVersion = 0
  private activeReaders = 0
  private readerWaiters: Array<() => void> = []

  constructor(private readonly options: ViteInspectStoreOptions) {
    this.maxBatchItems = positiveInteger(options.maxBatchItems, DEFAULT_MAX_BATCH_ITEMS)
    this.maxBatchBytes = positiveInteger(options.maxBatchBytes, DEFAULT_MAX_BATCH_BYTES)
  }

  recordTransform(
    scope: string,
    moduleId: string,
    publicModuleId: string,
    info: ViteInspectTransformInfo,
    preTransformCode: string,
    pluginCall?: ViteInspectPluginCallInfo,
    transformRequest?: object,
  ): void {
    this.enqueue({
      operation: 'recordTransform',
      scope,
      moduleId,
      publicModuleId,
      info,
      preTransformCode,
      pluginCall,
      transformRequest,
    })
  }

  recordLoad(
    scope: string,
    moduleId: string,
    publicModuleId: string,
    info: ViteInspectTransformInfo,
    pluginCall?: ViteInspectPluginCallInfo,
    transformRequest?: object,
  ): void {
    this.enqueue({
      operation: 'recordLoad',
      scope,
      moduleId,
      publicModuleId,
      info,
      pluginCall,
      transformRequest,
    })
  }

  recordResolveId(
    scope: string,
    sourceId: string,
    sourcePublicId: string,
    info: ViteInspectResolveIdInfo,
    resultPublicId: string,
    pluginCall?: ViteInspectPluginCallInfo,
  ): void {
    this.enqueue({
      operation: 'recordResolveId',
      scope,
      sourceId,
      sourcePublicId,
      info,
      resultPublicId,
      pluginCall,
    })
  }

  recordPluginCall(scope: string, info: ViteInspectPluginCallInfo, transformRequest?: object): void {
    this.enqueue({
      operation: 'recordPluginCall',
      scope,
      info,
      transformRequest,
    })
  }

  clearPendingLoadMetrics(scope: string, transformRequest: object): void {
    this.enqueue({ operation: 'clearPendingLoadMetrics', scope, transformRequest })
  }

  invalidate(scope: string, moduleId: string, publicModuleId: string): void {
    this.enqueue({
      operation: 'invalidate',
      scope,
      moduleId,
      publicModuleId,
    })
  }

  clearScope(scope: string): void {
    this.enqueue({
      operation: 'clearScope',
      scope,
    })
  }

  async getTransformList(scope: string): Promise<ViteInspectTransformListItem[]> {
    await this.flush()
    const result: ViteInspectTransformListItem[] = []
    for (const [moduleId, transforms] of this.scopes.get(scope)?.transforms ?? []) {
      for (const transform of transforms.items) {
        result.push({
          moduleId,
          publicModuleId: transforms.publicModuleId,
          name: transform.name,
          pluginId: transform.pluginId,
          hasResult: transform.hasResult,
          resultSize: transform.resultSize,
          start: transform.start,
          end: transform.end,
          invokeCount: transforms.invokeCount,
        })
      }
    }
    return result
  }

  async getDeclinedLoadMetrics(scope: string): Promise<ViteInspectDeclinedLoadMetric[]> {
    await this.flush()
    return Array.from(this.scopes.get(scope)?.declinedLoadMetrics ?? []).flatMap(([publicModuleId, metrics]) =>
      Array.from(metrics.values(), metric => ({ ...metric, publicModuleId })),
    )
  }

  async getResolveIdList(scope: string): Promise<ViteInspectResolveIdItem[]> {
    await this.flush()
    return Array.from(this.scopes.get(scope)?.resolveIds.values() ?? []).flat()
  }

  async getPluginTransformMetrics(scope: string): Promise<ViteInspectPluginMetricItem[]> {
    await this.flush()
    const metrics = new Map<string, ViteInspectPluginMetricItem>()
    for (const transforms of this.scopes.get(scope)?.transforms.values() ?? []) {
      for (const transform of transforms.items) {
        if (transform.name === DUMMY_LOAD_PLUGIN_NAME)
          continue
        addMetric(metrics, transform.pluginId, transform.name, transform.end - transform.start)
      }
    }
    return Array.from(metrics.values())
  }

  async getPluginResolveIdMetrics(scope: string): Promise<ViteInspectPluginMetricItem[]> {
    await this.flush()
    const metrics = new Map<string, ViteInspectPluginMetricItem>()
    for (const resolveIds of this.scopes.get(scope)?.resolveIds.values() ?? []) {
      for (const resolveId of resolveIds)
        addMetric(metrics, resolveId.pluginId, resolveId.name, resolveId.end - resolveId.start)
    }
    return Array.from(metrics.values())
  }

  async getModuleTransforms(scope: string, moduleId: string): Promise<ViteInspectTransformInfo[]> {
    return this.readSnapshot(async () => {
      const transforms = this.scopes.get(scope)?.transforms.get(moduleId)?.items ?? []
      return Promise.all(transforms.map(transform => this.restoreTransformInfo(transform)))
    })
  }

  async getPluginCalls(scope: string, pluginId: number): Promise<ViteInspectPluginCallInfo[]> {
    return this.readSnapshot(() => this.archives?.pluginCalls.read(scope, pluginId) ?? Promise.resolve([]))
  }

  async getFirstResolveResult(scope: string, sourceId: string): Promise<string | undefined> {
    await this.flush()
    return this.scopes.get(scope)?.resolveIds.get(sourceId)?.[0]?.result
  }

  async findModuleId(scope: string, publicModuleId: string): Promise<string | undefined> {
    await this.flush()
    const data = this.scopes.get(scope)
    if (!data)
      return undefined

    for (const [moduleId, transforms] of data.transforms) {
      if (transforms.publicModuleId === publicModuleId)
        return moduleId
    }
    for (const resolveIds of data.resolveIds.values()) {
      const matched = resolveIds.find(resolveId => resolveId.resultPublicId === publicModuleId)
      if (matched)
        return matched.result
    }
    return undefined
  }

  async getModuleIds(scope: string): Promise<string[]> {
    await this.flush()
    const data = this.scopes.get(scope)
    if (!data)
      return []

    const moduleIds = new Set(data.transforms.keys())
    for (const resolveIds of data.resolveIds.values()) {
      for (const resolveId of resolveIds)
        moduleIds.add(resolveId.result)
    }
    return Array.from(moduleIds)
  }

  getChangeVersion(): number {
    return this.changeVersion
  }

  getStats(): ViteInspectStoreStats {
    return {
      maxBatchItems: this.maxBatchItems,
      maxBatchBytes: this.maxBatchBytes,
      queuedItems: this.queuedItems,
      queuedBytes: this.queuedBytes,
      inFlightItems: this.inFlightItems,
      peakQueuedItems: this.peakQueuedItems,
      peakQueuedBytes: this.peakQueuedBytes,
      writeBatches: this.writeBatches,
    }
  }

  async flush(): Promise<void> {
    this.throwWriteError()
    while (this.queuedItems > 0 || this.scheduledPump || this.pumpPromise) {
      if (this.scheduledPump) {
        clearImmediate(this.scheduledPump)
        this.scheduledPump = undefined
      }
      this.startPump()
      if (this.pumpPromise)
        await this.pumpPromise
      this.throwWriteError()
    }
    await this.archives?.pluginCalls.flush()
    this.throwWriteError()
  }

  async close(): Promise<void> {
    this.closePromise ||= this.closeInternal()
    await this.closePromise
  }

  private enqueue(write: QueuedWrite): void {
    if (this.closing || this.closed || this.lastWriteError)
      return
    if (write.operation !== 'clearPendingLoadMetrics')
      this.changeVersion += 1

    const estimatedBytes = estimateWriteBytes(write)
    this.queue.push({ write, estimatedBytes })
    this.queuedItems += 1
    this.queuedBytes += estimatedBytes
    this.peakQueuedItems = Math.max(this.peakQueuedItems, this.queuedItems)
    this.peakQueuedBytes = Math.max(this.peakQueuedBytes, this.queuedBytes)
    this.schedulePump()
  }

  private schedulePump(): void {
    if (this.scheduledPump || this.pumpPromise || this.queuedItems === 0)
      return
    this.scheduledPump = setImmediate(() => {
      this.scheduledPump = undefined
      this.startPump()
    })
  }

  private startPump(): void {
    if (this.pumpPromise || this.queuedItems === 0 || this.lastWriteError)
      return

    this.pumpPromise = this.drainQueue()
      .catch((error) => {
        this.lastWriteError = toError(error)
        reportStorageError('writing the inspect archives', error)
      })
      .finally(() => {
        this.pumpPromise = undefined
        this.inFlightItems = 0
        if (this.queuedItems > 0 && !this.lastWriteError)
          this.schedulePump()
      })
  }

  private async drainQueue(): Promise<void> {
    while (this.queuedItems > 0) {
      await this.waitForReaders()
      const batch = this.takeBatch()
      this.inFlightItems = batch.length
      this.writeBatches += 1
      await this.writeBatch(batch)
      this.inFlightItems = 0
    }
  }

  private takeBatch(): PendingWrite[] {
    const batch: PendingWrite[] = []
    let batchBytes = 0

    while (this.queueHead < this.queue.length && batch.length < this.maxBatchItems) {
      const pending = this.queue[this.queueHead]!
      if (batch.length > 0 && batchBytes + pending.estimatedBytes > this.maxBatchBytes)
        break
      batch.push(pending)
      batchBytes += pending.estimatedBytes
      this.queue[this.queueHead] = undefined
      this.queueHead += 1
    }

    this.queuedItems -= batch.length
    this.queuedBytes = Math.max(0, this.queuedBytes - batchBytes)
    if (this.queueHead === this.queue.length) {
      this.queue = []
      this.queueHead = 0
    }
    else if (this.queueHead >= 4096 && this.queueHead * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.queueHead)
      this.queueHead = 0
    }
    return batch
  }

  private async writeBatch(batch: PendingWrite[]): Promise<void> {
    let dataWrites: Array<Exclude<QueuedWrite, { operation: 'invalidate' | 'clearScope' | 'clearPendingLoadMetrics' }>> = []
    const flushDataWrites = async () => {
      if (dataWrites.length === 0)
        return
      const current = dataWrites
      dataWrites = []
      await this.writeDataBatch(current)
    }

    for (const { write } of batch) {
      if (write.operation === 'invalidate') {
        await flushDataWrites()
        this.invalidateNow(write.scope, write.moduleId, write.publicModuleId)
      }
      else if (write.operation === 'clearPendingLoadMetrics') {
        await flushDataWrites()
        this.scopes.get(write.scope)?.pendingLoadMetrics.delete(write.transformRequest)
      }
      else if (write.operation === 'clearScope') {
        await flushDataWrites()
        this.clearScopeNow(write.scope)
      }
      else {
        dataWrites.push(write)
      }
    }
    await flushDataWrites()
  }

  private async writeDataBatch(
    writes: Array<Exclude<QueuedWrite, { operation: 'invalidate' | 'clearScope' | 'clearPendingLoadMetrics' }>>,
  ): Promise<void> {
    // The write queue has a single consumer. Config-only callers never open the archives.
    if (!this.archives) {
      const filename = typeof this.options.filename === 'function' ? this.options.filename() : this.options.filename
      this.archives = await openArchives(filename === ':memory:' ? undefined : filename)
    }
    const { payloads, pluginCalls } = this.archives
    const values: Array<string | null | undefined> = []
    const prepared: PreparedWrite[] = []
    const pluginCallWrites: InspectPluginCallWrite[] = []
    // Keyed by scope, then module id, to avoid building a composite key per write.
    const moduleStates = new Map<string, Map<string, ModuleBatchState>>()
    const getModuleState = (scope: string, moduleId: string): ModuleBatchState => {
      let scoped = moduleStates.get(scope)
      if (!scoped) {
        scoped = new Map()
        moduleStates.set(scope, scoped)
      }
      let state = scoped.get(moduleId)
      if (!state) {
        state = {}
        scoped.set(moduleId, state)
      }
      return state
    }
    const pushCode = (state: ModuleBatchState, value: string | null | undefined): number => {
      if (value != null && state.latest?.value === value)
        return state.latest.index
      const index = values.push(value) - 1
      if (value != null)
        state.latest = { value, index }
      return index
    }
    const hasSource = (state: ModuleBatchState, scope: string, moduleId: string, transformRequest?: object): boolean => {
      if (!state.source) {
        const stored = this.scopes.get(scope)?.transforms.get(moduleId)
        state.source = {
          hasSource: stored?.items.some(item => item.hasResult) ?? false,
          transformRequest: stored?.transformRequest,
        }
      }
      return state.source.hasSource && (!transformRequest || state.source.transformRequest === transformRequest)
    }

    for (const write of writes) {
      const pluginCall = getQueuedPluginCall(write)
      if (pluginCall) {
        pluginCallWrites.push({
          scope: write.scope,
          info: pluginCall,
        })
      }
      if (write.operation === 'recordPluginCall' && write.info.type !== 'load')
        continue

      const item: PreparedWrite = { write }
      if (write.operation === 'recordTransform') {
        const state = getModuleState(write.scope, write.moduleId)
        if (!hasSource(state, write.scope, write.moduleId, write.transformRequest)) {
          state.latest = undefined
          item.sourceIndex = pushCode(state, write.preTransformCode)
          state.source = { hasSource: true, transformRequest: write.transformRequest }
        }
        item.resultIndex = pushCode(state, write.info.result)
      }
      else if (write.operation === 'recordLoad') {
        const state = getModuleState(write.scope, write.moduleId)
        state.latest = undefined
        item.resultIndex = pushCode(state, write.info.result)
        state.source = { hasSource: write.info.result != null, transformRequest: write.transformRequest }
      }
      prepared.push(item)
    }

    const [ranges] = await Promise.all([
      values.length > 0 ? payloads.write(values) : Promise.resolve([]),
      pluginCalls.write(pluginCallWrites),
    ])
    for (const item of prepared)
      this.applyPreparedWrite(item, ranges)
  }

  private applyPreparedWrite(
    prepared: PreparedWrite,
    ranges: Array<ViteInspectPayloadRange | undefined>,
  ): void {
    const { write } = prepared
    if (write.operation === 'recordTransform') {
      this.applyTransform(
        write,
        rangeAt(ranges, prepared.resultIndex),
        rangeAt(ranges, prepared.sourceIndex),
      )
    }
    else if (write.operation === 'recordLoad') {
      this.applyLoad(
        write,
        rangeAt(ranges, prepared.resultIndex),
      )
    }
    else if (write.operation === 'recordPluginCall' && write.info.type === 'load') {
      // Declined loads have timing data but must not replace the module's code.
      const data = this.getScope(write.scope)
      let pendingLoadMetrics = data.pendingLoadMetrics.get(write.transformRequest)
      if (!pendingLoadMetrics) {
        pendingLoadMetrics = new Map()
        data.pendingLoadMetrics.set(write.transformRequest, pendingLoadMetrics)
      }
      let metrics = pendingLoadMetrics.get(write.info.module)
      if (!metrics) {
        metrics = new Map()
        pendingLoadMetrics.set(write.info.module, metrics)
      }
      addMetric(metrics, write.info.plugin_id, write.info.plugin_name, write.info.duration)
    }
    else if (write.operation === 'recordResolveId') {
      addResolveId(this.getScope(write.scope), {
        sourceId: write.sourceId,
        sourcePublicId: write.sourcePublicId,
        result: write.info.result,
        resultPublicId: write.resultPublicId,
        name: write.info.name,
        pluginId: write.info.plugin_id,
        start: write.info.start,
        end: write.info.end,
      })
    }
  }

  private applyTransform(
    write: Extract<QueuedWrite, { operation: 'recordTransform' }>,
    result: ViteInspectPayloadRange | undefined,
    source: ViteInspectPayloadRange | undefined,
  ): void {
    const data = this.getScope(write.scope)
    let transforms = data.transforms.get(write.moduleId)
    // A new request can reach transform through Vite's direct file read.
    // Replace the previous snapshot even when it contains a load error result.
    if (!transforms || (write.transformRequest && transforms.transformRequest !== write.transformRequest)) {
      if (transforms)
        this.archives?.payloads.reclaim(collectPayloadRanges(transforms.items))
      transforms = {
        transformRequest: write.transformRequest,
        publicModuleId: write.publicModuleId,
        invokeCount: transforms?.invokeCount ?? 0,
        items: [],
      }
      setTransforms(data, write.moduleId, transforms)
    }

    if (!transforms.items.some(item => item.hasResult)) {
      // Vite can read files itself without a successful load hook.
      this.commitDeclinedLoadMetrics(data, write.publicModuleId, write.transformRequest)
      transforms.items.push({
        name: DUMMY_LOAD_PLUGIN_NAME,
        hasResult: true,
        result: source,
        resultSize: source?.length ?? 0,
        start: write.info.start,
        end: write.info.start,
      })
      transforms.invokeCount += 1
    }
    transforms.items.push(toStoredTransformInfo(write.info, result))
  }

  private applyLoad(
    write: Extract<QueuedWrite, { operation: 'recordLoad' }>,
    result: ViteInspectPayloadRange | undefined,
  ): void {
    const data = this.getScope(write.scope)
    this.commitDeclinedLoadMetrics(data, write.publicModuleId, write.transformRequest)
    const existing = data.transforms.get(write.moduleId)
    if (existing)
      this.archives?.payloads.reclaim(collectPayloadRanges(existing.items))
    setTransforms(data, write.moduleId, {
      transformRequest: write.transformRequest,
      publicModuleId: write.publicModuleId,
      invokeCount: (existing?.invokeCount ?? 0) + 1,
      items: [toStoredTransformInfo(write.info, result)],
    })
  }

  private commitDeclinedLoadMetrics(data: ScopeData, publicModuleId: string, transformRequest?: object): void {
    // Only this request can contribute declined loads to its code snapshot.
    const pendingLoadMetrics = data.pendingLoadMetrics.get(transformRequest)
    const declinedLoadMetrics = pendingLoadMetrics?.get(publicModuleId)
    if (declinedLoadMetrics)
      data.declinedLoadMetrics.set(publicModuleId, declinedLoadMetrics)
    else
      data.declinedLoadMetrics.delete(publicModuleId)
    pendingLoadMetrics?.delete(publicModuleId)
    if (pendingLoadMetrics?.size === 0)
      data.pendingLoadMetrics.delete(transformRequest)
  }

  private invalidateNow(scope: string, moduleId: string, publicModuleId: string): void {
    const data = this.scopes.get(scope)
    if (!data) {
      this.archives?.pluginCalls.invalidate(scope, new Set([publicModuleId]))
      return
    }

    // Walk only the records linked to this module through the indexes, instead of rescanning the whole scope.
    const invalidIds = new Set<string>()
    const invalidPublicIds = new Set<string>()
    const pendingIds: string[] = []
    const pendingPublicIds: string[] = []
    const linkedResolveIds = new Set<ViteInspectResolveIdItem>()
    const addInvalid = (id: string, publicId: string) => {
      if (!invalidIds.has(id)) {
        invalidIds.add(id)
        pendingIds.push(id)
      }
      if (!invalidPublicIds.has(publicId)) {
        invalidPublicIds.add(publicId)
        pendingPublicIds.push(publicId)
      }
    }
    const linkResolveIds = (items: Set<ViteInspectResolveIdItem> | undefined) => {
      for (const item of items ?? []) {
        if (linkedResolveIds.has(item))
          continue
        linkedResolveIds.add(item)
        addInvalid(item.sourceId, item.sourcePublicId)
        addInvalid(item.result, item.resultPublicId)
      }
    }

    addInvalid(moduleId, publicModuleId)
    while (pendingIds.length > 0 || pendingPublicIds.length > 0) {
      const id = pendingIds.pop()
      if (id !== undefined) {
        const transforms = data.transforms.get(id)
        if (transforms)
          addInvalid(id, transforms.publicModuleId)
        linkResolveIds(data.resolveIdsById.get(id))
        continue
      }
      const publicId = pendingPublicIds.pop()!
      for (const transformId of data.transformIdsByPublicId.get(publicId) ?? [])
        addInvalid(transformId, data.transforms.get(transformId)!.publicModuleId)
      linkResolveIds(data.resolveIdsByPublicId.get(publicId))
    }

    const reclaimed: ViteInspectPayloadRange[] = []
    for (const id of invalidIds) {
      const transforms = data.transforms.get(id)
      if (!transforms)
        continue
      reclaimed.push(...collectPayloadRanges(transforms.items))
      deleteTransforms(data, id)
    }
    this.archives?.payloads.reclaim(reclaimed)

    deleteResolveIds(data, linkedResolveIds)

    for (const id of invalidPublicIds) {
      data.declinedLoadMetrics.delete(id)
      for (const [request, pendingLoadMetrics] of data.pendingLoadMetrics) {
        pendingLoadMetrics.delete(id)
        if (pendingLoadMetrics.size === 0)
          data.pendingLoadMetrics.delete(request)
      }
    }

    this.archives?.pluginCalls.invalidate(scope, invalidPublicIds)
  }

  private clearScopeNow(scope: string): void {
    const data = this.scopes.get(scope)
    if (!data) {
      this.archives?.pluginCalls.clearScope(scope)
      return
    }
    const ranges: ViteInspectPayloadRange[] = []
    for (const transforms of data.transforms.values())
      ranges.push(...collectPayloadRanges(transforms.items))
    this.archives?.payloads.reclaim(ranges)
    this.archives?.pluginCalls.clearScope(scope)
    this.scopes.delete(scope)
  }

  private async restoreTransformInfo(info: StoredViteInspectTransformInfo): Promise<ViteInspectTransformInfo> {
    const result = info.result ? await this.archives!.payloads.read(info.result) : undefined
    return {
      name: info.name,
      plugin_id: info.pluginId,
      result: info.hasResult ? result : undefined,
      start: info.start,
      end: info.end,
      order: info.order,
      error: info.error,
    }
  }

  private async readSnapshot<T>(read: () => Promise<T>): Promise<T> {
    await this.flush()
    this.activeReaders += 1
    try {
      return await read()
    }
    finally {
      this.activeReaders -= 1
      if (this.activeReaders === 0) {
        for (const resolve of this.readerWaiters.splice(0))
          resolve()
      }
    }
  }

  private waitForReaders(): Promise<void> | undefined {
    if (this.activeReaders === 0)
      return undefined
    return new Promise((resolve) => {
      this.readerWaiters.push(resolve)
    })
  }

  private getScope(scope: string): ScopeData {
    let data = this.scopes.get(scope)
    if (!data) {
      data = {
        transforms: new Map(),
        resolveIds: new Map(),
        transformIdsByPublicId: new Map(),
        resolveIdsById: new Map(),
        resolveIdsByPublicId: new Map(),
        declinedLoadMetrics: new Map(),
        pendingLoadMetrics: new Map(),
      }
      this.scopes.set(scope, data)
    }
    return data
  }

  private async closeInternal(): Promise<void> {
    this.closing = true
    let thrownError: unknown
    try {
      await this.flush()
    }
    catch (error) {
      thrownError = error
    }

    if (this.scheduledPump) {
      clearImmediate(this.scheduledPump)
      this.scheduledPump = undefined
    }
    try {
      await this.archives?.payloads.close()
    }
    catch (error) {
      thrownError ??= error
      reportStorageError('closing the payload archive', error)
    }
    try {
      await this.archives?.pluginCalls.close()
    }
    catch (error) {
      thrownError ??= error
      reportStorageError('closing the plugin call archive', error)
    }
    this.queue = []
    this.queueHead = 0
    this.queuedItems = 0
    this.queuedBytes = 0
    this.scopes.clear()
    this.closed = true

    if (thrownError)
      throw thrownError
  }

  private throwWriteError(): void {
    if (this.lastWriteError)
      throw this.lastWriteError
  }
}

function addMetric(
  metrics: Map<string, ViteInspectPluginMetricItem>,
  pluginId: number | undefined,
  pluginName: string,
  duration: number,
): void {
  const key = pluginId == null || pluginId < 0 ? pluginName : String(pluginId)
  let metric = metrics.get(key)
  if (!metric) {
    metric = {
      pluginId,
      pluginName,
      invokeCount: 0,
      totalTime: 0,
    }
    metrics.set(key, metric)
  }
  metric.invokeCount += 1
  metric.totalTime += duration
}

function setTransforms(data: ScopeData, id: string, transforms: StoredModuleTransforms): void {
  deleteTransforms(data, id)
  data.transforms.set(id, transforms)
  addToIndex(data.transformIdsByPublicId, transforms.publicModuleId, id)
}

function deleteTransforms(data: ScopeData, id: string): void {
  const existing = data.transforms.get(id)
  if (!existing)
    return
  data.transforms.delete(id)
  removeFromIndex(data.transformIdsByPublicId, existing.publicModuleId, id)
}

function addResolveId(data: ScopeData, item: ViteInspectResolveIdItem): void {
  let items = data.resolveIds.get(item.sourceId)
  if (!items) {
    items = []
    data.resolveIds.set(item.sourceId, items)
  }
  items.push(item)
  addToIndex(data.resolveIdsById, item.sourceId, item)
  addToIndex(data.resolveIdsById, item.result, item)
  addToIndex(data.resolveIdsByPublicId, item.sourcePublicId, item)
  addToIndex(data.resolveIdsByPublicId, item.resultPublicId, item)
}

function deleteResolveIds(data: ScopeData, items: Set<ViteInspectResolveIdItem>): void {
  const sourceIds = new Set<string>()
  for (const item of items) {
    sourceIds.add(item.sourceId)
    removeFromIndex(data.resolveIdsById, item.sourceId, item)
    removeFromIndex(data.resolveIdsById, item.result, item)
    removeFromIndex(data.resolveIdsByPublicId, item.sourcePublicId, item)
    removeFromIndex(data.resolveIdsByPublicId, item.resultPublicId, item)
  }
  for (const sourceId of sourceIds) {
    const remaining = data.resolveIds.get(sourceId)!.filter(item => !items.has(item))
    if (remaining.length > 0)
      data.resolveIds.set(sourceId, remaining)
    else
      data.resolveIds.delete(sourceId)
  }
}

function addToIndex<T>(index: Map<string, Set<T>>, key: string, value: T): void {
  let values = index.get(key)
  if (!values) {
    values = new Set()
    index.set(key, values)
  }
  values.add(value)
}

function removeFromIndex<T>(index: Map<string, Set<T>>, key: string, value: T): void {
  const values = index.get(key)
  if (!values)
    return
  values.delete(value)
  if (values.size === 0)
    index.delete(key)
}

function collectPayloadRanges(items: StoredViteInspectTransformInfo[]): ViteInspectPayloadRange[] {
  const ranges = new Map<string, ViteInspectPayloadRange>()
  for (const item of items) {
    if (item.result)
      ranges.set(`${item.result.offset}:${item.result.length}`, item.result)
  }
  return Array.from(ranges.values())
}

function toStoredTransformInfo(
  info: ViteInspectTransformInfo,
  result: ViteInspectPayloadRange | undefined,
): StoredViteInspectTransformInfo {
  return {
    name: info.name,
    pluginId: info.plugin_id,
    hasResult: info.result != null,
    result,
    resultSize: result?.length ?? 0,
    start: info.start,
    end: info.end,
    order: info.order,
    error: info.error,
  }
}

function rangeAt(
  ranges: Array<ViteInspectPayloadRange | undefined>,
  index: number | undefined,
): ViteInspectPayloadRange | undefined {
  return index == null ? undefined : ranges[index]
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && value! > 0
    ? Math.max(1, Math.floor(value!))
    : fallback
}

function estimateWriteBytes(write: QueuedWrite): number {
  const pluginCall = write.operation === 'invalidate' || write.operation === 'clearScope' || write.operation === 'clearPendingLoadMetrics'
    ? undefined
    : getQueuedPluginCall(write)
  const pluginCallBytes = pluginCall
    ? (48
      + estimateStringBytes(pluginCall.id)
      + estimateStringBytes(pluginCall.plugin_name)
      + estimateStringBytes(pluginCall.module))
    : 0
  if (write.operation === 'recordTransform') {
    return pluginCallBytes
      + estimateStringBytes(write.info.result)
      + estimateStringBytes(write.preTransformCode)
  }
  if (write.operation === 'recordLoad') {
    return pluginCallBytes
      + estimateStringBytes(write.info.result)
  }
  return pluginCallBytes
}

function getQueuedPluginCall(
  write: Exclude<QueuedWrite, { operation: 'invalidate' | 'clearScope' | 'clearPendingLoadMetrics' }>,
): ViteInspectPluginCallInfo | undefined {
  return write.operation === 'recordPluginCall' ? write.info : write.pluginCall
}

function estimateStringBytes(value: unknown): number {
  return typeof value === 'string' ? value.length * 2 : 0
}

function reportStorageError(operation: string, error: unknown): void {
  diagnostics.VDT0003({ operation, cause: toError(error) }, { method: 'error' })
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
