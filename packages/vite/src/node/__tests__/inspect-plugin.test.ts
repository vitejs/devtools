import type { Plugin, PluginOption, ResolvedConfig, ViteDevServer } from 'vite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, DevEnvironment, resolveConfig } from 'vite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createDevToolsContext } from '../../../../core/src/node/context'
import { getViteInspectContext } from '../inspect/context'
import { DevToolsViteInspect } from '../inspect/plugin'

function createConfig(plugin: Plugin, command: 'serve' | 'build'): ResolvedConfig {
  return {
    root: process.cwd(),
    command,
    plugins: [plugin],
    environments: {
      client: {},
    },
    createResolver: () => async (id: string) => id,
  } as unknown as ResolvedConfig
}

async function createContext(command: 'serve' | 'build') {
  const plugin = DevToolsViteInspect()
  const config = createConfig(plugin, command)

  await (plugin.configResolved as (config: ResolvedConfig) => void | Promise<void>)(config)
  return createDevToolsContext(config)
}

async function createRestartServer(plugin: PluginOption | (() => PluginOption) = DevToolsViteInspect, { autoClose = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vite-inspect-restart-')))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'entry.js'), 'export const value = 1')
  if (typeof plugin === 'function') {
    vi.stubGlobal('createInspectPlugin', plugin)
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    writeFileSync(join(root, 'vite.config.mjs'), 'export default { plugins: [globalThis.createInspectPlugin()] }')
  }
  const server = await createServer({
    root,
    plugins: typeof plugin === 'function' ? [] : [plugin],
    devtools: false,
    logLevel: 'silent',
    server: { middlewareMode: true, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  if (autoClose)
    onTestFinished(() => server.close())
  return server
}

async function checkTransform(server: ViteDevServer, url = '/entry.js') {
  const ctx = getViteInspectContext(await createDevToolsContext(server.config))
  await server.transformRequest(url)
  const env = ctx.getEnvContext(server.environments.client)!
  expect(await ctx.store.getModuleTransforms(env.scope, server.config.root + url))
    .toContainEqual(expect.objectContaining({ result: 'export const value = 1' }))
  return ctx
}

describe('devToolsViteInspect', () => {
  it('closes each previous store when the config file recreates the plugin on restart', async () => {
    const server = await createRestartServer()
    let ctx = await checkTransform(server)
    for (let i = 0; i < 2; i++) {
      const close = vi.spyOn(ctx.store, 'close')
      await server.restart()
      expect(close).toHaveResolvedTimes(1)
      ctx = await checkTransform(server)
    }
  })

  it.each(['close', 'restart'] as const)('closes the store on %s if an earlier closeBundle hook throws', async (method) => {
    const fail: Plugin = {
      name: 'test:fail-close-bundle',
      enforce: 'pre',
      closeBundle() {
        throw new Error('Bundle cleanup failed')
      },
    }
    const server = await createRestartServer(() => [fail, DevToolsViteInspect()])
    const ctx = await checkTransform(server)
    const close = vi.spyOn(ctx.store, 'close')
    await server[method]()
    expect(close).toHaveResolvedTimes(1)
    if (method === 'restart')
      expect(await checkTransform(server)).not.toBe(ctx)
  })

  it('keeps the store open when reusing the plugin on restart', async () => {
    const server = await createRestartServer(DevToolsViteInspect())
    const ctx = await checkTransform(server)
    const close = vi.spyOn(ctx.store, 'close')
    const previous = server.config
    await server.restart()
    expect(server.config).not.toBe(previous)
    expect(close).not.toHaveBeenCalled()
    expect(await checkTransform(server, '/entry.js?after')).toBe(ctx)
    const { instances } = ctx.getMetadata()
    expect(instances.map(instance => instance.vite)).toEqual([ctx.getViteContext(server.config).id])
    await server.close()
    expect(close).toHaveResolvedTimes(1)
  })

  it.each([false, true])('reopens inspect after removal (intermediate restart: %s)', async (restart) => {
    const inspect = DevToolsViteInspect()
    const custom = { name: 'test:custom', transform: (code: string) => `${code}\n// custom` }
    let enabled = true
    const server = await createRestartServer(() => enabled ? [inspect, custom] : [])
    const ctx = await checkTransform(server)
    const close = vi.spyOn(ctx.store, 'close')
    if (restart) {
      await server.restart()
      expect(await checkTransform(server, '/entry.js?shared')).toBe(ctx)
    }

    enabled = false
    await server.restart()
    expect(server.config.plugins).not.toContain(inspect)
    expect(close).toHaveResolvedTimes(1)

    enabled = true
    await server.restart()
    const next = await checkTransform(server, '/entry.js?again')
    expect(next).not.toBe(ctx)
    const env = next.getEnvContext(server.environments.client)!
    const transforms = await next.store.getModuleTransforms(env.scope, `${server.config.root}/entry.js?again`)
    expect(transforms.filter(t => t.name === custom.name)).toHaveLength(1)
  })

  it('releases a shared store only once after the last server closes', async () => {
    const plugin = DevToolsViteInspect()
    const a = await createRestartServer(plugin)
    const b = await createRestartServer(plugin)
    const ctx = await checkTransform(a)
    const close = vi.spyOn(ctx.store, 'close')
    await Promise.all([a.close(), a.close()])
    expect(close).not.toHaveBeenCalled()
    expect(await checkTransform(b)).toBe(ctx)
    await b.close()
    expect(close).toHaveResolvedTimes(1)
  })

  it('keeps the replacement store when close overlaps restart', async () => {
    const inspect = DevToolsViteInspect()
    let server: ViteDevServer
    let closing: Promise<void> | undefined
    const overlap: Plugin = {
      name: 'test:overlap',
      closeServer({ reason }) {
        if (reason === 'restart')
          closing = server.close()
      },
    }
    server = await createRestartServer(() => [inspect, overlap])
    const ctx = await checkTransform(server)
    await server.restart()
    expect(closing).toBeDefined()
    await closing
    expect(await checkTransform(server, '/entry.js?after')).toBe(ctx)
  })

  it.each(['before', 'after'])('keeps recording when restart fails %s inspect setup', async (order) => {
    const inspect = DevToolsViteInspect()
    let warmedUp = false
    const fail: Plugin = {
      name: 'test:fail',
      enforce: 'pre',
      async configureServer(server) {
        warmedUp = (await server.transformRequest('/entry.js?warming')) !== null
        throw new Error('Startup failed')
      },
    }
    let plugins: Plugin[] = [inspect]
    const server = await createRestartServer(() => plugins)
    const ctx = await checkTransform(server)
    const previous = server.config
    plugins = order === 'before' ? [fail, inspect] : [inspect, fail]
    await server.restart()
    expect(warmedUp).toBe(true)
    expect(server.config).toBe(previous)
    expect(await checkTransform(server, '/entry.js?after')).toBe(ctx)
    expect(ctx.getMetadata().instances.map(i => i.vite)).toEqual([ctx.getViteContext(previous).id])
    const close = vi.spyOn(ctx.store, 'close')
    await server.close()
    expect(close).toHaveResolvedTimes(1)
  })

  it('keeps recording client transforms after the SSR environment closes', async () => {
    const server = await createRestartServer()
    const ctx = await checkTransform(server)
    await server.environments.ssr.close()
    expect(await checkTransform(server, '/entry.js?after')).toBe(ctx)
  })

  it('ignores an environment created after a failed restart', async () => {
    const resumeClient = Promise.withResolvers<void>()
    const inspect = DevToolsViteInspect()
    const fail: Plugin = {
      name: 'test:fail-environment',
      configEnvironment(_, options) {
        options.dev ??= {}
        options.dev.createEnvironment = async (name, config) => {
          if (name === 'ssr')
            throw new Error('SSR startup failed')
          await resumeClient.promise
          const env = new DevEnvironment(name, config, { hot: false })
          onTestFinished(() => env.close())
          return env
        }
      },
    }
    let plugins: Plugin[] = [inspect]
    const server = await createRestartServer(() => plugins)
    const ctx = await checkTransform(server)
    const previous = server.config
    const close = vi.spyOn(ctx.store, 'close')
    plugins = [inspect, fail]
    await server.restart()
    expect(server.config).toBe(previous)
    resumeClient.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(ctx.getMetadata().instances).toHaveLength(1)
    await server.close()
    expect(close).toHaveResolvedTimes(1)
  })

  it('keeps inspect available when another server removes it during startup', async () => {
    const inspect = DevToolsViteInspect()
    let enabled = true
    const a = await createRestartServer(() => enabled ? inspect : [])
    await checkTransform(a)

    const b = await createRestartServer([{
      name: 'test:restart-first-server',
      enforce: 'pre',
      async configureServer() {
        enabled = false
        await a.restart()
      },
    }, inspect])
    expect(a.config.plugins).not.toContain(inspect)
    await checkTransform(b)
  })

  it('records transforms warmed up before inspect configureServer', async () => {
    const warm: Plugin = {
      name: 'test:warm',
      enforce: 'pre',
      async configureServer(server) {
        await server.transformRequest('/entry.js')
      },
    }
    const transform = vi.fn((code: string) => `${code}\n// probe`)
    const server = await createRestartServer([warm, DevToolsViteInspect(), { name: 'test:probe', transform }])
    const ctx = await checkTransform(server)
    expect(transform).toHaveBeenCalledOnce()
    const env = ctx.getEnvContext(server.environments.client)!
    expect(await ctx.store.getModuleTransforms(env.scope, `${server.config.root}/entry.js`))
      .toContainEqual(expect.objectContaining({ name: 'test:probe', result: 'export const value = 1\n// probe' }))
  })

  it.each([
    { method: 'close', reuse: false, force: false },
    { method: 'restart', reuse: false, force: false },
    { method: 'restart', reuse: true, force: false },
    { method: 'restart', reuse: true, force: true },
  ] as const)('closes the store if an earlier closeServer hook throws on $method (reuse: $reuse, force: $force)', async ({ method, reuse, force }) => {
    const fail: Plugin = {
      name: 'test:fail-close',
      enforce: 'pre',
      closeServer() {
        throw new Error('Shutdown failed')
      },
    }
    const inspect = DevToolsViteInspect()
    let enabled = true
    const server = await createRestartServer(() => enabled ? [fail, inspect] : [], { autoClose: false })
    const ctx = await checkTransform(server)
    const close = vi.spyOn(ctx.store, 'close')
    enabled = reuse
    if (method === 'restart')
      await expect(server.restart(force)).rejects.toThrow('Shutdown failed')
    await expect(server.close()).rejects.toThrow('Shutdown failed')
    expect(close).toHaveResolvedTimes(1)
    expect(ctx.idToInstances.size).toBe(0)
  })

  it('keeps shared and newly created servers open when another server fails to close on restart', async () => {
    const inspect = DevToolsViteInspect()
    let spawned: ViteDevServer | undefined
    const fail: Plugin = {
      name: 'test:fail-restart-close',
      enforce: 'pre',
      async closeServer({ reason }) {
        if (reason === 'restart') {
          spawned = await createRestartServer(inspect)
          throw new Error('intentional failure')
        }
      },
    }
    const shared = await createRestartServer(inspect)
    const failing = await createRestartServer(() => [fail, inspect], { autoClose: false })
    const ctx = await checkTransform(shared)
    await checkTransform(failing)
    const close = vi.spyOn(ctx.store, 'close')
    await expect(failing.restart()).rejects.toThrow('intentional failure')
    await expect(failing.close()).rejects.toThrow('intentional failure')
    expect(close).not.toHaveBeenCalled()
    expect.assert(spawned)
    expect(await checkTransform(shared, '/entry.js?after')).toBe(ctx)
    expect(await checkTransform(spawned, '/entry.js?spawned')).toBe(ctx)
    expect(ctx.getMetadata().instances.map(i => i.vite)).toEqual([
      ctx.getViteContext(shared.config).id,
      ctx.getViteContext(spawned.config).id,
    ])
    await shared.close()
    expect(close).not.toHaveBeenCalled()
    await spawned!.close()
    expect(close).toHaveResolvedTimes(1)
  })

  it('preserves another server when a restart removes the shared plugin', async () => {
    const plugin = DevToolsViteInspect()
    const a = await createRestartServer(plugin)
    const b = await createRestartServer(() => plugin)
    const ctx = await checkTransform(a)
    expect(b.config.plugins).toContain(plugin)
    writeFileSync(join(b.config.root, 'vite.config.mjs'), 'export default {}')
    await b.restart()
    expect(b.config.plugins).not.toContain(plugin)
    expect(await checkTransform(a)).toBe(ctx)
    expect(await checkTransform(a, '/entry.js?after')).toBe(ctx)
  })

  it.each(['close', 'restart'] as const)('only propagates store errors on explicit shutdown (%s)', async (method) => {
    const server = await createRestartServer(DevToolsViteInspect, { autoClose: method === 'restart' })
    const ctx = await checkTransform(server)
    onTestFinished(ctx.store.close.bind(ctx.store))
    const close = vi.spyOn(ctx.store, 'close').mockRejectedValueOnce(new Error('Close failed'))
    if (method === 'close') {
      await expect(server.close()).rejects.toThrow('Close failed')
    }
    else {
      await server.restart()
      expect(await checkTransform(server)).not.toBe(ctx)
    }
    expect(close).toHaveBeenCalledOnce()
  })

  it('leaves inspect archives untouched when only resolving Vite config', async ({ onTestFinished }) => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'vite-inspect-config-'))
    onTestFinished(() => rmSync(cacheDir, { recursive: true, force: true }))
    const archives = join(cacheDir, 'devtools', 'inspect')
    const payloads = join(archives, 'payloads.bin')
    mkdirSync(archives, { recursive: true })
    writeFileSync(payloads, 'existing data')

    await resolveConfig({
      root: cacheDir,
      cacheDir,
      configFile: false,
      devtools: false,
      plugins: [DevToolsViteInspect()],
    }, 'serve')

    expect(readFileSync(payloads, 'utf8')).toBe('existing data')
    expect(existsSync(join(archives, 'plugin-calls.bin'))).toBe(false)
  })

  it('registers inspect RPC in dev mode', async () => {
    const ctx = await createContext('serve')

    expect(ctx.rpc.definitions.has('vite:inspect:get-metadata')).toBe(true)
    expect(ctx.rpc.definitions.has('vite:inspect:get-modules-list')).toBe(true)
    expect(ctx.rpc.definitions.has('vite:inspect:get-plugin-details')).toBe(true)
  })

  it('keeps inspect RPC disabled in build mode', async () => {
    const ctx = await createContext('build')

    expect(ctx.rpc.definitions.has('vite:meta-info')).toBe(true)
    expect(ctx.rpc.definitions.has('vite:inspect:get-metadata')).toBe(false)
  })
})
