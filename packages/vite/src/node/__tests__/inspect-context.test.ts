import type { Environment, Plugin, ResolvedConfig } from 'vite'
import type { ViteInspectStoreOptions } from '../inspect/store'
import type { ViteInspectPluginCallInfo } from '../inspect/types'
import { existsSync, mkdtempSync, rmSync, statSync, truncateSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ViteInspectContext } from '../inspect/context'
import { hijackPlugin } from '../inspect/hijack'
import { createInspectPayloadStore } from '../inspect/store/payload'

const contexts: ViteInspectContext[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.close()))
})

async function createFixture(options: {
  root?: string
  store?: ViteInspectStoreOptions
} = {}) {
  const config = {
    root: options.root || '/project',
    resolve: {
      extensions: ['.js'],
    },
    plugins: [
      { name: 'vite:load-fallback' },
      { name: 'plugin-a', enforce: 'pre' },
      { name: 'plugin-b' },
    ],
  } as ResolvedConfig
  const env = {
    name: 'client',
    mode: 'build',
    getTopLevelConfig: () => config,
  } as Environment
  const ctx = await ViteInspectContext.create(options.store)
  contexts.push(ctx)
  const vite = ctx.getViteContext(config)
  const envCtx = vite.getEnvContext(env)

  return {
    ctx,
    vite,
    env,
    envCtx,
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 1000 && !condition(); index++)
    await new Promise(resolve => setImmediate(resolve))
  expect(condition()).toBe(true)
}

