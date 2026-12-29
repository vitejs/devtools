import { collectStaticRpcDump, createClientFromDump, dumpFunctions } from 'devframe/rpc/dump'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RolldownEventsReader } from '../../rolldown/events-reader'
import { rolldownGetAssetDetails } from '../functions/rolldown-get-asset-details'
import { rolldownGetAssetsList } from '../functions/rolldown-get-assets-list'
import { rolldownGetChunkInfo } from '../functions/rolldown-get-chunk-info'
import { rolldownGetChunksGraph } from '../functions/rolldown-get-chunks-graph'
import { rolldownGetModuleInfo } from '../functions/rolldown-get-module-info'
import { rolldownGetPackageDetails } from '../functions/rolldown-get-package-details'
import { rolldownGetPackages } from '../functions/rolldown-get-packages'

const { manager } = vi.hoisted(() => ({
  manager: { list: vi.fn(), loadAssetSession: vi.fn(), loadPackageSession: vi.fn() },
}))
vi.mock('../utils', () => ({ getLogsManager: () => manager }))

const functions = [rolldownGetAssetsList, rolldownGetAssetDetails, rolldownGetChunksGraph, rolldownGetChunkInfo, rolldownGetPackages, rolldownGetPackageDetails]
const readers: RolldownEventsReader[] = []
afterEach(() => {
  readers.splice(0).forEach(reader => reader.dispose())
  vi.resetAllMocks()
})

function fixture(session: string) {
  const reader = RolldownEventsReader.get(`/static-report-test/${session}/logs.json`)
  readers.push(reader)
  const asset = { filename: `${session}.js`, size: 42, chunk_id: 0 }
  const chunk = { chunk_id: 0, name: session, imports: [], modules: [] }
  vi.spyOn(reader, 'readRenderChunkCalls').mockResolvedValue([
    { id: session, plugin_id: 0, plugin_name: 'banner', timestamp_start: 1, timestamp_end: 3, duration: 2, source_code_size: 34, transformed_code_size: 42, unchanged: false },
  ])
  // Only fields read by these RPCs are needed; the real reader supplies the maps.
  reader.manager.assets.set(asset.filename, asset as any)
  reader.manager.chunks.set(0, chunk as any)
  reader.manager.chunkAssetMap.set(0, asset as any)
  reader.manager.packageGraphReady = true
  reader.manager.packages.set('dep', {
    package_id: 'dep',
    name: 'dep',
    version: '1.0.0',
    package_root: '/node_modules/dep',
    dependency_type: 'dependency',
    is_used: true,
    size: 42,
    modules: [],
  } as any)
  return reader
}

async function exportReport() {
  const dump = await collectStaticRpcDump(functions, {})
  const manifest = JSON.parse(JSON.stringify(dump.manifest))
  const store = await dumpFunctions(functions, {})
  return { manifest, client: createClientFromDump(JSON.parse(JSON.stringify(store))) }
}

describe('rolldown details', () => {
  it('returns undefined for a missing chunk without reading its hooks', async () => {
    const reader = fixture('first')
    manager.loadAssetSession.mockResolvedValue(reader)
    const { handler } = await rolldownGetChunkInfo.setup!({} as any)
    expect(await handler!({ session: 'first', id: 999 })).toBeUndefined()
    expect(reader.readRenderChunkCalls).not.toHaveBeenCalled()
  })

  it('adds renderChunk calls to chunk details and leaves the shared chunk intact', async () => {
    const reader = fixture('first')
    manager.loadAssetSession.mockResolvedValue(reader)
    const { handler } = await rolldownGetChunkInfo.setup!({} as any)
    const details = await handler!({ session: 'first', id: 0 })
    expect(details).toMatchObject({
      asset: { filename: 'first.js' },
      render_chunk_calls: [{ id: 'first', plugin_name: 'banner' }],
    })
    expect(reader.manager.chunks.get(0)).toEqual({ chunk_id: 0, name: 'first', imports: [], modules: [] })
  })

  it('preserves chunk and call order in module details without duplicating asset content or mutating shared chunks', async () => {
    const reader = fixture('first')
    manager.loadAssetSession.mockResolvedValue(reader)
    reader.manager.eventCount = 1
    const module = '/src/shared.js'
    const chunk = reader.manager.chunks.get(0)!
    chunk.modules.push(module)
    reader.manager.chunks.set(2, { ...chunk, chunk_id: 2 })
    const asset = reader.manager.chunkAssetMap.get(0)!
    asset.content = 'original'
    reader.manager.assets.set('earlier.js', { filename: 'earlier.js', size: 9, chunk_id: 2, content: 'previous' })
    const shared = structuredClone(reader.manager.chunks)
    vi.spyOn(reader, 'readModuleBuildMetrics').mockResolvedValue({ loads: [], transforms: [], resolve_ids: [] })
    vi.mocked(reader.readRenderChunkCalls).mockImplementation(async chunkId => [2, 1].map(pluginId => ({
      id: `${chunkId}-${pluginId}`,
      plugin_id: pluginId,
      plugin_name: 'banner',
      timestamp_start: 1,
      timestamp_end: 3,
      duration: 2,
      source_code_size: 34,
      transformed_code_size: 42,
      unchanged: false,
    })))

    const { handler } = await rolldownGetModuleInfo.setup!({} as any)
    const details = await handler!({ session: 'first', module })
    expect(details?.chunks).toMatchObject([
      { chunk_id: 0, asset: { filename: 'first.js', size: 42, content: null }, render_chunk_calls: [{ id: '0-2' }, { id: '0-1' }] },
      { chunk_id: 2, asset: { filename: 'earlier.js', content: null }, render_chunk_calls: [{ id: '2-2' }, { id: '2-1' }] },
    ])
    expect(details?.assets).toMatchObject([{ content: 'original' }, { content: 'previous' }])
    expect(asset.content).toBe('original')
    expect(reader.manager.chunks).toEqual(shared)
  })
})

describe('static Rolldown report', () => {
  it.each(functions.map(fn => [fn.name, fn] as const))('replays %s for every session', async (name, fn) => {
    const sessions = new Map(['first', 'second'].map(id => [id, fixture(id)]))
    manager.list.mockResolvedValue(Array.from(sessions.keys(), id => ({ id })))
    manager.loadAssetSession.mockImplementation(async id => sessions.get(id))
    manager.loadPackageSession.mockImplementation(async id => sessions.get(id))
    const { manifest, client } = await exportReport()
    expect(manifest[name]).toBeDefined()
    for (const session of sessions.keys()) {
      const input = name.endsWith('get-asset-details')
        ? { session, id: `${session}.js` }
        : name.endsWith('get-chunk-info')
          ? { session, id: 0 }
          : name.endsWith('get-package-details')
            ? { session, id: 'dep' }
            : { session }
      const { handler } = await fn.setup!({} as any)
      const live = await handler!(input as never)
      expect(live).toBeDefined()
      await expect(client[name]!(input as never)).resolves.toEqual(JSON.parse(JSON.stringify(live)))
    }
  })

  it('exports an empty session list without loading readers', async () => {
    manager.list.mockResolvedValue([])
    await exportReport()
    expect(manager.loadAssetSession).not.toHaveBeenCalled()
    expect(manager.loadPackageSession).not.toHaveBeenCalled()
  })
})
