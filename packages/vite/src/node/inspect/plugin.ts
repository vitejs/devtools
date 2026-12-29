import type { PluginWithDevTools } from '@vitejs/devtools-kit'
import type { ResolvedConfig, ResolveFn, ViteDevServer } from 'vite'
import type { ViteInspectModuleUpdatedSharedState } from '../rpc/inspect-module-updated'
import { AsyncLocalStorage } from 'node:async_hooks'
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
import { detachHijackContext, hijackPlugins } from './hijack'
import {
  isTransformRequestStale,
  setupEnvironmentInvalidation,
  setupMiddlewarePerformance,
  trackTransformRequestId,
} from './server'

interface InspectServerState {
  pendingEnvironments: Set<string>
  storeClose?: Promise<void>
}

interface PendingRestart {
  server?: ViteDevServer
  previous?: ResolvedConfig
  discard?: () => Promise<void>
}

// A restart can load a fresh plugin instance.
const servers = new WeakMap<ResolvedConfig, InspectServerState>()
const restarting = new AsyncLocalStorage<PendingRestart>()

export function DevToolsViteInspect(): PluginWithDevTools {
  let inspectContext: ViteInspectContext | undefined
  let inspectModuleUpdatedState: ViteInspectModuleUpdatedSharedState | undefined

  function notifyInspectModuleUpdated(ids: string[] | null = null) {
    if (inspectModuleUpdatedState)
      notifyViteInspectModuleUpdated(inspectModuleUpdatedState, ids)
  }

  function ensureInspectContext(config: ResolvedConfig): ViteInspectContext {
    if (!inspectContext) {
      const cacheDir = config.cacheDir || join(config.root, 'node_modules/.vite')
      const storageDir = join(cacheDir, 'devtools', 'inspect')
      inspectContext = ViteInspectContext.create({
        filename: () => {
          rmSync(storageDir, { recursive: true, force: true })
          return join(storageDir, 'payloads.bin')
        },
      })
    }
    return inspectContext
  }

  async function releaseConfig(config: ResolvedConfig): Promise<void> {
    const state = servers.get(config)
    servers.delete(config)
    const ctx = detachHijackContext(config)
    if (!ctx)
      return

    ctx.removeViteContext(config)
    if (ctx.configToInstances.size === 0 && inspectContext === ctx) {
      inspectContext = undefined
      inspectModuleUpdatedState = undefined
      const close = ctx.close()
      if (state)
        state.storeClose = close
      await close.catch(() => {})
    }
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

      // Earlier configureServer hooks can warm Vite's transform cache.
      hijackPlugins(config, ensureInspectContext(config))

      // Claim the replacement before configureServer hooks can start other servers.
      // Vite reuses inlineConfig except when forcing dependency optimization.
      const restart = restarting.getStore()
      const previous = restart?.server?.config
      if (restart && previous && servers.has(previous) && previous !== restart.previous
        && (config.inlineConfig === previous.inlineConfig || config.inlineConfig.forceOptimizeDeps)) {
        restart.previous = previous
        restart.discard = () => releaseConfig(config)
      }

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
            inspectContext?.configToInstances.get(config)?.environments.get(envName)?.recordResolveId(id, {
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
      const config = server.config
      if (config.command !== 'serve')
        return

      const ctx = ensureInspectContext(config)
      // The last shared server may have closed since configResolved.
      hijackPlugins(config, ctx)

      const vite = ctx.getViteContext(config)
      vite.registerEnvironmentNames(Object.keys(config.environments))
      setupEnvironmentInvalidation(server, vite)

      const state: InspectServerState = { pendingEnvironments: new Set(Object.keys(server.environments)) }
      servers.set(config, state)

      // An earlier closeBundle hook can throw before ours runs. Vite absorbs the error.
      const closeServer = server.close.bind(server)
      server.close = async () => {
        await closeServer()
        await releaseConfig(config)
        await state.storeClose
      }

      // If the old server fails to close, Vite discards its replacement without closing it.
      const restartServer = server.restart.bind(server)
      server.restart = async (forceOptimize) => {
        const restart: PendingRestart = { server }
        try {
          await restarting.run(restart, restartServer, forceOptimize)
          if (server.config !== config)
            await releaseConfig(config)
        }
        catch (error) {
          if (server.config === restart.previous)
            await restart.discard?.()
          throw error
        }
        finally {
          // Watchers created during restart can outlive this call.
          restart.server = undefined
          restart.previous = undefined
          restart.discard = undefined
        }
      }

      return () => {
        setupMiddlewarePerformance(vite, server.middlewares.stack)
      }
    },

    async closeBundle() {
      const config = this.environment?.getTopLevelConfig()
      if (!config || config.command !== 'serve')
        return

      // Startup can fail after a warm-up transform but before configureServer.
      const pending = servers.get(config)?.pendingEnvironments
      pending?.delete(this.environment.name)
      if (pending?.size)
        return
      await releaseConfig(config)
    },

    hotUpdate({ modules }) {
      const env = this.environment
      if (!env || !inspectContext?.configToInstances.get(env.getTopLevelConfig())?.isEnvironmentEnabled(env.name))
        return

      notifyInspectModuleUpdated(modules.map(module => module.id).filter(id => id != null))
    },

    sharedDuringBuild: true,
  }
}