describe('vite inspect context', () => {
  it('only exposes and records configured environments', async () => {
    const config = {
      root: '/project',
      plugins: [],
      devtools: {
        config: {
          environments: ['client'],
        },
      },
    } as unknown as ResolvedConfig
    const client = {
      name: 'client',
      mode: 'dev',
      getTopLevelConfig: () => config,
    } as Environment
    const ssr = {
      name: 'ssr',
      mode: 'dev',
      getTopLevelConfig: () => config,
    } as Environment
    const ctx = await ViteInspectContext.create()
    contexts.push(ctx)
    const vite = ctx.getViteContext(config)

    vite.registerEnvironmentNames(['client', 'ssr'])

    expect(vite.getEnvContext(client)).toBeDefined()
    expect(vite.isEnvironmentEnabled(ssr.name)).toBe(false)
    expect(ctx.getEnvContext(ssr)).toBeUndefined()
    expect(ctx.getMetadata().instances[0]).toMatchObject({
      environments: ['client'],
      environmentPlugins: {
        client: [],
      },
    })
  })

  it('records module transforms and normalizes version query by default', async () => {
    const { envCtx } = await createFixture()

    envCtx.recordTransform('/src/main.ts?v=123456', {
      name: 'plugin-a',
      result: 'export const value = 1',
      start: 10,
      end: 16,
      order: 'pre',
    }, 'const value = 1')

    const modules = await envCtx.getModulesList()

    expect(modules).toMatchObject([
      {
        id: '/src/main.ts',
        plugins: [
          { name: '__load__', transform: 0 },
          { name: 'plugin-a', transform: 6 },
        ],
        totalTime: 6,
        invokeCount: 1,
        sourceSize: 15,
        distSize: 22,
      },
    ])
  })

  it('records resolveId chains and plugin metrics', async () => {
    const { envCtx } = await createFixture()

    envCtx.recordResolveId('/src/main.ts', {
      name: 'plugin-a',
      result: '/src/resolved.ts',
      start: 0,
      end: 4,
    })
    envCtx.recordTransform('/src/resolved.ts', {
      name: 'plugin-b',
      result: 'export {}',
      start: 5,
      end: 8,
    }, '')

    await expect(envCtx.resolveId('/src/main.ts')).resolves.toBe('/src/resolved.ts')
    expect(await envCtx.getPluginMetrics()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'plugin-a',
        resolveId: {
          invokeCount: 1,
          totalTime: 4,
        },
      }),
      expect.objectContaining({
        name: 'plugin-b',
        transform: {
          invokeCount: 1,
          totalTime: 3,
        },
      }),
    ]))
  })

  it('records plugin call details by plugin id', async () => {
    const { envCtx, vite } = await createFixture()

    const pluginA = vite.config.plugins[1]!
    const pluginB = vite.config.plugins[2]!

    envCtx.recordResolveId('/src/main.ts', {
      name: 'plugin-a',
      result: '/src/resolved.ts',
      start: 0,
      end: 4,
    }, pluginA)
    envCtx.recordLoad('/src/resolved.ts', {
      name: 'plugin-a',
      result: 'export const value = 1',
      start: 5,
      end: 7,
    }, pluginA)
    envCtx.recordTransform('/src/resolved.ts', {
      name: 'plugin-b',
      result: 'export const value = 2',
      start: 8,
      end: 14,
    }, 'export const value = 1', pluginB)

    await expect(envCtx.getPluginDetails(1)).resolves.toMatchObject({
      plugin_name: 'plugin-a',
      plugin_id: 1,
      calls: [
        {
          type: 'resolve',
          plugin_id: 1,
          plugin_name: 'plugin-a',
          module: '/src/resolved.ts',
          duration: 4,
          timestamp_start: 0,
          timestamp_end: 4,
        },
        {
          type: 'load',
          plugin_id: 1,
          plugin_name: 'plugin-a',
          module: '/src/resolved.ts',
          duration: 2,
          unchanged: false,
        },
      ],
      resolveIdMetrics: [
        expect.objectContaining({ type: 'resolve' }),
      ],
      loadMetrics: [
        expect.objectContaining({ type: 'load' }),
      ],
      transformMetrics: [],
    })

    await expect(envCtx.getPluginDetails(2)).resolves.toMatchObject({
      plugin_name: 'plugin-b',
      transformMetrics: [
        expect.objectContaining({
          type: 'transform',
          duration: 6,
          unchanged: false,
        }),
      ],
    })
  })

  it('maps plugin call modules to graph module ids', async () => {
    const { envCtx, vite } = await createFixture()
    const pluginA = vite.config.plugins[1]!

    envCtx.recordResolveId('/src/main.ts', {
      name: 'plugin-a',
      result: '/src/resolved.js',
      start: 0,
      end: 1,
    }, pluginA)
    envCtx.recordResolveIdCall('/src/resolved', {
      name: 'plugin-a',
      start: 2,
      end: 3,
    }, pluginA)

    await expect(envCtx.getPluginDetails(1)).resolves.toMatchObject({
      calls: [
        {
          module: '/src/resolved.js',
          graphModuleId: '/src/resolved.js',
        },
        {
          module: '/src/resolved',
          graphModuleId: '/src/resolved.js',
        },
      ],
    })
  })

  it('reuses the module graph resolver until inspect modules change', async () => {
    const { ctx, envCtx, vite } = await createFixture()
    const pluginA = vite.config.plugins[1]!
    const getTransformList = vi.spyOn(ctx.store, 'getTransformList')

    envCtx.recordTransform('/src/main.js', {
      name: 'plugin-a',
      result: 'export {}',
      start: 0,
      end: 1,
    }, '', pluginA)
    await envCtx.getModulesList()
    expect(getTransformList).toHaveBeenCalledTimes(1)

    await envCtx.getPluginDetails(1)
    expect(getTransformList).toHaveBeenCalledTimes(1)

    envCtx.recordTransform('/src/next.js', {
      name: 'plugin-a',
      result: 'export {}',
      start: 2,
      end: 3,
    }, '', pluginA)
    await envCtx.getPluginDetails(1)
    expect(getTransformList).toHaveBeenCalledTimes(2)
  })

  it('serves concurrent detail queries while indexed calls are pending', async () => {
    const { envCtx, vite } = await createFixture()
    const pluginA = vite.config.plugins[1]!
    const pluginB = vite.config.plugins[2]!

    envCtx.recordLoadCall('/src/a.ts', {
      name: 'plugin-a',
      start: 0,
      end: 1,
    }, pluginA)
    envCtx.recordLoadCall('/src/b.ts', {
      name: 'plugin-b',
      start: 2,
      end: 3,
    }, pluginB)

    const [detailsA, detailsB] = await Promise.all([
      envCtx.getPluginDetails(1),
      envCtx.getPluginDetails(2),
    ])
    expect(detailsA.calls).toHaveLength(1)
    expect(detailsB.calls).toHaveLength(1)
  })

  it('clears module-related inspect data on invalidation', async () => {
    const { envCtx, vite } = await createFixture()

    const pluginA = vite.config.plugins[1]!
    const pluginB = vite.config.plugins[2]!

    envCtx.recordResolveId('/src/main.ts', {
      name: 'plugin-a',
      result: '/src/resolved.ts',
      start: 0,
      end: 4,
    }, pluginA)
    envCtx.recordLoad('/src/resolved.ts', {
      name: 'plugin-a',
      result: 'export const value = 1',
      start: 5,
      end: 7,
    }, pluginA)
    envCtx.recordTransform('/src/resolved.ts', {
      name: 'plugin-b',
      result: 'export const value = 2',
      start: 8,
      end: 14,
    }, 'export const value = 1', pluginB)
    envCtx.recordTransform('/src/other.ts', {
      name: 'plugin-a',
      result: 'export const other = 1',
      start: 15,
      end: 18,
    }, '', pluginA)

    envCtx.invalidate('/src/resolved.ts')

    await expect(envCtx.getModuleTransformInfo('/src/resolved.ts')).resolves.toMatchObject({
      transforms: [],
    })
    expect((await envCtx.getModulesList()).map(module => module.id)).toEqual(['/src/other.ts'])
    expect((await envCtx.getPluginDetails(1)).calls.map(call => call.module)).toEqual(['/src/other.ts'])
    expect((await envCtx.getPluginDetails(2)).calls).toEqual([])
    expect(await envCtx.getPluginMetrics()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'plugin-a',
        transform: {
          invokeCount: 1,
          totalTime: 3,
        },
        resolveId: {
          invokeCount: 0,
          totalTime: 0,
        },
      }),
    ]))
  })

  it('clears environment inspect data for a full reload', async () => {
    const { envCtx, vite } = await createFixture()

    const pluginA = vite.config.plugins[1]!
    envCtx.recordResolveId('/src/main.ts', {
      name: 'plugin-a',
      result: '/src/resolved.ts',
      start: 0,
      end: 4,
    }, pluginA)
    envCtx.recordTransform('/src/resolved.ts', {
      name: 'plugin-a',
      result: 'export const value = 1',
      start: 5,
      end: 8,
    }, '', pluginA)

    expect(await envCtx.getModulesList()).toHaveLength(1)

    envCtx.clearScope()

    expect(await envCtx.getModulesList()).toEqual([])
    expect((await envCtx.getPluginMetrics()).every((metric) => {
      return metric.transform.invokeCount === 0 && metric.resolveId.invokeCount === 0
    })).toBe(true)
    await expect(envCtx.getModuleTransformInfo('/src/resolved.ts')).resolves.toMatchObject({
      transforms: [],
    })
  })

  it('supports file-backed inspect storage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-'))
    const storageDir = join(dir, 'inspect')
    const filename = join(storageDir, 'payloads.bin')
    const pluginCallsFilename = join(storageDir, 'plugin-calls.bin')
    const ctx = await ViteInspectContext.create({
      filename,
    })
    contexts.push(ctx)
    const vite = ctx.getViteContext({
      root: '/project',
      plugins: [
        { name: 'plugin-a' },
      ],
    } as ResolvedConfig)
    const env = {
      name: 'client',
      mode: 'build',
      getTopLevelConfig: () => vite.config,
    } as Environment
    const envCtx = vite.getEnvContext(env)
    const result = `export const value = '${'café'.repeat(4096)}'`
    const source = `const value = '${'source'.repeat(4096)}'`
    envCtx.recordTransform('/src/main.ts', {
      name: 'plugin-a',
      result,
      start: 0,
      end: 1,
    }, source)
    expect(await envCtx.getModulesList()).toHaveLength(1)
    await expect(envCtx.getModuleTransformInfo('/src/main.ts')).resolves.toEqual({
      resolvedId: '/src/main.ts',
      transforms: [
        {
          name: '__load__',
          result: source,
          start: 0,
          end: 0,
        },
        {
          name: 'plugin-a',
          plugin_id: 0,
          result,
          start: 0,
          end: 1,
        },
      ],
    })
    await expect(envCtx.getPluginDetails(0)).resolves.toMatchObject({
      calls: [
        {
          id: 'transform:0:0',
          type: 'transform',
          plugin_id: 0,
          plugin_name: 'plugin-a',
          module: '/src/main.ts',
          duration: 1,
          unchanged: false,
        },
      ],
    })
    expect(existsSync(pluginCallsFilename)).toBe(true)
    expect(statSync(pluginCallsFilename).size).toBe(72)

    await ctx.close()

    expect(existsSync(filename)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('reuses released file payload ranges after invalidation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-reuse-'))
    const filename = join(dir, 'payloads.bin')
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        filename,
      },
    })
    const recordTransform = async () => {
      await envCtx.recordTransform('/src/reused.ts', {
        name: 'plugin-a',
        result: `export const value = '${'result'.repeat(4096)}'`,
        start: 0,
        end: 1,
      }, `const value = '${'source'.repeat(4096)}'`, vite.config.plugins[1])
      await ctx.store.flush()
    }

    await recordTransform()
    const initialSize = statSync(filename).size

    for (let cycle = 0; cycle < 5; cycle++) {
      envCtx.invalidate('/src/reused.ts')
      await ctx.store.flush()
      await recordTransform()
      expect(statSync(filename).size).toBe(initialSize)
    }

    await ctx.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps invalidated plugin calls out of indexed append-only segments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-call-reuse-'))
    const filename = join(dir, 'payloads.bin')
    const pluginCallsFilename = join(dir, 'plugin-calls.bin')
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        filename,
        maxBatchItems: 16,
      },
    })
    const plugin = vite.config.plugins[1]!
    const recordCalls = async (start: number) => {
      for (let index = 0; index < 64; index++) {
        envCtx.recordLoadCall('/src/reused.ts', {
          name: 'plugin-a',
          start: start + index,
          end: start + index + 1,
        }, plugin)
      }
      await ctx.store.flush()
    }

    await recordCalls(0)
    const initialSize = statSync(pluginCallsFilename).size
    expect(initialSize).toBe(32 + 64 * 40)
    expect((await envCtx.getPluginDetails(1)).calls).toHaveLength(64)

    envCtx.invalidate('/src/reused.ts')
    await ctx.store.flush()
    expect((await envCtx.getPluginDetails(1)).calls).toEqual([])

    await recordCalls(100)
    expect(statSync(pluginCallsFilename).size).toBe(initialSize * 2)
    expect((await envCtx.getPluginDetails(1)).calls).toHaveLength(64)

    envCtx.clearScope()
    await ctx.store.flush()
    expect((await envCtx.getPluginDetails(1)).calls).toEqual([])

    await recordCalls(200)
    expect(statSync(pluginCallsFilename).size).toBe(initialSize * 3)
    expect((await envCtx.getPluginDetails(1)).calls).toHaveLength(64)

    await ctx.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads only the indexed segments for the selected plugin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-call-index-'))
    const filename = join(dir, 'payloads.bin')
    const pluginCallsFilename = join(dir, 'plugin-calls.bin')
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        filename,
      },
    })
    const pluginA = vite.config.plugins[1]!
    const pluginB = vite.config.plugins[2]!

    for (let index = 0; index < 64; index++) {
      envCtx.recordLoadCall(`/src/a-${index}.ts`, {
        name: 'plugin-a',
        start: index,
        end: index + 1,
      }, pluginA)
    }
    await ctx.store.flush()
    const pluginAArchiveSize = statSync(pluginCallsFilename).size

    for (let index = 0; index < 64; index++) {
      envCtx.recordLoadCall(`/src/b-${index}.ts`, {
        name: 'plugin-b',
        start: 100 + index,
        end: 101 + index,
      }, pluginB)
    }
    await ctx.store.flush()
    expect(statSync(pluginCallsFilename).size).toBeGreaterThan(pluginAArchiveSize)

    truncateSync(pluginCallsFilename, pluginAArchiveSize)

    await expect(envCtx.getPluginDetails(1)).resolves.toMatchObject({
      calls: expect.arrayContaining([
        expect.objectContaining({ plugin_name: 'plugin-a' }),
      ]),
    })
    expect((await envCtx.getPluginDetails(1)).calls).toHaveLength(64)

    await ctx.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes queued records in bounded batches without dropping them', async () => {
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        maxBatchItems: 2,
      },
    })
    for (let index = 0; index < 5; index++) {
      envCtx.recordTransform(`/src/module-${index}.ts`, {
        name: 'plugin-a',
        result: `export const value = ${index}`,
        start: index,
        end: index + 1,
      }, `const value = ${index}`, vite.config.plugins[1])
    }

    expect(ctx.store.getStats()).toMatchObject({
      maxBatchItems: 2,
      queuedItems: 5,
      peakQueuedItems: 5,
    })
    await ctx.store.flush()
    expect(ctx.store.getStats()).toMatchObject({
      queuedItems: 0,
      inFlightItems: 0,
      writeBatches: 3,
    })
    expect(await envCtx.getModulesList()).toHaveLength(5)
  })

  it('rejects flush when opening the archives fails with another batch queued', async () => {
    const error = new Error('Cannot open the inspect archives')
    const ctx = ViteInspectContext.create({
      filename: () => { throw error },
      maxBatchItems: 1,
    })
    for (const id of ['/a.ts', '/b.ts'])
      ctx.store.recordLoad('client', id, id, { name: 'plugin-a', start: 0, end: 1 })

    await expect(ctx.store.flush()).rejects.toBe(error)
    await expect(ctx.close()).rejects.toBe(error)
  })

  it('does not delay concurrent plugin hooks while writes are queued', async () => {
    const { ctx, env, envCtx, vite } = await createFixture({
      store: {
        maxBatchItems: 1,
      },
    })
    const plugin = vite.config.plugins[1]! as Plugin & {
      transform: NonNullable<Plugin['transform']>
    }
    const hookResolvers: Array<() => void> = []
    let startedHooks = 0

    plugin.transform = async (code) => {
      startedHooks += 1
      await new Promise<void>(resolve => hookResolvers.push(resolve))
      return {
        code: `${code}\n// transformed ${startedHooks}`,
        map: {
          version: 3,
          mappings: '',
        },
      }
    }
    hijackPlugin(plugin, ctx)

    const calls = Array.from({ length: 4 }, (_, index) => {
      return (plugin.transform as any).call(
        { environment: env },
        `export const value = ${index}`,
        `/src/module-${index}.ts`,
      )
    })

    await waitFor(() => startedHooks === 4)
    expect(startedHooks).toBe(4)
    hookResolvers.splice(0).forEach(resolve => resolve())
    await Promise.all(calls)
    await ctx.store.flush()

    expect(ctx.store.getStats()).toMatchObject({
      queuedItems: 0,
      inFlightItems: 0,
      writeBatches: 4,
    })
    expect(await envCtx.getModulesList()).toHaveLength(4)
  })

  it('preserves plugin results after inspect storage closes', async () => {
    const { ctx, env, vite } = await createFixture()
    const plugin = vite.config.plugins[1]! as Plugin & {
      transform: NonNullable<Plugin['transform']>
    }
    plugin.transform = code => `${code}\n// transformed`
    hijackPlugin(plugin, ctx)
    await ctx.close()

    expect((plugin.transform as any).call(
      { environment: env },
      'export const value = 1',
      '/src/module.ts',
    )).toBe('export const value = 1\n// transformed')
  })

  it('persists an oversized record without truncating it', async () => {
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        maxBatchBytes: 64,
      },
    })

    envCtx.recordTransform('/src/large.ts', {
      name: 'plugin-a',
      result: 'x'.repeat(1024),
      start: 0,
      end: 1,
    }, 'y'.repeat(1024), vite.config.plugins[1])

    await ctx.store.flush()

    expect(ctx.store.getStats()).toMatchObject({
      queuedItems: 0,
      inFlightItems: 0,
    })
    expect(ctx.store.getStats().peakQueuedBytes).toBeGreaterThanOrEqual(4096)
    expect(await envCtx.getModulesList()).toHaveLength(1)
    await expect(envCtx.getModuleTransformInfo('/src/large.ts')).resolves.toMatchObject({
      transforms: [
        { result: 'y'.repeat(1024) },
        { result: 'x'.repeat(1024) },
      ],
    })
  })

  it('applies invalidation in enqueue order', async () => {
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        maxBatchItems: 1,
      },
    })
    envCtx.recordTransform('/src/stale.ts', {
      name: 'plugin-a',
      result: 'export const stale = true',
      start: 0,
      end: 1,
    }, 'const stale = true', vite.config.plugins[1])
    envCtx.invalidate('/src/stale.ts')

    await ctx.store.flush()

    await expect(envCtx.getModuleTransformInfo('/src/stale.ts')).resolves.toMatchObject({
      transforms: [],
    })
  })

  it('preserves invalidation while payload writes are queued', async () => {
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        maxBatchItems: 1,
      },
    })

    envCtx.recordTransform('/src/stale.ts', {
      name: 'plugin-a',
      result: 'export const stale = true',
      start: 0,
      end: 1,
    }, 'const stale = true', vite.config.plugins[1])
    envCtx.invalidate('/src/stale.ts')
    await ctx.store.flush()

    expect(ctx.store.getStats()).toMatchObject({
      queuedItems: 0,
      inFlightItems: 0,
    })
    await expect(envCtx.getModuleTransformInfo('/src/stale.ts')).resolves.toMatchObject({
      transforms: [],
    })
  })

  it.runIf(typeof globalThis.gc === 'function')('releases full payloads after persistence', async () => {
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        maxBatchItems: 1,
      },
    })
    let infoRef: WeakRef<object> | undefined

    await (async () => {
      const info = {
        name: 'plugin-a',
        result: `export const retained = '${'x'.repeat(8 * 1024 * 1024)}'`,
        start: 0,
        end: 1,
      }
      infoRef = new WeakRef(info)
      await envCtx.recordTransform('/src/retained.ts', info, 'const retained = true', vite.config.plugins[1]!)
    })()

    await ctx.store.flush()
    for (let index = 0; index < 4; index++) {
      globalThis.gc!()
      await new Promise(resolve => setImmediate(resolve))
    }

    expect(infoRef?.deref()).toBeUndefined()
    expect(ctx.store.getStats()).toMatchObject({
      queuedItems: 0,
      inFlightItems: 0,
    })
  })

  it.runIf(typeof globalThis.gc === 'function')('releases plugin call objects after persistence', async () => {
    const { ctx, envCtx } = await createFixture({
      store: {
        maxBatchItems: 1,
      },
    })
    let callRef: WeakRef<ViteInspectPluginCallInfo> | undefined

    await (async () => {
      const call: ViteInspectPluginCallInfo = {
        type: 'transform',
        id: 'transform:1:0',
        duration: 1,
        plugin_id: 1,
        plugin_name: 'plugin-a',
        module: '/src/retained.ts',
        timestamp_start: 0,
        timestamp_end: 1,
        unchanged: false,
      }
      callRef = new WeakRef(call)
      ctx.store.recordPluginCall(envCtx.scope, call)
    })()

    await ctx.store.flush()
    for (let index = 0; index < 4; index++) {
      globalThis.gc!()
      await new Promise(resolve => setImmediate(resolve))
    }

    expect(callRef?.deref()).toBeUndefined()
    await expect(ctx.store.getPluginCalls(envCtx.scope, 1)).resolves.toMatchObject([
      {
        id: 'transform:1:0',
        plugin_name: 'plugin-a',
        module: '/src/retained.ts',
      },
    ])
  })

  it('records empty string load results as load output', async () => {
    const { ctx, env, envCtx, vite } = await createFixture()
    const plugin = vite.config.plugins[1]! as Plugin & {
      load: NonNullable<Plugin['load']>
    }
    plugin.load = () => ''

    hijackPlugin(plugin, ctx)
    await (plugin.load as any).call({ environment: env }, '/src/empty.ts')

    await expect(envCtx.getPluginDetails(1)).resolves.toMatchObject({
      loadMetrics: [
        {
          type: 'load',
          plugin_id: 1,
          plugin_name: 'plugin-a',
          module: '/src/empty.ts',
          unchanged: false,
        },
      ],
    })
    await expect(envCtx.getModuleTransformInfo('/src/empty.ts')).resolves.toMatchObject({
      transforms: [
        {
          name: 'plugin-a',
          result: '',
        },
      ],
    })
  })

  it.each([
    { label: 'undefined', result: undefined },
    { label: 'null', result: null },
    { label: 'unchanged code', result: 'export const value = 1' },
    { label: 'changed code', result: 'export const value = 2' },
    { label: 'empty code', result: '' },
  ])('counts transform time when the result is $label', async ({ result }) => {
    const { envCtx, vite } = await createFixture()
    const source = 'export const value = 1'
    const output = 'export const value = 3'
    const id = '/src/timing.ts'

    envCtx.recordLoad(id, {
      name: 'vite:load-fallback',
      result: source,
      start: 0,
      end: 2,
    }, vite.config.plugins[0])
    envCtx.recordTransform(id, {
      name: 'plugin-a',
      result,
      start: 10,
      end: 1210,
    }, source, vite.config.plugins[1])
    envCtx.recordTransform(id, {
      name: 'plugin-b',
      result: output,
      start: 1210,
      end: 1213,
    }, result ?? source, vite.config.plugins[2])

    await expect(envCtx.getModulesList()).resolves.toMatchObject([
      {
        id,
        plugins: [
          { name: 'vite:load-fallback', transform: 2 },
          { name: 'plugin-a', transform: 1200 },
          { name: 'plugin-b', transform: 3 },
        ],
        totalTime: 1205,
        virtual: false,
        sourceSize: source.length,
        distSize: output.length,
      },
    ])
    await expect(envCtx.getPluginDetails(1)).resolves.toMatchObject({
      transformMetrics: [{ duration: 1200 }],
    })
    await expect(envCtx.getModuleTransformInfo(id)).resolves.toMatchObject({
      transforms: [
        { name: 'vite:load-fallback', result: source },
        { name: 'plugin-a', result: result ?? undefined },
        { name: 'plugin-b', result: output },
      ],
    })
  })

  it('keeps empty string transform results in module metrics', async () => {
    const { envCtx, vite } = await createFixture()
    const pluginA = vite.config.plugins[1]!
    const pluginB = vite.config.plugins[2]!

    envCtx.recordLoad('/src/empty.ts', {
      name: 'plugin-a',
      result: '',
      start: 0,
      end: 2,
    }, pluginA)
    envCtx.recordTransform('/src/empty.ts', {
      name: 'plugin-b',
      result: 'export {}',
      start: 3,
      end: 8,
    }, '', pluginB)

    expect(await envCtx.getModulesList()).toMatchObject([
      {
        id: '/src/empty.ts',
        plugins: [
          { name: 'plugin-a', transform: 2 },
          { name: 'plugin-b', transform: 5 },
        ],
        totalTime: 7,
        sourceSize: 0,
        distSize: 9,
      },
    ])
    await expect(envCtx.getModuleTransformInfo('/src/empty.ts')).resolves.toMatchObject({
      transforms: [
        {
          name: 'plugin-a',
          result: '',
        },
        {
          name: 'plugin-b',
          result: 'export {}',
        },
      ],
    })
  })

  it('keeps same-name plugin metrics separated by plugin id', async () => {
    const config = {
      root: '/project',
      plugins: [
        { name: 'plugin-a' },
        { name: 'plugin-a' },
      ],
    } as ResolvedConfig
    const env = {
      name: 'client',
      mode: 'build',
      getTopLevelConfig: () => config,
    } as Environment
    const ctx = await ViteInspectContext.create()
    contexts.push(ctx)
    const envCtx = ctx.getViteContext(config).getEnvContext(env)

    envCtx.recordTransform('/src/a.ts', {
      name: 'plugin-a',
      result: 'export const a = 1',
      start: 0,
      end: 3,
    }, '', config.plugins[0])
    envCtx.recordTransform('/src/b.ts', {
      name: 'plugin-a',
      result: 'export const b = 1',
      start: 4,
      end: 9,
    }, '', config.plugins[1])

    expect((await envCtx.getPluginMetrics()).filter(metric => metric.name === 'plugin-a')).toMatchObject([
      {
        plugin_id: 0,
        transform: {
          invokeCount: 1,
          totalTime: 3,
        },
      },
      {
        plugin_id: 1,
        transform: {
          invokeCount: 1,
          totalTime: 5,
        },
      },
    ])
  })

  it('normalizes absolute node_modules ids relative to project root', async () => {
    const { envCtx } = await createFixture({
      root: '/workspace/packages/vite',
    })
    const rawId = '/workspace/node_modules/.pnpm/unhead@1.0.0/node_modules/unhead/dist/index.mjs'

    envCtx.recordTransform(`${rawId}?v=123456`, {
      name: 'plugin-a',
      result: 'export const head = {}',
      start: 10,
      end: 16,
      order: 'pre',
    }, 'const head = {}')

    const modules = await envCtx.getModulesList()

    expect(modules[0]?.id).toBe('../../node_modules/.pnpm/unhead@1.0.0/node_modules/unhead/dist/index.mjs')
    await expect(envCtx.getModuleTransformInfo(modules[0]!.id)).resolves.toMatchObject({
      resolvedId: rawId,
      transforms: [
        { name: '__load__' },
        { name: 'plugin-a' },
      ],
    })
  })

  it('exposes metadata for vite instances and environments', async () => {
    const { ctx, vite } = await createFixture()

    expect(ctx.getMetadata()).toMatchObject({
      instances: [
        {
          root: '/project',
          vite: vite.id,
          environments: ['client'],
          environmentPlugins: {
            client: [0, 1, 2],
          },
        },
      ],
    })
  })
  it.each(['memory', 'disk'])('counts declined loads without replacing code (%s)', async (storage) => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-load-timing-'))
    const { ctx, envCtx, vite } = await createFixture({ store: { filename: storage === 'disk' ? join(dir, 'payloads.bin') : ':memory:', maxBatchItems: 1 } })
    try {
      const id = '/src/load-timing.ts'
      const source = 'export const value = 1'
      const record = () => {
        envCtx.recordLoadCall(id, { name: 'plugin-a', start: 0, end: 200 }, vite.config.plugins[1])
        envCtx.recordLoad(id, { name: 'vite:load-fallback', result: source, start: 200, end: 202 }, vite.config.plugins[0])
        envCtx.recordTransform(id, { name: 'plugin-b', result: source, start: 202, end: 205 }, source, vite.config.plugins[2])
      }
      record()
      const assertMetrics = async (calls = 1) => {
        const [module] = await envCtx.getModulesList()
        expect(module).toMatchObject({ totalTime: 205, virtual: false, sourceSize: source.length, distSize: source.length })
        expect(module!.plugins).toContainEqual({ name: 'plugin-a', transform: 200 })
        expect((await envCtx.getModuleTransformInfo(id)).transforms.map(t => t.name)).toEqual(['vite:load-fallback', 'plugin-b'])
        expect((await envCtx.getPluginDetails(1)).loadMetrics).toHaveLength(calls)
      }
      await assertMetrics()
      record()
      await assertMetrics(2)
      envCtx.invalidate(id)
      expect(await envCtx.getModulesList()).toEqual([])
      record()
      await assertMetrics()
      envCtx.clearScope()
      expect(await envCtx.getModulesList()).toEqual([])
    }
    finally {
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['memory', 'disk'])('isolates overlapping load requests (%s)', async (storage) => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-load-requests-'))
    const { ctx, envCtx } = await createFixture({ store: {
      filename: storage === 'disk' ? join(dir, 'payloads.bin') : ':memory:',
      maxBatchItems: storage === 'disk' ? 1 : undefined,
    } })
    try {
      const id = '/src/load-requests.ts'
      const source = 'export const value = 1'
      const failedRequest = {}
      const successfulRequest = {}
      const recordCall = (request: object, duration: number) => {
        ctx.store.recordPluginCall(envCtx.scope, {
          type: 'load',
          id: `load:${duration}`,
          duration,
          plugin_id: 1,
          plugin_name: 'plugin-a',
          module: id,
          timestamp_start: 0,
          timestamp_end: duration,
          unchanged: true,
        }, request)
      }
      recordCall(failedRequest, 100)
      recordCall(successfulRequest, 20)
      ctx.store.clearPendingLoadMetrics(envCtx.scope, failedRequest)
      ctx.store.recordLoad(envCtx.scope, id, id, {
        name: 'vite:load-fallback',
        result: source,
        start: 20,
        end: 22,
      }, undefined, successfulRequest)
      ctx.store.clearPendingLoadMetrics(envCtx.scope, successfulRequest)

      const [module] = await envCtx.getModulesList()
      expect(module).toMatchObject({ totalTime: 22, sourceSize: source.length, distSize: source.length })
      expect(module!.plugins).toContainEqual({ name: 'plugin-a', transform: 20 })
      expect((await envCtx.getPluginDetails(1)).loadMetrics).toHaveLength(2)
    }
    finally {
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['memory', 'disk'])('replaces a previous request source within a write batch (%s)', async (storage) => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-source-retry-'))
    const { ctx, envCtx } = await createFixture({ store: {
      filename: storage === 'disk' ? join(dir, 'payloads.bin') : ':memory:',
    } })
    try {
      const id = '/src/source-retry.ts'
      const source = 'export const value = 1'
      const output = 'export const value = 2'
      const failedRequest = {}
      const successfulRequest = {}
      ctx.store.recordLoad(envCtx.scope, id, id, {
        name: 'failed-load',
        result: '[Error]',
        start: 0,
        end: 80,
      }, undefined, failedRequest)
      ctx.store.recordTransform(envCtx.scope, id, id, {
        name: 'plugin-a',
        start: 80,
        end: 83,
      }, source, undefined, successfulRequest)
      ctx.store.recordTransform(envCtx.scope, id, id, {
        name: 'plugin-b',
        result: output,
        start: 83,
        end: 85,
      }, source, undefined, successfulRequest)
      ctx.store.clearPendingLoadMetrics(envCtx.scope, failedRequest)
      ctx.store.clearPendingLoadMetrics(envCtx.scope, successfulRequest)

      expect((await envCtx.getModuleTransformInfo(id)).transforms).toMatchObject([
        { name: '__load__', result: source },
        { name: 'plugin-a' },
        { name: 'plugin-b', result: output },
      ])
      expect(await envCtx.getModulesList()).toMatchObject([
        { id, sourceSize: source.length, distSize: output.length, invokeCount: 2 },
      ])
    }
    finally {
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('vite inspect unchanged results', () => {
  it('stores a result that matches its input once and reads it back for every step', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-unchanged-'))
    const filename = join(dir, 'payloads.bin')
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        filename,
      },
    })
    const source = `const value = '${'s'.repeat(1024)}'`
    const transformed = `export const value = '${'t'.repeat(1024)}'`
    const record = () => {
      envCtx.recordTransform('/src/same.ts', {
        name: 'plugin-a',
        result: transformed,
        start: 0,
        end: 1,
      }, source, vite.config.plugins[1])
      // plugin-b returns its input untouched.
      envCtx.recordTransform('/src/same.ts', {
        name: 'plugin-b',
        result: transformed,
        start: 1,
        end: 2,
      }, transformed, vite.config.plugins[2])
    }

    try {
      record()
      await ctx.store.flush()
      expect(statSync(filename).size).toBe(source.length + transformed.length)
      await expect(envCtx.getModuleTransformInfo('/src/same.ts')).resolves.toMatchObject({
        transforms: [
          { name: '__load__', result: source },
          { name: 'plugin-a', result: transformed },
          { name: 'plugin-b', result: transformed },
        ],
      })
      expect((await envCtx.getPluginDetails(2)).calls).toMatchObject([{ unchanged: true }])

      // The shared payload is released once and its range is reused without corruption.
      for (let cycle = 0; cycle < 3; cycle++) {
        envCtx.invalidate('/src/same.ts')
        record()
        await ctx.store.flush()
        expect(statSync(filename).size).toBe(source.length + transformed.length)
      }
      await expect(envCtx.getModuleTransformInfo('/src/same.ts')).resolves.toMatchObject({
        transforms: [
          { name: '__load__', result: source },
          { name: 'plugin-a', result: transformed },
          { name: 'plugin-b', result: transformed },
        ],
      })
    }
    finally {
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('vite inspect storage fallback', () => {
  it('keeps records in memory after an archive write fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-fallback-'))
    const handle = await open(join(dir, 'probe.bin'), 'w+')
    const fileHandlePrototype = Object.getPrototypeOf(handle)
    await handle.close()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { ctx, envCtx, vite } = await createFixture({
      store: {
        filename: join(dir, 'payloads.bin'),
      },
    })
    const pluginA = vite.config.plugins[1]!
    const record = (index: number) => {
      envCtx.recordTransform(`/src/module-${index}.ts`, {
        name: 'plugin-a',
        result: `export const value = ${index}`,
        start: index,
        end: index + 1,
      }, `const value = ${index}`, pluginA)
    }

    try {
      record(0)
      await ctx.store.flush()

      const writev = vi.spyOn(fileHandlePrototype, 'writev').mockRejectedValue(new Error('ENOSPC'))
      record(1)
      record(2)
      await ctx.store.flush()
      writev.mockRestore()

      for (let index = 0; index < 3; index++) {
        await expect(envCtx.getModuleTransformInfo(`/src/module-${index}.ts`)).resolves.toMatchObject({
          transforms: [
            { name: '__load__', result: `const value = ${index}` },
            { name: 'plugin-a', result: `export const value = ${index}` },
          ],
        })
      }
      expect((await envCtx.getPluginDetails(1)).calls).toHaveLength(3)
      const warnings = warn.mock.calls.map(args => args.map(String).join(' ')).filter(message => message.includes('VDT0004'))
      expect(warnings).toHaveLength(2)

      // Released fallback payloads must not leak into reused ranges.
      envCtx.invalidate('/src/module-1.ts')
      record(3)
      await ctx.store.flush()
      await expect(envCtx.getModuleTransformInfo('/src/module-3.ts')).resolves.toMatchObject({
        transforms: [
          { name: '__load__', result: 'const value = 3' },
          { name: 'plugin-a', result: 'export const value = 3' },
        ],
      })
    }
    finally {
      warn.mockRestore()
      await ctx.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('vite inspect hook timing', () => {
  it('keeps sync hooks sync and still records them', async () => {
    const { ctx, env, envCtx, vite } = await createFixture()
    const plugin = vite.config.plugins[1]! as Plugin & {
      transform: NonNullable<Plugin['transform']>
    }
    plugin.transform = code => `${code}\n// sync`
    hijackPlugin(plugin, ctx)

    const result = (plugin.transform as any).call({ environment: env }, 'const value = 1', '/src/sync.ts')
    expect(result).toBe('const value = 1\n// sync')

    await ctx.store.flush()
    await expect(envCtx.getModuleTransformInfo('/src/sync.ts')).resolves.toMatchObject({
      transforms: [
        { name: '__load__', result: 'const value = 1' },
        { name: 'plugin-a', result: 'const value = 1\n// sync' },
      ],
    })
  })

  it('records async hooks and rethrows sync errors', async () => {
    const { ctx, env, envCtx, vite } = await createFixture()
    const asyncPlugin = vite.config.plugins[1]! as Plugin & {
      transform: NonNullable<Plugin['transform']>
    }
    asyncPlugin.transform = async code => `${code}\n// async`
    hijackPlugin(asyncPlugin, ctx)
    const failingPlugin = vite.config.plugins[2]! as Plugin & {
      transform: NonNullable<Plugin['transform']>
    }
    failingPlugin.transform = () => {
      throw new Error('sync failure')
    }
    hijackPlugin(failingPlugin, ctx)

    const pending = (asyncPlugin.transform as any).call({ environment: env }, 'const value = 1', '/src/async.ts')
    expect(pending).toBeInstanceOf(Promise)
    await expect(pending).resolves.toBe('const value = 1\n// async')
    expect(() => (failingPlugin.transform as any).call({ environment: env }, 'const value = 1', '/src/async.ts')).toThrow('sync failure')

    await ctx.store.flush()
    await expect(envCtx.getModuleTransformInfo('/src/async.ts')).resolves.toMatchObject({
      transforms: [
        { name: '__load__', result: 'const value = 1' },
        { name: 'plugin-a', result: 'const value = 1\n// async' },
        { name: 'plugin-b', result: '[Error]' },
      ],
    })
  })
})

describe('vite inspect public module ids', () => {
  it('normalizes dependency ids relative to the current root', async () => {
    const { envCtx, vite } = await createFixture()
    const id = '/project/node_modules/dep/index.js?v=abc123'

    expect(envCtx.getPublicModuleId(id)).toBe('./node_modules/dep/index.js')
    expect(envCtx.getPublicModuleId(id)).toBe('./node_modules/dep/index.js')

    // A cached id must follow a root change instead of returning the stale result.
    ;(vite.config as { root: string }).root = '/project/node_modules'
    expect(envCtx.getPublicModuleId(id)).toBe('./dep/index.js')
  })

  it('keeps returning correct ids after the cache is cleared at its size limit', async () => {
    const { envCtx } = await createFixture()
    for (let index = 0; index < 10_001; index++)
      expect(envCtx.getPublicModuleId(`/project/node_modules/dep/m${index}.js`)).toBe(`./node_modules/dep/m${index}.js`)

    expect(envCtx.getPublicModuleId('/project/node_modules/dep/m0.js')).toBe('./node_modules/dep/m0.js')
    expect(envCtx.getPublicModuleId('/src/main.ts')).toBe('/src/main.ts')
  })
})

describe('vite inspect invalidation', () => {
  const info = (name: string) => ({ name, result: `export const name = '${name}'`, start: 0, end: 1 })

  it('keeps wrapper data when invalidating its resolve source', async () => {
    const { ctx, envCtx } = await createFixture()
    const scope = envCtx.scope
    const wrapper = '\0wrap:/a.ts'
    ctx.store.recordTransform(scope, '/a.ts', '/a.ts', info('a'), 'const a = 1')
    ctx.store.recordTransform(scope, wrapper, wrapper, info('wrapper'), 'const wrapper = 1')
    ctx.store.recordResolveId(scope, '/a.ts', '/a.ts', { name: 'resolver', result: wrapper, start: 0, end: 1 }, wrapper)
    await ctx.store.flush()

    ctx.store.invalidate(scope, '/a.ts', '/a.ts')
    await ctx.store.flush()

    expect(await ctx.store.getModuleTransforms(scope, '/a.ts')).toEqual([])
    expect(await ctx.store.getModuleTransforms(scope, wrapper)).toMatchObject([
      { name: '__load__', result: 'const wrapper = 1' },
      info('wrapper'),
    ])
    expect(await ctx.store.getResolveIdList(scope)).toEqual([])
  })

  it('uses fresh transforms after invalidating a module with multiple resolutions', async () => {
    const { ctx, envCtx } = await createFixture()
    const scope = envCtx.scope
    const wrapper = '\0wrap:/a.ts'
    ctx.store.recordTransform(scope, '/a.ts', '/a.ts', info('old'), 'const old = 1')
    ctx.store.recordTransform(scope, wrapper, wrapper, info('wrapper'), 'const wrapper = 1')
    ctx.store.recordResolveId(scope, '/a.ts', '/a.ts', { name: 'resolver', result: '/a.ts', start: 0, end: 1 }, '/a.ts')
    ctx.store.recordResolveId(scope, '/a.ts', '/a.ts', { name: 'resolver', result: wrapper, start: 1, end: 2 }, wrapper)
    await ctx.store.flush()

    ctx.store.invalidate(scope, '/a.ts', '/a.ts')
    ctx.store.recordTransform(scope, '/a.ts', '/a.ts', info('new'), 'const new = 1')

    await expect(envCtx.getModuleTransformInfo('/a.ts')).resolves.toMatchObject({
      resolvedId: '/a.ts',
      transforms: [
        { name: '__load__', result: 'const new = 1' },
        info('new'),
      ],
    })
  })

  it('clears modules linked only through a public id and keeps unrelated modules', async () => {
    const { ctx, envCtx } = await createFixture()
    const scope = envCtx.scope
    ctx.store.recordTransform(scope, '/abs/a.js', 'pub-a', info('a'), 'const a = 1')
    ctx.store.recordTransform(scope, '/abs/b.js', 'pub-b', info('b'), 'const b = 1')
    ctx.store.recordTransform(scope, '/abs/c.js', 'pub-c', info('c'), 'const c = 1')
    // This resolve result shares a's public id but points at b, so a and b are linked only through `pub-a`.
    ctx.store.recordResolveId(scope, 'spec', 'spec', { name: 'resolver', result: '/abs/b.js', start: 0, end: 1 }, 'pub-a')
    await ctx.store.flush()

    ctx.store.invalidate(scope, '/abs/a.js', 'pub-a')
    await ctx.store.flush()

    expect(await ctx.store.getModuleIds(scope)).toEqual(['/abs/c.js'])
    expect(await ctx.store.getResolveIdList(scope)).toEqual([])
  })

  it('keeps unrelated modules resolved from the same relative specifier', async () => {
    const { ctx, envCtx } = await createFixture()
    const scope = envCtx.scope
    const a = '/a/utils.ts'
    const b = '/b/utils.ts'
    ctx.store.recordResolveId(scope, './utils', './utils', { name: 'resolver', result: a, start: 0, end: 1 }, a)
    ctx.store.recordResolveId(scope, './utils', './utils', { name: 'resolver', result: b, start: 0, end: 1 }, b)
    ctx.store.recordTransform(scope, a, a, info('a'), 'const a = 1')
    ctx.store.recordTransform(scope, b, b, info('b'), 'const b = 1')
    await ctx.store.flush()

    ctx.store.invalidate(scope, a, a)
    await ctx.store.flush()

    expect(await ctx.store.getModuleIds(scope)).toEqual([b])
    expect(await ctx.store.getModuleTransforms(scope, b)).toMatchObject([
      { name: '__load__', result: 'const b = 1' },
      info('b'),
    ])
    expect(await ctx.store.getResolveIdList(scope)).toMatchObject([{ sourceId: './utils', result: b }])
  })

  it('does not reach removed modules through stale links', async () => {
    const { ctx, envCtx } = await createFixture()
    const scope = envCtx.scope
    ctx.store.recordTransform(scope, '/abs/a.js', 'pub-shared', info('a'), 'const a = 1')
    await ctx.store.flush()
    ctx.store.invalidate(scope, '/abs/a.js', 'pub-shared')
    await ctx.store.flush()

    // A new module takes over the public id; invalidating it must only touch the current records.
    ctx.store.recordTransform(scope, '/abs/d.js', 'pub-shared', info('d'), 'const d = 1')
    ctx.store.recordTransform(scope, '/abs/e.js', 'pub-e', info('e'), 'const e = 1')
    await ctx.store.flush()
    ctx.store.invalidate(scope, '/abs/d.js', 'pub-shared')
    await ctx.store.flush()

    expect(await ctx.store.getModuleIds(scope)).toEqual(['/abs/e.js'])
  })
})

describe('vite inspect payload archive free space', () => {
  async function createPayloads() {
    const dir = mkdtempSync(join(tmpdir(), 'vite-inspect-free-'))
    const payloads = await createInspectPayloadStore(join(dir, 'payloads.bin'))
    return {
      payloads,
      cleanup: async () => {
        await payloads.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it('merges a freed range with the free ranges before and after it', async () => {
    const { payloads, cleanup } = await createPayloads()
    try {
      const [a, b, c, d] = await payloads.write(['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10), 'd'.repeat(10)])
      // b joins the free range before it.
      payloads.reclaim([a!])
      payloads.reclaim([b!])
      const [ab] = await payloads.write(['m'.repeat(20)])
      expect(ab).toEqual({ offset: 0, length: 20 })

      // ab joins the free range after it.
      payloads.reclaim([c!])
      payloads.reclaim([ab!])
      const [abc] = await payloads.write(['n'.repeat(30)])
      expect(abc).toEqual({ offset: 0, length: 30 })

      expect(await payloads.read(abc!)).toBe('n'.repeat(30))
      expect(await payloads.read(d!)).toBe('d'.repeat(10))
    }
    finally {
      await cleanup()
    }
  })

  it('picks the smallest free range that fits, then the lowest offset', async () => {
    const { payloads, cleanup } = await createPayloads()
    try {
      const [large, , smallFirst, , smallSecond, last] = await payloads.write([
        'l'.repeat(50),
        'x',
        's'.repeat(20),
        'y',
        't'.repeat(20),
        'z',
      ])
      payloads.reclaim([smallSecond!, large!, smallFirst!])

      const [fit] = await payloads.write(['f'.repeat(15)])
      expect(fit).toEqual({ offset: smallFirst!.offset, length: 15 })
      // The rest of that range is still the best fit for a payload that matches its size.
      const [rest] = await payloads.write(['r'.repeat(5)])
      expect(rest).toEqual({ offset: smallFirst!.offset + 15, length: 5 })
      const [big] = await payloads.write(['b'.repeat(40)])
      expect(big).toEqual({ offset: large!.offset, length: 40 })

      // Sizes in the same size class: the smaller range wins even though it sits at a higher offset.
      const [wide, , narrow] = await payloads.write(['w'.repeat(30), 'g', 'n'.repeat(18)])
      payloads.reclaim([wide!, narrow!])
      const [snug] = await payloads.write(['q'.repeat(17)])
      expect(snug).toEqual({ offset: narrow!.offset, length: 17 })
      expect(await payloads.read(snug!)).toBe('q'.repeat(17))

      expect(await payloads.read(fit!)).toBe('f'.repeat(15))
      expect(await payloads.read(rest!)).toBe('r'.repeat(5))
      expect(await payloads.read(big!)).toBe('b'.repeat(40))
      expect(await payloads.read(last!)).toBe('z')
    }
    finally {
      await cleanup()
    }
  })
})

describe('vite inspect batched writes', () => {
  it('keeps the same module id separate across scopes in one batch', async () => {
    const { ctx } = await createFixture()
    const info = (result: string) => ({ name: 'plugin-a', result, start: 0, end: 1 })
    // Both scopes are queued before the flush, so they land in the same write batch.
    ctx.store.recordTransform('client', '/src/shared.ts', '/src/shared.ts', info('export const shared = 1'), 'const client = 1')
    ctx.store.recordTransform('ssr', '/src/shared.ts', '/src/shared.ts', info('export const shared = 1'), 'const ssr = 1')
    ctx.store.recordTransform('ssr', '/src/shared.ts', '/src/shared.ts', { ...info('export const shared = 1'), name: 'plugin-b' }, 'export const shared = 1')
    await ctx.store.flush()

    expect(await ctx.store.getModuleTransforms('client', '/src/shared.ts')).toMatchObject([
      { name: '__load__', result: 'const client = 1' },
      { name: 'plugin-a', result: 'export const shared = 1' },
    ])
    expect(await ctx.store.getModuleTransforms('ssr', '/src/shared.ts')).toMatchObject([
      { name: '__load__', result: 'const ssr = 1' },
      { name: 'plugin-a', result: 'export const shared = 1' },
      { name: 'plugin-b', result: 'export const shared = 1' },
    ])
  })
})

describe('vite inspect modules list', () => {
  it('reuses the list until a recorded change and then rebuilds it', async () => {
    const { ctx, envCtx, vite } = await createFixture()
    const plugin = vite.config.plugins[1]
    const record = (id: string) => {
      envCtx.recordTransform(id, { name: 'plugin-a', result: `export const id = '${id}'`, start: 0, end: 1 }, `const id = '${id}'`, plugin)
    }

    record('/src/a.ts')
    const first = await envCtx.getModulesList()
    expect(first.map(module => module.id)).toEqual(['/src/a.ts'])
    expect(await envCtx.getModulesList()).toBe(first)

    // Finishing a transform request doesn't change the recorded modules.
    ctx.store.clearPendingLoadMetrics(envCtx.scope, {})
    expect(await envCtx.getModulesList()).toBe(first)

    record('/src/b.ts')
    const second = await envCtx.getModulesList()
    expect(second.map(module => module.id)).toEqual(['/src/a.ts', '/src/b.ts'])

    envCtx.invalidate('/src/a.ts')
    expect((await envCtx.getModulesList()).map(module => module.id)).toEqual(['/src/b.ts'])
  })

  it('builds the full sorted list when it takes several slices', async () => {
    const { envCtx, vite } = await createFixture()
    const plugin = vite.config.plugins[1]
    const ids = Array.from({ length: 3000 }, (_, index) => `/src/m${String(index).padStart(4, '0')}.ts`)
    for (const id of ids)
      envCtx.recordTransform(id, { name: 'plugin-a', result: 'export {}', start: 0, end: 1 }, 'const a = 1', plugin)

    // Make every module take longer than a slice, so the build yields between modules.
    const now = vi.spyOn(performance, 'now')
    let clock = 0
    now.mockImplementation(() => (clock += 10))
    try {
      expect((await envCtx.getModulesList()).map(module => module.id)).toEqual(ids)
    }
    finally {
      now.mockRestore()
    }
  })
})
