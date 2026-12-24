import type { PluginWithDevTools } from '@vitejs/devtools-kit'
import type { ResolvedConfig, ResolveFn } from 'vite'
import type { ViteInspectModuleUpdatedSharedState } from '../rpc/inspect-module-updated'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { debounce } from 'perfect-debounce'
import { diagnostics } from '../diagnostics'
import { inspectRpcFunctions, viteRpcFunctions } from '../rpc'
import {
  getViteInspectModuleUpdatedState,
  notifyViteInspectModuleUpdated,
} from '../rpc/inspect-module-updated'
import { setViteInspectContext, ViteInspectContext } from './context'
import { hijackPlugin } from './hijack'
import {
  isTransformRequestStale,
  setupEnvironmentInvalidation,
  setupMiddlewarePerformance,
  trackTransformRequestId,
} from './server'

export function DevToolsViteInspect(): PluginWithDevTools {
  let inspectContext: ViteInspectContext | undefined
  let inspectModuleUpdatedState: ViteInspectModuleUpdatedSharedState | undefined

  function notifyInspectModuleUpdated(ids: string[] | null = null) {
    if (inspectModuleUpdatedState)
      notifyViteInspectModuleUpdated(inspectModuleUpdatedState, ids)
  }

  return {
    name: 'vite:devtools:vite-inspect',
    enforce: 'pre',

    devtools: {
      async setup(ctx) {
        ctx.diagnostics.register(diagnostics)

        for (const fn of viteRpcFunctions)
          ctx.rpc.register(fn as any)

        if (inspectContext) {
          setViteInspectContext(ctx, inspectContext)
          for (const fn of inspectRpcFunctions)
            ctx.rpc.register(fn as any)

          inspectModuleUpdatedState = await getViteInspectModuleUpdatedState(ctx)

          if (ctx.viteServer) {
            const debouncedNotify = debounce(() => {
              notifyInspectModuleUpdated()
            }, 100)

            ctx.viteServer.watcher.on('all', debouncedNotify)
            ctx.viteServer.middlewares.use((_req: unknown, _res: unknown, next: () => void) => {
              debouncedNotify()
              next()
            })
          }
        }
      },
    },

    configResolved(config) {
      if (config.command !== 'serve')
        return

      const cacheDir = config.cacheDir || join(config.root, 'node_modules/.vite')
      const storageDir = join(cacheDir, 'devtools', 'inspect')
      const ctx = inspectContext ??= ViteInspectContext.create({
        filename: () => {
          rmSync(storageDir, { recursive: true, force: true })
          return join(storageDir, 'payloads.bin')
        },
      })

      const vite = ctx.getViteContext(config)
      vite.registerEnvironmentNames(Object.keys(config.environments))

      config.plugins.forEach(plugin => hijackPlugin(plugin, ctx))

      const mutableConfig = config as ResolvedConfig & {
        createResolver: ResolvedConfig['createResolver']
      }
      const createResolver = mutableConfig.createResolver
      mutableConfig.createResolver = function (this: ResolvedConfig, ...args: Parameters<ResolvedConfig['createResolver']>) {
        const resolver = createResolver.apply(this, args)
        return async (...resolverArgs: Parameters<ResolveFn>) => {
          const [id, , aliasOnly, ssr] = resolverArgs
          const transformRequest = trackTransformRequestId(id)
          const start = Date.now()
          const result = await resolver(...resolverArgs)
          const end = Date.now()

          if (result && result !== id && !isTransformRequestStale(transformRequest)) {
            const pluginName = aliasOnly ? 'alias' : 'vite:resolve (+alias)'
            const envName = ssr ? 'ssr' : 'client'
            vite.environments.get(envName)?.recordResolveId(id, {
              name: pluginName,
              result,
              start,
              end,
            })
          }

          return result
        }
      }
    },

    configureServer(server) {
      const ctx = inspectContext
      if (!ctx)
        return

      const closeServer = server.close.bind(server)
      server.close = async () => {
        try {
          await closeServer()
        }
        finally {
          await ctx.close()
        }
      }

      const vite = ctx.getViteContext(server.config)
      Object.values(server.environments).forEach((env) => {
        if (vite.isEnvironmentEnabled(env.name))
          vite.getEnvContext(env)
      })
      setupEnvironmentInvalidation(server, vite)

      return () => {
        setupMiddlewarePerformance(vite, server.middlewares.stack)
      }
    },

    async closeServer({ reason }) {
      // Vite doesn't call `server.close` on restart. Keep the store when another server may still use this plugin instance.
      if (reason === 'restart' && inspectContext?.idToInstances.size === 1)
        await inspectContext.close().catch(() => {})
    },

    hotUpdate({ modules }) {
      if (!inspectContext)
        return
      if (!inspectContext.getEnvContext(this.environment))
        return

      notifyInspectModuleUpdated(modules.map(module => module.id).filter(id => id != null))
    },

    sharedDuringBuild: true,
  }
}
