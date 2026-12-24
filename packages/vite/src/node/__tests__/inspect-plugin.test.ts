import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, resolveConfig } from 'vite'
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

async function createRestartServer(plugin: Plugin | (() => Plugin) = DevToolsViteInspect) {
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

  it('keeps the store open when reusing the plugin on restart', async () => {
    const server = await createRestartServer(DevToolsViteInspect())
    const ctx = await checkTransform(server)
    const close = vi.spyOn(ctx.store, 'close')
    const previous = server.config
    await server.restart()
    expect(server.config).not.toBe(previous)
    expect(close).not.toHaveBeenCalled()
    expect(await checkTransform(server, '/entry.js?after')).toBe(ctx)
    await server.close()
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

  it('completes the restart even if the previous store fails to close', async () => {
    const server = await createRestartServer()
    const ctx = await checkTransform(server)
    onTestFinished(ctx.store.close.bind(ctx.store))
    const close = vi.spyOn(ctx.store, 'close').mockRejectedValueOnce(new Error('Close failed'))
    await server.restart()
    expect(close).toHaveBeenCalledOnce()
    expect(await checkTransform(server)).not.toBe(ctx)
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
