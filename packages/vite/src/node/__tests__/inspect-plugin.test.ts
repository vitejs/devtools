import type { Plugin, ResolvedConfig } from 'vite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from 'vite'
import { describe, expect, it } from 'vitest'
import { createDevToolsContext } from '../../../../core/src/node/context'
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

describe('devToolsViteInspect', () => {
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
