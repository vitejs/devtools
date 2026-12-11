import type { ViteDevServer } from 'vite'
import { isPackageExists } from 'local-pkg'
import { resolveConfig } from 'vite'
import { describe, expect, it, vi } from 'vitest'
import { createDevToolsContext } from '../context'

vi.mock('local-pkg', () => ({
  isPackageExists: vi.fn(),
}))

describe('suggested DevTools integrations', () => {
  it.each(['serve', 'build'] as const)('offers each missing third-party integration once in %s', async (command) => {
    const pkg = '@example/inspector'
    const installed = 'installed-inspector'
    vi.mocked(isPackageExists).mockImplementation(name => name === installed)
    const setup = vi.fn()
    const config = await resolveConfig({
      configFile: false,
      root: 'playgrounds/core',
      plugins: [
        {
          name: 'first',
          devtools: {
            suggestions: [
              pkg,
              installed,
              '@vitejs/devtools-oxc',
              '--global',
              { title: 'Missing package' } as any,
            ],
            capabilities: { dev: false, build: false },
            setup,
          },
        },
        {
          name: 'second',
          devtools: { suggestions: [pkg], capabilities: { dev: false, build: false }, setup },
        },
      ],
    }, command)
    const server = command === 'serve'
      ? { middlewares: { use: vi.fn() } } as unknown as ViteDevServer
      : undefined
    const ctx = await createDevToolsContext(config, server)
    const launchers = ctx.docks.values().filter(dock => dock.type === 'launcher')

    expect(setup).not.toHaveBeenCalled()
    expect(launchers).toMatchObject([{
      id: 'suggested-@example:inspector',
      title: pkg,
      icon: 'ph:package-duotone',
      launcher: { buttonStart: `Install ${pkg}` },
    }])
    expect(config.root).not.toBe(ctx.workspaceRoot)
    expect(isPackageExists).toHaveBeenCalledWith(pkg, { paths: [config.root] })

    // Simulate installation elsewhere before clicking, so no subprocess is needed.
    vi.mocked(isPackageExists).mockReturnValue(true)
    const { id } = launchers[0]!
    await ctx.commands.execute(`vite:devtools:install:${id}`)
    expect(ctx.docks.values().find(dock => dock.id === id)).toMatchObject({
      launcher: {
        status: 'success',
        description: command === 'serve'
          ? `${pkg} installed. Add it to your Vite config and restart the dev server.`
          : `${pkg} installed. Add it to your Vite config and re-run \`vite-devtools\`.`,
      },
    })
  })

  it.each([
    {
      source: 'an object suggestion',
      plugins: [[{ package: 'example-tools', title: 'Example', icon: 'ph:wrench' }]],
    },
    {
      source: 'mixed suggestions from multiple plugins',
      plugins: [
        ['example-tools', { package: 'example-tools', title: 'Example' }],
        [{ package: 'example-tools', title: 'Later', icon: 'ph:wrench' }, { package: 'example-tools', icon: 'ph:gear' }],
      ],
    },
  ])('uses the first provided title and icon from $source', async ({ plugins }) => {
    vi.mocked(isPackageExists).mockReturnValue(false)
    const config = await resolveConfig({
      configFile: false,
      plugins: plugins.map((suggestions, i) => ({
        name: `integration-${i}`,
        devtools: { suggestions, setup: vi.fn() },
      })),
    }, 'serve')

    const ctx = await createDevToolsContext(config)
    expect(ctx.docks.values().filter(dock => dock.type === 'launcher')).toMatchObject([{
      id: 'suggested-example-tools',
      title: 'Example',
      icon: 'ph:wrench',
      launcher: { buttonStart: 'Install example-tools' },
    }])
  })
})
