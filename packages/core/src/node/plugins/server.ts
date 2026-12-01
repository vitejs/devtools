import type { ClientScriptEntry, DevToolsDockEntry, DockRendererRegistration, ViteDevToolsNodeContext } from '@vitejs/devtools-kit'
import type { Server as NodeHttpServer } from 'node:http'
import type { Connect, Plugin } from 'vite'
import type { ResolvedDevToolsConfig } from '../config'
import type { ViteDevToolsUiOptions } from '../ui'
import {
  DEVTOOLS_DIRNAME,
  DEVTOOLS_DOCK_IMPORTS_VIRTUAL_ID,
  DEVTOOLS_MOUNT_PATH,
  DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH,
} from '@vitejs/devtools-kit/constants'
import { createDevToolsContext } from '../context'
import { createDevToolsHub } from '../server'
import '../rpc'

/**
 * Core plugin for enabling Vite DevTools
 */
export function renderDockImportsMap(docks: Iterable<DevToolsDockEntry>): string {
  const map = new Map<string, ClientScriptEntry>()
  for (const dock of docks) {
    const id = `${dock.type}:${dock.id}`
    if (dock.type === 'action') {
      map.set(id, dock.action)
    }
    else if (dock.type === 'custom-render') {
      map.set(id, dock.renderer)
    }
    else if (dock.type === 'iframe' && dock.clientScript) {
      map.set(id, dock.clientScript)
    }
  }
  return [
    `export const importsMap = {`,
    ...[...map.entries()]
      .filter(([, entry]) => entry != null)
      .map(([id, { importFrom, importName }]) => `  [${JSON.stringify(id)}]: () => import(${JSON.stringify(importFrom)}).then(r => r[${JSON.stringify(importName ?? 'default')}]),`),
    '}',
  ].join('\n')
}

export function DevToolsServer(
  options: ViteDevToolsUiOptions = {},
  devtoolsConfig?: ResolvedDevToolsConfig,
  renderers?: readonly DockRendererRegistration[],
): Plugin {
  let context: ViteDevToolsNodeContext
  let close: (() => Promise<void>) | undefined
  return {
    name: 'vite:devtools:server',
    enforce: 'post',
    apply: 'serve',
    async configureServer(viteDevServer) {
      context = await createDevToolsContext(
        viteDevServer.config,
        viteDevServer,
        devtoolsConfig,
      )

      const base = viteDevServer.config.base
      const host = viteDevServer.config.server.host === true
        ? '0.0.0.0'
        : viteDevServer.config.server.host || 'localhost'

      const devtools = await createDevToolsHub({
        context,
        ui: options,
        renderers,
        // Share Vite's HTTP server for a route-bound WS upgrade; fall back to a
        // side-car when Vite runs in middleware mode without its own server.
        // Vite types `httpServer` as a broader union (incl. http2); at dev
        // runtime it is a node http/https server crossws can hook `upgrade` on.
        server: (viteDevServer.httpServer ?? undefined) as NodeHttpServer | undefined,
        host,
        base,
      })
      close = devtools.close

      const handle = createDevToolsHandler(devtools.middleware, base)
      // Vite applies `base` after `configureServer` middlewares, so the root
      // mount stays reachable as before and a second one answers under `base`.
      viteDevServer.middlewares.use(handle)
      const prefix = base.replace(/\/+$/, '')
      if (prefix) {
        viteDevServer.middlewares.use((req, res, next) => {
          const url = req.url
          const stripped = stripBaseFromMount(url, prefix)
          if (stripped === undefined) {
            next()
            return
          }
          req.url = stripped
          handle(req, res, (error?: unknown) => {
            req.url = url
            next(error)
          })
        })
      }
    },
    async closeBundle() {
      await close?.()
    },
    resolveId(id) {
      if (id === DEVTOOLS_DOCK_IMPORTS_VIRTUAL_ID) {
        return id
      }
    },
    load(id) {
      if (id === DEVTOOLS_DOCK_IMPORTS_VIRTUAL_ID) {
        if (!context) {
          throw new Error('DevTools context is not initialized')
        }
        return renderDockImportsMap(context.docks.values())
      }
    },
  }
}

/**
 * Redirect the bare mount path to its trailing-slash form, then defer to the
 * hub. Under a non-root `base` the redirect is relative, so it still lands on
 * the right prefix when a parent server stripped it before handing over.
 */
function createDevToolsHandler(hub: Connect.NextHandleFunction, base: string = '/'): Connect.NextHandleFunction {
  return (req, res, next) => {
    const url = req.url
    if (url === DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH || url?.startsWith(`${DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH}?`)) {
      const target = base === '/' ? DEVTOOLS_MOUNT_PATH : `${DEVTOOLS_DIRNAME}/`
      res.statusCode = 302
      res.setHeader('Location', `${target}${url.slice(DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH.length)}`)
      res.end()
      return
    }
    hub(req, res, next)
  }
}

/** `url` relative to Vite's `base` when it targets the DevTools mount under it. */
function stripBaseFromMount(url: string | undefined, prefix: string): string | undefined {
  if (!url?.startsWith(prefix))
    return undefined
  const rest = url.slice(prefix.length)
  if (rest === DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH || rest.startsWith(DEVTOOLS_MOUNT_PATH) || rest.startsWith(`${DEVTOOLS_MOUNT_PATH_NO_TRAILING_SLASH}?`))
    return rest
  return undefined
}
